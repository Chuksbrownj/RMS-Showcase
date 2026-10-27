/**
 * biometricStore.js — Biometric (Fingerprint) Engine & Credential Store
 * Supports WebAuthn (Touch ID, Windows Hello, Android Biometrics, FIDO2 USB)
 * and interactive touchscreen biometric sensor verification.
 */

import { getSettings, updateSettings } from './api.js';
import { isAuthenticated, getToken } from './auth.js';
import { safeGetStorage, safeSetStorage } from './utils/storage.js';

const BIOMETRIC_KEY = 'rms_biometric_credentials';

const SEED_BIOMETRICS = {
  'emp_001': {
    employeeId: 'emp_001',
    employeeName: 'Jenny Wilson',
    credentialId: 'bio_emp_001_seed',
    enrolledAt: '2026-08-01T08:00:00.000Z',
    algorithm: 'SHA256-ECDSA',
    platform: 'TouchID / Biometric Sensor',
  },
  'emp_002': {
    employeeId: 'emp_002',
    employeeName: 'Marco Esposito',
    credentialId: 'bio_emp_002_seed',
    enrolledAt: '2026-08-01T08:00:00.000Z',
    algorithm: 'SHA256-ECDSA',
    platform: 'TouchID / Biometric Sensor',
  },
  'emp_004': {
    employeeId: 'emp_004',
    employeeName: 'Superadmin Root',
    credentialId: 'bio_emp_004_seed',
    enrolledAt: '2026-08-01T08:00:00.000Z',
    algorithm: 'SHA256-ECDSA',
    platform: 'Windows Hello / TouchID',
  }
};

class BiometricStore {
  constructor() {
    this.credentials = this._load();
    this.listeners = new Set();
  }

  async syncFromBackend() {
    if (!isAuthenticated() || !getToken()) return;
    try {
      const settings = await getSettings();
      if (settings && settings.rms_biometric_credentials) {
        const parsed = typeof settings.rms_biometric_credentials === 'string'
          ? JSON.parse(settings.rms_biometric_credentials)
          : settings.rms_biometric_credentials;
        if (parsed && typeof parsed === 'object') {
          this.credentials = parsed;
          if (typeof localStorage !== 'undefined') {
            safeSetStorage(BIOMETRIC_KEY, JSON.stringify(this.credentials));
          }
          this._notify();
        }
      }
    } catch (err) {
      console.warn('[BiometricStore] Failed to sync biometrics from backend settings:', err);
    }
  }

  _load() {
    try {
      if (typeof localStorage === 'undefined') {
        return JSON.parse(JSON.stringify(SEED_BIOMETRICS));
      }
      const raw = safeGetStorage(BIOMETRIC_KEY);
      if (raw && raw !== 'undefined' && raw !== 'null') return JSON.parse(raw);

      return JSON.parse(JSON.stringify(SEED_BIOMETRICS));
    } catch (e) {
      console.warn('[BiometricStore] Failed to load credentials:', e);
      return JSON.parse(JSON.stringify(SEED_BIOMETRICS));
    }
  }

  _save() {
    try {
      if (typeof localStorage !== 'undefined') {
        safeSetStorage(BIOMETRIC_KEY, JSON.stringify(this.credentials));
      }
      this._syncToBackend(this.credentials);
      this._notify();
    } catch (e) {
      console.error('[BiometricStore] Failed to save credentials:', e);
    }
  }

  async _syncToBackend(credentials) {
    if (!isAuthenticated() || !getToken()) return;
    try {
      await updateSettings({
        rms_biometric_credentials: JSON.stringify(credentials)
      });
    } catch (err) {
      console.warn('[BiometricStore] Failed to sync biometrics to backend settings:', err);
    }
  }

  _notify() {
    this.listeners.forEach(fn => {
      try { fn(this.credentials); } catch (e) { console.error(e); }
    });
  }

  subscribe(listener) {
    this.listeners.add(listener);
    return () => this.listeners.delete(listener);
  }

  /**
   * Check if standard WebAuthn is supported by the client browser.
   */
  isWebAuthnSupported() {
    return typeof window !== 'undefined' && 
           window.PublicKeyCredential !== undefined &&
           typeof window.PublicKeyCredential === 'function';
  }

  /**
   * Check if an employee has enrolled biometrics.
   * @param {string} employeeId
   */
  isEnrolled(employeeId) {
    return !!this.credentials[employeeId];
  }

  /**
   * Get biometric enrollment metadata for an employee.
   * @param {string} employeeId 
   */
  getEnrollment(employeeId) {
    return this.credentials[employeeId] || null;
  }

  /**
   * Enroll a fingerprint for an employee.
   * Calls the local backend which bridges to the ZKTeco USB scanner.
   * @param {string} employeeId
   * @param {string} employeeName
   * @returns {Promise<{ success: boolean, credentialId?: string, error?: string }>}
   */
  async enrollEmployee(employeeId, employeeName) {
    try {
      const response = await fetch(`/api/v1/biometrics/enroll/${employeeId}`, {
        method: 'POST',
        headers: {
          'Authorization': `Bearer ${getToken()}`,
          'Content-Type': 'application/json'
        }
      });
      
      const data = await response.json();
      
      if (!response.ok) {
        throw new Error(data.error || 'Enrollment failed');
      }

      this.credentials[employeeId] = {
        employeeId,
        employeeName,
        credentialId: `zk_${employeeId}`,
        enrolledAt: new Date().toISOString(),
        algorithm: 'ZKTeco-Proprietary',
        platform: 'ZKTeco Hardware Scanner',
      };

      this._save();
      this.playBiometricBeep(true);
      return { success: true, credentialId: `zk_${employeeId}` };
    } catch (err) {
      console.error('[BiometricStore] ZKTeco Enrollment error:', err);
      this.playBiometricBeep(false);
      return { success: false, error: err.message || 'Enrollment failed' };
    }
  }

  /**
   * Return all enrolled credentials as an array.
   * @returns {Array} Array of credential objects
   */
  getAllCredentials() {
    return Object.values(this.credentials);
  }

  /**
   * Remove biometric registration for an employee.
   * @param {string} employeeId 
   */
  removeEnrollment(employeeId) {
    if (this.credentials[employeeId]) {
      delete this.credentials[employeeId];
      this._save();
      return true;
    }
    return false;
  }

  /**
   * Authenticate / verify a fingerprint scan.
   * Calls the local backend which bridges to the ZKTeco USB scanner.
   * @param {string|null} expectedEmployeeId
   * @returns {Promise<{ success: boolean, employeeId?: string, error?: string }>}
   */
  async verifyBiometric(expectedEmployeeId = null) {
    if (expectedEmployeeId && !this.isEnrolled(expectedEmployeeId)) {
      this.playBiometricBeep(false);
      return { success: false, error: 'No fingerprint enrolled for this employee' };
    }

    try {
      const response = await fetch('/api/v1/biometrics/identify', {
        method: 'POST',
        headers: {
          'Authorization': `Bearer ${getToken()}`,
          'Content-Type': 'application/json'
        }
      });
      
      const data = await response.json();
      
      if (!response.ok) {
        throw new Error(data.error || 'Fingerprint not recognized');
      }

      const identifiedStaffId = data.staff.id;

      if (expectedEmployeeId && expectedEmployeeId !== identifiedStaffId) {
         throw new Error('Fingerprint belongs to a different employee');
      }

      this.playBiometricBeep(true);
      return { 
        success: true, 
        employeeId: identifiedStaffId 
      };
    } catch (err) {
      console.error('[BiometricStore] ZKTeco Verification error:', err);
      this.playBiometricBeep(false);
      return { success: false, error: err.message || 'Biometric verification failed' };
    }
  }

  /**
   * Synthesize acoustic sound feedback using Web Audio API.
   * @param {boolean} success - true for pleasant rising chime, false for low reject buzz
   */
  playBiometricBeep(success = true) {
    try {
      if (typeof window === 'undefined') return;
      const AudioCtx = window.AudioContext || window.webkitAudioContext;
      if (!AudioCtx) return;
      let ctx = null;
      if (typeof window.getRMSAudioContext === 'function') {
        ctx = window.getRMSAudioContext();
      } else {
        if (!window.__rmsAudioContext) window.__rmsAudioContext = new AudioCtx();
        ctx = window.__rmsAudioContext;
      }
      if (!ctx) return;
      if (ctx.state === 'suspended') ctx.resume().catch(() => {});

      if (success) {
        // High-frequency dual rising chime (1200Hz -> 1800Hz)
        const osc = ctx.createOscillator();
        const gain = ctx.createGain();

        osc.type = 'sine';
        osc.frequency.setValueAtTime(1200, ctx.currentTime);
        osc.frequency.exponentialRampToValueAtTime(1800, ctx.currentTime + 0.08);

        gain.gain.setValueAtTime(0.2, ctx.currentTime);
        gain.gain.exponentialRampToValueAtTime(0.001, ctx.currentTime + 0.14);

        osc.connect(gain);
        gain.connect(ctx.destination);

        osc.start();
        osc.stop(ctx.currentTime + 0.14);
      } else {
        // Low descending reject buzz (350Hz -> 180Hz)
        const osc = ctx.createOscillator();
        const gain = ctx.createGain();

        osc.type = 'sawtooth';
        osc.frequency.setValueAtTime(350, ctx.currentTime);
        osc.frequency.exponentialRampToValueAtTime(180, ctx.currentTime + 0.16);

        gain.gain.setValueAtTime(0.25, ctx.currentTime);
        gain.gain.exponentialRampToValueAtTime(0.001, ctx.currentTime + 0.18);

        osc.connect(gain);
        gain.connect(ctx.destination);

        osc.start();
        osc.stop(ctx.currentTime + 0.18);
      }
    } catch (err) {
      // Audio context may be restricted by autoplay policy
    }
  }
}

export const biometricStore = new BiometricStore();
