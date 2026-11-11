// Baileys bridge — multi-session WhatsApp transport for the Rust/egui app.
// Rust never talks to WhatsApp directly; it only talks to this process
// over HTTP (control) + WebSocket (events), both on 127.0.0.1.

import express from "express";
import { WebSocketServer } from "ws";
import { createServer } from "http";
import * as fs from "fs";
import pino from "pino";
import makeWASocket, {
  useMultiFileAuthState,
  DisconnectReason,
  downloadMediaMessage,
  downloadContentFromMessage,
  jidNormalizedUser,
} from "@whiskeysockets/baileys";

const PORT = process.env.BRIDGE_PORT ? Number(process.env.BRIDGE_PORT) : 8788;
const logger = pino({ level: "warn" });

// Track recent order confirmations sent per recipient to prevent repetitive spam.
// Keys: `${phone}_${orderId}` (exact) and `${phone}_any` (any order, same phone).
// Value: timestamp (ms)
const recentOrderConfirmations = new Map();

// Prune expired entries hourly so a long-running bridge doesn't accumulate stale
// confirmation records for every customer who ever ordered.
const ORDER_CONF_MAX_AGE_MS = 60 * 60 * 1000; // 1 hour
setInterval(() => {
  const now = Date.now();
  for (const [key, ts] of recentOrderConfirmations) {
    if (now - ts > ORDER_CONF_MAX_AGE_MS) {
      recentOrderConfirmations.delete(key);
    }
  }
}, ORDER_CONF_MAX_AGE_MS);

/**
 * Report a bridge problem to the Go backend so it lands in rms_server.log next
 * to everything else. The agent binary is prebuilt and swallows its own errors,
 * so without this there is no server-side record of why the AI went quiet.
 * Fire-and-forget: never let logging failures affect message handling.
 */
function getBackendUrl() {
  return (process.env.RESTAURANT_API_URL || "http://127.0.0.1:8080").replace(/\/+$/, "");
}

function reportToServer(level, message, err) {
  const payload = JSON.stringify({
    component: "whatsapp_bridge",
    level,
    message,
    error: err ? String(err && err.stack ? err.stack : err) : undefined,
    time: new Date().toISOString(),
  });
  try {
    fetch(`${getBackendUrl()}/api/v1/ai/bridge-log`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: payload,
    }).catch(() => { });
  } catch {
    /* logging must never throw */
  }
}

// Voice notes larger than this are skipped rather than pushed through the
// WebSocket and on to Gemini (inline audio requests cap out around 20 MB,
// and base64 adds ~33%). A normal voice note is well under 1 MB.
const MAX_AUDIO_BYTES = 10 * 1024 * 1024;

// Guard rails for agent-initiated status posts. The agent decides *when*;
// these just stop a runaway loop from spamming every contact's status feed.
const STATUS_MIN_INTERVAL_MS = Number(process.env.STATUS_MIN_INTERVAL_MS ?? 30 * 60 * 1000);
const MAX_STATUS_MEDIA_BYTES = 16 * 1024 * 1024;
const lastStatusPost = new Map(); // sessionId -> { at: number, text: string }
const serverConfirmedTurn = new Map(); // cleanPhone -> { orderId: string, at: number, messageId: string | null }

const app = express();
app.use(express.json({ limit: "100mb" }));
app.use(express.urlencoded({ extended: true, limit: "100mb" }));

// Inbound messages that arrive while the AI agent is restarting would
// otherwise be lost forever: the agent only receives events pushed over the
// WebSocket, and there is no replay. The agent is killed and respawned by the
// Go watchdog, and it needs a few seconds to respawn the bridge and finish the
// WhatsApp handshake — during that window `wss.clients` is empty and every
// customer message is silently dropped. Buffer them here and replay on
// reconnect. This was the direct cause of the AI going mute on 2026-10-02.
const BACKLOG_MAX = 500;
// Don't replay messages that are already ancient — a customer who wrote hours
// ago has usually moved on, and answering a burst of stale messages looks
// broken. The backlog is in-memory, so it is already cleared whenever the
// bridge restarts; this just bounds the worst case.
const BACKLOG_MAX_AGE_MS = Number(process.env.BACKLOG_MAX_AGE_MS ?? 15 * 60 * 1000);
const backlog = [];

/**
 * Every connected AI agent, across BOTH listening ports.
 *
 * The agent binary has its bridge WebSocket URL compiled in as
 * ws://127.0.0.1:8787/ws, while the Go backend and its watchdog speak to this
 * bridge on 8788. Serving both ports off one shared registry means the agent
 * finds its bridge no matter which port it was compiled against, and
 * hasReadyClient() sees an agent attached on either.
 */
const agentClients = new Set();

function hasReadyClient() {
  for (const client of agentClients) {
    if (client.readyState === 1) return true;
  }
  return false;
}

function flushBacklog(ws) {
  if (backlog.length === 0) return;
  const pending = backlog.splice(0, backlog.length);
  const now = Date.now();
  let replayed = 0;
  let expired = 0;
  for (const entry of pending) {
    if (now - entry.at > BACKLOG_MAX_AGE_MS) {
      expired++;
      continue;
    }
    try {
      ws.send(entry.payload);
      replayed++;
    } catch (err) {
      console.error('[BRIDGE] failed to replay backlog entry:', err && err.message);
    }
  }
  console.log(`[BRIDGE] Replayed ${replayed} buffered message(s) to the reconnected agent` +
    (expired ? ` (${expired} too old to answer)` : ""));
}

/**
 * True when a WhatsApp message is a Status/story update rather than a chat.
 *
 * A contact's status reaches us in two shapes: broadcasts from the
 * `status@broadcast` JID (optionally carrying a `broadcast` list), and reactions
 * delivered as `reactionMessage` to a status JID. Neither is a customer, so
 * neither may create a conversation, reach the AI, or be answered.
 */
function isStatusUpdate(msg) {
  const remote = String(msg?.key?.remoteJid || "");
  const participant = String(msg?.key?.participant || "");

  if (remote.startsWith("status@")) return true;
  if (participant.startsWith("status@")) return true;

  // Protocol-level statuses (Facebook itself posting an account notice).
  const inner = msg?.message;
  if (inner?.protocolMessage || inner?.senderKeyDistributionMessage) return true;

  return false;
}

/**
 * Is this message from a group chat?
 *
 * The business does not want group conversations at all. Ignoring them is not a
 * nicety — without this filter a group message is actively harmful, because
 * Baileys reports the *participant* as the sender and the conversation key is
 * the sender's own phone number. A line typed in a group chat would therefore
 * be filed into that person's private thread, be answered by the assistant, and
 * the reply would be addressed to them personally about something they said in
 * front of a dozen other people.
 *
 * Group JIDs end in `@g.us`. The sender is carried separately in
 * `key.participant`, which is what makes the leak possible, so the check has to
 * be on `remoteJid` and not on the sender.
 */
function isGroupChat(msg) {
  // Normalised first: JIDs arrive with inconsistent casing and padding, and a
  // case-sensitive endsWith would let "@G.US" straight through to be filed and
  // answered as if it were a person.
  const remote = String(msg?.key?.remoteJid || "").trim().toLowerCase();

  if (remote.endsWith("@g.us") || remote.endsWith("@newsletter")) return true;

  // A broadcast list reaches many people at once. Status broadcasts are
  // personal and are handled by isStatusUpdate instead, so they are excluded
  // here rather than swallowed.
  if (remote.endsWith("@broadcast") && !remote.startsWith("status@")) {
    return true;
  }

  return false;
}

/**
 * The sender's real phone number, as digits, or "" when WhatsApp has not said.
 *
 * Newer WhatsApp accounts are addressed by an opaque "@lid" identifier. The
 * digits in front of "@lid" LOOK like a very long phone number but are not one,
 * which is how the staff inbox ended up listing chats as "78576628052161".
 * WhatsApp attaches the real number to the message envelope for most of these
 * chats (`senderPn` / `participantPn`, or the `*Alt` JIDs on newer builds), so it
 * is read from there. A plain "@s.whatsapp.net" address already IS the number.
 *
 * Returns "" rather than guessing: a wrong phone number is worse than none.
 */
function resolveSenderPhone(msg) {
  const key = msg?.key || {};
  const digitsOf = (jid) => {
    const s = String(jid || "").trim();
    if (!s) return "";
    const lower = s.toLowerCase();
    if (lower.endsWith("@lid")) return "";
    const user = s.split("@")[0].split(":")[0].replace(/^\+/, "");
    return /^\d{7,15}$/.test(user) ? user : "";
  };

  const candidates = [
    key.senderPn,
    key.participantPn,
    key.remoteJidAlt,
    key.participantAlt,
    key.remoteJid,
    key.participant,
  ];
  for (const c of candidates) {
    const d = digitsOf(c);
    if (d) return d;
  }
  return "";
}

/**
 * Reliably download inbound media (images, voice notes, videos, documents).
 * Tries downloadContentFromMessage first (which handles directPath properly for modern WhatsApp),
 * then falls back to downloadMediaMessage.
 */
async function fetchMediaBuffer(unwrappedMsg, mediaMsg, mediaType, sock) {
  if (mediaMsg && (mediaMsg.mediaKey || mediaMsg.directPath || mediaMsg.url)) {
    try {
      const stream = await downloadContentFromMessage(mediaMsg, mediaType);
      let buffer = Buffer.from([]);
      for await (const chunk of stream) {
        buffer = Buffer.concat([buffer, chunk]);
      }
      if (buffer && buffer.length > 0) return buffer;
    } catch (e1) {
      logger.warn(`downloadContentFromMessage failed for ${mediaType}: ${e1?.message || e1}`);
    }
  }
  try {
    const buffer = await downloadMediaMessage(
      unwrappedMsg,
      "buffer",
      {},
      { logger, reuploadRequest: sock?.updateMediaMessage }
    );
    if (buffer && buffer.length > 0) return buffer;
  } catch (e2) {
    logger.warn(`downloadMediaMessage fallback failed for ${mediaType}: ${e2?.message || e2}`);
  }
  return null;
}

const httpServer = createServer(app);
const wss = new WebSocketServer({ server: httpServer, path: "/ws" });

/** Register a freshly connected agent regardless of which port it arrived on. */
function trackAgent(ws) {
  agentClients.add(ws);
  console.log(`[BRIDGE] AI agent connected (${agentClients.size} attached)`);
  flushBacklog(ws);
  ws.on('close', () => {
    agentClients.delete(ws);
    console.log(`[BRIDGE] AI agent disconnected (${agentClients.size} attached)`);
  });
  ws.on('error', (err) => console.error('[BRIDGE] WebSocket error:', err));
}

wss.on('connection', trackAgent);

// The agent binary hardcodes 8787 for its WebSocket, while the Go backend uses
// 8788 for /health and /sessions/*. A second listener shares the same handler and
// the same agent registry so both sides reach the one bridge. Port 8787 is
// best-effort: if it is taken, 8788 alone still serves the backend.
const AGENT_PORT = Number(process.env.BRIDGE_AGENT_PORT ?? 8787);
if (AGENT_PORT && AGENT_PORT !== PORT) {
  const agentServer = createServer(app);
  const agentWss = new WebSocketServer({ server: agentServer, path: "/ws" });
  agentWss.on('connection', trackAgent);
  agentServer.on('error', (err) => {
    console.warn(`[BRIDGE] agent port ${AGENT_PORT} unavailable (${err && err.code}) - continuing on ${PORT}`);
  });
  agentServer.listen(AGENT_PORT, "127.0.0.1", () => {
    console.log(`[BRIDGE] agent listener ready on 127.0.0.1:${AGENT_PORT}`);
  });
}

/**
 * @typedef {Object} SessionEntry
 * @property {any} sock
 * @property {string} status
 * @property {string|null} phoneNumber
 * @property {Map<string, any>} contacts
 */

/** @type {Map<string, SessionEntry>} */
const sessions = new Map();

function broadcast(event) {
  const payload = JSON.stringify(event);
  const ready = hasReadyClient();
  console.log(`[BRIDGE] Broadcasting event type=${event.type} to ${agentClients.size} clients (ready: ${ready}). Payload snippet: ${payload.substring(0, 100)}...`);

  if (!ready && event.type === "message") {
    // No agent listening — hold the message so it can be answered once the
    // agent reconnects, rather than dropping it.
    backlog.push({ payload, at: Date.now() });
    while (backlog.length > BACKLOG_MAX) backlog.shift();
    console.log(`[BRIDGE] No agent connected; buffered message (backlog depth: ${backlog.length})`);
    return;
  }

  for (const client of agentClients) {
    if (client.readyState === 1) client.send(payload);
  }
}

/** "1234567890:12@s.whatsapp.net" / "1234567890@s.whatsapp.net" -> "1234567890" */
function phoneNumberFromJid(jid) {
  if (!jid) return null;
  const withoutServer = jid.split("@")[0];
  return withoutServer.split(":")[0];
}

// A manual disconnect has to outlive the process, otherwise the auto-start
// below would silently reconnect the old number on the next launch — which is
// exactly what someone changing their WhatsApp business number is trying to
// avoid. The marker is a zero-byte file on disk next to the auth state.
function disabledMarkerPath(sessionId) {
  return `./session_${sessionId}.disabled`;
}

function isManuallyDisabled(sessionId) {
  try {
    return fs.existsSync(disabledMarkerPath(sessionId));
  } catch {
    return false;
  }
}

function setManuallyDisabled(sessionId, disabled) {
  const p = disabledMarkerPath(sessionId);
  try {
    if (disabled) {
      fs.writeFileSync(p, new Date().toISOString());
    } else {
      fs.rmSync(p, { force: true });
    }
    return true;
  } catch (err) {
    console.error(`[BRIDGE] could not ${disabled ? "set" : "clear"} disconnect marker for ${sessionId}:`, err && err.message);
    return false;
  }
}

// Sessions currently being dialled. Without this guard a flapping connection
// spawns a brand new Baileys socket on every single "close" event while the
// previous one is still handshaking. Hundreds of sockets later Node runs out of
// handles and the whole bridge dies — which is exactly how the WhatsApp link
// kept disappearing with the app otherwise looking healthy.
const startingSessions = new Set();

/** sessionId -> { count, windowStart } used to stop a reconnect storm. */
const reconnectStats = new Map();
const RECONNECT_WINDOW_MS = 60 * 1000;
const MAX_RECONNECTS_PER_WINDOW = 5;
const RECONNECT_BASE_DELAY_MS = 2000;

/**
 * Back off and stop when a session will not hold a connection.
 * Returns true if a reconnect was scheduled, false if we gave up.
 */
function scheduleReconnect(sessionId, statusCode) {
  if (isManuallyDisabled(sessionId)) {
    console.log(`[BRIDGE] not reconnecting ${sessionId}: disconnected by user`);
    return false;
  }

  const now = Date.now();
  const stats = reconnectStats.get(sessionId);
  const fresh = !stats || (now - stats.windowStart) > RECONNECT_WINDOW_MS;
  const count = fresh ? 1 : stats.count + 1;
  reconnectStats.set(sessionId, { count, windowStart: fresh ? now : stats.windowStart });

  if (count > MAX_RECONNECTS_PER_WINDOW) {
    const entry = sessions.get(sessionId);
    if (entry) sessions.set(sessionId, { ...entry, status: "unstable" });
    const msg = `WhatsApp session ${sessionId} dropped ${count} times in a minute ` +
      `(last code ${statusCode}); pausing reconnects. The saved login looks invalid — ` +
      "use Disconnect then Connect to re-link with a QR code.";
    console.error(`[BRIDGE] ${msg}`);
    reportToServer("error", msg);
    return false;
  }

  // Exponential-ish backoff so a struggling link is not hammered.
  const delay = Math.min(RECONNECT_BASE_DELAY_MS * count, RECONNECT_WINDOW_MS / 2);
  console.log(`[BRIDGE] reconnecting ${sessionId} in ${delay}ms (attempt ${count} in this minute, code ${statusCode})`);
  setTimeout(() => {
    startSession(sessionId).catch((err) =>
      reportToServer("error", `scheduled reconnect failed for ${sessionId}`, err));
  }, delay);
  return true;
}

async function startSession(sessionId, opts = {}) {
  // An explicit start always clears a previous manual disconnect; that is the
  // user saying "yes, link WhatsApp again".
  if (opts.clearDisabled) {
    setManuallyDisabled(sessionId, false);
  }
  if (startingSessions.has(sessionId)) {
    console.log(`[BRIDGE] start already in progress for ${sessionId}`);
    return { status: "starting" };
  }
  startingSessions.add(sessionId);
  try {
    return await startSessionInner(sessionId, opts);
  } finally {
    startingSessions.delete(sessionId);
  }
}

async function startSessionInner(sessionId, opts = {}) {
  const existing = sessions.get(sessionId);
  if (existing && existing.status === "open") {
    return { status: "connected" };
  }

  const { state, saveCreds } = await useMultiFileAuthState(
    `./auth_info_${sessionId}`
  );

  const sock = makeWASocket({
    auth: state,
    logger,
    printQRInTerminal: false,
  });

  // Preserve whatever we already knew (phone number, contacts) across a
  // reconnect — only `sock` and `status` actually change here.
  const prev = sessions.get(sessionId);

  // Tear down the previous socket before installing the new one. Skipping this
  // leaves every stale socket (and its timers/listeners) alive, so a session
  // that reconnects a few times slowly eats the process's file handles.
  if (prev && prev.sock && prev.sock !== sock) {
    try {
      prev.sock.ev.removeAllListeners("connection.update");
      prev.sock.removeAllListeners("messages.upsert");
      await prev.sock.end(new Error("replaced by a new socket"));
    } catch (e) {
      /* best effort — a dead socket may already have thrown */
    }
  }

  sessions.set(sessionId, {
    sock,
    status: "connecting",
    qr_text: null,
    phoneNumber: prev?.phoneNumber ?? null,
    contacts: prev?.contacts ?? new Map(),
  });

  sock.ev.on("creds.update", saveCreds);

  sock.ev.on("connection.update", (update) => {
    const { connection, lastDisconnect, qr } = update;

    if (qr) {
      console.log("RAW_QR_CODE_PAYLOAD=" + qr);
      // Store QR on the session so the HTTP /status endpoint can return it
      const entry = sessions.get(sessionId);
      if (entry) sessions.set(sessionId, { ...entry, status: "pending_qr", qr_text: qr });
      broadcast({ type: "qr", sessionId, qr });
    }

    if (connection === "open") {
      const entry = sessions.get(sessionId);
      const phoneNumber = phoneNumberFromJid(sock.user?.id);
      sessions.set(sessionId, { ...entry, sock, status: "open", qr_text: null, phoneNumber });
      broadcast({ type: "connection", sessionId, status: "open" });
    }

    if (connection === "close") {
      const statusCode = lastDisconnect?.error?.output?.statusCode;
      const isLoggedOut = statusCode === DisconnectReason.loggedOut;
      const entry = sessions.get(sessionId);
      sessions.set(sessionId, { ...entry, sock, status: "closed", qr_text: null });
      broadcast({
        type: "connection",
        sessionId,
        status: "close",
        reason: statusCode,
      });
      // Only auto-reconnect if NOT logged out — if logged out, frontend must
      // call /start again to get a fresh QR.
      if (!isLoggedOut) {
        scheduleReconnect(sessionId, statusCode);
      } else {
        try { fs.rmSync(`./auth_info_${sessionId}`, { recursive: true, force: true }); } catch (e) { }
        reportToServer("warn", `session ${sessionId} was logged out of WhatsApp (code ${statusCode}); a fresh QR scan is needed`);
      }
    }
  });

  // Contacts arrive two ways: a bulk dump during the initial post-link sync
  // (`messaging-history.set`), and incrementally afterwards
  // (`contacts.upsert` / `contacts.update`). We don't keep a full Baileys
  // store — just enough of a map to answer "how many contacts".
  sock.ev.on("messaging-history.set", ({ contacts }) => {
    const entry = sessions.get(sessionId);
    if (!entry || !contacts) return;
    for (const c of contacts) {
      if (c.id) entry.contacts.set(c.id, c);
    }
  });

  sock.ev.on("contacts.upsert", (contacts) => {
    const entry = sessions.get(sessionId);
    if (!entry) return;
    for (const c of contacts) {
      if (c.id) entry.contacts.set(c.id, c);
    }
  });

  sock.ev.on("contacts.update", (updates) => {
    const entry = sessions.get(sessionId);
    if (!entry) return;
    for (const u of updates) {
      if (!u.id) continue;
      const existing = entry.contacts.get(u.id) || { id: u.id };
      entry.contacts.set(u.id, { ...existing, ...u });
    }
  });

  sock.ev.on("messages.upsert", async ({ messages, type }) => {
    if (type !== "notify") return;
    for (const msg of messages) {
      if (msg.key.fromMe) continue;

      // ---- Group chats are ignored entirely ----
      // Checked before anything else, and before the sender is read. A group
      // message must not be filed under the participant's phone number, must
      // not reach the AI, must not reach the staff inbox, and must never draw
      // a reply.
      if (isGroupChat(msg)) continue;

      // ---- Status updates are not conversations ----
      // Contacts posting a "status" (their WhatsApp story) arrive here as
      // ordinary messages. They are never a customer asking about a table, so
      // they must not create a conversation, reach the AI, or trigger a reply.
      if (isStatusUpdate(msg)) continue;

      // ---- Plain text, Media & Captions (including ephemeral / viewOnce messages) ----
      const m = msg.message?.ephemeralMessage?.message ||
        msg.message?.viewOnceMessage?.message ||
        msg.message?.viewOnceMessageV2?.message ||
        msg.message?.documentWithCaptionMessage?.message ||
        msg.message;
      if (!m) continue;

      const unwrappedMsg = {
        key: msg.key,
        message: m,
      };

      let mediaPayload = null;
      let voiceBuffer = null;

      // ---- Voice notes (and audio files) ----
      const audioMsg = m?.audioMessage;
      if (audioMsg) {
        const audioPhone = String((msg.key.participant || msg.key.remoteJid) || "")
          .split("@")[0].split(":")[0].replace(/^\+/, "").trim();
        if (audioPhone) serverConfirmedTurn.delete(audioPhone);
        try {
          const declaredSize = Number(audioMsg.fileLength ?? 0);
          if (declaredSize > MAX_AUDIO_BYTES) {
            logger.warn(
              `voice note ${msg.key.id} skipped: ${declaredSize} bytes exceeds limit`
            );
          } else {
            const buffer = await fetchMediaBuffer(unwrappedMsg, audioMsg, "audio", sock);

            if (buffer && buffer.length > 0 && buffer.length <= MAX_AUDIO_BYTES) {
              voiceBuffer = buffer;
              const audioMime = audioMsg.mimetype || "audio/ogg; codecs=opus";
              mediaPayload = {
                mimetype: audioMime,
                base64: buffer.toString("base64"),
                // Keep the extension honest: a WebM/Opus recording saved as
                // .ogg is served back with the wrong content type and will not
                // play in the POS transcript.
                filename: String(audioMime).includes("webm")
                  ? "voice_note.webm"
                  : (String(audioMime).includes("mp4") ? "voice_note.m4a" : "voice_note.ogg"),
              };
            }
          }
        } catch (err) {
          logger.error({ err }, "voice note download failed");
        }
      }

      const text =
        m?.conversation ??
        m?.extendedTextMessage?.text ??
        m?.imageMessage?.caption ??
        m?.videoMessage?.caption ??
        m?.documentMessage?.caption ??
        m?.buttonsResponseMessage?.selectedDisplayText ??
        m?.templateButtonReplyMessage?.selectedDisplayText ??
        m?.listResponseMessage?.title ??
        null;

      const imageMsg = m?.imageMessage;
      if (imageMsg && !mediaPayload) {
        try {
          const buffer = await fetchMediaBuffer(unwrappedMsg, imageMsg, "image", sock);
          if (buffer && buffer.length > 0) {
            mediaPayload = {
              mimetype: imageMsg.mimetype || "image/jpeg",
              base64: buffer.toString("base64"),
              filename: "image.jpg",
            };
          }
        } catch (err) {
          logger.error({ err }, "image download failed");
        }
      }

      const videoMsg = m?.videoMessage;
      if (videoMsg && !mediaPayload) {
        try {
          const buffer = await fetchMediaBuffer(unwrappedMsg, videoMsg, "video", sock);
          if (buffer && buffer.length > 0) {
            mediaPayload = {
              mimetype: videoMsg.mimetype || "video/mp4",
              base64: buffer.toString("base64"),
              filename: "video.mp4",
            };
          }
        } catch (err) {
          logger.error({ err }, "video download failed");
        }
      }

      const docMsg = m?.documentMessage;
      if (docMsg && !mediaPayload) {
        try {
          const buffer = await fetchMediaBuffer(unwrappedMsg, docMsg, "document", sock);
          if (buffer && buffer.length > 0) {
            mediaPayload = {
              mimetype: docMsg.mimetype || "application/pdf",
              base64: buffer.toString("base64"),
              filename: docMsg.fileName || "document.pdf",
            };
          }
        } catch (err) {
          logger.error({ err }, "document download failed");
        }
      }

      const hasAnyMedia = !!(audioMsg || imageMsg || videoMsg || docMsg);
      if (!text && !mediaPayload && !hasAnyMedia) continue;

      let effectiveText = text || "";
      if (!effectiveText) {
        if (audioMsg) {
          effectiveText = "[Voice Note]";
        } else if (imageMsg) {
          effectiveText = "[Payment Receipt Screenshot]";
        } else if (videoMsg) {
          effectiveText = "[Video]";
        } else if (docMsg) {
          effectiveText = `[Document: ${docMsg.fileName || "file"}]`;
        }
      }

      // Ask RMS if we should forward this to AI, or if a human took over.
      const senderJid = msg.key.participant || msg.key.remoteJid;
      const incomingPhone = String(senderJid || "").split("@")[0].split(":")[0].replace(/^\+/, "").trim();
      if (incomingPhone) serverConfirmedTurn.delete(incomingPhone);

      let aiContextPrefix = "";
      try {
        const payload = {
          sessionId,
          from: senderJid,
          name: msg.pushName || "",
          phoneNumber: resolveSenderPhone(msg),
          text: effectiveText,
          messageId: msg.key.id,
          timestamp: Number(msg.messageTimestamp),
          media: mediaPayload,
        };
        const resp = await fetch(`${getBackendUrl()}/api/v1/ai/incoming`, {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify(payload),
        });
        if (resp.ok) {
          const data = await resp.json();
          if (data.handling === "STAFF_HANDLING") {
            // Do NOT forward to AI. Kept in RMS for staff.
            markReadAsync(sock, msg.key, sessionId);
            continue;
          }
          if (typeof data.ai_context === "string" && data.ai_context.trim()) {
            aiContextPrefix = data.ai_context.trim();
          }
        }

        // The message is in the POS inbox now, so it has genuinely been seen.
        // Send the blue tick. Done after the sync rather than before, so a
        // guest is never told "read" about a message that failed to reach us.
        markReadAsync(sock, msg.key, sessionId);
      } catch (err) {
        logger.error("Failed to sync message with RMS: " + err);
        reportToServer("error", `failed to sync inbound message from ${senderJid} with RMS`, err);
      }

      const agentText = aiContextPrefix
        ? `${aiContextPrefix}\n\nCustomer message: ${effectiveText}`
        : effectiveText;

      broadcast({
        type: "message",
        sessionId,
        from: senderJid,
        text: agentText,
        media: mediaPayload,
        audio: voiceBuffer ? {
          mimetype: audioMsg?.mimetype || "audio/ogg; codecs=opus",
          base64: voiceBuffer.toString("base64"),
        } : undefined,
        messageId: msg.key.id,
        timestamp: Number(msg.messageTimestamp),
      });
    }
  });

  return { status: "pending_qr" };
}

app.post("/sessions/:id/start", async (req, res) => {
  const sessionId = req.params.id;
  // The AI agent also calls this endpoint on its own. Only a deliberate
  // human "Connect" (which passes ?clear=1) may cancel a manual disconnect —
  // otherwise the agent would silently resurrect a number the user
  // disconnected, e.g. the old number after a number change.
  const wantsClear = req.query.clear === "1" || req.query.clear === "true" ||
    (req.body && (req.body.clear === true || req.body.clear === "1"));
  const wasDisabled = isManuallyDisabled(sessionId);

  if (wasDisabled && !wantsClear) {
    console.log(`[BRIDGE] start requested for ${sessionId} but it is disconnected by user — ignoring`);
    return res.status(409).json({
      error: "session disconnected by user",
      sessionStatus: "disconnected_by_user",
      detail: "Reconnect from the AI Assistant screen to link a number again.",
    });
  }

  try {
    const result = await startSession(sessionId, { clearDisabled: wantsClear });
    console.log(`[BRIDGE] session ${sessionId} start requested (clear=${wantsClear}): ${JSON.stringify(result)}`);
    res.json(result);
  } catch (err) {
    logger.error(err);
    reportToServer("error", `explicit start failed for ${sessionId}`, err);
    res.status(500).json({ error: String(err) });
  }
});

app.get("/sessions/:id/status", (req, res) => {
  const disabled = isManuallyDisabled(req.params.id);
  const entry = sessions.get(req.params.id);
  const stats = reconnectStats.get(req.params.id);
  const recentDrops = stats && (Date.now() - stats.windowStart) <= RECONNECT_WINDOW_MS ? stats.count : 0;
  if (!entry) {
    return res.json({
      status: disabled ? "disconnected_by_user" : "not_started",
      qr_text: null,
      phoneNumber: null,
      manuallyDisabled: disabled,
    });
  }
  res.json({
    status: entry.status,
    qr_text: entry.qr_text ?? null,
    phoneNumber: entry.phoneNumber ?? null,
    manuallyDisabled: disabled,
    // Surfaced so the UI can tell staff the login needs re-linking rather
    // than leaving them staring at a "connecting" that never settles.
    recentDrops,
    needsRelink: entry.status === "unstable" || recentDrops >= MAX_RECONNECTS_PER_WINDOW,
  });
});

app.get("/sessions/:id/contacts", (req, res) => {
  const entry = sessions.get(req.params.id);
  if (!entry) return res.status(404).json({ error: "no such session" });
  res.json({ count: entry.contacts.size });
});

app.post("/simulate", async (req, res) => {
  const { sessionId, from, text } = req.body;
  broadcast({
    type: "message",
    sessionId: sessionId || "default_restaurant_line",
    from: from || "1234567890@s.whatsapp.net",
    text: text,
    messageId: "sim_" + Date.now(),
    timestamp: Math.floor(Date.now() / 1000),
  });
  res.json({ success: true });
});

/** Report an outgoing message to the RMS backend so the dashboard transcript
 *  stays complete. Fire-and-forget: never blocks or fails the send itself. */
async function reportOutgoing(sessionId, to, text, messageId, source) {
  try {
    await fetch(`${getBackendUrl()}/api/v1/ai/outgoing`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        sessionId,
        to,
        text,
        messageId,
        timestamp: Math.floor(Date.now() / 1000),
        source: source || "ai",
      }),
    });
  } catch (err) {
    logger.error("Failed to report outgoing message to RMS: " + err);
  }
}

/**
 * Strip raw model tool-call syntax out of a customer-facing reply.
 *
 * When the agent's model returns a tool call as PLAIN TEXT instead of a
 * structured one, the markup (DeepSeek's DSML, `*tool_call: ...*`, and
 * friends) ends up in the message body and the customer reads
 * "<| | DSML | | invoke name="get_menu">" as if it were an answer. That is worse
 * than saying nothing: it looks like the bot is broken and confuses the guest.
 *
 * This never hides a real answer — it only removes protocol noise. If stripping
 * leaves nothing but noise, the send is refused outright rather than delivering
 * an empty message.
 */
function stripToolMarkup(text) {
  if (typeof text !== "string" || !text) return { text: text ?? "", removed: false, empty: !text };

  let out = text;
  const before = out;

  // DeepSeek DSML tokens, e.g.
  //   <｜tool▁calls▁begin｜> ... <｜tool▁calls▁end｜>
  //   <｜tool▁call▁begin｜>get_menu<｜tool▁sep｜>{...}<｜tool▁call▁end｜>
  // U+FF5C (｜) and U+2581 (▁) never occur in an ordinary customer message, so
  // any line containing them is protocol noise by definition.
  //
  // Order matters: drop those lines BEFORE removing the bracket tokens, because
  // removing the tokens first erases the very characters this test looks for and
  // leaves the payload ("get_menu{}") behind as if it were prose.
  out = out
    .split("\n")
    .filter((line) => !/[｜\u2581]/.test(line))
    .join("\n");
  out = out.replace(/<[｜|][^>]*>/g, "");

  // Generic tool-call shapes from other providers.
  out = out.replace(/<[|]?\s*tool_call>[\s\S]*?<\/[|]?\s*tool_call>/gi, "");
  out = out.replace(/<[|]?\s*tool_call\s*\/?>/gi, "");
  out = out.replace(/```[a-z_]*tool[a-z_]*\n?[\s\S]*?```/gi, "");
  out = out.replace(/\*{0,2}tool_call\s*:\s*[^\n*]*/gi, "");
  out = out.replace(/\binvoke\s+name\s*=\s*["'][^"']*["']/gi, "");
  out = out.replace(/function_call\s*\{[\s\S]*?\}/gi, "");
  out = out.replace(/[a-z_]*tool_call(?:s)?(?:_begin|_end|_sep)?\b/gi, "");

  // Orphan angle brackets / pipes left behind by the removals.
  out = out.replace(/^[<|>\s·_-]+$/gm, "");
  out = out.replace(/[<|]\s*[|]/g, "");
  // A line that was nothing but emphasis around a tool call leaves a bare "*".
  out = out.replace(/^\s*\*+\s*$/gm, "");

  // Collapse whitespace the removals disturbed.
  out = out.replace(/[ \t]+\n/g, "\n").replace(/\n{3,}/g, "\n\n").trim();

  const removed = out !== before.trim();
  return { text: out, removed, empty: out.length === 0 };
}

/**
 * Send WhatsApp's "read" receipt for a message we have just taken in. This is
 * what turns the customer's grey ticks blue.
 *
 * "Delivered" needs no code at all — WhatsApp sets it the moment the message
 * reaches this session. Only "read" has to be asked for, per message key, and
 * it is the single clearest signal a guest has that the restaurant has their
 * order and is working on it rather than ignoring them.
 *
 * Deliberately not awaited by the caller. The receipt is a courtesy signal: a
 * guest whose message arrived one second late should not have had their order
 * held up for it, and a receipt that WhatsApp declines to register must never
 * stop the message itself being handled. Failures are logged, never thrown.
 */
function markReadAsync(sock, key, sessionId) {
  if (!sock || !key || !key.id || !key.remoteJid) return;

  setTimeout(async () => {
    try {
      await sock.readMessages([
        { remoteJid: key.remoteJid, id: key.id, fromMe: false },
      ]);
      console.log(`[BRIDGE] marked ${key.id} read for ${key.remoteJid} (${sessionId})`);
    } catch (err) {
      // Non-fatal. The message is already handled; a missing blue tick is a
      // cosmetic loss, not a reason to fail the inbound path.
      logger.warn(`read receipt failed for ${key.id}: ${err && err.message}`);
    }
  }, 1200);
}

/**
 * Ask RMS whether this guest is still engaging, before anything is sent.
 *
 * WhatsApp bans numbers that keep messaging someone who has stopped replying,
 * and this is a business number that is the only channel taking orders when the
 * internet goes down — it is not worth risking to follow up twice. RMS counts
 * the run of unanswered messages at the end of the transcript; the agent
 * decides *what* to say and will happily keep saying it, so the ceiling is
 * enforced here, at the last moment before the message leaves the device.
 *
 * Staff messages are exempt. A member of staff replying to a guest who asked
 * something is a person answering a question, not the assistant chasing an
 * unresponsive number, and blocking it would take away the one channel that is
 * legitimately allowed to follow up.
 *
 * If RMS cannot be reached at all we allow the send and say so loudly. The
 * backend being down already breaks ordering, menu and everything else the
 * assistant does; silently muting every reply on top of that would turn a
 * clear outage into an unexplained silence.
 */
async function checkNudgeGuard(to, source) {
  if (source === "staff") return { allowed: true, skipped: "staff" };

  const phone = String(to || "").split("@")[0].split(":")[0].replace(/^\+/, "").trim();
  if (!/^\d{6,}$/.test(phone)) {
    return { allowed: false, reason: "not a direct customer number" };
  }

  let resp;
  try {
    resp = await fetch(
      `${getBackendUrl()}/api/v1/ai/conversations/${encodeURIComponent(phone)}/guard`,
      { method: "GET" }
    );
  } catch (err) {
    console.error(`[BRIDGE] nudge guard unreachable for ${phone}: ${err && err.message}`);
    reportToServer("error", `nudge guard unreachable for ${phone}; send allowed`, err);
    return { allowed: true, degraded: true };
  }

  let body;
  try {
    body = await resp.json();
  } catch (err) {
    console.error(`[BRIDGE] nudge guard gave an unreadable answer for ${phone}`);
    reportToServer("error", `nudge guard gave an unreadable answer for ${phone}`, err);
    return { allowed: true, degraded: true };
  }

  // Any answer the server gave is authoritative, including the 503 it returns
  // when it cannot read the transcript itself. Only a failure to ask at all is
  // treated as permission.
  if (body && body.allowed === false) {
    return {
      allowed: false,
      reason: body.reason || "the guest has stopped replying",
      unanswered: body.unanswered,
      limit: body.limit,
    };
  }
  return { allowed: true, unanswered: body?.unanswered ?? 0 };
}

// ── WebM to Ogg Opus Remuxer for WhatsApp Voice Notes (PTT) ───────────────────
// Browsers record audio via MediaRecorder as WebM with Opus frames.
// WhatsApp strictly requires an RFC 7845 compliant Ogg container with OpusHead,
// OpusTags, and mono Opus frames for push-to-talk voice notes (PTT).
// Without this remux, WhatsApp mobile clients (especially iOS) cannot parse or play
// WebM audio and silently drop it. This zero-dependency remuxer extracts the raw Opus
// frames from WebM EBML SimpleBlocks and packs them into valid Ogg pages.

const OGG_CRC_TABLE = new Uint32Array(256);
for (let i = 0; i < 256; i++) {
  let r = i << 24;
  for (let j = 0; j < 8; j++) {
    if (r & 0x80000000) {
      r = (r << 1) ^ 0x04c11db7;
    } else {
      r <<= 1;
    }
  }
  OGG_CRC_TABLE[i] = r >>> 0;
}

function calculateOggCrc(buf) {
  let crc = 0;
  for (let i = 0; i < buf.length; i++) {
    crc = ((crc << 8) ^ OGG_CRC_TABLE[((crc >>> 24) ^ buf[i]) & 0xff]) >>> 0;
  }
  return crc;
}

function parseEbmlVint(buf, offset) {
  if (offset >= buf.length) return null;
  const first = buf[offset];
  let length = 1;
  let mask = 0x80;
  while (length <= 8 && !(first & mask)) {
    length++;
    mask >>= 1;
  }
  if (length > 8 || offset + length > buf.length) return null;
  let val = first & (mask - 1);
  for (let i = 1; i < length; i++) {
    val = (val * 256) + buf[offset + i];
  }
  return { val, length };
}

function extractOpusPacketsFromWebm(buf) {
  let pos = 0;
  let opusHead = null;
  const packets = [];

  while (pos < buf.length) {
    const id1 = buf[pos];
    let idLen = 1;
    let id = id1;
    if (id1 & 0x80) {
      id = id1;
      idLen = 1;
    } else if (id1 & 0x40) {
      id = (id1 << 8) | buf[pos + 1];
      idLen = 2;
    } else if (id1 & 0x20) {
      id = (id1 << 16) | (buf[pos + 1] << 8) | buf[pos + 2];
      idLen = 3;
    } else if (id1 & 0x10) {
      id = (id1 << 24) | (buf[pos + 1] << 16) | (buf[pos + 2] << 8) | buf[pos + 3];
      idLen = 4;
    } else {
      pos++;
      continue;
    }

    const sizeInfo = parseEbmlVint(buf, pos + idLen);
    if (!sizeInfo) {
      pos++;
      continue;
    }

    const dataStart = pos + idLen + sizeInfo.length;
    const elemSize = sizeInfo.val;

    // CodecPrivate (0x63A2)
    if (id === 0x63a2) {
      const privateData = buf.slice(dataStart, dataStart + elemSize);
      if (privateData.length >= 19 && privateData.slice(0, 8).toString('ascii') === 'OpusHead') {
        opusHead = Buffer.from(privateData);
      }
    }

    // SimpleBlock (0xA3)
    if (id === 0xa3) {
      const blockData = buf.slice(dataStart, dataStart + elemSize);
      const trackVint = parseEbmlVint(blockData, 0);
      if (trackVint) {
        const headerSize = trackVint.length + 3; // track vint + 2 bytes timecode + 1 byte flags
        if (blockData.length > headerSize) {
          packets.push(Buffer.from(blockData.slice(headerSize)));
        }
      }
      pos = dataStart + elemSize;
      continue;
    }

    // Container elements (Segment, Cluster, Tracks, TrackEntry, EBML Header)
    if (id === 0x18538067 || id === 0x1f43b675 || id === 0x1654ae6b || id === 0xae || id === 0x1a45dfa3) {
      pos = dataStart;
    } else {
      pos = dataStart + elemSize;
    }
  }

  return { opusHead, packets };
}

function getOpusPacketSamples(packet) {
  if (!packet || packet.length === 0) return 960;
  const toc = packet[0];
  const config = (toc >> 3) & 0x1f;
  const countCode = toc & 0x03;
  let frameCount = 1;
  if (countCode === 1 || countCode === 2) frameCount = 2;
  else if (countCode === 3 && packet.length > 1) frameCount = packet[1] & 0x3f;

  let frameSamples = 960;
  if (config <= 11) {
    const sub = config % 4;
    frameSamples = [480, 960, 1920, 2880][sub];
  } else if (config <= 15) {
    frameSamples = (config % 2 === 0) ? 480 : 960;
  } else {
    const sub = config % 4;
    frameSamples = [120, 240, 480, 960][sub];
  }
  return frameSamples * frameCount;
}

function buildOggPage(headerType, granulePos, serial, pageSeq, packets) {
  const segmentTable = [];
  let payloadLength = 0;
  for (const pkt of packets) {
    let len = pkt.length;
    payloadLength += len;
    while (len >= 255) {
      segmentTable.push(255);
      len -= 255;
    }
    segmentTable.push(len);
  }

  const numSegments = segmentTable.length;
  const pageSize = 27 + numSegments + payloadLength;
  const pageBuf = Buffer.alloc(pageSize);

  pageBuf.write('OggS', 0, 4, 'ascii');
  pageBuf.writeUInt8(0, 4); // version
  pageBuf.writeUInt8(headerType, 5); // 0x02 BOS, 0x04 EOS, 0x00 normal
  pageBuf.writeBigUInt64LE(BigInt(granulePos), 6);
  pageBuf.writeUInt32LE(serial, 14);
  pageBuf.writeUInt32LE(pageSeq, 18);
  pageBuf.writeUInt32LE(0, 22); // CRC placeholder
  pageBuf.writeUInt8(numSegments, 26);
  for (let i = 0; i < numSegments; i++) {
    pageBuf.writeUInt8(segmentTable[i], 27 + i);
  }

  let offset = 27 + numSegments;
  for (const pkt of packets) {
    pkt.copy(pageBuf, offset);
    offset += pkt.length;
  }

  const crc = calculateOggCrc(pageBuf);
  pageBuf.writeUInt32LE(crc, 22);
  return pageBuf;
}

function generateWaveformFromOpus(packets) {
  if (!packets || packets.length === 0) return null;
  const samples = 64;
  const values = new Float32Array(samples);

  if (packets.length <= samples) {
    for (let i = 0; i < samples; i++) {
      const idx = Math.min(packets.length - 1, Math.floor((i / samples) * packets.length));
      values[i] = packets[idx].length;
    }
  } else {
    const blockSize = packets.length / samples;
    for (let i = 0; i < samples; i++) {
      const start = Math.floor(i * blockSize);
      const end = Math.min(packets.length, Math.floor((i + 1) * blockSize));
      let sum = 0;
      let count = 0;
      for (let j = start; j < end; j++) {
        sum += packets[j].length;
        count++;
      }
      values[i] = count > 0 ? (sum / count) : 0;
    }
  }

  let min = Infinity, max = -Infinity;
  for (let i = 0; i < samples; i++) {
    if (values[i] < min) min = values[i];
    if (values[i] > max) max = values[i];
  }

  const range = max - min;
  const waveform = new Uint8Array(samples);
  for (let i = 0; i < samples; i++) {
    if (range > 0) {
      const norm = (values[i] - min) / range;
      waveform[i] = Math.max(5, Math.min(95, Math.round(norm * 85 + 10)));
    } else {
      waveform[i] = 30;
    }
  }
  return waveform;
}

function remuxWebmToOggOpus(webmBuf) {
  const { opusHead: parsedHead, packets } = extractOpusPacketsFromWebm(webmBuf);
  if (!packets || packets.length === 0) {
    throw new Error('No Opus packets found in WebM recording');
  }

  let opusHead = parsedHead;
  if (!opusHead || opusHead.length < 19) {
    opusHead = Buffer.alloc(19);
    opusHead.write('OpusHead', 0, 8, 'ascii');
    opusHead.writeUInt8(1, 8); // version
    opusHead.writeUInt8(1, 9); // mono channel
    opusHead.writeUInt16LE(0, 10); // pre-skip
    opusHead.writeUInt32LE(48000, 12); // 48kHz
    opusHead.writeUInt16LE(0, 16); // gain
    opusHead.writeUInt8(0, 18); // mapping family
  }

  const vendor = 'RMS Audio';
  const vendorLen = Buffer.byteLength(vendor);
  const opusTags = Buffer.alloc(8 + 4 + vendorLen + 4);
  opusTags.write('OpusTags', 0, 8, 'ascii');
  opusTags.writeUInt32LE(vendorLen, 8);
  opusTags.write(vendor, 12, vendorLen, 'utf8');
  opusTags.writeUInt32LE(0, 12 + vendorLen);

  const serial = 0x524d5301;
  const pages = [];
  let pageSeq = 0;

  // Page 0: BOS with OpusHead
  pages.push(buildOggPage(0x02, 0, serial, pageSeq++, [opusHead]));

  // Page 1: OpusTags
  pages.push(buildOggPage(0x00, 0, serial, pageSeq++, [opusTags]));

  // Data pages
  let currentPackets = [];
  let currentSegmentCount = 0;
  let runningGranule = 0;

  for (let i = 0; i < packets.length; i++) {
    const pkt = packets[i];
    const isLast = (i === packets.length - 1);
    const pktSamples = getOpusPacketSamples(pkt);
    runningGranule += pktSamples;

    currentPackets.push(pkt);
    currentSegmentCount += Math.ceil(pkt.length / 255) + 1;

    if (currentSegmentCount >= 200 || isLast || currentPackets.length >= 40) {
      const headerType = isLast ? 0x04 : 0x00;
      pages.push(buildOggPage(headerType, runningGranule, serial, pageSeq++, currentPackets));
      currentPackets = [];
      currentSegmentCount = 0;
    }
  }

  const oggBuffer = Buffer.concat(pages);
  const waveform = generateWaveformFromOpus(packets);
  return { oggBuffer, waveform };
}

app.post("/sessions/:id/send", async (req, res) => {
  const entry = sessions.get(req.params.id);
  if (!entry || entry.status !== "open") {
    // Self-heal: a restart can leave the link down with nobody clicking
    // "Connect". Try to bring it back so the caller still gets delivered.
    const reason = entry ? `status=${entry.status}` : "no such session";
    console.error(`[BRIDGE] send refused for ${req.params.id}: ${reason}`);
    reportToServer("error", `send refused: session ${req.params.id} not connected (${reason})`);
    // Deliberately NOT clearDisabled here: if a human disconnected the number
    // we must not silently reconnect it behind their back.
    if (isManuallyDisabled(req.params.id)) {
      return res.status(409).json({
        error: "session disconnected by user",
        sessionStatus: "disconnected_by_user",
        detail: "This WhatsApp number was disconnected in settings. Reconnect it before sending.",
      });
    }
    startSession(req.params.id).catch((err) =>
      reportToServer("error", `recovery start failed for ${req.params.id}`, err));
    return res.status(409).json({
      error: "session not connected",
      sessionStatus: entry ? entry.status : "not_started",
      detail: "WhatsApp link is down; reconnecting. Retry in a few seconds.",
    });
  }
  const { to, text, source, media, dedupeAiTurn, orderId: explicitOrderId } = req.body;
  if (!to || (!text && !media)) {
    return res.status(400).json({ error: "to and either text or media are required" });
  }

  // Group chats are out of scope in both directions. Incoming group messages are
  // dropped at the source, but a conversation recorded before this filter
  // existed could still carry a group key, and the assistant must not be able to
  // answer into a room full of people — or, worse, back out onto a private
  // number because the group's participants were once filed under their own.
  if (isGroupChat({ key: { remoteJid: String(to) } })) {
    console.error(`[BRIDGE] refusing to send to a group chat (${to})`);
    reportToServer("error", "refused to send an AI reply to a group chat", null);
    return res.status(422).json({ error: "group chats are not supported" });
  }

  // Never let model protocol noise reach a guest.
  const cleaned = text ? stripToolMarkup(text) : { text: "", empty: false, removed: false };
  if (text && cleaned.removed) {
    console.warn(`[BRIDGE] stripped model tool markup from a reply to ${to}`);
    reportToServer("warn", "stripped raw model tool markup from an outgoing reply", null);
  }
  if (text && cleaned.empty && !media) {
    // The reply was pure protocol noise — say nothing rather than send junk.
    console.error(`[BRIDGE] refusing to send an empty/tool-only reply to ${to}`);
    reportToServer("error", "refused to send a reply that was entirely model tool markup", null);
    return res.status(422).json({ error: "reply contained only model tool markup; nothing sent" });
  }

  // The ceiling on unanswered messages, checked after the group and markup
  // gates but before anything reaches WhatsApp.
  const guard = await checkNudgeGuard(to, source);
  if (!guard.allowed) {
    console.error(`[BRIDGE] nudge guard blocked a send to ${to}: ${guard.reason}`);
    reportToServer(
      "warn",
      `nudge guard blocked an assistant message to ${to}: ${guard.reason}`,
      null
    );
    return res.status(429).json({
      error: guard.reason,
      nudgeGuard: {
        unanswered: guard.unanswered ?? null,
        limit: guard.limit ?? null,
      },
    });
  }

  // If the agent repeats the full order confirmation for an order already confirmed to this recipient,
  // do not spam the customer with the full receipt and payment details over and over.
  // Transform it into a warm, conversational acknowledgment until staff take over.
  //
  // Two guards:
  //  1. Same phone + same order ID within 30 min  → definitely a duplicate replay
  //  2. Same phone + ANY order confirmation within 45 min → agent re-placed an order
  //     because the customer said "that will be all" and it looped. Intercept and
  //     acknowledge warmly instead of letting a second order reach the kitchen.
  const cleanPhone = String(to || "").split("@")[0].split(":")[0].replace(/^\+/, "").trim();

  // Deduplicate same-turn AI confirmation when the RMS server (`source: "agent"`)
  // has already delivered the authoritative order confirmation receipt moments ago.
  if (!source || source === "ai") {
    const turnConf = serverConfirmedTurn.get(cleanPhone);
    if (turnConf && (Date.now() - turnConf.at) < 30000) {
      console.log(
        `[BRIDGE] Suppressed redundant same-turn AI reply after server order confirmation (${turnConf.orderId}) to ${cleanPhone}`
      );
      serverConfirmedTurn.delete(cleanPhone);
      return res.json({ ok: true, messageId: turnConf.messageId, deduplicated: true });
    }
  }

  const orderConfMatch = cleaned.text.match(/Order number:\s*([A-Z0-9]+)/i);
  let markServerConfirmedOrderId = dedupeAiTurn ? String(explicitOrderId || "staged") : null;
  if (markServerConfirmedOrderId && cleanPhone) {
    // Arm same-turn suppression immediately (before awaiting Baileys socket send)
    // so an AI post-tool reply racing right behind a server confirmation is guaranteed
    // to be deduplicated into one concise message.
    serverConfirmedTurn.set(cleanPhone, {
      orderId: markServerConfirmedOrderId,
      at: Date.now(),
      messageId: null,
    });
  }
  if (orderConfMatch && cleaned.text.includes("Your order has been placed!")) {
    const orderId = orderConfMatch[1].toUpperCase();

    const keyExact = `${cleanPhone}_${orderId}`;          // same order, same phone
    const keyPhone = `${cleanPhone}_any`;                 // any order, same phone
    const now = Date.now();
    const EXACT_WINDOW_MS = 30 * 60 * 1000;   // 30 minutes
    const PHONE_WINDOW_MS = 45 * 60 * 1000;   // 45 minutes

    const prevExact = recentOrderConfirmations.get(keyExact);
    const prevPhone = recentOrderConfirmations.get(keyPhone);

    // If the AI already sent this exact order confirmation moments ago and the server's
    // background delivery (`source: "agent"`) arrives right behind it, silently skip.
    if (source === "agent" && prevExact && (now - prevExact) < 30000) {
      console.log(`[BRIDGE] Suppressed duplicate server confirmation for ${orderId} to ${cleanPhone}`);
      return res.json({ ok: true, deduplicated: true });
    }

    const isDuplicate = (prevExact && (now - prevExact) < EXACT_WINDOW_MS) ||
      (prevPhone && (now - prevPhone) < PHONE_WINDOW_MS);

    if (isDuplicate) {
      const reason = prevExact ? `duplicate of order ${orderId}` : `repeat order for ${cleanPhone} within 45 min`;
      console.log(`[BRIDGE] Intercepted repeat order confirmation to ${cleanPhone} (${reason}); sending acknowledgment`);
      reportToServer("warn", `Intercepted repeat order confirmation to ${cleanPhone}: ${reason}`, null);
      const acks = [
        "You're all set! Our on-site staff is taking care of it and will be with you shortly. Let us know if you need anything else!",
        "Got it, you're sorted! Staff are on it - just sit tight and they'll be right over. Feel free to message if anything comes up!",
        "All good! Your order is with the team and someone will be over to you soon. Enjoy!",
      ];
      cleaned.text = acks[Math.floor(Math.random() * acks.length)];
    } else {
      // First confirmation for this order and phone - record both keys.
      recentOrderConfirmations.set(keyExact, now);
      recentOrderConfirmations.set(keyPhone, now);
      if (source === "agent") {
        markServerConfirmedOrderId = orderId;
      }
    }
  }

  fs.appendFileSync('ai_replies.log', "AI REPLIED: " + (cleaned.text || "[Media]") + "\n");
  try {
    let sendContent;
    if (media && media.base64) {
      const buffer = Buffer.from(media.base64, 'base64');
      let mime = String(media.mimetype || '').toLowerCase();
      const filename = String(media.filename || '').toLowerCase();
      if (!mime || mime === 'application/octet-stream') {
        if (filename.endsWith('.jpg') || filename.endsWith('.jpeg')) mime = 'image/jpeg';
        else if (filename.endsWith('.png')) mime = 'image/png';
        else if (filename.endsWith('.webp')) mime = 'image/webp';
        else if (filename.endsWith('.pdf')) mime = 'application/pdf';
        else if (filename.endsWith('.ogg') || filename.endsWith('.opus')) mime = 'audio/ogg; codecs=opus';
      }

      if (mime.startsWith('image/')) {
        sendContent = {
          image: buffer,
          caption: cleaned.text || undefined,
          mimetype: mime || 'image/jpeg',
        };
      } else if (mime.startsWith('audio/')) {
        let audioBuf = buffer;
        let pttWaveform = null;
        let isOgg = audioBuf.length >= 4 && audioBuf.slice(0, 4).toString('ascii') === 'OggS';

        // If the audio is in a WebM container (browser MediaRecorder default),
        // remux it to true RFC 7845 Ogg Opus so WhatsApp mobile (iOS & Android)
        // and desktop clients receive and play it natively as a Voice Note (PTT).
        const isWebm = (audioBuf.length >= 4 && audioBuf[0] === 0x1A && audioBuf[1] === 0x45 && audioBuf[2] === 0xDF && audioBuf[3] === 0xA3) ||
                       mime.includes('webm');

        if (!isOgg && isWebm) {
          try {
            const remuxed = remuxWebmToOggOpus(audioBuf);
            if (remuxed && remuxed.oggBuffer) {
              audioBuf = remuxed.oggBuffer;
              pttWaveform = remuxed.waveform;
              isOgg = true;
              console.log(`[BRIDGE] Remuxed WebM voice note to authentic Ogg Opus (${audioBuf.length} bytes) for ${to}`);
            }
          } catch (remuxErr) {
            console.error('[BRIDGE] Remuxing WebM to Ogg Opus encountered an issue, sending directly:', remuxErr);
          }
        }

        const audioMime = isOgg ? 'audio/ogg; codecs=opus' : (mime || 'audio/mp4');
        sendContent = {
          audio: audioBuf,
          mimetype: audioMime,
          ptt: isOgg,
          seconds: Math.max(1, Math.round(Number(media.duration || 2))),
        };
        if (pttWaveform && isOgg) {
          sendContent.waveform = pttWaveform;
        }
      } else {
        sendContent = {
          document: buffer,
          mimetype: mime || 'application/pdf',
          fileName: media.filename || 'document.pdf',
          caption: cleaned.text || undefined,
        };
      }
    } else {
      sendContent = { text: cleaned.text };
    }

    const destJid = jidNormalizedUser(String(to || ""));
    const sendPromise = entry.sock.sendMessage(destJid, sendContent);
    const timeoutMs = (media && media.base64) ? 45000 : 10000;
    const timeoutPromise = new Promise((_, reject) =>
      setTimeout(() => reject(new Error(`WhatsApp send timed out after ${timeoutMs}ms`)), timeoutMs)
    );
    const sent = await Promise.race([sendPromise, timeoutPromise]);
    if (markServerConfirmedOrderId && cleanPhone) {
      serverConfirmedTurn.set(cleanPhone, {
        orderId: markServerConfirmedOrderId,
        at: Date.now(),
        messageId: sent?.key?.id ?? null,
      });
    }
    // Only report outgoing if not staff (staff sends are recorded directly in Go backend).
    if (source !== 'staff') {
      reportOutgoing(req.params.id, to, cleaned.text, sent?.key?.id ?? null, source).catch(err => {
        logger.error('Non-blocking reportOutgoing error: ' + err);
      });
    }
    res.json({ ok: true, messageId: sent?.key?.id ?? null });
  } catch (err) {
    logger.error(err);
    reportToServer("error", `WhatsApp send failed to ${to}`, err);
    res.status(500).json({ error: String(err) });
  }
});

// Post a WhatsApp Status (24h story) as the restaurant.
app.post("/sessions/:id/status/post", async (req, res) => {
  const sessionId = req.params.id;
  const entry = sessions.get(sessionId);
  if (!entry || entry.status !== "open") {
    return res.status(409).json({ error: "session not connected" });
  }

  const { text, caption, backgroundColor, font, image, video, recipients } = req.body;
  const body = (caption ?? text ?? "").trim();
  if (!body && !image && !video) {
    return res.status(400).json({ error: "text, image or video is required" });
  }

  const last = lastStatusPost.get(sessionId);
  if (last) {
    if (Date.now() - last.at < STATUS_MIN_INTERVAL_MS) {
      return res.status(429).json({
        error: "status posted too recently",
        retryAfterMs: STATUS_MIN_INTERVAL_MS - (Date.now() - last.at),
      });
    }
    if (body && body === last.text) {
      return res.status(409).json({ error: "identical to previous status" });
    }
  }

  // WhatsApp needs an explicit list of who can see the status.
  const own = entry.phoneNumber ? `${entry.phoneNumber}@s.whatsapp.net` : null;
  const statusJidList = Array.isArray(recipients) && recipients.length
    ? recipients
    : [
      ...[...entry.contacts.keys()].filter((j) => j.endsWith("@s.whatsapp.net")),
      ...(own ? [own] : []),
    ];
  if (statusJidList.length <= 1) {
    return res.status(409).json({ error: "no contacts synced yet; status would only be visible to self" });
  }

  try {
    let content;
    const opts = { statusJidList };

    if (image || video) {
      const media = image ?? video;
      const buf = Buffer.from(media.base64, "base64");
      if (buf.length === 0 || buf.length > MAX_STATUS_MEDIA_BYTES) {
        return res.status(400).json({ error: "media empty or too large" });
      }
      content = image
        ? { image: buf, caption: body || undefined }
        : { video: buf, caption: body || undefined };
    } else {
      content = { text: body };
      opts.backgroundColor = backgroundColor ?? "#1B5E20";
      opts.font = font ?? 1;
    }

    const sent = await entry.sock.sendMessage("status@broadcast", content, opts);
    lastStatusPost.set(sessionId, { at: Date.now(), text: body });
    res.json({ ok: true, messageId: sent?.key?.id ?? null, visibleTo: statusJidList.length });
  } catch (err) {
    logger.error(err);
    res.status(500).json({ error: String(err) });
  }
});

app.post("/sessions/:id/read", async (req, res) => {
  const entry = sessions.get(req.params.id);
  if (!entry || entry.status !== "open") {
    // console.log(
    //   `[read] skipped — session ${req.params.id} not open (status: ${entry?.status ?? "unknown"})`
    // );
    return res.status(409).json({ error: "session not connected" });
  }
  const { remoteJid, messageId, participant } = req.body;
  if (!remoteJid || !messageId) {
    return res.status(400).json({ error: "remoteJid and messageId are required" });
  }
  try {
    // Sends the blue-tick read receipt for this message. "Delivered" (grey
    // double-tick) needs no code — WhatsApp sets that the moment the
    // message reaches this session. Only "read" is something you have to
    // ask for explicitly. `fromMe: false` is explicit here because every
    // message this route is ever called for is one we received, not sent
    // — Baileys' WAMessageKey type expects it set, and leaving it
    // undefined risks the receipt silently not registering.
    await new Promise((r) => setTimeout(r, 1200));
    await entry.sock.readMessages([
      { remoteJid, id: messageId, participant: participant ?? undefined, fromMe: false },
    ]);
    console.log(`[read] marked ${messageId} as read for ${remoteJid}`);
    res.json({ ok: true });
  } catch (err) {
    logger.error(err);
    reportToServer("error", `read receipt failed for ${messageId}`, err);
    res.status(500).json({ error: String(err) });
  }
});

/**
 * Manually disconnect a session — used when the restaurant changes WhatsApp
 * business number, or simply wants to stop receiving customer messages.
 *
 * This does three things that matter:
 *  1. tells WhatsApp to unlink the device, so the old number is properly
 *     released rather than left half-linked;
 *  2. deletes the saved credentials, so the next start shows a QR code for a
 *     NEW number instead of silently reconnecting the old one;
 *  3. drops a marker file so autoStartSessions() leaves it alone. Without this
 *     the app would reconnect the old number again on the very next launch.
 */
app.post("/sessions/:id/logout", async (req, res) => {
  const sessionId = req.params.id;
  const entry = sessions.get(sessionId);
  const previousPhone = entry ? entry.phoneNumber : null;

  try {
    if (entry) await entry.sock.logout();
  } catch (err) {
    console.error(`[BRIDGE] logout socket error for ${sessionId}:`, err && err.message);
    reportToServer("warn", `logout socket error for ${sessionId}`, err);
  }

  sessions.delete(sessionId);
  try {
    fs.rmSync(`./auth_info_${sessionId}`, { recursive: true, force: true });
  } catch (err) {
    console.error(`[BRIDGE] could not remove auth state for ${sessionId}:`, err && err.message);
  }
  setManuallyDisabled(sessionId, true);

  console.log(`[BRIDGE] session ${sessionId} manually disconnected (was ${previousPhone || "unknown"})`);
  reportToServer("warn",
    `session ${sessionId} manually disconnected (was ${previousPhone || "unknown"}); ` +
    "auto-start will skip it until it is connected again");

  res.json({
    ok: true,
    disconnected: true,
    previousPhone,
    manuallyDisabled: true,
  });
});

// `agents` and `pid` let a freshly spawned bridge decide whether the process
// already holding this port is a healthy peer or an orphan left behind by a
// previous agent. Without them the POS looked healthy while every customer
// message went nowhere.
app.get("/health", (_req, res) => {
  res.json({
    ok: true,
    sessions: sessions.size,
    agents: agentClients.size,
    backlog: backlog.length,
    pid: process.pid,
  });
});

const DEFAULT_SESSION_ID = process.env.BRIDGE_SESSION_ID || "default_restaurant_line";

/**
 * Bring the WhatsApp link back up on our own.
 *
 * Previously the session was only ever started by a human clicking "Connect
 * WhatsApp" in the AI Assistant screen. That made the whole system depend on
 * a UI interaction: after any app/bridge restart the session sat at
 * `not_started`, so no customer messages arrived at all and every staff send
 * bounced with 409 "session not connected" — while the rest of the app looked
 * perfectly healthy.
 *
 * The credentials live in ./auth_info_<id>, so reconnecting is silent; the QR
 * flow in the UI is still there for when they genuinely need re-linking.
 * startSession() is a no-op when the session is already open, so this is safe
 * even if the agent or the UI also asks for it.
 */
async function autoStartSessions() {
  const ids = new Set([DEFAULT_SESSION_ID]);
  try {
    for (const entry of fs.readdirSync(".", { withFileTypes: true })) {
      if (!entry.isDirectory() || !entry.name.startsWith("auth_info_")) continue;
      const id = entry.name.slice("auth_info_".length);
      // Only real session ids. Without this, sibling folders such as
      // "auth_info_<id>.bak" (left by backup tooling) would each spin up their
      // own Baileys socket and register a phantom session.
      if (/^[A-Za-z0-9_-]+$/.test(id)) {
        ids.add(id);
      } else {
        console.log(`[BRIDGE] skipping non-session auth folder: ${entry.name}`);
      }
    }
  } catch (err) {
    console.error("[BRIDGE] could not enumerate saved sessions:", err && err.message);
  }

  for (const id of ids) {
    if (isManuallyDisabled(id)) {
      console.log(`[BRIDGE] skipping auto-start for ${id}: disconnected by user`);
      reportToServer("info", `skipped auto-start for ${id}: disconnected by user`);
      continue;
    }
    try {
      const result = await startSession(id);
      console.log(`[BRIDGE] auto-started session ${id}: ${JSON.stringify(result)}`);
      reportToServer("info", `auto-started WhatsApp session ${id} (${result && result.status})`);
    } catch (err) {
      console.error(`[BRIDGE] auto-start failed for ${id}:`, err && err.message);
      reportToServer("error", `auto-start failed for session ${id}`, err);
    }
  }
}

/**
 * Bind the control port, retrying briefly if it is still held by the previous
 * bridge.
 *
 * A supervisor restart (the POS watchdog bounces the agent, and the agent
 * respawns this bridge) can land while the old process is still shutting down.
 * The old code treated EADDRINUSE as fatal and exited, which left the WhatsApp
 * link down until something restarted the bridge again — the AI simply stopped
 * replying with no error anywhere the staff could see. Retry instead, and only
 * give up when the port is genuinely owned by a healthy bridge.
 */
const LISTEN_MAX_ATTEMPTS = 12;
const LISTEN_RETRY_MS = 1500;

let listenAttempts = 0;
let retryScheduled = false;

/**
 * Ask whoever holds our control port who it is.
 * @returns {Promise<{agents:number, backlog:number, pid:number}|null>}
 */
async function probePortOwner(port) {
  try {
    const res = await fetch(`http://127.0.0.1:${port}/health`, {
      signal: AbortSignal.timeout(3000),
    });
    if (!res.ok) return null;
    return await res.json();
  } catch (_) {
    return null; // held by something that is not a bridge
  }
}

/**
 * Reclaim the control port from an orphaned bridge.
 *
 * The agent spawns this bridge, but it does not always reap it: replacing or
 * crashing the agent leaves its `node index.js` child running, still holding
 * 8788 and still logged into WhatsApp. The new agent then starts a bridge that
 * can never bind, so every customer message is received by the orphan and
 * buffered against an agent that will never connect — the bot goes silent while
 * /health still answers 200 and the POS looks fine.
 *
 * An orphan is identifiable: it reports zero connected agents. If the port
 * holder has no agent, it owns the WhatsApp link but can do nothing with it, so
 * take the port over. Credentials live on disk, so the incoming bridge reconnects
 * silently.
 */
async function reclaimOrphanedPort(port) {
  const owner = await probePortOwner(port);
  if (!owner || typeof owner.pid !== "number") return false;

  if (owner.agents > 0) {
    console.log(
      `[BRIDGE] port ${port} is held by a bridge with ${owner.agents} agent(s) connected - leaving it alone`
    );
    return false;
  }

  console.warn(
    `[BRIDGE] port ${port} is held by an ORPHANED bridge (pid ${owner.pid}, ` +
    `${owner.agents} agents, ${owner.backlog} unanswered messages) - taking the port over`
  );
  reportToServer(
    "warn",
    `reclaiming bridge port ${port} from orphaned bridge pid ${owner.pid}`,
    null
  );

  try {
    // SIGKILL on Windows maps to TerminateProcess, which is what we want here:
    // the orphan has no children to clean up and must release the socket now.
    process.kill(owner.pid, "SIGKILL");
  } catch (err) {
    console.error(`[BRIDGE] could not kill orphaned bridge ${owner.pid}:`, err && err.message);
    return false;
  }

  // Give the OS a moment to release the listening socket.
  await new Promise((r) => setTimeout(r, 1500));
  return true;
}

// `ws` is constructed with our http server and forwards the server's 'error'
// events onto the WebSocketServer as well. An EventEmitter 'error' with no
// listener THROWS, which is exactly how a busy port produced the unhandled
// 'error' event and a dead bridge. Attach one handler to each emitter, once.
function handleListenError(err) {
  if (retryScheduled) return; // both emitters fire for the same failure

  if (!err || err.code !== "EADDRINUSE") {
    console.error("[BRIDGE] fatal listen error:", err && err.message);
    reportToServer("error", "bridge failed to bind its control port", err);
    process.exit(1);
    return;
  }

  listenAttempts += 1;
  retryScheduled = true;

  const retry = () => {
    retryScheduled = false;
    httpServer.listen(PORT, "127.0.0.1", onListening);
  };

  // First chance on every attempt: take the port back if the holder is dead
  // weight. This is the path that makes "restart the agent" always work.
  reclaimOrphanedPort(PORT)
    .then((tookOver) => {
      if (tookOver) {
        listenAttempts = 0; // fresh start, the port is ours now
        retry();
        return;
      }

      if (listenAttempts >= LISTEN_MAX_ATTEMPTS) {
        // A live agent owns this port, so the WhatsApp link is already being
        // served. Exiting quietly is correct — and this process never had the
        // link to begin with.
        console.error(
          `[BRIDGE] port ${PORT} still held by a live agent after ${LISTEN_MAX_ATTEMPTS} ` +
          `attempts - another bridge already owns the WhatsApp link`
        );
        reportToServer(
          "warn",
          `bridge port ${PORT} is held by a live agent; this bridge exited`,
          null
        );
        process.exit(0);
        return;
      }

      console.warn(
        `[BRIDGE] port ${PORT} busy (attempt ${listenAttempts}/${LISTEN_MAX_ATTEMPTS}) - ` +
        `retrying in ${LISTEN_RETRY_MS}ms`
      );
      setTimeout(retry, LISTEN_RETRY_MS);
    })
    .catch((e) => {
      console.warn(`[BRIDGE] orphan probe failed (${e && e.message}) - retrying`);
      setTimeout(retry, LISTEN_RETRY_MS);
    });
}

function onListening() {
  console.log(`[BRIDGE] listening on 127.0.0.1:${PORT}`);
  // Give the socket a moment to settle before dialling WhatsApp.
  setTimeout(autoStartSessions, 1500);
}

app.use((err, req, res, next) => {
  if (err) {
    logger.error({ err }, "Express unhandled middleware error");
    return res.status(err.status || 500).json({ error: err.message || "Bridge error" });
  }
  next();
});

httpServer.on("error", handleListenError);
wss.on("error", handleListenError);
httpServer.listen(PORT, "127.0.0.1", onListening);