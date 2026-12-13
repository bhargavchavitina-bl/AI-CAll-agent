import pino from 'pino';

/**
 * Creates a pino logger using LOG_LEVEL from env or an explicit override.
 * Avoids hard-requiring full startup config so early bootstrap errors still log cleanly.
 */
export function createLogger(level = process.env.LOG_LEVEL || 'info') {
  return pino({
    level,
    base: { service: 'indian-telecom-voice-agent' },
    timestamp: pino.stdTimeFunctions.isoTime,
  });
}

export const logger = createLogger();
export default logger;
