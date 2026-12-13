import { fileURLToPath, pathToFileURL } from 'node:url';
import { ServerOptions, cli, defineAgent } from '@livekit/agents';
import * as silero from '@livekit/agents-plugin-silero';
import { createEmbeddingsAdapter } from '../rag/embeddings.js';
import { getVectorStore } from '../rag/vectorStore.js';
import { getConfig } from '../server/config.js';
import { logger } from '../server/lib/logger.js';
import { createVoiceSessionPipeline } from './pipeline.js';

export default defineAgent({
  prewarm: async (proc) => {
    logger.info('Prewarming Silero VAD, local embeddings, and Supabase connection');
    proc.userData.vad = await silero.VAD.load();
    try {
      await createEmbeddingsAdapter().embedQuery('mobile internet plans warmup');
      await getVectorStore().checkConnection();
    } catch (err) {
      logger.warn({ err }, 'Prewarm auxiliary warmup failed; will lazy-load on first query');
    }
  },

  entry: async (ctx) => {
    const config = getConfig();
    await ctx.connect();

    const vad = ctx.proc.userData.vad || (await silero.VAD.load());
    const { agent, session, providers } = createVoiceSessionPipeline({
      vad,
      config,
      room: ctx.room,
      log: logger,
    });

    logger.info(
      { room: ctx.room.name, providers },
      'Starting Indian telecom voice agent session'
    );

    await session.start({
      agent,
      room: ctx.room,
    });

    await ctx.waitForParticipant();
    session.say(
      'Namaste! Welcome to telecom support. How can I help with your mobile internet, plans, or billing today?',
      { allowInterruptions: true }
    );
  },
});

const isMain = process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href;

if (isMain) {
  const config = getConfig();
  cli.runApp(
    new ServerOptions({
      agent: fileURLToPath(import.meta.url),
      wsURL: config.livekit.url,
      apiKey: config.livekit.apiKey,
      apiSecret: config.livekit.apiSecret,
      logLevel: config.logLevel,
      numIdleProcesses: 1,
    })
  );
}
