import { randomUUID } from 'node:crypto';
import { RoomAgentDispatch, RoomConfiguration } from '@livekit/protocol';
import express from 'express';
import rateLimit from 'express-rate-limit';
import { AccessToken } from 'livekit-server-sdk';
import { z } from 'zod';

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

export function createTokenRouter({ config, rateLimitMax = 30 } = {}) {
  const router = express.Router();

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

      const at = new AccessToken(config.livekit.apiKey, config.livekit.apiSecret, {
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

      at.roomConfig = new RoomConfiguration({
        agents: [new RoomAgentDispatch({ agentName: 'telecom-agent' })],
      });

      const token = await at.toJwt();

      res.status(200).json({
        token,
        url: config.livekit.url,
        roomName,
        identity,
        expiresIn: 3600,
      });
    } catch (err) {
      next(err);
    }
  });

  return router;
}
