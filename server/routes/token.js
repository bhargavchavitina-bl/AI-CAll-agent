import { randomUUID } from 'node:crypto';
import express from 'express';
import rateLimit from 'express-rate-limit';
import { AccessToken, RoomAgentDispatch, RoomConfiguration } from 'livekit-server-sdk';
import { z } from 'zod';
import { logger } from '../lib/logger.js';

const tokenRequestSchema = z.object({
  identity: z
    .string()
    .trim()
    .min(1)
    .max(64)
    .regex(/^[a-zA-Z0-9_-]+$/, 'identity may only contain letters, numbers, _ and -')
    .optional(),
  name: z.string().trim().min(1).max(64).optional(),
  roomName: z
    .string()
    .trim()
    .min(1)
    .max(64)
    .regex(/^[a-zA-Z0-9_-]+$/, 'roomName may only contain letters, numbers, _ and -')
    .optional(),
});

/**
 * Builds reusable LiveKit token minting helper once at router startup
 * so POST /api/token performs only fast in-memory JWT signing.
 */
function createLiveKitTokenSigner(config) {
  const { apiKey, apiSecret, url } = config.livekit;
  const defaultRoomConfig = new RoomConfiguration({
    agents: [new RoomAgentDispatch({ agentName: 'telecom-agent' })],
  });

  return async function mintJoinToken({ identity, name, roomName }) {
    const at = new AccessToken(apiKey, apiSecret, {
      identity,
      name,
      ttl: '1h',
    });

    at.addGrant({
      roomJoin: true,
      room: roomName,
      canPublish: true,
      canSubscribe: true,
      canPublishData: true,
    });

    at.roomConfig = defaultRoomConfig;

    return {
      token: await at.toJwt(),
      url,
    };
  };
}

export function createTokenRouter({ config, rateLimitMax = 30, log = logger } = {}) {
  const router = express.Router();
  const mintJoinToken = createLiveKitTokenSigner(config);

  const limiter = rateLimit({
    windowMs: 15 * 60 * 1000,
    max: rateLimitMax,
    standardHeaders: true,
    legacyHeaders: false,
    message: {
      error: 'Too many token requests. Please try again later.',
      code: 'RATE_LIMITED',
    },
  });

  router.post('/', limiter, async (req, res, next) => {
    const startAt = performance.now();
    const requestId = (req.get('x-request-id') || randomUUID()).slice(0, 64);
    try {
      const parsed = tokenRequestSchema.safeParse(req.body || {});
      if (!parsed.success) {
        const err = new Error('Invalid token request payload');
        err.statusCode = 400;
        err.code = 'VALIDATION_ERROR';
        err.details = parsed.error.issues.map((i) => `${i.path.join('.')}: ${i.message}`);
        return next(err);
      }

      const identity = parsed.data.identity || `caller-${randomUUID().slice(0, 8)}`;
      const roomName = parsed.data.roomName || `telecom-support-${randomUUID().slice(0, 8)}`;
      const name = parsed.data.name || identity;

      const { token, url } = await mintJoinToken({ identity, name, roomName });
      const token_request_ms = Math.round(performance.now() - startAt);
      res.setHeader('X-Request-Id', requestId);
      log.info({ requestId, roomName, token_request_ms }, 'Minted LiveKit join token');

      res.status(200).json({
        token,
        url,
        roomName,
        identity,
        requestId,
        expiresIn: 3600,
      });
    } catch (err) {
      next(err);
    }
  });

  return router;
}
