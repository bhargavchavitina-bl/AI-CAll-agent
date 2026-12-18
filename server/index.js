import { readFileSync } from 'node:fs';
import path from 'node:path';
import { pathToFileURL } from 'node:url';
import { gzipSync } from 'node:zlib';
import { createClient } from '@supabase/supabase-js';
import cors from 'cors';
import express from 'express';
import rateLimit from 'express-rate-limit';
import helmet from 'helmet';
import { getConfig } from './config.js';
import { logger } from './lib/logger.js';
import { createVectorStore } from '../rag/vectorStore.js';
import { createAdminAuthMiddleware } from './middleware/adminAuth.js';
import { createErrorHandler, notFoundHandler } from './middleware/errors.js';
import { createCallsRouter } from './routes/calls.js';
import { createHealthRouter } from './routes/health.js';
import { createTicketsRouter } from './routes/tickets.js';
import { createTokenRouter } from './routes/token.js';

function getPackageVersion() {
  try {
    const pkgPath = path.resolve(process.cwd(), 'package.json');
    const pkg = JSON.parse(readFileSync(pkgPath, 'utf8'));
    return pkg.version || '1.0.0';
  } catch {
    return '1.0.0';
  }
}

function gzipCompressionMiddleware(req, res, next) {
  const acceptEncoding = String(req.get('accept-encoding') || '');
  if (!/\bgzip\b/i.test(acceptEncoding)) {
    return next();
  }

  const originalJson = res.json.bind(res);
  res.json = (body) => {
    const raw = JSON.stringify(body);
    if (Buffer.byteLength(raw, 'utf8') < 256) {
      return originalJson(body);
    }
    const compressed = gzipSync(raw);
    res.setHeader('Content-Type', 'application/json; charset=utf-8');
    res.setHeader('Content-Encoding', 'gzip');
    res.setHeader('Vary', 'Accept-Encoding');
    res.removeHeader('Content-Length');
    return res.send(compressed);
  };
  return next();
}

export function createApp({
  config = getConfig(),
  supabaseClient,
  vectorStore,
  sipService,
  dndCheck,
  nowFn,
  log = logger,
} = {}) {
  const app = express();

  const resolvedSupabase =
    supabaseClient ||
    createClient(config.supabase.url, config.supabase.serviceRoleKey, {
      auth: { persistSession: false, autoRefreshToken: false },
    });

  const resolvedVectorStore = vectorStore || createVectorStore(resolvedSupabase);

  const allowedOrigins = (
    Array.isArray(config.corsOrigins)
      ? config.corsOrigins
      : String(config.corsOrigin || '')
          .split(',')
          .map((o) => o.trim().replace(/\/+$/, ''))
          .filter(Boolean)
  );

  app.disable('x-powered-by');
  app.set('trust proxy', 1);
  app.use(helmet());
  app.use(gzipCompressionMiddleware);
  app.use(
    cors((req, callback) => {
      const rawOrigin = req.get('Origin');
      const requestHost = (req.get('x-forwarded-host') || req.get('host') || '').toLowerCase();

      if (!rawOrigin) {
        const isPublicHealthCheck =
          req.method === 'GET' && (req.path === '/api/health' || req.path === '/');
        const isBrowserSameOriginGet =
          req.method === 'GET' && req.get('sec-fetch-site') === 'same-origin';
        if (isPublicHealthCheck || isBrowserSameOriginGet) {
          return callback(null, { origin: false });
        }
        const err = new Error('Origin header is required for this endpoint');
        err.statusCode = 403;
        err.code = 'CORS_BLOCKED';
        return callback(err);
      }

      const normalizedOrigin = rawOrigin.trim().replace(/\/+$/, '');
      let isSameOrigin = false;
      try {
        isSameOrigin = Boolean(requestHost) && new URL(normalizedOrigin).host.toLowerCase() === requestHost;
      } catch {
        isSameOrigin = false;
      }

      if (isSameOrigin || allowedOrigins.includes(normalizedOrigin)) {
        return callback(null, {
          origin: true,
          methods: ['GET', 'POST', 'OPTIONS'],
          allowedHeaders: ['Content-Type', 'Authorization', 'x-admin-key', 'x-request-id'],
        });
      }

      const err = new Error(`Origin ${normalizedOrigin} is not allowed by CORS_ORIGIN`);
      err.statusCode = 403;
      err.code = 'CORS_BLOCKED';
      return callback(err);
    })
  );
  app.use(express.json({ limit: '64kb' }));

  app.get('/', (_req, res) => {
    res.status(200).json({
      service: 'ai-calling-agent-api',
      status: 'ok',
    });
  });

  const globalLimiter = rateLimit({
    windowMs: 15 * 60 * 1000,
    max: 300,
    standardHeaders: true,
    legacyHeaders: false,
  });
  app.use('/api', globalLimiter);

  app.use('/api/health', createHealthRouter({ version: getPackageVersion(), vectorStore: resolvedVectorStore }));
  app.use('/api/token', createTokenRouter({ config, log }));
  app.use('/api/tickets', createTicketsRouter({ supabaseClient: resolvedSupabase }));
  app.use(
    '/api/calls',
    createAdminAuthMiddleware({ adminApiKey: config.admin.apiKey }),
    createCallsRouter({
      config,
      supabaseClient: resolvedSupabase,
      sipService,
      dndCheck,
      nowFn,
      log,
    })
  );

  app.use(notFoundHandler);
  app.use(createErrorHandler({ nodeEnv: config.nodeEnv, log }));

  return app;
}

const isMain = process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href;

if (isMain) {
  const config = getConfig();
  const app = createApp({ config });
  const server = app.listen(config.port, () => {
    logger.info(
      { port: config.port, corsOrigins: config.corsOrigins || [config.corsOrigin] },
      'Express API server listening'
    );
  });
  server.keepAliveTimeout = 65000;
  server.headersTimeout = 66000;
}
