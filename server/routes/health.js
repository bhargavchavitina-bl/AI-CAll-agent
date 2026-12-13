import express from 'express';

export function createHealthRouter({ version = '1.0.0', vectorStore } = {}) {
  const router = express.Router();

  router.get('/', async (_req, res, next) => {
    try {
      const supabase = vectorStore
        ? await vectorStore.checkConnection()
        : { ok: false, error: 'Vector store not initialized' };

      const healthy = Boolean(supabase.ok);
      res.status(healthy ? 200 : 503).json({
        status: healthy ? 'ok' : 'degraded',
        version,
        supabase,
        timestamp: new Date().toISOString(),
      });
    } catch (err) {
      next(err);
    }
  });

  return router;
}
