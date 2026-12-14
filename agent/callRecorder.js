import { createClient } from '@supabase/supabase-js';
import { logger } from '../server/lib/logger.js';

/**
 * Safely parses room metadata attached by outbound call dispatch or returns browser test defaults.
 */
export function parseRoomCallMetadata(rawMetadata) {
  if (!rawMetadata || typeof rawMetadata !== 'string') {
    return {
      direction: 'test',
      callId: null,
      purpose: null,
      customerFirstName: null,
    };
  }

  try {
    const parsed = JSON.parse(rawMetadata);
    return {
      direction: parsed?.direction === 'outbound' ? 'outbound' : 'test',
      callId: typeof parsed?.callId === 'string' ? parsed.callId : null,
      purpose: typeof parsed?.purpose === 'string' ? parsed.purpose : null,
      customerFirstName:
        typeof parsed?.customerFirstName === 'string' && parsed.customerFirstName.trim()
          ? parsed.customerFirstName.trim()
          : null,
    };
  } catch {
    return {
      direction: 'test',
      callId: null,
      purpose: null,
      customerFirstName: null,
    };
  }
}

/**
 * Generates the initial spoken greeting based on call direction, purpose, and customer first name.
 */
export function buildInitialGreeting(metadata) {
  if (metadata?.direction !== 'outbound') {
    return 'Namaste! Welcome to telecom support. How can I help with your mobile internet, plans, or billing today?';
  }

  const namePart = metadata.customerFirstName ? ` ${metadata.customerFirstName}` : '';
  switch (metadata.purpose) {
    case 'Network support follow-up':
      return `Namaste${namePart}! I am calling from telecom support regarding your network support follow-up. Is now a good time to speak?`;
    case 'Plan information':
      return `Namaste${namePart}! I am calling from telecom support to share the plan information you requested. Is now a good time to speak?`;
    case 'Ticket update':
      return `Namaste${namePart}! I am calling from telecom support with an update on your support ticket. Is now a good time to speak?`;
    default:
      return `Namaste${namePart}! I am calling from telecom support. Is now a good time to speak?`;
  }
}

function createSupabaseAdminClient(config) {
  const url = config?.supabase?.url;
  const key = config?.supabase?.serviceRoleKey;
  if (!url || !key) return null;
  return createClient(url, key, {
    auth: {
      persistSession: false,
      autoRefreshToken: false,
    },
  });
}

/**
 * Persists call lifecycle updates (`calls`) and real-time turns (`call_turns`) to Supabase.
 * Failures log warnings without interrupting live voice streaming.
 */
export function createCallRecorder({
  roomName,
  roomMetadata = '',
  config,
  supabaseClient,
  nowFn = () => new Date(),
  log = logger,
} = {}) {
  const client = supabaseClient || createSupabaseAdminClient(config);
  const metadata = parseRoomCallMetadata(roomMetadata);

  let callId = metadata.callId;
  let startedAt = null;
  let answeredAt = null;
  let nextTurnIndex = 0;
  let readyPromise = null;
  let writeChain = Promise.resolve();
  let endPromise = null;
  let ended = false;

  async function ensureCallRow() {
    if (!client || !roomName) return null;
    if (callId) return callId;

    startedAt = startedAt || nowFn();
    const startedIso = startedAt.toISOString();

    if (metadata.direction === 'outbound') {
      const { data: existing } = await client
        .from('calls')
        .select('id, started_at')
        .eq('room_name', roomName)
        .maybeSingle();

      if (existing?.id) {
        callId = existing.id;
        startedAt = existing.started_at ? new Date(existing.started_at) : startedAt;
        return callId;
      }
    }

    const insertPayload = {
      room_name: roomName,
      direction: metadata.direction,
      ...(metadata.purpose ? { purpose: metadata.purpose } : {}),
      ...(metadata.customerFirstName ? { customer_first_name: metadata.customerFirstName } : {}),
      status: metadata.direction === 'test' ? 'dialing' : 'ringing',
      consent_recorded: true,
      started_at: startedIso,
    };

    const { data, error } = await client
      .from('calls')
      .upsert(insertPayload, { onConflict: 'room_name' })
      .select('id, started_at')
      .single();

    if (error) {
      log.warn({ error: error.message, roomName }, 'Failed to persist call start row');
      return null;
    }

    callId = data?.id || null;
    if (data?.started_at) {
      startedAt = new Date(data.started_at);
    }
    return callId;
  }

  function startCall() {
    if (!readyPromise) {
      readyPromise = ensureCallRow().catch((err) => {
        log.warn({ err, roomName }, 'Unexpected error initializing call record');
        return null;
      });
    }
    return readyPromise;
  }

  function markConnected() {
    writeChain = writeChain.then(async () => {
      if (!client) return;
      const id = await startCall();
      if (!id) return;

      answeredAt = answeredAt || nowFn();
      const { error } = await client
        .from('calls')
        .update({
          status: 'connected',
          answered_at: answeredAt.toISOString(),
        })
        .eq('id', id);

      if (error) {
        log.warn({ error: error.message, callId: id }, 'Failed to mark call connected');
      }
    });
    return writeChain;
  }

  function recordTurn({ speaker, text, sources = [], latencyMs = null }) {
    const cleanText = typeof text === 'string' ? text.trim() : '';
    if (!cleanText || (speaker !== 'customer' && speaker !== 'agent')) {
      return null;
    }

    const turnIndex = nextTurnIndex++;
    const createdAtIso = nowFn().toISOString();

    writeChain = writeChain.then(async () => {
      if (!client) return;
      const id = await startCall();
      if (!id) return;

      const { error } = await client.from('call_turns').insert({
        call_id: id,
        turn_index: turnIndex,
        speaker,
        text: cleanText,
        sources: Array.isArray(sources) ? sources : [],
        latency_ms: typeof latencyMs === 'number' ? Math.max(0, Math.round(latencyMs)) : null,
        created_at: createdAtIso,
      });

      if (error) {
        log.warn(
          { error: error.message, callId: id, turnIndex, speaker },
          'Failed to insert call_turns row'
        );
      }
    });

    return turnIndex;
  }

  function attachLatency(turnIndex, latencyMs) {
    if (typeof turnIndex !== 'number' || typeof latencyMs !== 'number') return Promise.resolve();
    const rounded = Math.max(0, Math.round(latencyMs));

    writeChain = writeChain.then(async () => {
      if (!client) return;
      const id = await startCall();
      if (!id) return;

      const { error } = await client
        .from('call_turns')
        .update({ latency_ms: rounded })
        .eq('call_id', id)
        .eq('turn_index', turnIndex);

      if (error) {
        log.warn(
          { error: error.message, callId: id, turnIndex },
          'Failed to update turn latency_ms'
        );
      }
    });

    return writeChain;
  }

  function endCall({ outcome, status = 'ended', failureReason = null } = {}) {
    if (ended) return endPromise;
    ended = true;

    endPromise = writeChain.then(async () => {
      if (!client) return;
      const id = await startCall();
      if (!id) return;

      const endedAt = nowFn();
      const baseTime = answeredAt || startedAt || endedAt;
      const durationSeconds = Math.max(0, Math.round((endedAt.getTime() - baseTime.getTime()) / 1000));
      const resolvedOutcome =
        outcome || (failureReason ? 'failed' : answeredAt ? 'completed' : 'no_answer');

      const { error } = await client
        .from('calls')
        .update({
          status,
          outcome: resolvedOutcome,
          ended_at: endedAt.toISOString(),
          duration_seconds: durationSeconds,
          ...(failureReason ? { failure_reason: failureReason } : {}),
        })
        .eq('id', id);

      if (error) {
        log.warn({ error: error.message, callId: id }, 'Failed to finalize call row');
      }
    });

    return endPromise;
  }

  return {
    metadata,
    getCallId: () => callId,
    startCall,
    markConnected,
    recordTurn,
    attachLatency,
    endCall,
    flush: () => writeChain,
  };
}
