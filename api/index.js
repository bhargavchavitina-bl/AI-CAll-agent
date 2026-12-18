import { getConfig } from '../server/config.js';
import { createApp } from '../server/index.js';

let cachedApp = null;

function getApp() {
  if (!cachedApp) {
    const config = getConfig();
    cachedApp = createApp({ config });
  }
  return cachedApp;
}

/**
 * Restores the original /api/<route> path when Vercel rewrites /api/(.*) -> /api/index.js?__route=$1.
 */
export function normalizeVercelApiUrl(rawUrl) {
  const parsed = new URL(rawUrl || '/', 'http://localhost');
  const route = parsed.searchParams.get('__route');
  if (route !== null) {
    parsed.searchParams.delete('__route');
    const cleanRoute = String(route).replace(/^\/+/, '');
    const qs = parsed.searchParams.toString();
    return `/api/${cleanRoute}${qs ? `?${qs}` : ''}`;
  }
  return rawUrl || '/';
}

/**
 * Vercel Serverless Function entrypoint handling all /api/* routes via Express.
 */
export default function handler(req, res) {
  req.url = normalizeVercelApiUrl(req.url);

  if (
    req.body !== undefined &&
    typeof req.body === 'object' &&
    !Buffer.isBuffer(req.body) &&
    !req._body
  ) {
    req._body = true;
  }

  try {
    return getApp()(req, res);
  } catch (err) {
    console.error('[api/index] Server initialization error:', err?.message || err);
    const missingOrInvalid = String(err?.message || '')
      .split('\n')
      .map((line) => line.match(/^\s*-\s*([A-Z0-9_]+)/)?.[1])
      .filter(Boolean);
    res.statusCode = 500;
    res.setHeader('Content-Type', 'application/json');
    res.end(
      JSON.stringify({
        error: 'Server configuration error. Verify Vercel environment variables.',
        ...(missingOrInvalid.length > 0 ? { missingOrInvalid } : {}),
        details: process.env.NODE_ENV === 'production' ? undefined : err.message,
      })
    );
    return undefined;
  }
}
