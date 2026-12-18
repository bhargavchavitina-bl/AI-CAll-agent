import React, { useCallback, useEffect, useRef, useState } from 'react';
import {
  LiveKitRoom,
  RoomAudioRenderer,
  useIsSpeaking,
  useLocalParticipant,
  useRoomContext,
  useVoiceAssistant,
} from '@livekit/components-react';
import { ParticipantKind, RoomEvent, Track } from 'livekit-client';
import logoUrl from '../assets/logo.svg';

const AUDIO_CAPTURE_OPTIONS = {
  echoCancellation: true,
  noiseSuppression: true,
  autoGainControl: true,
};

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
  onConnectionError,
  isWaitingForAgent = false,
}) {
  const room = useRoomContext();
  const { isMicrophoneEnabled, localParticipant, microphoneTrack } = useLocalParticipant();
  const { state: agentState } = useVoiceAssistant();
  const isUserSpeaking = useIsSpeaking(localParticipant);

  const [optimisticThinking, setOptimisticThinking] = useState(false);
  const [micLevel, setMicLevel] = useState(0);
  const [silentMicWarning, setSilentMicWarning] = useState(false);
  const [audioDevices, setAudioDevices] = useState([]);
  const [selectedDeviceId, setSelectedDeviceId] = useState('');
  const prevUserSpeakingRef = useRef(false);
  const prevAgentStateRef = useRef(agentState);
  const lastAudioActiveAtRef = useRef(Date.now());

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
        } else if (msg?.type === 'error' && msg.message && onConnectionError) {
          setOptimisticThinking(false);
          onConnectionError(msg.message);
        }
      } catch {
        // Ignore non-JSON data packets
      }
    };

    room.on(RoomEvent.DataReceived, handleData);
    return () => {
      room.off(RoomEvent.DataReceived, handleData);
    };
  }, [room, onTranscriptEntry, onConnectionError]);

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

  useEffect(() => {
    if (!navigator?.mediaDevices?.enumerateDevices) return undefined;
    let cancelled = false;

    const loadDevices = async () => {
      try {
        const devices = await navigator.mediaDevices.enumerateDevices();
        if (cancelled) return;
        const inputs = devices.filter((d) => d.kind === 'audioinput');
        setAudioDevices(inputs);
      } catch {
        // Ignore device enumeration failures in restricted environments
      }
    };

    void loadDevices();
    navigator.mediaDevices.addEventListener?.('devicechange', loadDevices);
    return () => {
      cancelled = true;
      navigator.mediaDevices.removeEventListener?.('devicechange', loadDevices);
    };
  }, []);

  useEffect(() => {
    const AudioCtx = globalThis.AudioContext || globalThis.webkitAudioContext;
    const pub =
      microphoneTrack ||
      (Track?.Source?.Microphone &&
        localParticipant?.getTrackPublication?.(Track.Source.Microphone));
    const mediaTrack = pub?.track?.mediaStreamTrack;

    if (!isMicrophoneEnabled || !mediaTrack || typeof AudioCtx !== 'function') {
      setMicLevel(0);
      setSilentMicWarning(false);
      return undefined;
    }

    let ctx = null;
    let timer = null;
    lastAudioActiveAtRef.current = Date.now();
    setSilentMicWarning(false);

    try {
      ctx = new AudioCtx();
      const source = ctx.createMediaStreamSource(new MediaStream([mediaTrack]));
      const analyser = ctx.createAnalyser();
      analyser.fftSize = 256;
      source.connect(analyser);
      const samples = new Uint8Array(analyser.frequencyBinCount);

      timer = setInterval(() => {
        analyser.getByteTimeDomainData(samples);
        let maxDev = 0;
        for (let i = 0; i < samples.length; i += 1) {
          const dev = Math.abs(samples[i] - 128);
          if (dev > maxDev) maxDev = dev;
        }
        const normalized = Math.min(1, maxDev / 32);
        setMicLevel(normalized);
        if (maxDev >= 2) {
          lastAudioActiveAtRef.current = Date.now();
          setSilentMicWarning(false);
        } else if (Date.now() - lastAudioActiveAtRef.current > 6000) {
          setSilentMicWarning(true);
        }
      }, 150);
    } catch {
      // Ignore Web Audio setup errors in headless/unsupported browsers
    }

    return () => {
      if (timer) clearInterval(timer);
      if (ctx && typeof ctx.close === 'function') {
        void ctx.close().catch(() => {});
      }
    };
  }, [isMicrophoneEnabled, localParticipant, microphoneTrack]);

  const toggleMic = useCallback(async () => {
    if (!localParticipant) return;
    await localParticipant.setMicrophoneEnabled(!isMicrophoneEnabled);
  }, [localParticipant, isMicrophoneEnabled]);

  const handleDeviceChange = useCallback(
    async (e) => {
      const deviceId = e.target.value;
      setSelectedDeviceId(deviceId);
      if (room?.switchActiveDevice && deviceId) {
        await room.switchActiveDevice('audioinput', deviceId);
        lastAudioActiveAtRef.current = Date.now();
        setSilentMicWarning(false);
      }
    },
    [room]
  );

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
    <div className="call-controls-wrap">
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
          {isMicrophoneEnabled && (
            <span className="mic-meter" aria-label="Microphone input level" title="Microphone input level">
              <span
                className="mic-meter__fill"
                style={{ width: `${Math.round(Math.max(8, micLevel * 100))}%` }}
              />
            </span>
          )}
        </div>

        <div className="call-actions">
          {audioDevices.length > 1 && (
            <select
              className="mic-select"
              aria-label="Microphone input device"
              value={selectedDeviceId}
              onChange={handleDeviceChange}
            >
              <option value="">Default microphone</option>
              {audioDevices.map((d, idx) => (
                <option key={d.deviceId || idx} value={d.deviceId}>
                  {d.label || `Microphone ${idx + 1}`}
                </option>
              ))}
            </select>
          )}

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

      {isMicrophoneEnabled && silentMicWarning && (
        <p className="mic-warning" role="status">
          No microphone audio detected. Check that your mic is not hardware-muted or pick a
          different microphone above.
        </p>
      )}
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
  const handleRoomDisconnected = useCallback(() => {
    onEndCall('Call disconnected.');
  }, [onEndCall]);

  const handleRoomError = useCallback(
    (err) => {
      onConnectionError(err?.message || 'LiveKit connection error');
    },
    [onConnectionError]
  );

  const handleMediaFailure = useCallback(
    (failure) => {
      onMediaError(
        `Microphone access failed (${failure || 'permission denied'}). Please allow mic permissions and retry.`
      );
    },
    [onMediaError]
  );

  const handleEndCallClick = useCallback(() => {
    onEndCall();
  }, [onEndCall]);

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
        audio={AUDIO_CAPTURE_OPTIONS}
        video={false}
        onConnected={onRoomConnected}
        onDisconnected={handleRoomDisconnected}
        onError={handleRoomError}
        onMediaDeviceFailure={handleMediaFailure}
      >
        <RoomAudioRenderer />
        <ActiveCallControls
          onTranscriptEntry={onTranscriptEntry}
          onEndCall={handleEndCallClick}
          onAgentJoined={onAgentJoined}
          onConnectionError={onConnectionError}
          isWaitingForAgent={isWaitingForAgent}
        />
      </LiveKitRoom>
    </section>
  );
}
