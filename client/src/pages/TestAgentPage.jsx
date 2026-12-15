import React, { useCallback, useEffect, useRef, useState } from 'react';
import CallPanel from '../components/CallPanel.jsx';
import Transcript from '../components/Transcript.jsx';
import { fetchLiveKitToken } from '../lib/api.js';

const CONNECTION_DEADLINE_MS = 10000;

export default function TestAgentPage() {
  const [session, setSession] = useState(null);
  const [isConnecting, setIsConnecting] = useState(false);
  const [agentJoined, setAgentJoined] = useState(false);
  const [error, setError] = useState('');
  const [entries, setEntries] = useState([]);
  const timingRef = useRef(null);
  const deadlineTimerRef = useRef(null);

  const clearDeadlineTimer = useCallback(() => {
    if (deadlineTimerRef.current !== null) {
      clearTimeout(deadlineTimerRef.current);
      deadlineTimerRef.current = null;
    }
  }, []);

  useEffect(() => () => clearDeadlineTimer(), [clearDeadlineTimer]);

  const handleStartCall = useCallback(async () => {
    clearDeadlineTimer();
    setError('');
    setAgentJoined(false);
    setIsConnecting(true);

    try {
      if (navigator.mediaDevices?.getUserMedia) {
        const stream = await navigator.mediaDevices.getUserMedia({ audio: true });
        for (const track of stream.getTracks()) {
          track.stop();
        }
      }
    } catch {
      setIsConnecting(false);
      setError('Microphone permission was denied. Please enable microphone access in your browser.');
      return;
    }

    const requestId = globalThis.crypto?.randomUUID
      ? globalThis.crypto.randomUUID()
      : `req-${Date.now()}`;
    const tokenStartAt = performance.now();

    deadlineTimerRef.current = setTimeout(() => {
      deadlineTimerRef.current = null;
      const t = timingRef.current;
      if (t && !t.logged) {
        t.logged = true;
        console.info('[CallTiming]', {
          requestId: t.requestId,
          token_request_ms: t.token_request_ms,
          livekit_connect_ms: t.livekit_connect_ms,
          agent_joined_ms: null,
          timedOut: true,
        });
      }
      setSession(null);
      setIsConnecting(false);
      setAgentJoined(false);
      setError('Connection took more than 10 seconds waiting for the agent. Please retry.');
    }, CONNECTION_DEADLINE_MS);

    try {
      const tokenData = await fetchLiveKitToken({ requestId, timeoutMs: 8000 });
      const tokenReceivedAt = performance.now();
      timingRef.current = {
        requestId: tokenData.requestId || requestId,
        token_request_ms: Math.round(tokenReceivedAt - tokenStartAt),
        tokenReceivedAt,
        roomConnectedAt: null,
        livekit_connect_ms: null,
        agent_joined_ms: null,
        logged: false,
      };
      setEntries([]);
      setSession(tokenData);
    } catch (err) {
      clearDeadlineTimer();
      setIsConnecting(false);
      setError(err.message || 'Unable to start call: token request failed.');
    }
  }, [clearDeadlineTimer]);

  const handleRoomConnected = useCallback(() => {
    const t = timingRef.current;
    if (!t || t.roomConnectedAt !== null) return;
    const now = performance.now();
    t.roomConnectedAt = now;
    t.livekit_connect_ms = Math.round(now - t.tokenReceivedAt);
  }, []);

  const handleAgentJoined = useCallback(() => {
    clearDeadlineTimer();
    setIsConnecting(false);
    setAgentJoined(true);

    const t = timingRef.current;
    if (!t || t.logged) return;
    const now = performance.now();
    const baseAt = t.roomConnectedAt ?? t.tokenReceivedAt;
    if (t.livekit_connect_ms === null) {
      t.livekit_connect_ms = 0;
    }
    t.agent_joined_ms = Math.round(now - baseAt);
    t.logged = true;
    console.info('[CallTiming]', {
      requestId: t.requestId,
      token_request_ms: t.token_request_ms,
      livekit_connect_ms: t.livekit_connect_ms,
      agent_joined_ms: t.agent_joined_ms,
    });
  }, [clearDeadlineTimer]);

  const handleEndCall = useCallback(
    (disconnectReason) => {
      clearDeadlineTimer();
      const t = timingRef.current;
      if (t && !t.logged) {
        t.logged = true;
        console.info('[CallTiming]', {
          requestId: t.requestId,
          token_request_ms: t.token_request_ms,
          livekit_connect_ms: t.livekit_connect_ms,
          agent_joined_ms: t.agent_joined_ms,
        });
      }
      setSession(null);
      setIsConnecting(false);
      setAgentJoined(false);
      if (typeof disconnectReason === 'string' && disconnectReason) {
        setError(disconnectReason);
      }
    },
    [clearDeadlineTimer]
  );

  const handleConnectionError = useCallback(
    (msg) => {
      clearDeadlineTimer();
      setIsConnecting(false);
      setError(msg);
    },
    [clearDeadlineTimer]
  );

  const handleTranscriptEntry = useCallback((entry) => {
    setEntries((prev) => {
      if (entry.role === 'user') {
        const lastIdx = prev.length - 1;
        const last = prev[lastIdx];
        if (last && last.role === 'user' && last.isFinal === false) {
          const next = [...prev];
          next[lastIdx] = {
            ...last,
            text: entry.text,
            isFinal: entry.isFinal !== false,
            timestamp: entry.timestamp || last.timestamp,
          };
          return next;
        }
      }
      return [...prev, entry];
    });
  }, []);

  return (
    <div className="page-stack">
      <header className="page-header">
        <h1>Test Agent</h1>
        <p className="page-subtitle">
          Run a live browser voice session and inspect real-time transcripts and knowledge base
          citations.
        </p>
      </header>

      {error && (
        <div className="error-banner" role="alert">
          <span>{error}</span>
          <div className="error-banner__actions">
            {!session && (
              <button
                type="button"
                className="btn btn--secondary btn--sm"
                onClick={handleStartCall}
              >
                Retry
              </button>
            )}
            <button
              type="button"
              className="error-banner__close"
              onClick={() => setError('')}
              aria-label="Dismiss error"
            >
              Dismiss
            </button>
          </div>
        </div>
      )}

      <CallPanel
        session={session}
        isConnecting={isConnecting}
        isWaitingForAgent={Boolean(session) && !agentJoined}
        onStartCall={handleStartCall}
        onEndCall={handleEndCall}
        onRoomConnected={handleRoomConnected}
        onAgentJoined={handleAgentJoined}
        onTranscriptEntry={handleTranscriptEntry}
        onMediaError={handleConnectionError}
        onConnectionError={handleConnectionError}
      />

      <Transcript entries={entries} />
    </div>
  );
}
