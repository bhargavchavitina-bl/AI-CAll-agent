import { createHash, timingSafeEqual } from 'node:crypto';

function sha256Digest(value) {
  return createHash('sha256').update(String(value || ''), 'utf8').digest();
}

/**
 * Verifies the x-admin-key request header using constant-time digest comparison.
 * Never logs or echoes the key.
 */
export function createAdminAuthMiddleware({ adminApiKey }) {
  const expectedDigest = sha256Digest(adminApiKey);

  return function requireAdminKey(req, res, next) {
    const provided = req.get('x-admin-key');
    if (!provided || typeof provided !== 'string') {
      return res.status(401).json({
        error: 'Unauthorized. Check the admin key and try again.',
        code: 'UNAUTHORIZED',
      });
    }

    const providedDigest = sha256Digest(provided.trim());
    if (!timingSafeEqual(expectedDigest, providedDigest)) {
      return res.status(401).json({
        error: 'Unauthorized. Check the admin key and try again.',
        code: 'UNAUTHORIZED',
      });
    }

    return next();
  };
}
