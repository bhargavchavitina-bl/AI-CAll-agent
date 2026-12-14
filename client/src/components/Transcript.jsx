import React, { useEffect, useRef } from 'react';
import SourceBadge from './SourceBadge.jsx';

export default function Transcript({ entries = [] }) {
  const endRef = useRef(null);

  useEffect(() => {
    if (endRef.current && typeof endRef.current.scrollIntoView === 'function') {
      endRef.current.scrollIntoView({ behavior: 'smooth' });
    }
  }, [entries.length]);

  return (
    <section className="transcript-panel" aria-label="Live call transcript">
      <div className="transcript-panel__header">
        <h2>Live Transcript</h2>
        <span className="transcript-panel__count">{entries.length} turns</span>
      </div>

      {entries.length === 0 ? (
        <p className="transcript-empty">
          Start a call and speak into your microphone. Your questions, agent responses, and knowledge
          base citations will appear here in real time.
        </p>
      ) : (
        <ul className="transcript-list">
          {entries.map((entry) => (
            <li
              key={entry.id}
              className={`transcript-item transcript-item--${entry.role}${
                entry.isFinal === false ? ' transcript-item--partial' : ''
              }`}
            >
              <div className="transcript-item__meta">
                <span className="transcript-item__speaker">
                  {entry.role === 'user' ? 'You' : 'Support Agent'}
                  {entry.isFinal === false && (
                    <span className="transcript-item__live"> (live...)</span>
                  )}
                </span>
                {entry.timestamp && (
                  <time className="transcript-item__time">
                    {new Date(entry.timestamp).toLocaleTimeString([], {
                      hour: '2-digit',
                      minute: '2-digit',
                      second: '2-digit',
                    })}
                  </time>
                )}
              </div>

              <p className="transcript-item__text">{entry.text}</p>

              {entry.role === 'agent' && Array.isArray(entry.sources) && entry.sources.length > 0 && (
                <div className="transcript-item__sources" aria-label="Knowledge base sources">
                  {entry.sources.map((src, idx) => (
                    <SourceBadge
                      key={`${src.source_file}-${src.page}-${idx}`}
                      source={src}
                    />
                  ))}
                </div>
              )}
            </li>
          ))}
        </ul>
      )}
      <div ref={endRef} />
    </section>
  );
}
