import React, { useCallback, useEffect } from 'react';
import {
  LiveKitRoom,
  RoomAudioRenderer,
  useLocalParticipant,
  useRoomContext,
  useVoiceAssistant,
} from '@livekit/components-react';
import { RoomEvent } from 'livekit-client';

const AGENT_STATE_LABELS = {
  disconnected: 'Disconnected',
  connecting: 'Connecting...',
  initializing: 'Starting assistant...',
  listening: 'Listening to you',
  thinking: 'Thinking...',
  speaking: 'Agent speaking',
};

function ActiveCallControls({ onTranscriptEntry, onEndCall }) {
  const room = useRoomContext();
  const { isMicrophoneEnabled, localParticipant } = useLocalParticipant();
  const { state: agentState } = useVoiceAssistant();

  useEffect(() => {
    if (!room) return undefined;

    const handleData = (payload) => {
      try {
        const text = new TextDecoder().decode(payload);
        const msg = JSON.parse(text);
        if (msg?.type === 'transcript' && msg.text) {
          onTranscriptEntry({
            id: `${msg.role}-${msg.timestamp || Date.now()}-${Math.random().toString(36).slice(2, 7)}`,
            role: msg.role,
            text: msg.text,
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

  const toggleMic = useCallback(async () => {
    if (!localParticipant) return;
    await localParticipant.setMicrophoneEnabled(!isMicrophoneEnabled);
  }, [localParticipant, isMicrophoneEnabled]);

  const stateLabel = AGENT_STATE_LABELS[agentState] || 'Connected';
  const isSpeaking = agentState === 'speaking';

  return (
    <div className="call-controls">
      <div className="call-status">
        <span
          className={`status-dot ${isSpeaking ? 'status-dot--speaking' : 'status-dot--active'}`}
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
  onStartCall,
  onEndCall,
  onTranscriptEntry,
  onMediaError,
  onConnectionError,
}) {
  if (!session) {
    return (
      <section className="call-panel">
        <div className="call-panel__idle">
          <div>
            <h2>Voice Support Desk</h2>
            <p>
              Ask about mobile internet troubleshooting, plans, billing, or create a network support
              ticket.
            </p>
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
        />
      </LiveKitRoom>
    </section>
  );
}
