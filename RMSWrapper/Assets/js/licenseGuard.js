/**
 * licenseGuard.js — License feature disabled
 */

export async function initLicenseGuard() {
  return;
}

export function getLicenseStatus() {
  return {
    active: true,
    status: 'ACTIVE',
    type: 'LIFETIME',
    days_remaining: 9999,
    message: 'License active',
  };
}

export function showActivationModal() {}
