import { readFileSync } from 'node:fs';
import path from 'node:path';
import { pathToFileURL } from 'node:url';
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

  const allowedOrigins = String(config.corsOrigin || '')
    .split(',')
    .map((o) => o.trim().replace(/\/+$/, ''))
    .filter(Boolean);

  app.disable('x-powered-by');
  app.use(helmet());
  app.use(
    cors({
      origin: allowedOrigins.length <= 1 ? allowedOrigins[0] || config.corsOrigin : allowedOrigins,
      methods: ['GET', 'POST', 'OPTIONS'],
      allowedHeaders: ['Content-Type', 'Authorization', 'x-admin-key'],
    })
  );
  app.use(express.json({ limit: '64kb' }));

  const globalLimiter = rateLimit({
    windowMs: 15 * 60 * 1000,
    max: 300,
    standardHeaders: true,
    legacyHeaders: false,
  });
  app.use('/api', globalLimiter);

  app.use('/api/health', createHealthRouter({ version: getPackageVersion(), vectorStore: resolvedVectorStore }));
  app.use('/api/token', createTokenRouter({ config }));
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
  app.listen(config.port, () => {
    logger.info(
      { port: config.port, corsOrigin: config.corsOrigin },
      'Express API server listening'
    );
  });
}
