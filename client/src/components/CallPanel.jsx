import React, { useCallback, useEffect, useRef, useState } from 'react';
import {
  LiveKitRoom,
  RoomAudioRenderer,
  useIsSpeaking,
  useLocalParticipant,
  useRoomContext,
  useVoiceAssistant,
} from '@livekit/components-react';
import { ParticipantKind, RoomEvent } from 'livekit-client';
import logoUrl from '../assets/logo.svg';

function isAgentParticipant(participant) {
  if (!participant) return false;
  return Boolean(
    participant.isAgent ||
      (ParticipantKind?.AGENT !== undefined && participant.kind === ParticipantKind.AGENT) ||
      String(participant.identity || '').startsWith('agent-')
  );
}

const AGENT_STATE_LABELS = {
  disconnected: 'Disconnected',
  connecting: 'Connecting...',
  initializing: 'Starting assistant...',
  listening: 'Listening to you',
  thinking: 'Thinking...',
  speaking: 'Speaking...',
};

export function ActiveCallControls({
  onTranscriptEntry,
  onEndCall,
  onAgentJoined,
  isWaitingForAgent = false,
}) {
  const room = useRoomContext();
  const { isMicrophoneEnabled, localParticipant } = useLocalParticipant();
  const { state: agentState } = useVoiceAssistant();
  const isUserSpeaking = useIsSpeaking(localParticipant);

  const [optimisticThinking, setOptimisticThinking] = useState(false);
  const prevUserSpeakingRef = useRef(false);
  const prevAgentStateRef = useRef(agentState);

  useEffect(() => {
    const wasSpeaking = prevUserSpeakingRef.current;
    prevUserSpeakingRef.current = isUserSpeaking;

    if (isUserSpeaking) {
      setOptimisticThinking(false);
      return;
    }

    // User just stopped speaking -> immediately show "Thinking..." before server round-trip
    if (wasSpeaking && !isUserSpeaking && agentState !== 'speaking') {
      setOptimisticThinking(true);
    }
  }, [isUserSpeaking, agentState]);

  useEffect(() => {
    const prevState = prevAgentStateRef.current;
    prevAgentStateRef.current = agentState;

    if (agentState === 'speaking' || (prevState === 'thinking' && agentState === 'listening')) {
      setOptimisticThinking(false);
    }
  }, [agentState]);

  useEffect(() => {
    if (!optimisticThinking) return undefined;
    const timeout = setTimeout(() => setOptimisticThinking(false), 8000);
    return () => clearTimeout(timeout);
  }, [optimisticThinking]);

  useEffect(() => {
    if (!room) return undefined;

    const handleData = (payload) => {
      try {
        const text = new TextDecoder().decode(payload);
        const msg = JSON.parse(text);
        if (msg?.type === 'transcript' && msg.text) {
          if (msg.role === 'agent') {
            setOptimisticThinking(false);
          }
          onTranscriptEntry({
            id: `${msg.role}-${msg.timestamp || Date.now()}-${Math.random().toString(36).slice(2, 7)}`,
            role: msg.role,
            text: msg.text,
            isFinal: msg.isFinal !== undefined ? Boolean(msg.isFinal) : true,
            sources: msg.sources || [],
            timestamp: msg.timestamp || Date.now(),
          });
        }
      } catch {
        // Ignore non-JSON data packets
      }
    };

    room.on(RoomEvent.DataReceived, handleData);
    return () => {
      room.off(RoomEvent.DataReceived, handleData);
    };
  }, [room, onTranscriptEntry]);

  useEffect(() => {
    if (!room || !onAgentJoined) return undefined;

    const participants = room.remoteParticipants ? Array.from(room.remoteParticipants.values()) : [];
    if (participants.some(isAgentParticipant)) {
      onAgentJoined();
    }

    const handleParticipantConnected = (participant) => {
      if (isAgentParticipant(participant)) {
        onAgentJoined();
      }
    };

    room.on(RoomEvent.ParticipantConnected, handleParticipantConnected);
    return () => {
      room.off(RoomEvent.ParticipantConnected, handleParticipantConnected);
    };
  }, [room, onAgentJoined]);

  const toggleMic = useCallback(async () => {
    if (!localParticipant) return;
    await localParticipant.setMicrophoneEnabled(!isMicrophoneEnabled);
  }, [localParticipant, isMicrophoneEnabled]);

  let effectiveState = agentState;
  if (isWaitingForAgent) {
    effectiveState = 'connecting';
  } else if (agentState === 'speaking') {
    effectiveState = 'speaking';
  } else if (isUserSpeaking) {
    effectiveState = 'listening';
  } else if (optimisticThinking || agentState === 'thinking') {
    effectiveState = 'thinking';
  }

  const stateLabel =
    effectiveState === 'listening' && isUserSpeaking
      ? 'Listening (speaking...)'
      : AGENT_STATE_LABELS[effectiveState] || 'Connected';
  const isSpeaking = effectiveState === 'speaking';
  const isThinking = effectiveState === 'thinking';

  return (
    <div className="call-controls">
      <div className="call-status">
        <span
          className={`status-dot ${
            isSpeaking
              ? 'status-dot--speaking'
              : isThinking
                ? 'status-dot--thinking'
                : 'status-dot--active'
          }`}
          aria-hidden="true"
        />
        <span className="status-label" data-testid="agent-state">
          {stateLabel}
        </span>
      </div>

      <div className="call-actions">
        <button
          type="button"
          className={`btn ${isMicrophoneEnabled ? 'btn--secondary' : 'btn--warning'}`}
          onClick={toggleMic}
          aria-pressed={!isMicrophoneEnabled}
        >
          {isMicrophoneEnabled ? 'Mute Mic' : 'Unmute Mic'}
        </button>

        <button
          type="button"
          className="btn btn--danger"
          onClick={onEndCall}
        >
          End Call
        </button>
      </div>
    </div>
  );
}

export default function CallPanel({
  session,
  isConnecting,
  isWaitingForAgent = false,
  onStartCall,
  onEndCall,
  onRoomConnected,
  onAgentJoined,
  onTranscriptEntry,
  onMediaError,
  onConnectionError,
}) {
  if (!session) {
    return (
      <section className="call-panel">
        <div className="call-panel__idle">
          <div className="call-panel__intro">
            <img src={logoUrl} alt="AI Calling Agent logo" className="start-logo" />
            <div>
              <h2>AI Calling Agent</h2>
              <p>
                Ask about mobile internet troubleshooting, prepaid plans, billing, or create a
                support ticket.
              </p>
            </div>
          </div>
          <button
            type="button"
            className="btn btn--primary btn--large"
            onClick={onStartCall}
            disabled={isConnecting}
          >
            {isConnecting ? 'Connecting...' : 'Start call'}
          </button>
        </div>
      </section>
    );
  }

  return (
    <section className="call-panel">
      <LiveKitRoom
        token={session.token}
        serverUrl={session.url}
        connect={true}
        audio={true}
        video={false}
        onConnected={onRoomConnected}
        onDisconnected={() => onEndCall('Call disconnected.')}
        onError={(err) => onConnectionError(err?.message || 'LiveKit connection error')}
        onMediaDeviceFailure={(failure) =>
          onMediaError(
            `Microphone access failed (${failure || 'permission denied'}). Please allow mic permissions and retry.`
          )
        }
      >
        <RoomAudioRenderer />
        <ActiveCallControls
          onTranscriptEntry={onTranscriptEntry}
          onEndCall={() => onEndCall()}
          onAgentJoined={onAgentJoined}
          isWaitingForAgent={isWaitingForAgent}
        />
      </LiveKitRoom>
    </section>
  );
}
