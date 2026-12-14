import { useEffect, useState } from 'react';
import { Link, useParams } from 'react-router-dom';
import { AdminKeyPrompt } from '../components/AdminKeyPrompt';
import SourceBadge from '../components/SourceBadge';
import {
  clearStoredAdminKey,
  exportCallTranscriptText,
  fetchCallTurns,
  getStoredAdminKey,
  setStoredAdminKey,
} from '../lib/api';

function formatIstDateTime(isoString) {
  if (!isoString) return '—';
  const date = new Date(isoString);
  if (Number.isNaN(date.getTime())) return '—';
  return `${new Intl.DateTimeFormat('en-IN', {
    timeZone: 'Asia/Kolkata',
    dateStyle: 'medium',
    timeStyle: 'medium',
    hour12: true,
  }).format(date)} IST`;
}

function formatDuration(seconds) {
  if (typeof seconds !== 'number' || Number.isNaN(seconds)) return '—';
  if (seconds < 60) return `${seconds}s`;
  const mins = Math.floor(seconds / 60);
  const secs = seconds % 60;
  return `${mins}m ${secs}s`;
}

function buildPlainTextTranscript(call, turns) {
  const header = [
    `Call ID: ${call.id}`,
    `Room: ${call.room_name}`,
    `Direction: ${call.direction === 'outbound' ? 'Outbound' : 'Test'}`,
    `Number: ${call.direction === 'test' ? 'Browser' : call.phone_masked || 'N/A'}`,
    `Started: ${formatIstDateTime(call.started_at)}`,
    `Duration: ${formatDuration(call.duration_seconds)}`,
    `Status: ${call.status}${call.outcome ? ` (${call.outcome})` : ''}`,
    '---',
  ];

  const body = turns.map((turn) => {
    const label = turn.speaker === 'customer' ? 'Customer' : 'Agent';
    const time = formatIstDateTime(turn.created_at);
    const latency = typeof turn.latency_ms === 'number' ? ` [${turn.latency_ms} ms]` : '';
    const line = `#${turn.turn_index + 1} [${time}] ${label}${latency}: ${turn.text}`;
    if (Array.isArray(turn.sources) && turn.sources.length > 0) {
      const refs = turn.sources
        .map((s) => `${s.source_file} p.${s.page} (${s.evidence_level})`)
        .join('; ');
      return `${line}\n  Sources: ${refs}`;
    }
    return line;
  });

  return [...header, ...body].join('\n');
}

export default function TranscriptDetailPage() {
  const { id } = useParams();
  const [adminKey, setAdminKey] = useState(() => getStoredAdminKey());
  const [authError, setAuthError] = useState('');

  const [call, setCall] = useState(null);
  const [turns, setTurns] = useState([]);
  const [loading, setLoading] = useState(false);
  const [error, setError] = useState('');
  const [copied, setCopied] = useState(false);

  const handleSaveAdminKey = (key) => {
    setStoredAdminKey(key);
    setAdminKey(key);
    setAuthError('');
    setError('');
  };

  useEffect(() => {
    if (!adminKey || !id) return undefined;
    let cancelled = false;

    const load = async () => {
      setLoading(true);
      setError('');
      try {
        const res = await fetchCallTurns(id, adminKey);
        if (!cancelled) {
          setCall(res.call || null);
          setTurns(res.turns || []);
        }
      } catch (err) {
        if (cancelled) return;
        if (err.status === 401) {
          clearStoredAdminKey();
          setAdminKey('');
          setAuthError('Unauthorized — admin key rejected.');
        } else {
          setError(err.message || 'Unable to load transcript details.');
        }
      } finally {
        if (!cancelled) {
          setLoading(false);
        }
      }
    };

    void load();
    return () => {
      cancelled = true;
    };
  }, [adminKey, id]);

  const handleCopyTranscript = async () => {
    if (!call) return;
    const text = buildPlainTextTranscript(call, turns);
    try {
      await navigator.clipboard.writeText(text);
      setCopied(true);
      window.setTimeout(() => setCopied(false), 2000);
    } catch {
      setError('Unable to copy to clipboard in this browser.');
    }
  };

  const handleDownloadTxt = async () => {
    if (!call) return;
    try {
      const { text, filename } = await exportCallTranscriptText(call.id, adminKey);
      const blob = new Blob([text], { type: 'text/plain;charset=utf-8' });
      const url = URL.createObjectURL(blob);
      const link = document.createElement('a');
      link.href = url;
      link.download = filename;
      document.body.appendChild(link);
      link.click();
      link.remove();
      URL.revokeObjectURL(url);
    } catch (err) {
      if (err.status === 401) {
        clearStoredAdminKey();
        setAdminKey('');
        setAuthError('Unauthorized — admin key rejected.');
      } else {
        setError(err.message || 'Unable to export transcript.');
      }
    }
  };

  return (
    <div className="page-section">
      <div className="page-section__header">
        <div>
          <Link to="/transcripts" className="back-link">
            ← Back to Transcripts
          </Link>
          <h1>Call Transcript</h1>
          <p className="privacy-note">
            Transcripts may contain customer information. Access is limited to the admin key
            holder.
          </p>
        </div>
      </div>

      {!adminKey ? (
        <AdminKeyPrompt onSaveKey={handleSaveAdminKey} errorMessage={authError} />
      ) : loading ? (
        <section className="card">
          <p className="transcript-empty">Loading transcript...</p>
        </section>
      ) : error ? (
        <div className="error-banner" role="alert">
          {error}
        </div>
      ) : !call ? (
        <section className="card">
          <p className="transcript-empty">Call record not found.</p>
        </section>
      ) : (
        <>
          <section className="card" aria-label="Call metadata">
            <div className="detail-header__top">
              <div>
                <h2 className="section-title">{call.room_name}</h2>
                <p className="section-subtitle">
                  {call.direction === 'outbound' ? 'Outbound Call' : 'Test Agent Call'} ·{' '}
                  {call.direction === 'test' ? 'Browser' : call.phone_masked || '—'}
                </p>
              </div>
              <div className="detail-actions">
                <button
                  type="button"
                  className="btn btn--secondary btn--sm"
                  onClick={handleCopyTranscript}
                >
                  {copied ? 'Copied!' : 'Copy transcript'}
                </button>
                <button
                  type="button"
                  className="btn btn--primary btn--sm"
                  onClick={handleDownloadTxt}
                >
                  Download .txt
                </button>
              </div>
            </div>

            <dl className="call-meta-grid">
              <div>
                <dt>Started (IST)</dt>
                <dd>{formatIstDateTime(call.started_at)}</dd>
              </div>
              <div>
                <dt>Duration</dt>
                <dd>{formatDuration(call.duration_seconds)}</dd>
              </div>
              <div>
                <dt>Status</dt>
                <dd>{call.status}</dd>
              </div>
              <div>
                <dt>Outcome</dt>
                <dd>{call.outcome || '—'}</dd>
              </div>
              {call.purpose && (
                <div>
                  <dt>Purpose</dt>
                  <dd>{call.purpose}</dd>
                </div>
              )}
              {call.customer_first_name && (
                <div>
                  <dt>Customer</dt>
                  <dd>{call.customer_first_name}</dd>
                </div>
              )}
            </dl>
          </section>

          <section className="card" aria-label="Conversation turns">
            <div className="transcript-panel__header">
              <h2>Conversation</h2>
              <span className="transcript-panel__count">{turns.length} turns</span>
            </div>

            {turns.length === 0 ? (
              <p className="transcript-empty">No conversation turns were recorded for this call.</p>
            ) : (
              <ul className="transcript-list">
                {turns.map((turn) => {
                  const isCustomer = turn.speaker === 'customer';
                  return (
                    <li
                      key={turn.id || turn.turn_index}
                      className={`transcript-item ${
                        isCustomer ? 'transcript-item--user' : 'transcript-item--agent'
                      }`}
                    >
                      <div className="transcript-item__meta">
                        <span className="transcript-item__speaker">
                          #{turn.turn_index + 1} · {isCustomer ? 'Customer' : 'Agent'}
                        </span>
                        <span className="turn-meta-right">
                          {typeof turn.latency_ms === 'number' && (
                            <span className="latency-label">{turn.latency_ms} ms</span>
                          )}
                          <span>{formatIstDateTime(turn.created_at)}</span>
                        </span>
                      </div>
                      <p className="transcript-item__text">{turn.text}</p>
                      {!isCustomer && Array.isArray(turn.sources) && turn.sources.length > 0 && (
                        <div className="transcript-item__sources">
                          {turn.sources.map((src, idx) => (
                            <SourceBadge key={`${turn.id}-src-${idx}`} source={src} />
                          ))}
                        </div>
                      )}
                    </li>
                  );
                })}
              </ul>
            )}
          </section>
        </>
      )}
    </div>
  );
}
