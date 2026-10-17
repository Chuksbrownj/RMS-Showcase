/**
 * frontend/js/utils/storage.js
 * Centralized, safe, auto-pruning wrapper for localStorage.
 */

const memoryStorageFallback = new Map();

/**
 * Parses JSON safely. Returns null if invalid.
 */
function parseSafe(val) {
  try {
    return JSON.parse(val);
  } catch (e) {
    return null;
  }
}

/**
 * Trims an array if it's larger than maxLen.
 * If a filterFn is provided, it only prunes elements that match the filter (e.g. completed, settled).
 */
function pruneArray(val, maxLen, pruneConditionFn = null) {
  const arr = parseSafe(val);
  if (!Array.isArray(arr) || arr.length <= maxLen) return val;

  if (!pruneConditionFn) {
    return JSON.stringify(arr.slice(arr.length - maxLen));
  }

  // We have a condition. We separate items into 'mustKeep' and 'canPrune'.
  const mustKeep = [];
  const canPrune = [];
  for (let i = 0; i < arr.length; i++) {
    if (pruneConditionFn(arr[i])) {
      canPrune.push(arr[i]);
    } else {
      mustKeep.push(arr[i]);
    }
  }

  // If even keeping the mustKeep items exceeds or equals maxLen, we just keep mustKeep (or slice it, but usually we don't prune active ones).
  // The prompt says "never prune active/pending". So we keep all mustKeep.
  // We only keep the newest of the canPrune items to fill up to maxLen (if maxLen > mustKeep.length).
  const spacesLeft = Math.max(0, maxLen - mustKeep.length);
  const prunedAllowed = canPrune.slice(Math.max(0, canPrune.length - spacesLeft));
  
  // Recombine them. To maintain some order, we could sort, but usually we just append.
  // We should preserve original order. 
  // A simpler way: loop backwards, keep if mustKeep, or if we still have spacesLeft.
  const finalArr = [];
  let allowedRemaining = spacesLeft;
  for (let i = arr.length - 1; i >= 0; i--) {
    const item = arr[i];
    if (!pruneConditionFn(item)) {
      finalArr.unshift(item); // prepend
    } else if (allowedRemaining > 0) {
      finalArr.unshift(item);
      allowedRemaining--;
    }
  }

  return JSON.stringify(finalArr);
}

/**
 * Auto-caps unbounded arrays before writing.
 */
function applyPruningRule(key, value) {
  if (key === 'rms_staff_audit_log') {
    return pruneArray(value, 300);
  }
  if (key === 'rms_transactions') {
    // keep latest 200 settled transactions (never prune PENDING or HELD orders)
    // Assuming transactions have a `status` field. (e.g., 'PAID', 'COMPLETED', etc.)
    // If status is PENDING or HELD, we do NOT prune.
    return pruneArray(value, 200, (tx) => {
      const st = tx && tx.status ? tx.status.toUpperCase() : '';
      return st !== 'PENDING' && st !== 'HELD';
    });
  }
  if (key === 'rms_kds_tickets') {
    // keep latest 100 completed/rejected tickets (never prune active KDS tickets)
    // Active usually means status !== 'COMPLETED' && status !== 'REJECTED' && status !== 'CANCELLED'
    return pruneArray(value, 100, (ticket) => {
      const st = ticket && ticket.status ? ticket.status.toUpperCase() : '';
      return st === 'COMPLETED' || st === 'REJECTED' || st === 'CANCELLED';
    });
  }
  if (key === 'rms_notifications_persist') {
    return pruneArray(value, 100);
  }
  return value;
}

function internalSet(key, value) {
  const prunedValue = applyPruningRule(key, value);
  if (typeof localStorage !== 'undefined') {
    localStorage.setItem(key, prunedValue);
    memoryStorageFallback.delete(key);
  } else {
    memoryStorageFallback.set(key, prunedValue);
  }
}

function emergencyPrune() {
  if (typeof localStorage === 'undefined') return;
  // Aggressively trim bounded logs and lists to free up quota immediately
  try {
    const auditVal = localStorage.getItem('rms_staff_audit_log');
    if (auditVal) localStorage.setItem('rms_staff_audit_log', pruneArray(auditVal, 50));
  } catch(e) {}

  try {
    const notifVal = localStorage.getItem('rms_notifications_persist');
    if (notifVal) localStorage.setItem('rms_notifications_persist', pruneArray(notifVal, 30));
  } catch(e) {}

  try {
    const txVal = localStorage.getItem('rms_transactions');
    if (txVal) {
      // Cut settled transactions to 50 (never prune PENDING or HELD orders)
      localStorage.setItem('rms_transactions', pruneArray(txVal, 50, (tx) => {
        const st = tx && tx.status ? tx.status.toUpperCase() : '';
        return st !== 'PENDING' && st !== 'HELD';
      }));
    }
  } catch(e) {}

  try {
    const kdsVal = localStorage.getItem('rms_kds_tickets');
    if (kdsVal) {
      // Cut settled KDS tickets to 30 (never prune active/in-progress tickets)
      localStorage.setItem('rms_kds_tickets', pruneArray(kdsVal, 30, (ticket) => {
        const st = ticket && ticket.status ? ticket.status.toUpperCase() : '';
        return st === 'COMPLETED' || st === 'REJECTED' || st === 'CANCELLED';
      }));
    }
  } catch(e) {}
}

export function safeSetStorage(key, value) {
  try {
    internalSet(key, value);
  } catch (err) {
    if (err.name === 'QuotaExceededError' || err.code === 22) {
      emergencyPrune();
      try {
        internalSet(key, value);
      } catch (retryErr) {
        console.warn(`[Storage] Fallback to memory for ${key}`);
        memoryStorageFallback.set(key, applyPruningRule(key, value));
      }
    } else {
      console.warn(`[Storage] Fallback to memory for ${key}`);
      memoryStorageFallback.set(key, applyPruningRule(key, value));
    }
  }
}

export function safeGetStorage(key) {
  try {
    if (memoryStorageFallback.has(key)) {
      return memoryStorageFallback.get(key);
    }
    if (typeof localStorage !== 'undefined') {
      return localStorage.getItem(key);
    }
    return null;
  } catch (err) {
    return memoryStorageFallback.get(key) || null;
  }
}

export function safeRemoveStorage(key) {
  memoryStorageFallback.delete(key);
  try {
    if (typeof localStorage !== 'undefined') {
      localStorage.removeItem(key);
    }
  } catch (err) {}
}

// Expose globally for inline scripts or legacy code if needed
if (typeof window !== 'undefined') {
  window.safeSetStorage = safeSetStorage;
  window.safeGetStorage = safeGetStorage;
  window.safeRemoveStorage = safeRemoveStorage;
}
