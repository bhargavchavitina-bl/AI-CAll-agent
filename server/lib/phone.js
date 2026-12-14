import { createHash } from 'node:crypto';

export const E164_PHONE_REGEX = /^\+[1-9]\d{7,14}$/;

/**
 * Validates and returns an E.164 phone number (e.g. +919876543210).
 */
export function isValidE164(phone) {
  return typeof phone === 'string' && E164_PHONE_REGEX.test(phone.trim());
}

/**
 * Masks an E.164 number so only the last 4 digits remain visible (e.g. XXXXXX3210).
 */
export function maskPhoneNumber(e164) {
  if (!e164 || typeof e164 !== 'string') return '';
  const digits = e164.replace(/\D/g, '');
  if (digits.length <= 4) return 'XXXX';
  const last4 = digits.slice(-4);
  const maskLen = Math.max(6, digits.length - 4);
  return `${'X'.repeat(maskLen)}${last4}`;
}

/**
 * Computes a SHA-256 hex hash of the E.164 number for rate limits and dedupe without storing plaintext.
 */
export function hashPhoneNumber(e164) {
  return createHash('sha256').update(e164.trim(), 'utf8').digest('hex');
}

function parseMinutes(hhmm) {
  const [hh, mm] = hhmm.split(':').map(Number);
  return hh * 60 + mm;
}

/**
 * Checks whether the current local time in `timeZone` falls inside [start, end).
 */
export function isWithinCallingHours({
  now = new Date(),
  start = '09:00',
  end = '20:00',
  timeZone = 'Asia/Kolkata',
} = {}) {
  const parts = new Intl.DateTimeFormat('en-GB', {
    timeZone,
    hour: '2-digit',
    minute: '2-digit',
    hour12: false,
  }).formatToParts(now);

  const hour = Number(parts.find((p) => p.type === 'hour')?.value ?? 0) % 24;
  const minute = Number(parts.find((p) => p.type === 'minute')?.value ?? 0);
  const currentMinutes = hour * 60 + minute;

  const startMinutes = parseMinutes(start);
  const endMinutes = parseMinutes(end);

  const allowed = currentMinutes >= startMinutes && currentMinutes < endMinutes;
  const currentTimeFormatted = `${String(hour).padStart(2, '0')}:${String(minute).padStart(2, '0')}`;

  return {
    allowed,
    currentTime: currentTimeFormatted,
    timeZone,
    window: `${start}–${end}`,
  };
}

/**
 * Pluggable DND check. Returns `not_checked` with a warning until an external provider is configured.
 */
export async function dnd_check({
  phoneHash,
  provider = 'none',
  blockedHashes = [],
} = {}) {
  if (provider === 'none') {
    return {
      status: 'not_checked',
      blocked: false,
      warning: 'DND check is not configured (DND_PROVIDER=none). Verify customer DND status manually.',
    };
  }

  if (provider === 'static') {
    const isBlocked = blockedHashes.includes(phoneHash);
    return {
      status: isBlocked ? 'listed' : 'clear',
      blocked: isBlocked,
      warning: isBlocked ? 'Destination number is on the DND registry.' : null,
    };
  }

  return {
    status: 'not_checked',
    blocked: false,
    warning: `DND provider "${provider}" is not wired yet; call was not blocked.`,
  };
}
