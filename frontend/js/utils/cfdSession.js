/**
 * utils/cfdSession.js
 *
 * Identity helpers shared by the POS, the WebSocket client and the customer-facing
 * display (CFD).
 *
 * Why this exists: a CFD is a single physical screen that several users share.
 * Previously the CFD kept ONE global cart, so whichever POS terminal broadcast
 * last owned the screen, and clearing or settling one user's order blanked
 * everybody else's. Every cart broadcast therefore carries a `sessionId`, and the
 * CFD keeps an independent cart per session.
 *
 * This lives in its own module (rather than api.js) because api.js and ws.js
 * already import each other; adding a third edge to that cycle risks
 * temporal-dead-zone errors at module evaluation time.
 */

/**
 * Identity helpers shared by the POS, the WebSocket client and the customer-facing
 * display (CFD).
 *
 * Why this exists: a CFD is a physical screen that one POS terminal owns. Two staff
 * logged into the same workspace on different devices each launch their own display,
 * and each must see ONLY its own cart — otherwise James's items overwrite Chidera's
 * screen (and vice versa).
 *
 * Every cart / clear / payment broadcast therefore carries BOTH:
 *   - `terminalId` — the physical POS terminal that spawned a given CFD. The CFD
 *     uses this as a hard filter: it ignores anything not from its own terminal.
 *   - `sessionId`  — operator + terminal, kept for display purposes (labelling) and
 *     backwards compatibility.
 *
 * This lives in its own module (rather than api.js) because api.js and ws.js
 * already import each other; adding a third edge to that cycle risks
 * temporal-dead-zone errors at module evaluation time.
 */

/** The device this browser/POS is running on. Created once and persisted. */
export function getDeviceId() {
  try {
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

/**
 * The terminal id used to pair a POS with the CFD it launches.
 *
 * Alias of getDeviceId(): one browser/WebView profile == one physical register, so
 * the device id IS the terminal id. Exposed under its own name because the pairing
 * is the whole point of this module and callers should not have to know that it
 * happens to be stored as `rms_device_id`.
 */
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

/**
 * Stable id for the POS session that owns a cart: operator + terminal.
 * Falls back to a terminal-only id so an unauthenticated display still has one.
 */
export function getSessionId() {
  const auth = readAuthUser();
  const staffId = auth?.id || auth?.sub || auth?.staff_id || auth?.user_id || 'anon';
  return `${staffId}@${getDeviceId()}`;
}

/**
 * Attach the POS terminal id, session id and workspace to a CFD payload.
 *
 * `terminalId` is authoritative and always overwritten: it identifies the register
 * that owns a CFD, and must not be spoofable by a caller-supplied value. Every cart
 * update, clear and CFD sync payload goes through here so no code path can forget it.
 *
 * Never mutates the input — a copy is returned.
 */
export function tagCfdPayload(payload, workspace = '') {
  if (!payload || typeof payload !== 'object') return payload;
  const tagged = {
    ...payload,
    terminalId: getTerminalId(),
    sessionId: getSessionId(),
  };
  if (!tagged.workspace && workspace) tagged.workspace = workspace;
  return tagged;
}