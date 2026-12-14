const API_BASE = import.meta.env.VITE_API_URL || import.meta.env.VITE_API_BASE_URL || '';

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
