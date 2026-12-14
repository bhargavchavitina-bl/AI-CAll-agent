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
 * Vercel Serverless Function entrypoint handling all /api/* routes via Express.
 */
export default function handler(req, res) {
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
