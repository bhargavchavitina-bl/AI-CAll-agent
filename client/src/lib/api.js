const RAW_API_BASE = (import.meta.env.VITE_API_URL || import.meta.env.VITE_API_BASE_URL || '')
  .trim()
  .replace(/\/+$/, '');
const API_BASE = RAW_API_BASE.replace(/\/api$/i, '');
const ADMIN_KEY_STORAGE_KEY = 'ai_calling_agent_admin_key';

export function getStoredAdminKey() {
  try {
    return window.sessionStorage.getItem(ADMIN_KEY_STORAGE_KEY) || '';
  } catch {
    return '';
  }
}

export function setStoredAdminKey(key) {
  try {
    if (key) {
      window.sessionStorage.setItem(ADMIN_KEY_STORAGE_KEY, key.trim());
    }
  } catch {
    // Ignore storage errors in restricted contexts
  }
}

export function clearStoredAdminKey() {
  try {
    window.sessionStorage.removeItem(ADMIN_KEY_STORAGE_KEY);
  } catch {
    // Ignore storage errors in restricted contexts
  }
}

async function adminFetch(path, { method = 'GET', adminKey, body } = {}) {
  const key = (adminKey || getStoredAdminKey() || '').trim();
  let response;
  try {
    response = await fetch(`${API_BASE}${path}`, {
      method,
      headers: {
        ...(body ? { 'Content-Type': 'application/json' } : {}),
        ...(key ? { 'x-admin-key': key } : {}),
      },
      ...(body ? { body: JSON.stringify(body) } : {}),
    });
  } catch {
    const netErr = new Error('Cannot reach the server. Check that the backend is running.');
    netErr.isNetworkError = true;
    throw netErr;
  }

  const payload = await response.json().catch(() => ({}));
  if (!response.ok) {
    const message =
      response.status === 401
        ? payload.error || 'Unauthorized. Check the admin key and try again.'
        : payload.error || `Request failed (HTTP ${response.status})`;
    const err = new Error(message);
    err.status = response.status;
    err.code = payload.code;
    throw err;
  }

  return { ...payload, httpStatus: response.status };
}

/**
 * Requests a 1-hour LiveKit room join token from the Express backend.
 */
export async function fetchLiveKitToken({ identity, roomName } = {}) {
  let response;
  try {
    response = await fetch(`${API_BASE}/api/token`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        ...(identity ? { identity } : {}),
        ...(roomName ? { roomName } : {}),
      }),
    });
  } catch {
    throw new Error('Cannot reach the server. Check that the backend is running.');
  }

  const payload = await response.json().catch(() => ({}));
  if (!response.ok) {
    if (response.status === 404 && !payload.error) {
      throw new Error(
        'Failed to obtain call token (HTTP 404): /api/token endpoint was not found. Ensure the Express API server is running on port 3001 or VITE_API_URL is set.'
      );
    }
    throw new Error(payload.error || `Failed to obtain call token (HTTP ${response.status})`);
  }

  return payload;
}

export async function fetchHealth() {
  const response = await fetch(`${API_BASE}/api/health`);
  const payload = await response.json().catch(() => ({}));
  if (!response.ok) {
    throw new Error(payload.error || `Health check failed (HTTP ${response.status})`);
  }
  return payload;
}

export async function createOutboundCall({ phone, purpose, firstName, consent }, adminKey) {
  return adminFetch('/api/calls', {
    method: 'POST',
    adminKey,
    body: { phone, purpose, firstName, consent },
  });
}

export async function fetchCallStatus(callId, adminKey) {
  return adminFetch(`/api/calls/${encodeURIComponent(callId)}`, {
    method: 'GET',
    adminKey,
  });
}
