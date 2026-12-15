import { fileURLToPath, pathToFileURL } from 'node:url';
import { ServerOptions, cli, defineAgent } from '@livekit/agents';
import * as silero from '@livekit/agents-plugin-silero';
import { createEmbeddingsAdapter } from '../rag/embeddings.js';
import { getVectorStore } from '../rag/vectorStore.js';
import { getConfig } from '../server/config.js';
import { logger } from '../server/lib/logger.js';
import { buildInitialGreeting, createCallRecorder } from './callRecorder.js';
import { createVoiceSessionPipeline } from './pipeline.js';

export default defineAgent({
  prewarm: async (proc) => {
    logger.info('Prewarming Silero VAD, local embeddings, and Supabase connection');
    const [vadResult, embedResult, indexResult] = await Promise.allSettled([
      silero.VAD.load(),
      createEmbeddingsAdapter().embedQuery('mobile internet plans warmup'),
      getVectorStore().warmIndex(),
    ]);
    if (vadResult.status === 'fulfilled') {
      proc.userData.vad = vadResult.value;
    } else {
      logger.warn({ err: vadResult.reason }, 'Prewarm Silero VAD failed; will lazy-load on call');
    }
    if (embedResult.status === 'rejected' || indexResult.status === 'rejected') {
      logger.warn('Prewarm auxiliary warmup failed; will lazy-load on first query');
    }
  },

  entry: async (ctx) => {
    const config = getConfig();
    await ctx.connect();

    const callRecorder = createCallRecorder({
      roomName: ctx.room.name,
      roomMetadata: ctx.job?.metadata || ctx.room.metadata,
      config,
      log: logger,
    });
    await callRecorder.startCall();

    ctx.addShutdownCallback(async () => {
      await callRecorder.endCall();
    });

    const vad = ctx.proc.userData.vad || (await silero.VAD.load());
    const { agent, session, providers } = createVoiceSessionPipeline({
      vad,
      config,
      room: ctx.room,
      callRecorder,
      log: logger,
    });

    logger.info(
      { room: ctx.room.name, direction: callRecorder.metadata.direction, providers },
      'Starting Indian telecom voice agent session'
    );

    await session.start({
      agent,
      room: ctx.room,
    });

    await ctx.waitForParticipant();
    await callRecorder.markConnected();

    session.say(buildInitialGreeting(callRecorder.metadata), {
      allowInterruptions: true,
    });
  },
});

const isMain = process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href;

if (isMain) {
  const config = getConfig();
  cli.runApp(
    new ServerOptions({
      agent: fileURLToPath(import.meta.url),
      agentName: 'telecom-agent',
      wsURL: config.livekit.url,
      apiKey: config.livekit.apiKey,
      apiSecret: config.livekit.apiSecret,
      logLevel: config.logLevel,
      numIdleProcesses: 2,
    })
  );
}
