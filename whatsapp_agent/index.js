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
} from "@whiskeysockets/baileys";

const PORT = process.env.BRIDGE_PORT ? Number(process.env.BRIDGE_PORT) : 8788;
const logger = pino({ level: "warn" });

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
    }).catch(() => {});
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

const app = express();
app.use(express.json());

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

function hasReadyClient() {
  for (const client of wss.clients) {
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

const httpServer = createServer(app);
const wss = new WebSocketServer({ server: httpServer, path: "/ws" });

wss.on('connection', (ws) => {
  console.log('[BRIDGE] WebSocket client connected');
  flushBacklog(ws);
  ws.on('close', () => console.log('[BRIDGE] WebSocket client disconnected'));
  ws.on('error', (err) => console.error('[BRIDGE] WebSocket error:', err));
});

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
  console.log(`[BRIDGE] Broadcasting event type=${event.type} to ${wss.clients.size} clients (ready: ${ready}). Payload snippet: ${payload.substring(0, 100)}...`);

  if (!ready && event.type === "message") {
    // No agent listening — hold the message so it can be answered once the
    // agent reconnects, rather than dropping it.
    backlog.push({ payload, at: Date.now() });
    while (backlog.length > BACKLOG_MAX) backlog.shift();
    console.log(`[BRIDGE] No agent connected; buffered message (backlog depth: ${backlog.length})`);
    return;
  }

  for (const client of wss.clients) {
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
        try { fs.rmSync(`./auth_info_${sessionId}`, { recursive: true, force: true }); } catch (e) {}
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

      // ---- Voice notes (and audio files) ----
      // Baileys hands us an encrypted media reference; downloadMediaMessage
      // fetches and decrypts it. The bytes go to Rust as base64 in the same
      // `message` event, with empty `text` — Rust transcribes it and then
      // treats the transcript like a typed message.
      const audioMsg = msg.message?.audioMessage;
      if (audioMsg) {
        try {
          const declaredSize = Number(audioMsg.fileLength ?? 0);
          if (declaredSize > MAX_AUDIO_BYTES) {
            logger.warn(
              `voice note ${msg.key.id} skipped: ${declaredSize} bytes exceeds limit`
            );
            continue;
          }

          const buffer = await downloadMediaMessage(
            msg,
            "buffer",
            {},
            { logger, reuploadRequest: sock.updateMediaMessage }
          );

          if (!buffer || buffer.length === 0 || buffer.length > MAX_AUDIO_BYTES) {
            continue;
          }

          broadcast({
            type: "message",
            sessionId,
            from: msg.key.remoteJid,
            text: "",
            messageId: msg.key.id,
            timestamp: Number(msg.messageTimestamp),
            audio: {
              mimetype: audioMsg.mimetype || "audio/ogg; codecs=opus",
              base64: buffer.toString("base64"),
            },
          });
        } catch (err) {
          logger.error({ err }, "voice note download failed");
        }
        continue;
      }

      // ---- Plain text & Captions (including ephemeral / viewOnce messages) ----
      const m = msg.message?.ephemeralMessage?.message ||
                msg.message?.viewOnceMessage?.message ||
                msg.message?.viewOnceMessageV2?.message ||
                msg.message;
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
      if (!text) continue;

      // Ask RMS if we should forward this to AI, or if a human took over.
      const senderJid = msg.key.participant || msg.key.remoteJid;
      
      try {
        const payload = {
          sessionId,
          from: senderJid,
          name: msg.pushName || "",
          text,
          messageId: msg.key.id,
          timestamp: Number(msg.messageTimestamp),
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
            continue;
          }
        }
      } catch (err) {
        logger.error("Failed to sync message with RMS: " + err);
        reportToServer("error", `failed to sync inbound message from ${senderJid} with RMS`, err);
      }

      broadcast({
        type: "message",
        sessionId,
        from: senderJid,
        text,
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
  const { to, text, source } = req.body;
  if (!to || !text) {
    return res.status(400).json({ error: "to and text are required" });
  }
  fs.appendFileSync('ai_replies.log', "AI REPLIED: " + text + "\n");
  try {
    const sent = await entry.sock.sendMessage(to, { text });
    // Record the outgoing message in RMS (skipped for staff echoes).
    reportOutgoing(req.params.id, to, text, sent?.key?.id ?? null, source);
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
    //  await new Promise((r) => setTimeout(r, 1500));
    // await entry.sock.readMessages([
    //   { remoteJid, id: messageId, participant: participant ?? undefined, fromMe: false },
    // ]);
    // console.log(`[read] marked ${messageId} as read for ${remoteJid}`);
    res.json({ ok: true });
  } catch (err) {
    logger.error(err);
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

app.get("/health", (_req, res) => {
  res.json({ ok: true, sessions: sessions.size });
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

httpServer.listen(PORT, "127.0.0.1", () => {
  console.log(`[BRIDGE] listening on 127.0.0.1:${PORT}`);
  // Give the socket a moment to settle before dialling WhatsApp.
  setTimeout(autoStartSessions, 1500);
});

httpServer.on("error", (err) => {
  if (err.code === "EADDRINUSE") {
    // console.error(
    //   `Port ${PORT} is already in use — a previous bridge process is ` +
    //   `probably still running. Kill it first: ` +
    //   `\`lsof -ti:${PORT} | xargs kill\` (or fuser -k ${PORT}/tcp), then restart.`
    // );
    process.exit(1);
  }
  throw err;
});