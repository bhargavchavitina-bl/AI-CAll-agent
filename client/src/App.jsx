import React, { useCallback, useState } from 'react';
import logoUrl from './assets/logo.svg';
import CallPanel from './components/CallPanel.jsx';
import Transcript from './components/Transcript.jsx';
import { fetchLiveKitToken } from './lib/api.js';

export default function App() {
  const [session, setSession] = useState(null);
  const [isConnecting, setIsConnecting] = useState(false);
  const [error, setError] = useState('');
  const [entries, setEntries] = useState([]);

  const handleStartCall = useCallback(async () => {
    setError('');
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

    try {
      const tokenData = await fetchLiveKitToken();
      setEntries([]);
      setSession(tokenData);
    } catch (err) {
      setError(err.message || 'Unable to start call: token request failed.');
    } finally {
      setIsConnecting(false);
    }
  }, []);

  const handleEndCall = useCallback((disconnectReason) => {
    setSession(null);
    setIsConnecting(false);
    if (typeof disconnectReason === 'string' && disconnectReason) {
      setError(disconnectReason);
    }
  }, []);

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
    <div className="app-shell">
      <header className="app-header">
        <div className="app-brand">
          <img src={logoUrl} alt="AI Calling Agent logo" className="brand-logo" />
          <div>
            <span className="app-header__eyebrow">Real-Time Voice Support</span>
            <h1>AI Calling Agent</h1>
          </div>
        </div>
      </header>

      {error && (
        <div className="error-banner" role="alert">
          <span>{error}</span>
          <button
            type="button"
            className="error-banner__close"
            onClick={() => setError('')}
            aria-label="Dismiss error"
          >
            Dismiss
          </button>
        </div>
      )}

      <main className="app-main">
        <CallPanel
          session={session}
          isConnecting={isConnecting}
          onStartCall={handleStartCall}
          onEndCall={handleEndCall}
          onTranscriptEntry={handleTranscriptEntry}
          onMediaError={setError}
          onConnectionError={setError}
        />

        <Transcript entries={entries} />
      </main>
    </div>
  );
}
