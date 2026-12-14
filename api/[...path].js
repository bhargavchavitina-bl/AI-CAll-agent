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
 * Vercel Serverless Function entrypoint forwarding all /api/* requests to Express.
 */
export default function handler(req, res) {
  // Strip Vercel's internal catch-all query param if present so Express routing stays clean.
  if (req.url && req.url.includes('...path=')) {
    const parsed = new URL(req.url, 'http://localhost');
    parsed.searchParams.delete('...path');
    req.url = `${parsed.pathname}${parsed.search}`;
  }

  // Prevent express.json() from re-reading a stream already parsed by @vercel/node.
  if (req.body !== undefined && !req._body) {
    req._body = true;
  }

  try {
    return getApp()(req, res);
  } catch (err) {
    res.statusCode = 500;
    res.setHeader('Content-Type', 'application/json');
    res.end(
      JSON.stringify({
        error: 'Server configuration error. Verify Vercel environment variables.',
        details: process.env.NODE_ENV === 'production' ? undefined : err.message,
      })
    );
    return undefined;
  }
}
