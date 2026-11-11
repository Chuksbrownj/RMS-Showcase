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

  const mustKeep = [];
  for (let i = 0; i < arr.length; i++) {
    if (!pruneConditionFn(arr[i])) {
      mustKeep.push(arr[i]);
    }
  }

  const spacesLeft = Math.max(0, maxLen - mustKeep.length);
  const finalArr = [];
  let allowedRemaining = spacesLeft;
  for (let i = arr.length - 1; i >= 0; i--) {
    const item = arr[i];
    if (!pruneConditionFn(item)) {
      finalArr.unshift(item);
    } else if (allowedRemaining > 0) {
      finalArr.unshift(item);
      allowedRemaining--;
    }
  }

  return JSON.stringify(finalArr);
}

/**
 * Auto-caps unbounded arrays and store state objects before writing to localStorage.
 * Full historical records remain persisted in the backend SQLite database.
 */
function pruneTransactionsPayload(value, maxLen) {
  const parsed = parseSafe(value);
  if (!parsed) return value;
  const isPaidOrSettled = (tx) => {
    const st = tx && tx.status ? String(tx.status).toUpperCase() : '';
    return st !== 'PENDING' && st !== 'HELD';
  };
  if (Array.isArray(parsed)) {
    return pruneArray(value, maxLen, isPaidOrSettled);
  }
  if (parsed && Array.isArray(parsed.transactions)) {
    if (parsed.transactions.length <= maxLen) return value;
    const prunedArrStr = pruneArray(JSON.stringify(parsed.transactions), maxLen, isPaidOrSettled);
    const prunedArr = parseSafe(prunedArrStr);
    if (Array.isArray(prunedArr)) {
      return JSON.stringify({ ...parsed, transactions: prunedArr });
    }
  }
  return value;
}

function pruneKdsPayload(value, maxLen) {
  const parsed = parseSafe(value);
  if (!parsed) return value;
  const isCompleted = (ticket) => {
    const st = ticket && ticket.status ? String(ticket.status).toUpperCase() : '';
    return st === 'COMPLETED' || st === 'REJECTED' || st === 'CANCELLED' || st === 'FULFILLED';
  };
  if (Array.isArray(parsed)) {
    return pruneArray(value, maxLen, isCompleted);
  }
  if (parsed && Array.isArray(parsed.fulfilled)) {
    if (parsed.fulfilled.length <= maxLen) return value;
    return JSON.stringify({
      ...parsed,
      fulfilled: parsed.fulfilled.slice(-maxLen),
    });
  }
  return value;
}

function pruneStaffPayload(value, maxLen) {
  const parsed = parseSafe(value);
  if (!parsed || typeof parsed !== 'object') return value;
  let mutated = false;
  const next = { ...parsed };
  if (Array.isArray(next.timeEntries) && next.timeEntries.length > maxLen) {
    const prunedStr = pruneArray(JSON.stringify(next.timeEntries), maxLen, (entry) => Boolean(entry && entry.clockOut));
    const pruned = parseSafe(prunedStr);
    if (Array.isArray(pruned)) {
      next.timeEntries = pruned;
      mutated = true;
    }
  }
  if (Array.isArray(next.attendanceLogs) && next.attendanceLogs.length > maxLen) {
    next.attendanceLogs = next.attendanceLogs.slice(-maxLen);
    mutated = true;
  }
  return mutated ? JSON.stringify(next) : value;
}

function pruneAuditStatePayload(value, maxShifts, maxOverrides) {
  const parsed = parseSafe(value);
  if (!parsed || typeof parsed !== 'object') return value;
  let mutated = false;
  const next = { ...parsed };
  if (Array.isArray(next.shiftHistory) && next.shiftHistory.length > maxShifts) {
    next.shiftHistory = next.shiftHistory.slice(-maxShifts);
    mutated = true;
  }
  if (Array.isArray(next.overrideLogs) && next.overrideLogs.length > maxOverrides) {
    next.overrideLogs = next.overrideLogs.slice(-maxOverrides);
    mutated = true;
  }
  return mutated ? JSON.stringify(next) : value;
}

function applyPruningRule(key, value) {
  if (key === 'rms_staff_audit_log') {
    return pruneArray(value, 300);
  }
  if (key === 'rms_transactions') {
    return pruneTransactionsPayload(value, 200);
  }
  if (key === 'rms_kds_tickets') {
    return pruneKdsPayload(value, 100);
  }
  if (key === 'rms_notifications_persist') {
    return pruneArray(value, 100);
  }
  if (key === 'rms_staff_data_v2') {
    return pruneStaffPayload(value, 300);
  }
  if (key && key.startsWith('rms_audit_state')) {
    return pruneAuditStatePayload(value, 100, 200);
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
      localStorage.setItem('rms_transactions', pruneTransactionsPayload(txVal, 50));
    }
  } catch(e) {}

  try {
    const kdsVal = localStorage.getItem('rms_kds_tickets');
    if (kdsVal) {
      localStorage.setItem('rms_kds_tickets', pruneKdsPayload(kdsVal, 30));
    }
  } catch(e) {}

  try {
    const staffVal = localStorage.getItem('rms_staff_data_v2');
    if (staffVal) {
      localStorage.setItem('rms_staff_data_v2', pruneStaffPayload(staffVal, 80));
    }
  } catch(e) {}

  try {
    const keysToRemove = [];
    for (let i = 0; i < localStorage.length; i++) {
      const k = localStorage.key(i);
      if (!k) continue;
      if (k.startsWith('rms_ai_delivery_fee_removed_')) {
        keysToRemove.push(k);
      } else if (k.startsWith('rms_audit_state')) {
        const v = localStorage.getItem(k);
        if (v) localStorage.setItem(k, pruneAuditStatePayload(v, 30, 50));
      }
    }
    keysToRemove.forEach((k) => localStorage.removeItem(k));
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
