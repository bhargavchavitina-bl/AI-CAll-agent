import { logger } from '../lib/logger.js';

export function notFoundHandler(req, res) {
  res.status(404).json({
    error: `Route not found: ${req.method} ${req.originalUrl}`,
    code: 'NOT_FOUND',
  });
}

export function createErrorHandler({ nodeEnv = 'development', log = logger } = {}) {
  return function errorHandler(err, req, res, _next) {
    const status = err.statusCode || err.status || 500;
    const isProd = nodeEnv === 'production';

    log.error(
      {
        err: isProd ? { message: err.message, code: err.code } : err,
        method: req.method,
        url: req.originalUrl,
        status,
      },
      'Request failed'
    );

    const payload = {
      error: isProd && status >= 500 ? 'Internal server error' : err.message || 'Request failed',
      code: err.code || (status === 400 ? 'BAD_REQUEST' : 'INTERNAL_ERROR'),
    };

    if (!isProd && err.details) {
      payload.details = err.details;
    }

    res.status(status).json(payload);
  };
}
