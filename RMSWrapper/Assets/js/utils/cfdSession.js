// utils/cfdSession.js

// Identity helpers shared by the POS, the WebSocket client and the customer-facing

/** The device this browser/POS is running on. Created once and persisted. */
export function getDeviceId() {
  try {
    if (typeof window !== 'undefined' && window.location) {
      const urlParams = new URLSearchParams(window.location.search);
      const urlTerminal = urlParams.get('terminal_id') || urlParams.get('terminalId');
      if (urlTerminal) {
        localStorage.setItem('rms_terminal_id', urlTerminal);
        localStorage.setItem('rms_device_id', urlTerminal);
        return urlTerminal;
      }
    }
    const savedTerm = (typeof localStorage !== 'undefined') && localStorage.getItem('rms_terminal_id');
    if (savedTerm) return savedTerm;

    let id = localStorage.getItem('rms_device_id');
    if (!id) {
      id = 'dev_' + Date.now() + '_' + Math.random().toString(36).slice(2, 9);
      localStorage.setItem('rms_device_id', id);
    }
    return id;
  } catch (_) {
    return 'nodevice';
  }
}

/** Check if this device is a handheld mobile/tablet device (iOS / Android / phone). */
export function isTabletDevice() {
  try {
    const ua = (typeof navigator !== 'undefined' && navigator.userAgent) || '';
    return /Android|webOS|iPhone|iPad|iPod|BlackBerry|IEMobile|Opera Mini|Mobile/i.test(ua);
  } catch (_) {
    return false;
  }
}

/** Check if this browser instance is the designated physical EPOS terminal. */
export function isEposDevice() {
  try {
    if (typeof window !== 'undefined' && window.location) {
      const isEposParam = new URLSearchParams(window.location.search).get('is_epos');
      if (isEposParam === '1') {
        localStorage.setItem('rms_is_epos', '1');
        sessionStorage.setItem('is_epos', '1');
        return true;
      }
      if (isEposParam === '0') {
        localStorage.setItem('rms_is_epos', '0');
        sessionStorage.setItem('is_epos', '0');
        return false;
      }
    }
    const saved = (typeof localStorage !== 'undefined' && localStorage.getItem('rms_is_epos')) ||
                  (typeof sessionStorage !== 'undefined' && sessionStorage.getItem('is_epos'));
    if (saved === '1') return true;
    if (saved === '0') return false;

    if (isTabletDevice()) {
      return false;
    }

    return true;
  } catch (_) {
    return false;
  }
}

// The terminal id used to pair a POS with the CFD it launches.
export function getTerminalId() {
  return getDeviceId();
}

/** The signed-in staff member, or null on the unauthenticated CFD window. */
function readAuthUser() {
  try {
    const raw = (typeof localStorage !== 'undefined' && localStorage.getItem('rms_user_data'))
      || (typeof sessionStorage !== 'undefined' && sessionStorage.getItem('rms_user_data'));
    return raw ? JSON.parse(raw) : null;
  } catch (_) {
    return null;
  }
}

// Stable id for the POS session that owns a cart: operator + terminal.
export function getSessionId() {
  const auth = readAuthUser();
  const staffId = auth?.id || auth?.sub || auth?.staff_id || auth?.user_id || 'anon';
  return `${staffId}@${getDeviceId()}`;
}

// Attach the POS terminal id, session id and workspace to a CFD payload.
export function tagCfdPayload(payload, workspace = '') {
  if (!payload || typeof payload !== 'object') return payload;
  const isEpos = isEposDevice();
  const isTablet = isTabletDevice();
  const termId = getTerminalId();
  const tagged = {
    ...payload,
    terminalId: termId,
    terminal_id: termId,
    sessionId: getSessionId(),
    isEpos: isEpos,
    is_epos: isEpos,
    isTablet: isTablet,
    is_tablet: isTablet,
  };
  if (!tagged.workspace && workspace) tagged.workspace = workspace;
  return tagged;
}