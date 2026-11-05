/**
 * refundOutbox.js — durable, manager-authorized refund outbox.
 *
 * Only manager/admin sessions may queue a refund while offline. The manager
 * PIN is deliberately NOT persisted: the JWT role is the authorization on
 * replay. A queued refund is retried with the same Idempotency-Key until the
 * server confirms it, so a lost response can never refund an item twice.
 */
import { refundTransaction } from './api.js';
import { getToken, hasRole } from './auth.js';
import { safeGetStorage, safeSetStorage } from './utils/storage.js';

const STORAGE_KEY = 'rms_refund_outbox';
let flushing = false;

function readQueue() {
  try {
    const raw = safeGetStorage(STORAGE_KEY);
    const parsed = raw ? JSON.parse(raw) : [];
    return Array.isArray(parsed) ? parsed : [];
  } catch (_) {
    return [];
  }
}

function writeQueue(queue) {
  try {
    safeSetStorage(STORAGE_KEY, JSON.stringify(queue));
  } catch (err) {
    console.error('[RefundOutbox] Failed to persist queue:', err);
  }
}

export function canQueueRefundOffline() {
  return hasRole('MANAGER', 'SUPERADMIN', 'ADMIN');
}

export function queueRefund(transactionId, payload, idempotencyKey) {
  if (!canQueueRefundOffline()) return false;
  if (!transactionId || !idempotencyKey) return false;

  const queue = readQueue();
  if (queue.some(entry => entry.idempotencyKey === idempotencyKey)) return true;

  // Never persist a manager PIN. A manager/admin JWT authorizes replay.
  const { managerPin, ...safePayload } = payload || {};
  queue.push({
    transactionId,
    payload: { ...safePayload, managerPin: '', idempotency_key: idempotencyKey },
    idempotencyKey,
    queuedAt: Date.now(),
    attempts: 0
  });
  writeQueue(queue);
  console.warn('[RefundOutbox] Refund queued for sync:', transactionId);
  return true;
}

export function refundQueueDepth() {
  return readQueue().length;
}

/**
 * Clear queued refunds. Wipes all entries when workspaceId is 'ALL' or empty.
 * Otherwise removes only entries that match the given workspace_id.
 */
export function clearRefundQueue(workspaceId) {
  const wsUpper = workspaceId ? workspaceId.toUpperCase().trim() : 'ALL';
  if (!wsUpper || wsUpper === 'ALL' || wsUpper === 'GLOBAL') {
    writeQueue([]);
    console.info('[RefundOutbox] Cleared all queued refunds (wipe).');
    return;
  }
  const queue = readQueue();
  const filtered = queue.filter(entry => {
    const ews = (entry.payload && entry.payload.workspace_id) ? entry.payload.workspace_id.toUpperCase() : '';
    return ews && ews !== wsUpper;
  });
  writeQueue(filtered);
  console.info(`[RefundOutbox] Cleared refund queue for workspace ${wsUpper}.`);
}

export async function flushRefundQueue() {
  if (flushing || !getToken()) return;
  flushing = true;
  try {
    const queue = readQueue();
    if (!queue.length) return;
    const remaining = [];

    for (const entry of queue) {
      if (!canQueueRefundOffline()) {
        // A different, non-manager user is logged in. Keep the entry for the
        // next manager session rather than dropping a financial request.
        remaining.push(entry);
        continue;
      }
      try {
        await refundTransaction(entry.transactionId, entry.payload, {
          headers: { 'Idempotency-Key': entry.idempotencyKey }
        });
      } catch (err) {
        const status = Number(err?.status || 0);
        const message = String(err?.message || '');
        if (status === 409 && !/being processed/i.test(message)) {
          continue; // already committed
        }
        if (status === 400 || status === 403 || status === 404) {
          console.error('[RefundOutbox] Dropping rejected refund:', message);
          continue;
        }
        remaining.push({ ...entry, attempts: (entry.attempts || 0) + 1 });
      }
    }

    writeQueue(remaining);
  } finally {
    flushing = false;
  }
}
