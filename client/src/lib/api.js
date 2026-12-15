const ADMIN_KEY_STORAGE_KEY = 'ai_calling_agent_admin_key';

/**
 * Resolves the Express backend base URL strictly from VITE_API_URL,
 * falling back to http://localhost:3001 only during local development (import.meta.env.DEV).
 */
export function resolveApiBaseUrl({
  viteApiUrl = import.meta.env.VITE_API_URL,
  isDev = Boolean(import.meta.env.DEV),
} = {}) {
  const cleaned = String(viteApiUrl || '')
    .trim()
    .replace(/\/+$/, '')
    .replace(/\/api$/i, '');

  if (cleaned) {
    return cleaned;
  }

  if (isDev) {
    return 'http://localhost:3001';
  }

  return '';
}

export const API_BASE_URL = resolveApiBaseUrl();

export class ApiError extends Error {
  constructor({ kind, message, status = null, code = null, payload = null }) {
    super(message);
    this.name = 'ApiError';
    this.kind = kind;
    this.status = status;
    this.code = code;
    this.payload = payload;
  }
}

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

function extractHostForDisplay(baseUrl) {
  if (!baseUrl) {
    return typeof window !== 'undefined' && window.location?.hostname
      ? window.location.hostname
      : 'this site';
  }
  try {
    return new URL(baseUrl).hostname;
  } catch {
    return String(baseUrl || 'the backend').replace(/^https?:\/\//i, '').split(/[/:]/)[0] || 'the backend';
  }
}

/**
 * Unified fetch wrapper for all backend API calls.
 * Uses API_BASE_URL when set (or localhost fallback in dev), and same-origin /api/* on Vercel Option 2.
 */
export async function apiFetch(
  path,
  {
    method = 'GET',
    admin = false,
    adminKey,
    body,
    headers = {},
    baseUrl = API_BASE_URL,
    requireBaseUrl = false,
    timeoutMs = 0,
  } = {}
) {
  const normalizedBase = String(baseUrl || '')
    .trim()
    .replace(/\/+$/, '')
    .replace(/\/api$/i, '');

  if (requireBaseUrl && !normalizedBase) {
    throw new ApiError({
      kind: 'config',
      message:
        'The app is not connected to its backend. The site owner needs to set VITE_API_URL and redeploy.',
    });
  }

  const cleanPath = `/${String(path || '').replace(/^\/+/, '')}`;
  const url = normalizedBase ? `${normalizedBase}${cleanPath}` : cleanPath;
  const key = admin ? (adminKey || getStoredAdminKey() || '').trim() : '';

  const controller = timeoutMs > 0 ? new AbortController() : null;
  const timeoutId =
    controller && timeoutMs > 0 ? setTimeout(() => controller.abort(), timeoutMs) : null;

  let response;
  try {
    response = await fetch(url, {
      method,
      headers: {
        ...(body !== undefined ? { 'Content-Type': 'application/json' } : {}),
        ...(admin && key ? { 'x-admin-key': key } : {}),
        ...headers,
      },
      ...(body !== undefined ? { body: JSON.stringify(body) } : {}),
      ...(controller ? { signal: controller.signal } : {}),
    });
  } catch (err) {
    if (err?.name === 'AbortError') {
      throw new ApiError({
        kind: 'timeout',
        message: 'Timed out waiting for the server to mint a call token. Please retry.',
      });
    }
    const host = extractHostForDisplay(normalizedBase);
    throw new ApiError({
      kind: 'network',
      message: `Cannot reach the server at ${host}. Check that the backend is running and that CORS_ORIGIN includes this site.`,
    });
  } finally {
    if (timeoutId !== null) {
      clearTimeout(timeoutId);
    }
  }

  const payload = await response.json().catch(() => null);

  if (!response.ok) {
    if (response.status === 401) {
      throw new ApiError({
        kind: 'unauthorized',
        status: 401,
        code: payload?.code || 'UNAUTHORIZED',
        payload,
        message: 'Unauthorized. Check the admin key.',
      });
    }

    if (response.status === 404) {
      throw new ApiError({
        kind: 'not_found',
        status: 404,
        code: payload?.code || 'NOT_FOUND',
        payload,
        message: 'The backend is reachable but this endpoint was not found. Check the API version.',
      });
    }

    if (response.status >= 500) {
      throw new ApiError({
        kind: 'server',
        status: response.status,
        code: payload?.code || 'SERVER_ERROR',
        payload,
        message: 'The server had an error. Try again in a moment.',
      });
    }

    throw new ApiError({
      kind: 'client',
      status: response.status,
      code: payload?.code || 'BAD_REQUEST',
      payload,
      message: payload?.error || `Request failed (HTTP ${response.status}).`,
    });
  }

  if (payload && typeof payload === 'object' && !Array.isArray(payload)) {
    return { ...payload, httpStatus: response.status };
  }

  return { data: payload, httpStatus: response.status };
}

/**
 * Requests a 1-hour LiveKit room join token from the Express backend.
 */
export async function fetchLiveKitToken({ identity, roomName, requestId, timeoutMs = 8000 } = {}) {
  return apiFetch('/api/token', {
    method: 'POST',
    timeoutMs,
    headers: {
      ...(requestId ? { 'x-request-id': requestId } : {}),
    },
    body: {
      ...(identity ? { identity } : {}),
      ...(roomName ? { roomName } : {}),
    },
  });
}

export async function fetchHealth() {
  return apiFetch('/api/health', { method: 'GET' });
}

export async function createOutboundCall({ phone, purpose, firstName, consent }, adminKey) {
  return apiFetch('/api/calls', {
    method: 'POST',
    admin: true,
    adminKey,
    body: { phone, purpose, firstName, consent },
  });
}

export async function fetchCallStatus(callId, adminKey) {
  return apiFetch(`/api/calls/${encodeURIComponent(callId)}`, {
    method: 'GET',
    admin: true,
    adminKey,
  });
}
