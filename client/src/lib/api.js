const API_BASE = import.meta.env.VITE_API_URL || import.meta.env.VITE_API_BASE_URL || '';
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
  const response = await fetch(`${API_BASE}${path}`, {
    method,
    headers: {
      ...(body ? { 'Content-Type': 'application/json' } : {}),
      ...(key ? { 'x-admin-key': key } : {}),
    },
    ...(body ? { body: JSON.stringify(body) } : {}),
  });

  const payload = await response.json().catch(() => ({}));
  if (!response.ok) {
    const message =
      response.status === 401
        ? payload.error || 'Unauthorized'
        : payload.error || `Request failed (HTTP ${response.status})`;
    const err = new Error(message);
    err.status = response.status;
    err.code = payload.code;
    throw err;
  }

  return payload;
}

/**
 * Requests a 1-hour LiveKit room join token from the Express backend.
 */
export async function fetchLiveKitToken({ identity, roomName } = {}) {
  const response = await fetch(`${API_BASE}/api/token`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({
      ...(identity ? { identity } : {}),
      ...(roomName ? { roomName } : {}),
    }),
  });

  const payload = await response.json().catch(() => ({}));
  if (!response.ok) {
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

export async function createOutboundCall(
  { phoneNumber, purpose, customerFirstName, consent },
  adminKey
) {
  return adminFetch('/api/calls', {
    method: 'POST',
    adminKey,
    body: { phoneNumber, purpose, customerFirstName, consent },
  });
}

export async function fetchCallStatus(callId, adminKey) {
  return adminFetch(`/api/calls/${encodeURIComponent(callId)}`, {
    method: 'GET',
    adminKey,
  });
}

export async function fetchCalls(
  { direction = '', outcome = '', from = '', to = '', search = '', page = 1 } = {},
  adminKey
) {
  const params = new URLSearchParams();
  if (direction) params.set('direction', direction);
  if (outcome) params.set('outcome', outcome);
  if (from) params.set('from', from);
  if (to) params.set('to', to);
  if (search) params.set('search', search);
  if (page && page > 1) params.set('page', String(page));

  const query = params.toString();
  return adminFetch(`/api/calls${query ? `?${query}` : ''}`, {
    method: 'GET',
    adminKey,
  });
}

export async function fetchCallTurns(callId, adminKey) {
  return adminFetch(`/api/calls/${encodeURIComponent(callId)}/turns`, {
    method: 'GET',
    adminKey,
  });
}

export async function exportCallTranscriptText(callId, adminKey) {
  const key = (adminKey || getStoredAdminKey() || '').trim();
  const response = await fetch(
    `${API_BASE}/api/calls/${encodeURIComponent(callId)}/export?format=txt`,
    {
      method: 'GET',
      headers: {
        ...(key ? { 'x-admin-key': key } : {}),
      },
    }
  );

  if (!response.ok) {
    const payload = await response.json().catch(() => ({}));
    const err = new Error(
      response.status === 401
        ? payload.error || 'Unauthorized'
        : payload.error || `Export failed (HTTP ${response.status})`
    );
    err.status = response.status;
    err.code = payload.code;
    throw err;
  }

  const contentDisposition = response.headers.get('content-disposition') || '';
  const match = contentDisposition.match(/filename="?([^";]+)"?/i);
  const filename = match?.[1] || `transcript-${callId}.txt`;
  const text = await response.text();
  return { text, filename };
}
