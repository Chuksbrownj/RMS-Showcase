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
  getHistoryMsg,
  downloadAndProcessHistorySyncNotification,
} from "@whiskeysockets/baileys";

let sharpModulePromise = null;
async function getSharp() {
  if (!sharpModulePromise) {
    sharpModulePromise = import("sharp")
      .then((m) => m.default || m)
      .catch(() => null);
  }
  return sharpModulePromise;
}

/** Convert WebP or unsupported raster image formats to JPEG for WhatsApp imageMessage compatibility. */
async function ensureWhatsAppImageBuffer(buffer, rawMime) {
  let mime = String(rawMime || "image/jpeg").toLowerCase().trim();
  const isWebp =
    mime.includes("webp") ||
    (Buffer.isBuffer(buffer) &&
      buffer.length >= 12 &&
      buffer.slice(0, 4).toString("ascii") === "RIFF" &&
      buffer.slice(8, 12).toString("ascii") === "WEBP");
  const isSupportedDirect = !isWebp && (mime === "image/jpeg" || mime === "image/jpg" || mime === "image/png");
  if (isSupportedDirect) {
    return { buffer, mimetype: mime === "image/jpg" ? "image/jpeg" : mime };
  }
  const sharpFn = await getSharp();
  if (sharpFn && Buffer.isBuffer(buffer) && buffer.length > 0) {
    try {
      const converted = await sharpFn(buffer).jpeg({ quality: 88, mozjpeg: false }).toBuffer();
      if (converted && converted.length > 0) {
        return { buffer: converted, mimetype: "image/jpeg" };
      }
    } catch (err) {
      logger.warn({ err, mime }, "sharp image normalization failed; sending original buffer");
    }
  }
  return { buffer, mimetype: mime || "image/jpeg" };
}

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

// ── Durable outbox ────────────────────────────────────────────────────────────
// Every inbound/outbound WhatsApp message must reach the RMS backend even when
// the RMS server is restarting or briefly unreachable. Failed posts are kept on
// disk and replayed (in order) every few seconds until the backend accepts them,
// so a customer message can never be silently missing from the AI Assistant UI.
const OUTBOX_FILE = "./pending_backend_posts.json";
const OUTBOX_MAX = 2000;
const OUTBOX_MAX_AGE_MS = 12 * 60 * 60 * 1000;
let outbox = [];
try {
  const raw = JSON.parse(fs.readFileSync(OUTBOX_FILE, "utf8"));
  if (Array.isArray(raw)) outbox = raw;
} catch { /* no pending file */ }

function persistOutbox() {
  try { fs.writeFileSync(OUTBOX_FILE, JSON.stringify(outbox)); } catch { /* best effort */ }
}

function enqueueBackendPost(apiPath, body) {
  if (typeof body !== "string" || body.length > 6 * 1024 * 1024) return;
  outbox.push({ path: apiPath, body, at: Date.now() });
  while (outbox.length > OUTBOX_MAX) outbox.shift();
  persistOutbox();
  console.log(`[BRIDGE] backend unreachable - queued ${apiPath} for replay (outbox depth: ${outbox.length})`);
}

let outboxFlushing = false;
async function flushOutbox() {
  if (outboxFlushing || outbox.length === 0) return;
  outboxFlushing = true;
  try {
    while (outbox.length > 0) {
      const item = outbox[0];
      if (Date.now() - item.at > OUTBOX_MAX_AGE_MS) {
        outbox.shift();
        persistOutbox();
        continue;
      }
      let body = item.body;
      if (String(item.path).endsWith("/incoming")) {
        try {
          const p = JSON.parse(body);
          const ts = Number(p.timestamp) || 0;
          // Late replays only fill in the transcript; they must not trigger auto-replies.
          if (ts > 0 && Date.now() / 1000 - ts > 300 && !p.syncOnly) {
            p.syncOnly = true;
            body = JSON.stringify(p);
          }
        } catch { /* send as-is */ }
      }
      let ok = false;
      try {
        const resp = await fetch(`${getBackendUrl()}${item.path}`, {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body,
          ...(typeof AbortSignal !== "undefined" && typeof AbortSignal.timeout === "function" ? { signal: AbortSignal.timeout(5000) } : {}),
        });
        ok = resp.ok || (resp.status >= 400 && resp.status < 500);
      } catch { ok = false; }
      if (!ok) break;
      outbox.shift();
      persistOutbox();
      console.log(`[BRIDGE] replayed queued ${item.path} (remaining: ${outbox.length})`);
      if (String(item.path).endsWith("/incoming")) {
        scheduleUnansweredCatchup(DEFAULT_SESSION_ID, 800);
      }
    }
  } finally {
    outboxFlushing = false;
  }
}
setInterval(() => { void flushOutbox(); }, 3000);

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
function unwrapWaMessageContent(raw) {
  let inner = raw;
  for (let depth = 0; depth < 6 && inner && typeof inner === "object"; depth++) {
    const next =
      inner.ephemeralMessage?.message ||
      inner.viewOnceMessage?.message ||
      inner.viewOnceMessageV2?.message ||
      inner.viewOnceMessageV2Extension?.message ||
      inner.documentWithCaptionMessage?.message ||
      inner.editedMessage?.message ||
      inner.associatedChildMessage?.message ||
      inner.botInvokeMessage?.message ||
      inner.groupStatusMentionMessage?.message ||
      inner.protocolMessage?.editedMessage ||
      null;
    if (!next || next === inner) break;
    inner = next;
  }
  return inner;
}

function hasActualChatPayload(inner) {
  if (!inner || typeof inner !== "object") return false;
  const unwrapped = unwrapWaMessageContent(inner);
  return Boolean(
    unwrapped.conversation ||
    unwrapped.extendedTextMessage?.text ||
    unwrapped.imageMessage ||
    unwrapped.videoMessage ||
    unwrapped.audioMessage ||
    unwrapped.documentMessage ||
    unwrapped.locationMessage ||
    unwrapped.liveLocationMessage ||
    unwrapped.contactMessage ||
    unwrapped.contactsArrayMessage ||
    unwrapped.stickerMessage ||
    unwrapped.pollCreationMessage ||
    unwrapped.pollCreationMessageV3 ||
    unwrapped.buttonsMessage?.contentText ||
    unwrapped.templateMessage?.hydratedTemplate?.hydratedContentText ||
    unwrapped.listMessage?.description ||
    unwrapped.listMessage?.title ||
    unwrapped.interactiveMessage?.body?.text ||
    unwrapped.interactiveResponseMessage?.body?.text ||
    unwrapped.buttonsResponseMessage ||
    unwrapped.templateButtonReplyMessage ||
    unwrapped.listResponseMessage
  );
}

function isStatusUpdate(msg) {
  const remote = String(msg?.key?.remoteJid || "");
  const participant = String(msg?.key?.participant || "");

  if (remote.startsWith("status@")) return true;
  if (participant.startsWith("status@")) return true;

  // Pure protocol-level / encryption-key notices (with NO actual message text or media).
  // Edited messages (protocolMessage.editedMessage) and real messages bundled with
  // senderKeyDistributionMessage must NOT be treated as status updates.
  const inner = msg?.message;
  if ((inner?.protocolMessage || inner?.senderKeyDistributionMessage) && !hasActualChatPayload(inner)) {
    return true;
  }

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
function digitsFromJid(jid) {
  const s = String(jid || "").trim();
  if (!s) return "";
  const lower = s.toLowerCase();
  if (lower.endsWith("@lid")) return "";
  const user = s.split("@")[0].split(":")[0].replace(/^\+/, "");
  return /^\d{7,15}$/.test(user) ? user : "";
}

function recordLidPhonePair(entry, lidJid, pnOrDigits) {
  if (!entry) return;
  if (!entry.lidToPhone) entry.lidToPhone = new Map();
  const lid = String(lidJid || "").trim().toLowerCase();
  const raw = String(pnOrDigits || "").trim();
  if (!lid.endsWith("@lid") || !raw || raw.toLowerCase().endsWith("@lid")) return;
  const lidBare = lid.split("@")[0].split(":")[0].replace(/\D/g, "");
  const digits =
    digitsFromJid(raw) ||
    (!raw.includes("@") && /^\d{7,15}$/.test(raw.replace(/\D/g, "")) ? raw.replace(/\D/g, "") : "");
  if (!digits || digits === lidBare) return;
  entry.lidToPhone.set(lid, digits);
  if (lidBare) entry.lidToPhone.set(`${lidBare}@lid`, digits);
}

function resolveSenderPhone(msg, contactsMap = null, lidMap = null) {
  const key = msg?.key || {};
  const fromMe = Boolean(key.fromMe);

  // On outgoing fromMe messages, key.senderPn / participantPn belongs to our own
  // device, whereas key.remoteJidAlt / remoteJid always names the peer customer.
  const candidates = fromMe
    ? [key.remoteJidAlt, key.participantAlt, key.remoteJid, key.participant]
    : [key.senderPn, key.participantPn, key.remoteJidAlt, key.participantAlt, key.remoteJid, key.participant];
  for (const c of candidates) {
    const d = digitsFromJid(c);
    if (d) return d;
  }

  const lidCandidates = [key.remoteJid, key.remoteJidAlt, key.participant]
    .map(v => String(v || "").trim().toLowerCase())
    .filter(Boolean);

  if (lidMap && typeof lidMap.get === "function") {
    for (const lid of lidCandidates) {
      const mapped = lidMap.get(lid);
      if (mapped) return mapped;
    }
  }

  // Fallback for @lid chats when Baileys resolved the contact's phone in contacts cache.
  if (contactsMap && typeof contactsMap.get === "function") {
    for (const lid of lidCandidates) {
      const contact = contactsMap.get(lid);
      if (contact) {
        for (const c of [contact.phoneNumber, contact.pn, contact.jid, contact.id]) {
          const d = digitsFromJid(c);
          if (d) return d;
        }
      }
    }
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
  scheduleUnansweredCatchup(DEFAULT_SESSION_ID, 600);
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

const CATCHUP_DISPATCH_TTL_MS = 180 * 1000;
const catchupDispatchedMsgIds = new Map();
const unansweredCatchupTimers = new Map();
let unansweredCatchupInFlight = false;

function scheduleUnansweredCatchup(sessionId = DEFAULT_SESSION_ID, delayMs = 800) {
  const sid = sessionId || DEFAULT_SESSION_ID;
  const prev = unansweredCatchupTimers.get(sid);
  if (prev) clearTimeout(prev);
  const timer = setTimeout(() => {
    unansweredCatchupTimers.delete(sid);
    void triggerUnansweredCatchup(sid);
  }, Math.max(50, Number(delayMs) || 800));
  timer.unref?.();
  unansweredCatchupTimers.set(sid, timer);
}

async function triggerUnansweredCatchup(sessionId = DEFAULT_SESSION_ID) {
  const sid = sessionId || DEFAULT_SESSION_ID;
  if (unansweredCatchupInFlight) return 0;
  if (isManuallyDisabled(sid)) return 0;
  const entry = sessions.get(sid);
  if (!entry || entry.status !== "open") return 0;
  if (!hasReadyClient()) return 0;

  unansweredCatchupInFlight = true;
  try {
    const resp = await fetch(`${getBackendUrl()}/api/v1/ai/unanswered-catchup`, {
      method: "GET",
      ...(typeof AbortSignal !== "undefined" && typeof AbortSignal.timeout === "function"
        ? { signal: AbortSignal.timeout(5000) }
        : {}),
    });
    if (!resp.ok) return 0;
    const data = await resp.json();
    const items = Array.isArray(data?.items) ? data.items : [];
    const now = Date.now();
    for (const [k, ts] of catchupDispatchedMsgIds) {
      if (now - ts > CATCHUP_DISPATCH_TTL_MS) catchupDispatchedMsgIds.delete(k);
    }
    let dispatched = 0;
    for (const item of items) {
      const cleanPhone = String(item?.phone || "").split("@")[0].split(":")[0].replace(/^\+/, "").trim();
      const msgId = String(item?.message_id || "").trim();
      const rawFrom = String(item?.from || (cleanPhone ? `${cleanPhone}@s.whatsapp.net` : "")).trim();
      const fromDigits = String(rawFrom).split("@")[0].split(":")[0].replace(/^\+/, "").trim();
      const text = String(item?.text || "").trim();
      if (!cleanPhone || !msgId || !rawFrom || !text) continue;

      const dedupeKey = `${cleanPhone}_${msgId}`;
      const fromKey = fromDigits ? `${fromDigits}_${msgId}` : dedupeKey;
      const lastAt = catchupDispatchedMsgIds.get(dedupeKey) || catchupDispatchedMsgIds.get(fromKey);
      if (lastAt && (now - lastAt) < CATCHUP_DISPATCH_TTL_MS) {
        continue;
      }

      catchupDispatchedMsgIds.set(dedupeKey, now);
      if (fromKey !== dedupeKey) catchupDispatchedMsgIds.set(fromKey, now);

      if (item.menu_flyer_action === "send_preview") {
        const plan = {
          workspaces: Array.isArray(item.menu_flyer_workspaces) ? item.menu_flyer_workspaces : [],
          ts: Date.now(),
        };
        pendingMenuFlyerTurn.set(cleanPhone, plan);
        if (fromDigits && fromDigits !== cleanPhone) pendingMenuFlyerTurn.set(fromDigits, plan);
      }

      const aiCtx = typeof item.ai_context === "string" && item.ai_context.trim() ? item.ai_context.trim() : "";
      const agentText = aiCtx ? `${aiCtx}\n\nCustomer message: ${text}` : text;
      broadcast({
        type: "message",
        sessionId: sid,
        from: rawFrom,
        text: agentText,
        messageId: msgId,
        timestamp: Number(item.timestamp) > 0 ? Number(item.timestamp) : Math.floor(Date.now() / 1000),
      });
      dispatched++;
    }
    if (dispatched > 0) {
      console.log(`[BRIDGE] catch-up dispatched ${dispatched} unanswered conversation(s) to AI (${sid})`);
    }
    return dispatched;
  } catch (err) {
    logger.debug({ err }, "unanswered catch-up fetch failed");
    return 0;
  } finally {
    unansweredCatchupInFlight = false;
  }
}

function broadcast(event) {
  if (event && event.type === "message") {
    const cPhone = String(event.from || "").split("@")[0].split(":")[0].replace(/^\+/, "").trim();
    if (cPhone && event.messageId) {
      const now = Date.now();
      catchupDispatchedMsgIds.set(`${cPhone}_${event.messageId}`, now);
      if (catchupDispatchedMsgIds.size > 500) {
        pruneTimedMap(catchupDispatchedMsgIds, CATCHUP_DISPATCH_TTL_MS, 400);
      }
    }
  }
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

// Track outbound stanzas initiated by RMS / AI so phone-mirror fromMe upserts
// don't double-post the same message back as a "phone" message.
const bridgeSentIds = new Map();
const seenUpsertMessageIds = new Map();
const pendingBridgeSends = [];
const BRIDGE_TRACK_TTL_MS = 10 * 60 * 1000;
const PENDING_SEND_TTL_MS = 25 * 1000;

function pruneTimedMap(map, ttlMs, maxSize) {
  const now = Date.now();
  for (const [k, ts] of map) {
    if (now - ts > ttlMs) map.delete(k);
  }
  while (map.size > maxSize) {
    const oldest = map.keys().next().value;
    if (oldest === undefined) break;
    map.delete(oldest);
  }
}

function rememberSeenUpsertId(messageId) {
  if (!messageId) return;
  seenUpsertMessageIds.set(String(messageId), Date.now());
  if (seenUpsertMessageIds.size > 600) pruneTimedMap(seenUpsertMessageIds, BRIDGE_TRACK_TTL_MS, 500);
}

function noteBridgeSentId(messageId) {
  if (!messageId) return;
  bridgeSentIds.set(String(messageId), Date.now());
  if (bridgeSentIds.size > 500) pruneTimedMap(bridgeSentIds, BRIDGE_TRACK_TTL_MS, 400);
}

function normalizeTrackText(text) {
  return String(text || "").replace(/\s+/g, " ").trim();
}

function noteBridgeSendPending(to, text, hasMedia) {
  const now = Date.now();
  while (pendingBridgeSends.length > 0 && now - pendingBridgeSends[0].at > PENDING_SEND_TTL_MS) {
    pendingBridgeSends.shift();
  }
  pendingBridgeSends.push({
    targetJid: String(to || "").trim().toLowerCase(),
    targetDigits: String(phoneNumberFromJid(String(to || "")) || "").replace(/\D/g, ""),
    normText: normalizeTrackText(text),
    hasMedia: Boolean(hasMedia),
    at: now,
  });
}

function isEchoOfBridgeSend(msg, effectiveText, hasMedia) {
  const msgId = msg?.key?.id ? String(msg.key.id) : "";
  if (msgId) {
    const ts = bridgeSentIds.get(msgId);
    if (ts && (Date.now() - ts) < BRIDGE_TRACK_TTL_MS) {
      return true;
    }
  }
  const now = Date.now();
  const remoteJid = String(msg?.key?.remoteJid || "").trim().toLowerCase();
  const altJid = String(msg?.key?.remoteJidAlt || "").trim().toLowerCase();
  const remoteDigits = String(phoneNumberFromJid(remoteJid) || "").replace(/\D/g, "");
  const altDigits = String(phoneNumberFromJid(altJid) || "").replace(/\D/g, "");
  const norm = normalizeTrackText(effectiveText);

  for (let i = 0; i < pendingBridgeSends.length; i++) {
    const p = pendingBridgeSends[i];
    if (now - p.at > PENDING_SEND_TTL_MS) continue;
    const samePeer =
      (p.targetJid && (p.targetJid === remoteJid || (altJid && p.targetJid === altJid))) ||
      (p.targetDigits && (p.targetDigits === remoteDigits || (altDigits && p.targetDigits === altDigits)));
    if (!samePeer) continue;
    const sameBody = (hasMedia && p.hasMedia) || (norm && norm === p.normText);
    if (sameBody) {
      pendingBridgeSends.splice(i, 1);
      if (msgId) noteBridgeSentId(msgId);
      return true;
    }
  }
  return false;
}

const SEGMENT_HEADERS_REGEX = /^\*(?:Swallow|Soup\s*&\s*Stews|Rice\s*&\s*Pasta|Protein|Sides\s*&\s*Extras|Grill\s*&\s*Platters|Special\s*Dish|Specials\s*&\s*Plates|Soft\s*Drinks(?:\s*&\s*Non-Alcoholic)?|Drinks(?:\s*&\s*Beverages)?|Beer|Alcoholic\s*Drinks|Bar(?:,?\s*Beer)?\s*&\s*Spirits)\*:?$/i;
const SHELF_WRAPPER_REGEX = /^\*(?:Food|Drinks?|Bar|Grill|Kitchen)\*:?$/i;
const SEGMENT_NAME_REGEX = /^(?:Swallow|Soups?\s*&\s*Stews?|Soups?|Rice\s*&\s*Pasta|Proteins?|Sides\s*&\s*Extras|Grills?\s*&\s*Platters|Special\s*Dish(?:es)?|Specials?\s*&\s*Plates|Soft\s*Drinks(?:\s*&\s*Non-Alcoholic)?|Drinks(?:\s*&\s*Beverages)?|Beers?|Alcoholic\s*Drinks|Bar(?:,?\s*Beer)?\s*&\s*Spirits|Exclusive|Starters?|Snacks?|Desserts?|Cocktails?|Wines?|Spirits?|Platters?|Combos?)$/i;
const SHELF_NAME_REGEX = /^(?:Food|Drinks?|Bar|Grill|Kitchen|Menu|Mains?)$/i;
const AREA_ORDER = ["RESTAURANT", "BAR & GRILL", "EXCLUSIVE"];
const SEGMENT_ORDER = [
  "Swallow",
  "Soup & Stews",
  "Rice & Pasta",
  "Protein",
  "Sides & Extras",
  "Grill & Platters",
  "Special Dish",
  "Specials & Plates",
  "Soft Drinks & Non-Alcoholic",
  "Drinks",
  "Drinks & Beverages",
  "Beer",
  "Alcoholic Drinks",
  "Bar & Spirits",
  "Bar, Beer & Spirits",
];

// Cached item -> { segment, explicitSegment, area } synced from Go backend /api/v1/ai/menu-segments
const inventoryMenuMeta = new Map();
let lastMenuMetaFetchAt = 0;
let menuMetaFetchInFlight = null;

function stripHeadingDecorations(line) {
  return String(line || "")
    .trim()
    .replace(/^#+\s*/, "")
    .replace(/^[•\-–—]+\s*/, "")
    .replace(/^[*_]+|[*_]+$/g, "")
    .replace(/:+$/, "")
    .replace(/^[*_]+|[*_]+$/g, "")
    .trim();
}

function normalizeMenuItemName(raw) {
  return String(raw || "")
    .toLowerCase()
    .replace(/\s+/g, " ")
    .trim();
}

function normalizeSegmentLabel(raw) {
  const s = stripHeadingDecorations(raw);
  if (!s) return "";
  const matched = SEGMENT_ORDER.find(seg => seg.toLowerCase() === s.toLowerCase());
  if (matched) return matched;
  const low = s.toLowerCase();
  if (low === "proteins") return "Protein";
  if (low === "beers") return "Beer";
  if (low === "soups & stews" || low === "soup & stew" || low === "soups & stew" || low === "soups" || low === "soup") return "Soup & Stews";
  if (low === "special dishes") return "Special Dish";
  if (low === "grills & platters" || low === "grill & platter") return "Grill & Platters";
  return s;
}

function isPriceMenuLine(line) {
  return /(?:₦|NGN|\$|£|€)\s*[\d,]+/i.test(String(line || ""));
}

function extractMenuItemName(line) {
  let t = String(line || "").trim();
  t = t.replace(/^(?:[•\-*]|\d+[.)])\s*/, "");
  t = t.replace(/\s*[-–—:]\s*(?:₦|NGN|\$|£|€)\s*[\d,.]+.*$/i, "");
  t = t.replace(/\s+(?:₦|NGN|\$|£|€)\s*[\d,.]+.*$/i, "");
  return t.trim();
}

function lookupMenuMeta(line, metaMap = inventoryMenuMeta) {
  if (!metaMap || typeof metaMap.get !== "function") return null;
  const key = normalizeMenuItemName(extractMenuItemName(line));
  if (!key) return null;
  return metaMap.get(key) || null;
}

async function refreshInventoryMenuMeta() {
  if (menuMetaFetchInFlight) return menuMetaFetchInFlight;
  menuMetaFetchInFlight = (async () => {
    try {
      const controller = new AbortController();
      const timer = setTimeout(() => controller.abort(), 1500);
      const res = await fetch(`${getBackendUrl()}/api/v1/ai/menu-segments`, { signal: controller.signal });
      clearTimeout(timer);
      if (!res.ok) return false;
      const body = await res.json();
      const list = Array.isArray(body?.items) ? body.items : [];
      inventoryMenuMeta.clear();
      for (const entry of list) {
        const k = normalizeMenuItemName(entry?.name);
        if (!k) continue;
        inventoryMenuMeta.set(k, {
          segment: normalizeSegmentLabel(entry.segment),
          explicitSegment: normalizeSegmentLabel(entry.explicit_segment),
          area: String(entry.area || "").toUpperCase(),
        });
      }
      lastMenuMetaFetchAt = Date.now();
      return true;
    } catch {
      return false;
    } finally {
      menuMetaFetchInFlight = null;
    }
  })();
  return menuMetaFetchInFlight;
}

/**
 * Classifies an ungrouped menu item line into its customer-friendly culinary segment
 * matching internal/models/menu_segments.go, honoring any explicit Receive Stock selection first.
 */
function classifyMenuLineSegment(line, metaMap = inventoryMenuMeta) {
  const configured = lookupMenuMeta(line, metaMap);
  if (configured?.explicitSegment) {
    return configured.explicitSegment;
  }

  const itemOnly = extractMenuItemName(line) || String(line || "");
  const n = itemOnly.toLowerCase();
  const words = n.split(/[^a-z0-9]+/).filter(Boolean);
  const hasWord = (...targets) => targets.some(t => words.includes(t));
  const has = (...needles) => needles.some(k => n.includes(k));

  if (has("eba", "garri", "semo", "semovita", "pounded yam", "poundo", "iyan", "amala", "fufu", "akpu", "lafun", "wheat", "oat swallow", "tuwo", "starch", "swallow")) return "Swallow";
  if (has("egusi", "vegetable", "efo", "edikang", "edikaikong", "okro", "okra", "ogbono", "apon", "oha", "ora", "afang", "banga", "nsala", "white soup", "fisherman", "pepper soup", "peppersoup", "atama", "editan", "ofe", "ewedu", "gbegiri", "melon", "draw soup", "ayamase", "ofada sauce", "stew", "soup")) return "Soup & Stews";
  if (has("jollof", "fried rice", "chinese rice", "coconut rice", "ofada", "white rice", "basmati", "dirty rice", "village rice", "native rice", "special rice", "rice", "spag", "spaghetti", "pasta", "macaroni", "noodles", "indomie", "stir fry", "stir-fry", "beans", "ewa", "porridge", "asaro", "pottage")) return "Rice & Pasta";
  if (hasWord("moi") || has("moi moi", "moimoi", "moin moin", "moin-moin", "moin", "plantain", "plaintain", "dodo", "gizdodo", "coleslaw", "salad", "fries", "french fries", "yam fries", "chips", "boiled yam", "fried yam", "akara", "puff", "samosa", "spring roll", "small chops", "meat pie", "chicken pie", "scotch egg", "sausage roll", "takeaway", "take-away", "pack", "extra ", "side ", "bread")) return "Sides & Extras";
  if (has("platter", "combo", "tomahawk", "ribeye", "t-bone", "steak", "ribs", "burger", "shawarma", "skewer", "bbq", "barbecue", "wings", "nkwobi", "isi ewu", "isiewu")) return "Grill & Platters";
  if (hasWord("ram", "egg") || has("beef", "goat", "lamb", "pork", "asun", "suya", "kilishi", "chicken", "turkey", "duck", "fish", "catfish", "croaker", "tilapia", "titus", "mackerel", "salmon", "hake", "stockfish", "panla", "dry fish", "pomo", "kpomo", "ponmo", "cow skin", "cowskin", "shaki", "tripe", "roundabout", "abodi", "cow leg", "bokoto", "cow foot", "liver", "gizzard", "intestine", "snail", "prawn", "shrimp", "lobster", "crab", "protein", "meat", "peppered")) return "Protein";
  if (has("water", "coke", "coca-cola", "coca cola", "pepsi", "7up", "seven up", "fanta", "sprite", "mirinda", "malt", "malta", "amstel", "fayrouz", "chapman", "juice", "chivita", "five alive", "hollandia", "smoothie", "zobo", "kunu", "milkshake", "mocktail", "soda", "tonic", "energy", "monster", "red bull", "predator", "fearless", "lacasera", "schweppes", "teem", "tea", "coffee")) return "Soft Drinks & Non-Alcoholic";
  if (hasWord("ale", "ipa", "beer", "lager", "stout") || has("guinness", "heineken", "star", "gulder", "trophy", "hero", "life beer", "desperados", "budweiser", "goldberg", "tiger", "smirnoff ice", "craft ipa")) return "Beer";
  if (hasWord("gin", "rum", "shot") || has("origin", "orijin", "odogwu", "bitters", "wine", "pinot", "merlot", "cabernet", "champagne", "moet", "prosecco", "andre", "hennessy", "martell", "cognac", "whisky", "whiskey", "jameson", "jack daniel", "glenfiddich", "chivas", "vodka", "ciroc", "absolut", "gordon", "bacardi", "tequila", "olmeca", "baileys", "campari", "cocktail", "martini", "mojito", "negroni", "bottle", "spirit", "shisha")) return "Alcoholic Drinks";
  if (hasWord("drink", "drinks", "beverage", "beverages")) return "Drinks";
  return "Special Dish";
}

function normalizeAreaHeading(line) {
  const t = String(line || "").trim();
  const stripped = t.replace(/^#+\s*/, "").replace(/^\*+|\*+$/g, "").replace(/:$/, "").trim().toUpperCase();
  if (stripped === "RESTAURANT" || stripped === "RESTAURANT MENU") return "RESTAURANT";
  if (stripped === "BAR & GRILL" || stripped === "BAR AND GRILL" || stripped === "BAR & GRILL MENU") return "BAR & GRILL";
  if (stripped === "EXCLUSIVE" || stripped === "EXCLUSIVE MENU") return "EXCLUSIVE";
  return "";
}

function isSegmentHeadingLine(line) {
  const t = String(line || "").trim();
  if (!t || isPriceMenuLine(t)) return false;
  return SEGMENT_HEADERS_REGEX.test(t) || SEGMENT_NAME_REGEX.test(stripHeadingDecorations(t));
}

function isShelfWrapperLine(line) {
  const t = String(line || "").trim();
  if (!t || isPriceMenuLine(t)) return false;
  return SHELF_WRAPPER_REGEX.test(t) || SHELF_NAME_REGEX.test(stripHeadingDecorations(t));
}

function stripInlineSegmentPrefix(line) {
  let current = String(line || "").trim();
  let capturedSeg = "";
  for (let pass = 0; pass < 2; pass++) {
    const m = current.match(/^(?:[•\-–—]\s*)?(?:\*{1,2}|_{1,2})?([A-Za-z][A-Za-z0-9\s,&/+-]{1,42}?)(?:\*{1,2}|_{1,2})?\s*:\s*(.+)$/);
    if (!m) break;
    const cleanPrefix = stripHeadingDecorations(m[1]);
    if (!SEGMENT_NAME_REGEX.test(cleanPrefix) && !SHELF_NAME_REGEX.test(cleanPrefix)) break;
    capturedSeg = normalizeSegmentLabel(cleanPrefix) || capturedSeg;
    current = m[2].trim();
  }
  return capturedSeg ? { inlineSeg: capturedSeg, rest: current } : null;
}

function splitCommaPackedPricedItems(text) {
  const raw = String(text || "").trim();
  if (!raw) return [raw];
  const priceRe = /(?:₦|NGN|\$|£|€)\s*(?:\d{1,3}(?:,\d{3})+|\d+)(?:\.\d{1,2})?/gi;
  const splitPoints = [];
  let m;
  while ((m = priceRe.exec(raw)) !== null) {
    const afterIdx = m.index + m[0].length;
    const tail = raw.slice(afterIdx);
    const commaMatch = tail.match(/^\s*,\s+/);
    if (commaMatch) {
      splitPoints.push({ commaStart: afterIdx, nextStart: afterIdx + commaMatch[0].length });
    }
  }
  if (splitPoints.length === 0) return [raw];
  const parts = [];
  let cursor = 0;
  for (const sp of splitPoints) {
    const chunk = raw.slice(cursor, sp.commaStart).trim();
    if (chunk) parts.push(chunk);
    cursor = sp.nextStart;
  }
  const last = raw.slice(cursor).trim();
  if (last) parts.push(last);
  return (parts.length >= 2 && parts.every(p => isPriceMenuLine(p))) ? parts : [raw];
}

function isHeadingLineHelper(line) {
  const t = String(line || "").trim();
  if (!t || isPriceMenuLine(t)) return false;
  if (isSegmentHeadingLine(t) || isShelfWrapperLine(t)) return true;
  if (/^#+\s+/.test(t)) return true;
  if (/^\*{1,2}[^*\n]{2,55}\*{1,2}:?$/.test(t)) return true;
  if (/^[A-Za-z][A-Za-z0-9\s,&/+-]{1,42}:$/.test(t)) return true;
  return false;
}

function segmentBlockFromLines(lines, { headerPrefix = "", minItems = 6, metaMap = inventoryMenuMeta, trustExplicitSegments = true } = {}) {
  const pricedLines = lines.filter(l => isPriceMenuLine(l));
  if (pricedLines.length < minItems) return null;

  const buckets = new Map();
  const seenItemKeysBySeg = new Map();
  const nonItemTail = [];
  let activeSegHeading = "";

  for (const raw of lines) {
    const t = raw.trim();
    if (!t) continue;

    if (normalizeAreaHeading(t)) {
      activeSegHeading = "";
      continue;
    }

    if (isSegmentHeadingLine(t)) {
      activeSegHeading = normalizeSegmentLabel(stripHeadingDecorations(t));
      continue;
    }

    if (isShelfWrapperLine(t)) {
      // Collapse redundant wrappers (*Food*, *Drink*, *Bar*, *Grill*) inside cleanly segmented menus.
      continue;
    }

    if (isPriceMenuLine(t)) {
      const inline = stripInlineSegmentPrefix(t);
      const candidates = splitCommaPackedPricedItems(inline ? inline.rest : t);
      for (const candidateRaw of candidates) {
        const nested = stripInlineSegmentPrefix(candidateRaw);
        const cleanItem = (nested ? nested.rest : candidateRaw).trim();
        if (!cleanItem) continue;
        const itemInlineSeg = nested?.inlineSeg || inline?.inlineSeg || "";
        const configured = lookupMenuMeta(cleanItem, metaMap);
        const classified = classifyMenuLineSegment(cleanItem, metaMap);

        let seg = "";
        if (configured?.explicitSegment) {
          seg = configured.explicitSegment;
        } else if (configured?.segment) {
          seg = configured.segment;
        } else if (classified && classified !== "Special Dish") {
          seg = classified;
        } else if (
          itemInlineSeg &&
          itemInlineSeg !== "Specials & Plates" &&
          itemInlineSeg !== "Bar, Beer & Spirits"
        ) {
          seg = itemInlineSeg;
        } else if (
          trustExplicitSegments &&
          activeSegHeading &&
          activeSegHeading !== "Specials & Plates" &&
          activeSegHeading !== "Bar, Beer & Spirits"
        ) {
          seg = activeSegHeading;
        } else {
          seg = classified || "Special Dish";
        }

        if (!buckets.has(seg)) {
          buckets.set(seg, []);
          seenItemKeysBySeg.set(seg, new Set());
        }
        const dedupKey = normalizeMenuItemName(cleanItem);
        const seen = seenItemKeysBySeg.get(seg);
        if (!seen.has(dedupKey)) {
          seen.add(dedupKey);
          buckets.get(seg).push(cleanItem);
        }
      }
    } else if (headerPrefix && headerPrefix.split(/\r?\n/).some(h => h.trim() === t)) {
      continue;
    } else if (!isHeadingLineHelper(t)) {
      nonItemTail.push(t);
    }
  }

  if (buckets.size === 0) return null;

  const blocks = [];
  let first = true;
  const seenSegs = new Set();
  for (const seg of SEGMENT_ORDER) {
    const segItems = buckets.get(seg);
    if (!segItems || segItems.length === 0) continue;
    seenSegs.add(seg);
    const prefix = first && headerPrefix ? `${headerPrefix}\n\n` : "";
    first = false;
    blocks.push(`${prefix}*${seg}*\n${segItems.join("\n")}`);
  }
  for (const [seg, segItems] of buckets.entries()) {
    if (seenSegs.has(seg) || segItems.length === 0) continue;
    const prefix = first && headerPrefix ? `${headerPrefix}\n\n` : "";
    first = false;
    blocks.push(`${prefix}*${seg}*\n${segItems.join("\n")}`);
  }

  return { blocks, nonItemTail };
}

function autoSegmentFlatMenuBlock(lines, headerPrefix = "", minItems = 6, metaMap = inventoryMenuMeta) {
  const res = segmentBlockFromLines(lines, { headerPrefix, minItems, metaMap, trustExplicitSegments: true });
  if (!res || res.blocks.length < 2) return null;
  if (res.nonItemTail.length > 0 && res.blocks.length > 0) {
    res.blocks[res.blocks.length - 1] += `\n\n${res.nonItemTail.join("\n")}`;
  }
  return res.blocks;
}

/**
 * Organizes AI-generated menus so Restaurant options ALWAYS appear first before
 * Bar & Grill segments start (followed by Exclusive), with culinary subsections
 * honoring optional Receive Stock menu_segment overrides in ONE SINGLE WhatsApp message.
 * Preserves customer payment/order bills and short non-menu messages untouched.
 */
function splitLongMenuIntoSegments(text, metaMap = inventoryMenuMeta) {
  const s = String(text || "").trim();
  if (!s) return [s];

  // Never alter payment invoices / checkout bills / confirmations
  if (
    /\*UJ KITCHEN AND BAR - ORDER BILL\*/i.test(s) ||
    /\*TOTAL:/i.test(s) ||
    /\*TOTAL AMOUNT TO PAY:/i.test(s) ||
    /\*BANK PAYMENT DETAILS:/i.test(s) ||
    /\*Pay:\*/i.test(s) ||
    /Items Ordered:/i.test(s)
  ) {
    return [s];
  }

  const lines = s.split(/\r?\n/);
  const pricedCount = lines.filter(l => isPriceMenuLine(l)).length;
  const areaLinesCount = lines.filter(l => Boolean(normalizeAreaHeading(l))).length;
  const isMenuLike =
    areaLinesCount > 0 ||
    (/\bMENU\b/i.test(s) && pricedCount >= 3) ||
    pricedCount >= 6;
  if (!isMenuLike) return [s];

  // If area headers exist (RESTAURANT, BAR & GRILL, EXCLUSIVE), enforce strict Restaurant-first area order.
  if (areaLinesCount > 0) {
    const preambleLines = [];
    const areaBuckets = new Map(AREA_ORDER.map(a => [a, []]));
    const trailingNotes = [];
    let currentArea = "";

    for (const raw of lines) {
      const t = raw.trim();
      if (!t) continue;
      const area = normalizeAreaHeading(t);
      if (area) {
        currentArea = AREA_ORDER.includes(area) ? area : "EXCLUSIVE";
        continue;
      }
      if (!currentArea) {
        if (isPriceMenuLine(t)) {
          const inline = stripInlineSegmentPrefix(t);
          const configuredArea = lookupMenuMeta(inline ? inline.rest : t, metaMap)?.area;
          const fallbackArea = AREA_ORDER.includes(configuredArea) ? configuredArea : "RESTAURANT";
          areaBuckets.get(fallbackArea).push(t);
        } else if (!isSegmentHeadingLine(t) && !isShelfWrapperLine(t)) {
          preambleLines.push(t);
        }
        continue;
      }

      if (isPriceMenuLine(t)) {
        const inline = stripInlineSegmentPrefix(t);
        const configuredArea = lookupMenuMeta(inline ? inline.rest : t, metaMap)?.area;
        const targetArea = AREA_ORDER.includes(configuredArea) ? configuredArea : currentArea;
        areaBuckets.get(targetArea).push(t);
      } else {
        areaBuckets.get(currentArea).push(t);
      }
    }

    const renderedAreas = [];
    for (const area of AREA_ORDER) {
      const aLines = areaBuckets.get(area) || [];
      if (aLines.length === 0) continue;
      const segRes = segmentBlockFromLines(aLines, {
        headerPrefix: `### ${area}`,
        minItems: 1,
        metaMap,
        trustExplicitSegments: true,
      });
      if (segRes && segRes.blocks.length > 0) {
        renderedAreas.push(segRes.blocks.join("\n\n"));
        if (segRes.nonItemTail.length > 0) {
          trailingNotes.push(...segRes.nonItemTail);
        }
      } else {
        const cleanedLines = aLines.filter(l => !isHeadingLineHelper(l) && !isSegmentHeadingLine(l) && !isShelfWrapperLine(l));
        if (cleanedLines.length > 0) {
          renderedAreas.push(`### ${area}\n${cleanedLines.join("\n")}`);
        }
      }
    }

    if (renderedAreas.length > 0) {
      const parts = [];
      if (preambleLines.length > 0) parts.push(preambleLines.join("\n"));
      parts.push(...renderedAreas);
      const safeTrailing = trailingNotes.filter(l => l && !isHeadingLineHelper(l) && !isSegmentHeadingLine(l) && !isShelfWrapperLine(l) && !normalizeAreaHeading(l));
      if (safeTrailing.length > 0) parts.push(safeTrailing.join("\n"));
      return [parts.join("\n\n")];
    }
  }

  // Fallback for flat menus without area headers: extract title lines & segment cleanly inside ONE message.
  const titleLines = [];
  for (const l of lines) {
    const t = l.trim();
    if (!t) continue;
    if (isPriceMenuLine(t) || isSegmentHeadingLine(t) || isShelfWrapperLine(t) || isHeadingLineHelper(t)) break;
    titleLines.push(t);
  }
  const segmentedFlat = segmentBlockFromLines(lines, {
    headerPrefix: titleLines.join("\n"),
    minItems: pricedCount >= 6 ? 6 : 3,
    metaMap,
    trustExplicitSegments: true,
  });
  if (segmentedFlat && segmentedFlat.blocks.length > 0) {
    const safeTail = segmentedFlat.nonItemTail.filter(l => l && !isHeadingLineHelper(l) && !isSegmentHeadingLine(l) && !isShelfWrapperLine(l) && !normalizeAreaHeading(l));
    if (safeTail.length > 0) {
      segmentedFlat.blocks[segmentedFlat.blocks.length - 1] += `\n\n${safeTail.join("\n")}`;
    }
    return [segmentedFlat.blocks.join("\n\n")];
  }

  return [s];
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

const MAX_WA_MSG_CACHE = 400;
const waMsgCache = new Map();
const pendingMenuFlyerTurn = new Map();
const recentInboundByPhone = new Map();

function rememberWaMessage(msg) {
  const id = msg?.key?.id;
  if (!id || !msg?.message) return;
  if (waMsgCache.has(id)) waMsgCache.delete(id);
  waMsgCache.set(id, msg);
  while (waMsgCache.size > MAX_WA_MSG_CACHE) {
    const oldestKey = waMsgCache.keys().next().value;
    if (!oldestKey) break;
    waMsgCache.delete(oldestKey);
  }
}

function recordInboundForPhone(phoneKey, msg, text) {
  const key = String(phoneKey || "").replace(/^\+/, "").trim();
  if (!key || !msg?.key?.id) return;
  const arr = (recentInboundByPhone.get(key) || []).filter((x) => Date.now() - x.ts < 5 * 60 * 1000);
  arr.push({ id: msg.key.id, text: text || "", msg, ts: Date.now() });
  while (arr.length > 6) arr.shift();
  recentInboundByPhone.set(key, arr);
}

function clearInboundForPhone(phoneKey) {
  const key = String(phoneKey || "").replace(/^\+/, "").trim();
  if (key) recentInboundByPhone.delete(key);
}

function extractContextInfoFromMessage(m) {
  if (!m) return { quotedId: "", quotedText: "", quotedSender: "" };
  const holder =
    m.extendedTextMessage ||
    m.imageMessage ||
    m.videoMessage ||
    m.documentMessage ||
    m.audioMessage ||
    m.stickerMessage ||
    null;
  const ctx = holder?.contextInfo;
  if (!ctx || !ctx.stanzaId) {
    return { quotedId: "", quotedText: "", quotedSender: "" };
  }
  const qm = ctx.quotedMessage || {};
  const qText =
    qm.conversation ||
    qm.extendedTextMessage?.text ||
    qm.imageMessage?.caption ||
    qm.videoMessage?.caption ||
    qm.documentMessage?.caption ||
    (qm.imageMessage ? "[Photo]" : "") ||
    (qm.audioMessage ? "[Voice Note]" : "") ||
    (qm.videoMessage ? "[Video]" : "") ||
    (qm.documentMessage ? "[Document]" : "") ||
    "";
  const qSenderDigits = String(ctx.participant || "").split("@")[0].split(":")[0];
  return {
    quotedId: String(ctx.stanzaId || ""),
    quotedText: String(qText || "").slice(0, 220),
    quotedSender: qSenderDigits,
  };
}

function buildMinimalMsgKeyJson(key) {
  if (!key || !key.id) return "";
  return JSON.stringify({
    remoteJid: key.remoteJid || "",
    fromMe: !!key.fromMe,
    id: key.id,
    ...(key.participant ? { participant: key.participant } : {}),
  });
}

function resolveMediaDestJid(_sessionEntry, rawTo) {
  return jidNormalizedUser(String(rawTo || ""));
}

function resolveLidFallbackJid(sessionEntry, primaryDestJid, explicitFallback = "") {
  const normPrimary = jidNormalizedUser(String(primaryDestJid || ""));
  if (!normPrimary.toLowerCase().endsWith("@lid")) return "";
  const lidBare = normPrimary.split("@")[0].split(":")[0].replace(/\D/g, "");
  const explicitNorm = explicitFallback ? jidNormalizedUser(String(explicitFallback || "")) : "";
  const explicitDigits = digitsFromJid(explicitNorm);
  if (explicitDigits && explicitDigits !== lidBare) {
    return `${explicitDigits}@s.whatsapp.net`;
  }
  const mapped =
    sessionEntry?.lidToPhone?.get(normPrimary.toLowerCase()) ||
    sessionEntry?.lidToPhone?.get(`${lidBare}@lid`);
  const digits = String(mapped || "").replace(/\D/g, "");
  if (/^\d{7,15}$/.test(digits) && digits !== lidBare) {
    return `${digits}@s.whatsapp.net`;
  }
  return "";
}

async function sendMessageWithFallback(entry, primaryJid, fallbackJid, content, sendOpts, timeoutMs, pendingText, hasMedia) {
  const attempt = async (targetJid) => {
    noteBridgeSendPending(targetJid, pendingText, hasMedia);
    const sendPromise = entry.sock.sendMessage(targetJid, content, sendOpts);
    const timeoutPromise = new Promise((_, reject) =>
      setTimeout(() => reject(new Error(`WhatsApp send timed out after ${timeoutMs}ms`)), timeoutMs)
    );
    const sent = await Promise.race([sendPromise, timeoutPromise]);
    return { sent, usedJid: targetJid };
  };

  try {
    return await attempt(primaryJid);
  } catch (primaryErr) {
    if (fallbackJid && fallbackJid !== primaryJid) {
      logger.warn({ primaryErr, primaryJid, fallbackJid }, "Primary WhatsApp send failed; retrying via verified PN fallback JID");
      return await attempt(fallbackJid);
    }
    throw primaryErr;
  }
}

function extractQuoteDirective(rawText) {
  if (typeof rawText !== "string" || !rawText) return { cleanText: rawText || "", quoteId: "" };
  const match = rawText.match(/\[\[QUOTE:([^\]]+)\]\]/i);
  if (!match) return { cleanText: rawText, quoteId: "" };
  const cleanText = rawText.replace(/\[\[QUOTE:[^\]]+\]\]\s*/gi, "").trim();
  return { cleanText, quoteId: String(match[1] || "").trim() };
}

function buildBaileysQuotedObject(quoted, fallbackDestJid) {
  if (!quoted) return undefined;
  const qId = String(quoted.id || quoted?.key?.id || "").trim();
  if (!qId) return undefined;
  const cached = waMsgCache.get(qId);
  if (cached) return cached;
  const k = quoted.key && typeof quoted.key === "object" ? quoted.key : {
    remoteJid: fallbackDestJid,
    fromMe: false,
    id: qId,
  };
  return {
    key: {
      remoteJid: k.remoteJid || fallbackDestJid,
      fromMe: !!k.fromMe,
      id: k.id || qId,
      ...(k.participant ? { participant: k.participant } : {}),
    },
    message: {
      conversation: String(quoted.text || " ").trim() || " ",
    },
  };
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
    // A 408 / connection-lost storm is a network problem, NOT proof the login is invalid.
    // Never give up: cool down, then keep trying. Only an explicit logout needs a QR re-link.
    const msg = `WhatsApp session ${sessionId} dropped ${count} times in a minute ` +
      `(last code ${statusCode}); cooling down 30s then retrying automatically.`;
    console.error(`[BRIDGE] ${msg}`);
    reportToServer("warn", msg);
    reconnectStats.set(sessionId, { count: 0, windowStart: now });
    setTimeout(() => {
      startSession(sessionId).catch((err) =>
        reportToServer("error", `cooldown reconnect failed for ${sessionId}`, err));
    }, 30000);
    return true;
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

function isSocketActuallyOpen(entry) {
  if (!entry || entry.status !== "open" || !entry.sock) return false;
  if (entry.sock.ws?.isOpen === false) return false;
  if (entry.sock.ws?.socket && entry.sock.ws.socket.readyState !== 1) return false;
  return true;
}

async function sendActivePresenceWake(sock) {
  if (!sock) return;
  try { await sock.uploadPreKeysToServerIfRequired?.(); } catch (_) {}
  try {
    if (typeof sock.sendPassiveIq === "function") {
      await sock.sendPassiveIq("active");
    } else if (typeof sock.query === "function") {
      await sock.query({
        tag: "iq",
        attrs: { to: "s.whatsapp.net", xmlns: "passive", type: "set" },
        content: [{ tag: "active", attrs: {} }],
      });
    }
  } catch (_) {}
  try { await sock.sendPresenceUpdate?.("available"); } catch (_) {}
}

async function startSessionInner(sessionId, opts = {}) {
  const existing = sessions.get(sessionId);
  if (!opts.forceNewSocket && existing && existing.status === "open" && isSocketActuallyOpen(existing)) {
    void sendActivePresenceWake(existing.sock);
    scheduleUnansweredCatchup(sessionId, 400);
    return { status: "connected" };
  }

  const { state, saveCreds } = await useMultiFileAuthState(
    `./auth_info_${sessionId}`
  );

  const sock = makeWASocket({
    auth: state,
    logger,
    printQRInTerminal: false,
    // Deliver live messages instantaneously on connect — never buffer 20s-60s+ waiting for
    // history sync / resyncAppState queries that time out inside Baileys processingMutex.
    shouldSyncHistoryMessage: () => false,
    syncFullHistory: false,
    fireInitQueries: false,
    markOnlineOnConnect: true,
    emitOwnEvents: true,
    keepAliveIntervalMs: 30000,
    connectTimeoutMs: 60000,
    defaultQueryTimeoutMs: 60000,
    retryRequestDelayMs: 150,
    shouldIgnoreJid: (jid) => {
      const s = String(jid || "").trim().toLowerCase();
      return !s || s === "status@broadcast" || s.endsWith("@g.us") || s.endsWith("@newsletter") || s.endsWith("@broadcast");
    },
    getMessage: async (key) => {
      const hit = key?.id ? waMessageStore.get(key.id) : null;
      return hit?.msg?.message || undefined;
    },
  });

  // Preserve whatever we already knew (phone number, contacts) across a
  // reconnect — only `sock` and `status` actually change here.
  const prev = sessions.get(sessionId);

  if (prev?.bufferFlushTimer) {
    try { clearInterval(prev.bufferFlushTimer); } catch (_) {}
  }

  // Baileys' offlineNodeProcessor invokes upsertMessage (ev.createBufferedFunction) which
  // activates ev.buffer() without flushing in finally; ensure no buffered message can
  // remain trapped in memory for more than ~250ms.
  let bufferingObservedAt = 0;
  const bufferFlushTimer = setInterval(() => {
    try {
      if (sock?.ev?.isBuffering?.()) {
        if (!bufferingObservedAt) {
          bufferingObservedAt = Date.now();
        } else if (Date.now() - bufferingObservedAt >= 250) {
          bufferingObservedAt = 0;
          sock.ev.flush();
        }
      } else {
        bufferingObservedAt = 0;
      }
    } catch (_) {}
  }, 150);
  bufferFlushTimer.unref?.();

  // Tear down the previous socket before installing the new one. Skipping this
  // leaves every stale socket (and its timers/listeners) alive, so a session
  // that reconnects a few times slowly eats the process's file handles.
  if (prev && prev.sock && prev.sock !== sock) {
    try {
      prev.sock.ev.removeAllListeners("connection.update");
      prev.sock.ev.removeAllListeners("messaging-history.set");
      prev.sock.ev.removeAllListeners("contacts.upsert");
      prev.sock.ev.removeAllListeners("contacts.update");
      prev.sock.ev.removeAllListeners("lid-mapping.update");
      prev.sock.ev.removeAllListeners("messages.upsert");
      prev.sock.ev.removeAllListeners("messages.reaction");
      prev.sock.ev.removeAllListeners("messages.update");
      prev.sock.ev.removeAllListeners("call");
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
    lidToPhone: prev?.lidToPhone ?? new Map(),
    bufferFlushTimer,
    connectingSince: Date.now(),
    connectedAt: 0,
    probeFailures: 0,
  });

  sock.ev.on("creds.update", saveCreds);

  const postMessageEvent = async (evt) => {
    try {
      await fetch(`${getBackendUrl()}/api/v1/ai/message-event`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify(evt),
      });
    } catch (err) {
      logger.debug({ err }, "postMessageEvent failed");
    }
  };

  sock.ev.on("call", async (calls) => {
    if (!Array.isArray(calls)) return;
    const entry = sessions.get(sessionId);
    for (const c of calls) {
      if (!c || c.isGroup) continue;
      const fromJid = String(c.from || c.chatId || "").trim();
      let pn = "";
      if (fromJid.toLowerCase().endsWith("@lid")) {
        pn = String(entry?.lidToPhone?.get(fromJid.toLowerCase()) || "").replace(/\D/g, "");
        if (!pn) {
          try {
            const mappedPn = await sock?.signalRepository?.lidMapping?.getPNForLID?.(fromJid);
            pn = String(digitsFromJid(mappedPn) || mappedPn || "").replace(/\D/g, "");
          } catch (_) {}
        }
      } else {
        pn = String(phoneNumberFromJid(fromJid) || "").replace(/\D/g, "");
      }
      const contact = entry?.contacts?.get(fromJid.toLowerCase());
      const callerName = contact?.notify || contact?.name || contact?.verifiedName || "";
      const payload = {
        callId: String(c.id || ""),
        from: fromJid,
        phoneNumber: pn,
        name: callerName,
        status: String(c.status || "offer"),
        isVideo: !!c.isVideo,
        isGroup: !!c.isGroup,
        timestamp: c.date ? Math.floor(new Date(c.date).getTime() / 1000) : Math.floor(Date.now() / 1000),
      };
      broadcast({ type: "call", sessionId, ...payload });
      try {
        await fetch(`${getBackendUrl()}/api/v1/ai/call-event`, {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify(payload),
        });
      } catch (err) {
        logger.debug({ err }, "call-event post failed");
      }
    }
  });

  sock.ev.on("messages.reaction", async (items) => {
    if (!Array.isArray(items)) return;
    const entry = sessions.get(sessionId);
    for (const item of items) {
      const targetId = item?.key?.id;
      const remoteJid = String(item?.key?.remoteJid || "").trim();
      if (!targetId || !remoteJid || remoteJid.endsWith("@g.us")) continue;
      const pn = remoteJid.toLowerCase().endsWith("@lid")
        ? String(entry?.lidToPhone?.get(remoteJid.toLowerCase()) || "").replace(/\D/g, "")
        : String(phoneNumberFromJid(remoteJid) || "").replace(/\D/g, "");
      await postMessageEvent({
        type: "reaction",
        from: remoteJid,
        phoneNumber: pn,
        messageId: targetId,
        emoji: item?.reaction?.text || "",
        fromMe: !!item?.reaction?.key?.fromMe,
      });
    }
  });

  sock.ev.on("messages.update", async (updates) => {
    if (!Array.isArray(updates)) return;
    const entry = sessions.get(sessionId);
    for (const u of updates) {
      const msgId = u?.key?.id;
      const remoteJid = String(u?.key?.remoteJid || "").trim();
      if (!msgId || !remoteJid || remoteJid.endsWith("@g.us")) continue;
      const pn = remoteJid.toLowerCase().endsWith("@lid")
        ? String(entry?.lidToPhone?.get(remoteJid.toLowerCase()) || "").replace(/\D/g, "")
        : String(phoneNumberFromJid(remoteJid) || "").replace(/\D/g, "");
      if (u?.update?.messageStubType === 1) {
        await postMessageEvent({
          type: "revoke",
          from: remoteJid,
          phoneNumber: pn,
          messageId: msgId,
          fromMe: !!u?.key?.fromMe,
        });
      }
    }
  });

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
      sessions.set(sessionId, {
        ...entry,
        sock,
        status: "open",
        qr_text: null,
        phoneNumber,
        connectedAt: Date.now(),
        probeFailures: 0,
      });
      broadcast({ type: "connection", sessionId, status: "open" });
      setTimeout(() => {
        try {
          if (sock?.ev?.isBuffering?.()) sock.ev.flush();
        } catch (_) {}
      }, 150);
      void sendActivePresenceWake(sock);
      scheduleUnansweredCatchup(sessionId, 1200);
      scheduleUnansweredCatchup(sessionId, 4000);
    }

    if (connection === "close") {
      try { clearInterval(bufferFlushTimer); } catch (_) {}
      const statusCode = lastDisconnect?.error?.output?.statusCode;
      const isLoggedOut = statusCode === DisconnectReason.loggedOut;
      const entry = sessions.get(sessionId);
      sessions.set(sessionId, { ...entry, sock, status: "closed", qr_text: null, bufferFlushTimer: null });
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

  const indexContact = (entry, c) => {
    if (!entry || !c) return;
    if (c.id) entry.contacts.set(String(c.id).toLowerCase(), c);
    if (c.lid) entry.contacts.set(String(c.lid).toLowerCase(), c);
    const pnCandidate =
      c.phoneNumber ||
      c.pn ||
      (c.jid && !String(c.jid).toLowerCase().endsWith("@lid") ? c.jid : "") ||
      (c.id && !String(c.id).toLowerCase().endsWith("@lid") ? c.id : "");
    if (c.lid && pnCandidate) recordLidPhonePair(entry, c.lid, pnCandidate);
    if (c.id && String(c.id).toLowerCase().endsWith("@lid") && pnCandidate) {
      recordLidPhonePair(entry, c.id, pnCandidate);
    }
  };

  async function processSingleWhatsAppMessage(msg, { isAppend = false, forceSyncOnly = false } = {}) {
    const nowSec = Math.floor(Date.now() / 1000);
    const msgTsRaw = Number(msg?.messageTimestamp?.low ?? msg?.messageTimestamp ?? msg?.messageTimestamp?.toNumber?.() ?? 0);
    const msgTs = msgTsRaw > 1_000_000_000_000 ? Math.floor(msgTsRaw / 1000) : msgTsRaw;
    const ageSec = msgTs > 0 ? Math.max(0, nowSec - msgTs) : 0;
    if ((isAppend || forceSyncOnly) && msgTs > 0 && ageSec > 24 * 3600) {
      return;
    }
    if (msg?.key?.id && seenUpsertMessageIds.has(msg.key.id)) {
      return;
    }

    if (isGroupChat(msg)) return;
    if (isStatusUpdate(msg)) return;

    // Never poison seenUpsertMessageIds when Baileys emits a CIPHERTEXT stub waiting
    // on a Signal retry receipt — the decrypted message arrives moments later with the same id.
    if (msg?.messageStubType === 2) {
      console.log(`[BRIDGE] awaiting Signal retry for ciphertext msg ${msg?.key?.id || ""} from ${msg?.key?.remoteJid || ""}`);
      return;
    }

    if (!msg?.key?.fromMe && Date.now() - lastMenuMetaFetchAt > 5000) {
      void refreshInventoryMenuMeta();
    }

    const sessionEntryPre = sessions.get(sessionId);
    const preRemoteJid = String(msg.key?.remoteJid || msg.key?.participant || "").trim();
    const prePeerPhone = resolveSenderPhone(msg, sessionEntryPre?.contacts || null, sessionEntryPre?.lidToPhone || null);

    // Handle real-time WhatsApp protocol events (delete for everyone / message edits / reactions)
    // regardless of whether they carry text body, so phone-originated actions sync immediately.
    const rawProto = msg.message?.protocolMessage || msg.message?.editedMessage?.message?.protocolMessage;
    if (rawProto && (rawProto.type === 0 || rawProto.type === 14 || rawProto.editedMessage)) {
      const targetId = rawProto.key?.id;
      if (targetId && rawProto.type === 0) {
        if (msg?.key?.id) rememberSeenUpsertId(msg.key.id);
        await postMessageEvent({
          type: "revoke",
          from: preRemoteJid,
          phoneNumber: prePeerPhone,
          messageId: targetId,
          fromMe: !!msg.key?.fromMe,
        });
        return;
      }
      if (targetId && (rawProto.type === 14 || rawProto.editedMessage)) {
        const em = rawProto.editedMessage || {};
        const editedText =
          em.conversation ??
          em.extendedTextMessage?.text ??
          em.imageMessage?.caption ??
          em.videoMessage?.caption ??
          em.documentMessage?.caption ??
          "";
        if (editedText) {
          if (msg?.key?.id) rememberSeenUpsertId(msg.key.id);
          await postMessageEvent({
            type: "edit",
            from: preRemoteJid,
            phoneNumber: prePeerPhone,
            messageId: targetId,
            text: editedText,
          });
        }
        return;
      }
    }

    const rawReact = msg.message?.reactionMessage;
    if (rawReact && rawReact.key?.id) {
      if (msg?.key?.id) rememberSeenUpsertId(msg.key.id);
      await postMessageEvent({
        type: "reaction",
        from: preRemoteJid,
        phoneNumber: prePeerPhone,
        messageId: rawReact.key.id,
        emoji: rawReact.text || "",
        fromMe: !!msg.key?.fromMe,
      });
      return;
    }

    const m = unwrapWaMessageContent(msg.message);
    if (!m) return;
    rememberWaMessage(msg);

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
      if (!msg.key?.fromMe && audioPhone) serverConfirmedTurn.delete(audioPhone);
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

    const locMsg = m?.locationMessage || m?.liveLocationMessage;
    const contactMsg = m?.contactMessage;
    const contactsArrMsg = m?.contactsArrayMessage;
    const stickerMsg = m?.stickerMessage;
    const pollMsg = m?.pollCreationMessage || m?.pollCreationMessageV3;

    const text =
      m?.conversation ??
      m?.extendedTextMessage?.text ??
      m?.imageMessage?.caption ??
      m?.videoMessage?.caption ??
      m?.documentMessage?.caption ??
      m?.buttonsMessage?.contentText ??
      m?.templateMessage?.hydratedTemplate?.hydratedContentText ??
      m?.interactiveMessage?.body?.text ??
      m?.interactiveResponseMessage?.body?.text ??
      m?.listMessage?.description ??
      m?.listMessage?.title ??
      m?.buttonsResponseMessage?.selectedDisplayText ??
      m?.templateButtonReplyMessage?.selectedDisplayText ??
      m?.listResponseMessage?.title ??
      (locMsg ? `📍 Location: ${locMsg.name || locMsg.address || `${locMsg.degreesLatitude ?? ""},${locMsg.degreesLongitude ?? ""}`}`.trim() : null) ??
      (contactMsg ? `👤 Contact: ${contactMsg.displayName || "Shared Contact"}` : null) ??
      (contactsArrMsg ? `👤 Contacts (${(contactsArrMsg.contacts || []).length})` : null) ??
      (pollMsg ? `📊 Poll: ${pollMsg.name || "Poll"}` : null) ??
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

    const hasAnyMedia = !!(audioMsg || imageMsg || videoMsg || docMsg || stickerMsg);
    if (!text && !mediaPayload && !hasAnyMedia) return;
    if (msg?.key?.id) rememberSeenUpsertId(msg.key.id);

    let effectiveText = text || "";
    if (!effectiveText) {
      if (audioMsg) {
        effectiveText = "[Voice Note]";
      } else if (imageMsg) {
        effectiveText = "[Image]";
      } else if (videoMsg) {
        effectiveText = "[Video]";
      } else if (docMsg) {
        effectiveText = `[Document: ${docMsg.fileName || "file"}]`;
      } else if (stickerMsg) {
        effectiveText = "[Sticker]";
      }
    }

    // Resolve and cache @lid <-> real phone mapping across both directions so
    // phone-sent messages in @lid threads always merge into the right customer chat.
    const sessionEntry = sessions.get(sessionId);
    const ownPhone = String(sessionEntry?.phoneNumber || phoneNumberFromJid(sock?.user?.id) || "").replace(/\D/g, "");
    let peerPhone = resolveSenderPhone(msg, sessionEntry?.contacts || null, sessionEntry?.lidToPhone || null);
    const rawRemoteJid = String(msg.key?.remoteJid || msg.key?.participant || "").trim();
    if (!peerPhone && rawRemoteJid.toLowerCase().endsWith("@lid")) {
      try {
        const mappedPn = await sock?.signalRepository?.lidMapping?.getPNForLID?.(rawRemoteJid);
        const mappedDigits = digitsFromJid(mappedPn) || String(mappedPn || "").replace(/\D/g, "");
        if (/^\d{7,15}$/.test(mappedDigits)) {
          peerPhone = mappedDigits;
          recordLidPhonePair(sessionEntry, rawRemoteJid, mappedDigits);
        }
      } catch (_) {}
    } else if (peerPhone && rawRemoteJid.toLowerCase().endsWith("@lid")) {
      recordLidPhonePair(sessionEntry, rawRemoteJid, peerPhone);
    }

    const quoteCtx = extractContextInfoFromMessage(m);
    const msgKeyJson = buildMinimalMsgKeyJson(msg.key);

    if (msg.key?.fromMe) {
      const remoteJid = rawRemoteJid;
      const remoteDigits = String(phoneNumberFromJid(remoteJid) || "").replace(/\D/g, "");
      if (!remoteJid) return;
      // Skip "Message Yourself" notes so personal notes don't create customer threads.
      if (ownPhone && ((peerPhone && peerPhone === ownPhone) || (remoteDigits && remoteDigits === ownPhone && !remoteJid.toLowerCase().endsWith("@lid")))) {
        return;
      }
      if (isEchoOfBridgeSend(msg, effectiveText, !!mediaPayload)) {
        return;
      }
      clearInboundForPhone(peerPhone || remoteDigits);
      await reportOutgoing(
        sessionId,
        remoteJid,
        effectiveText,
        msg.key?.id ?? null,
        "phone",
        peerPhone,
        mediaPayload,
        msgTs > 0 ? msgTs : Math.floor(Date.now() / 1000),
        { ...quoteCtx, msgKeyJson }
      );
      return;
    }

    // Ask RMS if we should forward this to AI, or if a human took over.
    const senderJid = msg.key.participant || msg.key.remoteJid;
    const incomingPhone = String(senderJid || "").split("@")[0].split(":")[0].replace(/^\+/, "").trim();
    if (incomingPhone && !forceSyncOnly) serverConfirmedTurn.delete(incomingPhone);

    const syncOnly = forceSyncOnly || (isAppend && msgTs > 0 && ageSec > 1800);
    if (!syncOnly) {
      const phoneKey = peerPhone || incomingPhone;
      recordInboundForPhone(phoneKey, msg, effectiveText);
      if (incomingPhone && incomingPhone !== phoneKey) {
        recordInboundForPhone(incomingPhone, msg, effectiveText);
      }
      console.log(`[BRIDGE] inbound type=${isAppend ? "append" : "notify"} from=${senderJid} peer=${peerPhone || "-"} id=${msg.key?.id || ""}`);
    }

    let aiContextPrefix = "";
    let syncedToBackend = false;
    const incomingPayload = JSON.stringify({
      sessionId,
      from: senderJid,
      name: msg.pushName || "",
      phoneNumber: peerPhone,
      text: effectiveText,
      messageId: msg.key.id,
      timestamp: msgTs > 0 ? msgTs : Math.floor(Date.now() / 1000),
      media: mediaPayload,
      syncOnly,
      ...(quoteCtx.quotedId ? quoteCtx : {}),
      ...(msgKeyJson ? { msgKeyJson } : {}),
    });
    const retryDelays = [0, 350, 800, 1500, 2500, 4000];
    for (let attempt = 0; attempt < retryDelays.length; attempt++) {
      if (retryDelays[attempt] > 0) {
        await new Promise(r => setTimeout(r, retryDelays[attempt]));
      }
      try {
        const resp = await fetch(`${getBackendUrl()}/api/v1/ai/incoming`, {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: incomingPayload,
          ...(typeof AbortSignal !== "undefined" && typeof AbortSignal.timeout === "function" ? { signal: AbortSignal.timeout(5000) } : {}),
        });
        if (resp.ok) {
          syncedToBackend = true;
          const data = await resp.json();
          if (data.handling === "STAFF_HANDLING" || syncOnly) {
            console.log(`[BRIDGE] synced->RMS (${data.handling || "OK"}, syncOnly=${syncOnly}, skipped AI) for ${senderJid}`);
            if (!syncOnly) markReadAsync(sock, msg.key, sessionId);
            if (syncOnly && data.handling !== "STAFF_HANDLING" && data.unanswered) {
              scheduleUnansweredCatchup(sessionId, 1200);
            }
            return;
          }
          if (data.menu_flyer_action === "send_preview") {
            const plan = { workspaces: Array.isArray(data.menu_flyer_workspaces) ? data.menu_flyer_workspaces : [], ts: Date.now() };
            if (incomingPhone) pendingMenuFlyerTurn.set(incomingPhone, plan);
            if (peerPhone && peerPhone !== incomingPhone) pendingMenuFlyerTurn.set(peerPhone, plan);
          }
          if (typeof data.ai_context === "string" && data.ai_context.trim()) {
            aiContextPrefix = data.ai_context.trim();
          }
          break;
        }
        if (resp.status >= 400 && resp.status < 500) {
          syncedToBackend = true;
          break;
        }
      } catch (err) {
        if (attempt === retryDelays.length - 1) {
          logger.error("Failed to sync message with RMS: " + err);
          reportToServer("error", `failed to sync inbound message from ${senderJid} with RMS`, err);
        }
      }
    }

    if (!syncedToBackend) {
      // Backend unreachable (restarting / busy): keep the message on disk and replay it
      // until RMS accepts it so it always appears in the AI Assistant chat.
      enqueueBackendPost("/api/v1/ai/incoming", incomingPayload);
    }

    if (!syncOnly) {
      markReadAsync(sock, msg.key, sessionId);
    }

    if (syncOnly) return;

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
      timestamp: msgTs > 0 ? msgTs : Math.floor(Date.now() / 1000),
    });
  }

  const handleHistorySyncPayload = async ({ contacts, messages } = {}) => {
    const entry = sessions.get(sessionId);
    if (!entry) return;
    if (Array.isArray(contacts)) {
      for (const c of contacts) indexContact(entry, c);
    }
    if (Array.isArray(messages) && messages.length > 0) {
      // Sync recent phone-sent & inbound messages (last 24h) before running unanswered catch-up.
      const nowSec = Math.floor(Date.now() / 1000);
      const recent = messages
        .filter(m => {
          const ts = Number(m?.messageTimestamp?.low ?? m?.messageTimestamp ?? m?.messageTimestamp?.toNumber?.() ?? 0);
          return ts === 0 || (nowSec - ts) <= 24 * 3600;
        })
        .sort((a, b) => Number(a?.messageTimestamp?.low ?? a?.messageTimestamp ?? 0) - Number(b?.messageTimestamp?.low ?? b?.messageTimestamp ?? 0))
        .slice(-200);
      for (const m of recent) {
        try {
          await processSingleWhatsAppMessage(m, { isAppend: true, forceSyncOnly: true });
        } catch (err) {
          logger.warn("history sync message error: " + (err?.message || err));
        }
      }
    }
    scheduleUnansweredCatchup(sessionId, 1000);
  };

  // Contacts and recent history arrive on link/reconnect (`messaging-history.set` or
  // explicit fromMe historySyncNotification inside `messages.upsert`)
  // and incrementally afterwards (`contacts.upsert`, `contacts.update`, `lid-mapping.update`).
  sock.ev.on("messaging-history.set", handleHistorySyncPayload);

  sock.ev.on("contacts.upsert", (contacts) => {
    const entry = sessions.get(sessionId);
    if (!entry || !Array.isArray(contacts)) return;
    for (const c of contacts) indexContact(entry, c);
  });

  sock.ev.on("contacts.update", (updates) => {
    const entry = sessions.get(sessionId);
    if (!entry || !Array.isArray(updates)) return;
    for (const u of updates) {
      if (!u.id) continue;
      const key = String(u.id).toLowerCase();
      const existing = entry.contacts.get(key) || { id: u.id };
      const merged = { ...existing, ...u };
      indexContact(entry, merged);
    }
  });

  sock.ev.on("lid-mapping.update", (mapping) => {
    const entry = sessions.get(sessionId);
    if (!entry || !mapping) return;
    const pairs = Array.isArray(mapping) ? mapping : [mapping];
    for (const p of pairs) {
      if (p?.lid && p?.pn) recordLidPhonePair(entry, p.lid, p.pn);
    }
  });

  sock.ev.on("messages.upsert", async ({ messages, type }) => {
    if (type !== "notify" && type !== "append") return;
    const isAppend = type === "append";
    for (const msg of (messages || [])) {
      try {
        const histNotif = getHistoryMsg?.(msg?.message);
        if (histNotif && msg?.key?.fromMe && typeof downloadAndProcessHistorySyncNotification === "function") {
          downloadAndProcessHistorySyncNotification(histNotif, { logger })
            .then((data) => handleHistorySyncPayload(data))
            .catch((histErr) => logger.warn("async history sync download error: " + (histErr?.message || histErr)));
        }
        await processSingleWhatsAppMessage(msg, { isAppend, forceSyncOnly: false });
      } catch (err) {
        console.error(`[BRIDGE] messages.upsert item error (${msg?.key?.id || ""}):`, err?.message || err);
        reportToServer("error", `messages.upsert processing failed for ${msg?.key?.remoteJid || ""}`, err);
      }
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
  if (!disabled && entry.status === "open" && !isSocketActuallyOpen(entry)) {
    console.warn(`[BRIDGE] /status detected closed underlying WS for ${req.params.id}; auto-reconnecting`);
    entry.status = "connecting";
    entry.connectingSince = Date.now();
    startSession(req.params.id, { forceNewSocket: true }).catch(() => {});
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
 *  stays complete. Retries briefly on transient failure so phone replies are never skipped. */
async function reportOutgoing(sessionId, to, text, messageId, source, phoneNumber = "", media = null, timestamp = 0, extras = {}) {
  const payloadStr = JSON.stringify({
    sessionId,
    to,
    text,
    messageId,
    timestamp: timestamp || Math.floor(Date.now() / 1000),
    source: source || "ai",
    ...(phoneNumber ? { phoneNumber } : {}),
    ...(media ? { media } : {}),
    ...(extras?.quotedId ? { quotedId: extras.quotedId } : {}),
    ...(extras?.quotedText ? { quotedText: extras.quotedText } : {}),
    ...(extras?.quotedSender ? { quotedSender: extras.quotedSender } : {}),
    ...(extras?.msgKeyJson ? { msgKeyJson: extras.msgKeyJson } : {}),
  });
  const delays = [0, 500, 1500];
  for (let attempt = 0; attempt < delays.length; attempt++) {
    if (delays[attempt] > 0) {
      await new Promise(r => setTimeout(r, delays[attempt]));
    }
    try {
      const resp = await fetch(`${getBackendUrl()}/api/v1/ai/outgoing`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: payloadStr,
      });
      if (resp.ok || (resp.status >= 400 && resp.status < 500)) {
        return;
      }
    } catch (err) {
      if (attempt === delays.length - 1) {
        logger.error("Failed to report outgoing message to RMS: " + err);
      }
    }
  }
  enqueueBackendPost("/api/v1/ai/outgoing", payloadStr);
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
  const { to, fallbackTo, text, source, media, dedupeAiTurn, orderId: explicitOrderId, quoted } = req.body;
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
  const quoteDirective = extractQuoteDirective(cleaned.text);
  if (quoteDirective.quoteId) {
    cleaned.text = quoteDirective.cleanText;
    if (!cleaned.text) cleaned.empty = true;
  }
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
        const normImg = await ensureWhatsAppImageBuffer(buffer, mime);
        sendContent = {
          image: normImg.buffer,
          caption: cleaned.text || undefined,
          mimetype: normImg.mimetype || 'image/jpeg',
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

    const destJid = resolveMediaDestJid(entry, to);
    const fallbackDestJid = resolveLidFallbackJid(entry, destJid, fallbackTo);
    const timeoutMs = (media && media.base64) ? 45000 : 10000;

    // Resolve optional quoted/tagged reply target (explicit staff swipe-reply, AI [[QUOTE:id]], or multi-message burst).
    let baileysQuoted = undefined;
    let quoteMeta = { quotedId: "", quotedText: "", quotedSender: "" };
    if (quoted && (quoted.id || quoted.key?.id)) {
      baileysQuoted = buildBaileysQuotedObject(quoted, destJid);
      quoteMeta = {
        quotedId: String(quoted.id || quoted.key?.id || ""),
        quotedText: String(quoted.text || ""),
        quotedSender: String(quoted.sender || ""),
      };
    } else if (quoteDirective.quoteId) {
      const targetMsg = waMsgCache.get(quoteDirective.quoteId) ||
        (recentInboundByPhone.get(cleanPhone) || []).find((x) => x.id === quoteDirective.quoteId)?.msg;
      if (targetMsg) {
        baileysQuoted = targetMsg;
        const innerTxt =
          targetMsg.message?.conversation ||
          targetMsg.message?.extendedTextMessage?.text ||
          targetMsg.message?.imageMessage?.caption ||
          "[Message]";
        quoteMeta = {
          quotedId: quoteDirective.quoteId,
          quotedText: String(innerTxt).slice(0, 220),
          quotedSender: cleanPhone,
        };
      }
    } else if (!source || source === "ai") {
      const recentBurst = (recentInboundByPhone.get(cleanPhone) || []).filter((x) => Date.now() - x.ts < 2 * 60 * 1000);
      if (recentBurst.length >= 2) {
        const lastIn = recentBurst[recentBurst.length - 1];
        if (lastIn?.msg) {
          baileysQuoted = lastIn.msg;
          quoteMeta = {
            quotedId: lastIn.id,
            quotedText: String(lastIn.text || "[Message]").slice(0, 220),
            quotedSender: cleanPhone,
          };
        }
      }
    }
    clearInboundForPhone(cleanPhone);

    // Deliver uploaded visual menu flyers first when this turn was flagged as a general menu inquiry.
    const flyerPlan = (!source || source === "ai") && !media ? pendingMenuFlyerTurn.get(cleanPhone) : null;
    if (flyerPlan && (Date.now() - flyerPlan.ts) < 90000) {
      pendingMenuFlyerTurn.delete(cleanPhone);
      try {
        const wsParam = Array.isArray(flyerPlan.workspaces) && flyerPlan.workspaces.length > 0
          ? `?workspaces=${encodeURIComponent(flyerPlan.workspaces.join(","))}`
          : "";
        const bundleResp = await fetch(`${getBackendUrl()}/api/v1/ai/menu-flyers/bundle${wsParam}`);
        if (bundleResp.ok) {
          const bundleData = await bundleResp.json();
          const flyers = Array.isArray(bundleData?.flyers) ? bundleData.flyers : [];
          const flyerDest = destJid;
          let flyersDelivered = 0;
          let lastFlyerSent = null;
          let lastFlyerUsedJid = flyerDest;
          for (let fi = 0; fi < flyers.length; fi++) {
            const f = flyers[fi];
            if (!f?.base64) continue;
            const rawBuf = Buffer.from(f.base64, "base64");
            const normFlyer = await ensureWhatsAppImageBuffer(rawBuf, f.mimetype || "image/jpeg");
            const flyerCaption = f.caption || "";
            const flyerSendOpts = fi === 0 && baileysQuoted ? { quoted: baileysQuoted } : {};
            const { sent: sentFlyer, usedJid: flyerUsedJid } = await sendMessageWithFallback(
              entry,
              flyerDest,
              fallbackDestJid,
              {
                image: normFlyer.buffer,
                mimetype: normFlyer.mimetype || "image/jpeg",
                ...(flyerCaption ? { caption: flyerCaption } : {}),
              },
              flyerSendOpts,
              45000,
              flyerCaption,
              true
            );
            if (!sentFlyer?.key?.id) {
              logger.warn({ flyerDest, fi }, "menu flyer send returned no WhatsApp message id; skipping transcript echo");
              continue;
            }
            flyersDelivered++;
            lastFlyerSent = sentFlyer;
            lastFlyerUsedJid = flyerUsedJid || flyerDest;
            rememberWaMessage(sentFlyer);
            noteBridgeSentId(sentFlyer?.key?.id);
            const normBase64 = normFlyer.buffer.toString("base64");
            const normFile = (f.name || "menu_flyer").replace(/\.[^.]+$/, "") + (normFlyer.mimetype === "image/png" ? ".png" : ".jpg");
            await reportOutgoing(
              req.params.id,
              lastFlyerUsedJid || to,
              flyerCaption || "[Menu Flyer]",
              sentFlyer?.key?.id ?? null,
              "ai",
              "",
              { mimetype: normFlyer.mimetype || "image/jpeg", base64: normBase64, filename: normFile },
              Math.floor(Date.now() / 1000) + fi,
              {
                ...(fi === 0 ? quoteMeta : {}),
                msgKeyJson: buildMinimalMsgKeyJson(sentFlyer?.key),
              }
            ).catch(() => {});
            await new Promise((r) => setTimeout(r, 150));
          }
          if (flyersDelivered > 0) {
            // The flyer caption(s) already include the menu title and single "Reply *full menu*..." prompt
            // on/after the flyers, so suppress the redundant AI follow-up text ("Here's our menu flyer...").
            return res.json({
              ok: true,
              messageId: lastFlyerSent?.key?.id ?? null,
              msgKeyJson: buildMinimalMsgKeyJson(lastFlyerSent?.key),
              deliveredTo: lastFlyerUsedJid,
              segments: flyersDelivered,
              flyerOnly: true,
            });
          }
        }
      } catch (flyerErr) {
        logger.warn({ flyerErr }, "menu flyer bundle delivery failed; falling back to text reply");
      }
    }

    const textChunks = (!media || !media.base64) && source !== "staff" && source !== "phone"
      ? splitLongMenuIntoSegments(cleaned.text)
      : [cleaned.text];

    let lastSent = null;
    let lastMsgKeyJson = "";
    let lastUsedJid = destJid;
    for (let idx = 0; idx < textChunks.length; idx++) {
      const chunkText = textChunks[idx];
      const chunkContent = (media && media.base64 && idx === 0)
        ? sendContent
        : { text: chunkText };
      const sendOpts = (idx === 0 && baileysQuoted) ? { quoted: baileysQuoted } : {};
      const sendResult = await sendMessageWithFallback(
        entry,
        destJid,
        fallbackDestJid,
        chunkContent,
        sendOpts,
        timeoutMs,
        chunkText,
        !!(media && media.base64 && idx === 0)
      );
      lastSent = sendResult.sent;
      lastUsedJid = sendResult.usedJid || destJid;
      rememberWaMessage(lastSent);
      lastMsgKeyJson = buildMinimalMsgKeyJson(lastSent?.key);
      noteBridgeSentId(lastSent?.key?.id);
      if (source !== 'staff') {
        await reportOutgoing(
          req.params.id,
          lastUsedJid || to,
          chunkText,
          lastSent?.key?.id ?? null,
          source,
          "",
          null,
          Math.floor(Date.now() / 1000) + idx,
          {
            ...(idx === 0 ? quoteMeta : {}),
            msgKeyJson: lastMsgKeyJson,
          }
        ).catch(err => {
          logger.error('Non-blocking reportOutgoing error: ' + err);
        });
      }
      if (idx + 1 < textChunks.length) {
        await new Promise((r) => setTimeout(r, 150));
      }
    }
    if (markServerConfirmedOrderId && cleanPhone) {
      serverConfirmedTurn.set(cleanPhone, {
        orderId: markServerConfirmedOrderId,
        at: Date.now(),
        messageId: lastSent?.key?.id ?? null,
      });
    }
    res.json({
      ok: true,
      messageId: lastSent?.key?.id ?? null,
      msgKeyJson: lastMsgKeyJson,
      deliveredTo: lastUsedJid,
      segments: textChunks.length,
    });
  } catch (err) {
    logger.error(err);
    reportToServer("error", `WhatsApp send failed to ${to}`, err);
    res.status(500).json({ error: String(err) });
  }
});

// Delete a message for everyone on WhatsApp.
app.post("/sessions/:id/delete-message", async (req, res) => {
  const entry = sessions.get(req.params.id);
  if (!entry || entry.status !== "open") {
    return res.status(409).json({ error: "session not connected" });
  }
  const { to, key } = req.body || {};
  if (!to || !key?.id) {
    return res.status(400).json({ error: "to and key.id are required" });
  }
  try {
    const destJid = jidNormalizedUser(String(key.remoteJid || to));
    await entry.sock.sendMessage(destJid, {
      delete: {
        remoteJid: destJid,
        fromMe: key.fromMe !== false,
        id: String(key.id),
        ...(key.participant ? { participant: key.participant } : {}),
      },
    });
    res.json({ ok: true });
  } catch (err) {
    logger.error({ err }, "delete-message failed");
    res.status(500).json({ error: String(err) });
  }
});

// React to a message with an emoji (or "" to remove reaction).
app.post("/sessions/:id/react", async (req, res) => {
  const entry = sessions.get(req.params.id);
  if (!entry || entry.status !== "open") {
    return res.status(409).json({ error: "session not connected" });
  }
  const { to, key, emoji } = req.body || {};
  if (!to || !key?.id) {
    return res.status(400).json({ error: "to and key.id are required" });
  }
  try {
    const destJid = jidNormalizedUser(String(key.remoteJid || to));
    await entry.sock.sendMessage(destJid, {
      react: {
        text: String(emoji || ""),
        key: {
          remoteJid: destJid,
          fromMe: !!key.fromMe,
          id: String(key.id),
          ...(key.participant ? { participant: key.participant } : {}),
        },
      },
    });
    res.json({ ok: true });
  } catch (err) {
    logger.error({ err }, "react failed");
    res.status(500).json({ error: String(err) });
  }
});

// Edit an outgoing text message on WhatsApp.
app.post("/sessions/:id/edit-message", async (req, res) => {
  const entry = sessions.get(req.params.id);
  if (!entry || entry.status !== "open") {
    return res.status(409).json({ error: "session not connected" });
  }
  const { to, key, text } = req.body || {};
  if (!to || !key?.id || !text) {
    return res.status(400).json({ error: "to, key.id, and text are required" });
  }
  try {
    const destJid = jidNormalizedUser(String(key.remoteJid || to));
    await entry.sock.sendMessage(destJid, {
      text: String(text),
      edit: {
        remoteJid: destJid,
        fromMe: key.fromMe !== false,
        id: String(key.id),
        ...(key.participant ? { participant: key.participant } : {}),
      },
    });
    res.json({ ok: true });
  } catch (err) {
    logger.error({ err }, "edit-message failed");
    res.status(500).json({ error: String(err) });
  }
});

// Reject an incoming ringing WhatsApp call cleanly from POS / Android / Desktop.
app.post("/sessions/:id/reject-call", async (req, res) => {
  const entry = sessions.get(req.params.id);
  if (!entry || entry.status !== "open") {
    return res.status(409).json({ error: "session not connected" });
  }
  const { callId, from } = req.body || {};
  if (!callId || !from) {
    return res.status(400).json({ error: "callId and from are required" });
  }
  try {
    await entry.sock.rejectCall(String(callId), jidNormalizedUser(String(from)));
    res.json({ ok: true });
  } catch (err) {
    logger.error({ err }, "reject-call failed");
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

app.post("/internal/menu-segments-refresh", async (_req, res) => {
  const ok = await refreshInventoryMenuMeta();
  res.json({ ok, count: inventoryMenuMeta.size });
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

let lastWatchdogTick = Date.now();
let backendEverSeen = false;
let backendLossStrikes = 0;
let watchdogRunning = false;

async function waitForBackendReady(maxWaitMs = 8000) {
  const deadline = Date.now() + maxWaitMs;
  while (Date.now() < deadline) {
    try {
      const resp = await fetch(`${getBackendUrl()}/api/v1/health`, {
        ...(typeof AbortSignal !== "undefined" && typeof AbortSignal.timeout === "function"
          ? { signal: AbortSignal.timeout(1200) }
          : {}),
      });
      if (resp.ok) {
        backendEverSeen = true;
        backendLossStrikes = 0;
        return true;
      }
    } catch (_) {}
    await new Promise((r) => setTimeout(r, 250));
  }
  return false;
}

async function runBridgeWatchdog() {
  if (watchdogRunning) return;
  watchdogRunning = true;
  try {
    const now = Date.now();
    const wakeJump = (now - lastWatchdogTick) > 45000;
    lastWatchdogTick = now;

    try {
      const resp = await fetch(`${getBackendUrl()}/api/v1/health`, {
        ...(typeof AbortSignal !== "undefined" && typeof AbortSignal.timeout === "function"
          ? { signal: AbortSignal.timeout(2500) }
          : {}),
      });
      if (resp.ok) {
        backendEverSeen = true;
        backendLossStrikes = 0;
      }
    } catch (_) {
      if (backendEverSeen && process.env.BRIDGE_EXIT_ON_BACKEND_LOSS === "1") {
        backendLossStrikes++;
        if (backendLossStrikes >= 4) {
          console.warn("[BRIDGE] backend unreachable after repeated checks — closing WhatsApp sockets and exiting");
          for (const [, e] of sessions) {
            try { if (e?.bufferFlushTimer) clearInterval(e.bufferFlushTimer); } catch (_) {}
            try { await e?.sock?.end?.(new Error("backend closed")); } catch (_) {}
          }
          process.exit(0);
          return;
        }
      }
    }

    const sessionIds = new Set([DEFAULT_SESSION_ID, ...sessions.keys()]);
    for (const id of sessionIds) {
      if (isManuallyDisabled(id)) continue;
      const entry = sessions.get(id);
      if (!entry || entry.status === "closed" || entry.status === "close") {
        startSession(id).catch(() => {});
        continue;
      }
      if (entry.status === "connecting" && !entry.qr_text && (now - (entry.connectingSince || 0)) > 45000) {
        console.warn(`[BRIDGE] watchdog: session ${id} stuck connecting > 45s; restarting socket`);
        startSession(id, { forceNewSocket: true }).catch(() => {});
        continue;
      }
      if (entry.status === "open") {
        if (!isSocketActuallyOpen(entry)) {
          console.warn(`[BRIDGE] watchdog: session ${id} underlying WS closed; reconnecting`);
          startSession(id, { forceNewSocket: true }).catch(() => {});
          continue;
        }
        try {
          await Promise.race([
            (async () => {
              await entry.sock.sendPresenceUpdate?.("available");
              if (wakeJump) {
                await sendActivePresenceWake(entry.sock);
              }
            })(),
            new Promise((_, reject) => setTimeout(() => reject(new Error("socket health probe timed out")), 8000)),
          ]);
          entry.probeFailures = 0;
          await triggerUnansweredCatchup(id);
        } catch (err) {
          entry.probeFailures = (entry.probeFailures || 0) + 1;
          console.warn(`[BRIDGE] watchdog probe failed for ${id} (failures=${entry.probeFailures}, wake=${wakeJump}): ${err?.message || err}`);
          if (wakeJump || entry.probeFailures >= 2) {
            entry.probeFailures = 0;
            startSession(id, { forceNewSocket: true }).catch(() => {});
          }
        }
      }
    }
  } finally {
    watchdogRunning = false;
  }
}

function onListening() {
  console.log(`[BRIDGE] listening on 127.0.0.1:${PORT}`);
  // Warm up menu section overrides asynchronously and refresh periodically without delaying sends.
  setTimeout(() => { void refreshInventoryMenuMeta(); }, 800);
  setInterval(() => { void refreshInventoryMenuMeta(); }, 30000).unref?.();
  // Wait briefly for RMS backend readiness on cold startup before dialling WhatsApp.
  setTimeout(async () => {
    await waitForBackendReady(8000);
    await autoStartSessions();
  }, 500);
  setInterval(() => { void runBridgeWatchdog(); }, 20000).unref?.();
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