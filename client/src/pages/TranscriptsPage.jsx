import { useEffect, useState } from 'react';
import { useNavigate } from 'react-router-dom';
import { AdminKeyPrompt } from '../components/AdminKeyPrompt';
import {
  clearStoredAdminKey,
  fetchCalls,
  getStoredAdminKey,
  setStoredAdminKey,
} from '../lib/api';

const OUTCOME_OPTIONS = ['', 'completed', 'answered', 'no_answer', 'busy', 'failed', 'rejected'];

function formatIstDateTime(isoString) {
  if (!isoString) return '—';
  const date = new Date(isoString);
  if (Number.isNaN(date.getTime())) return '—';
  return `${new Intl.DateTimeFormat('en-IN', {
    timeZone: 'Asia/Kolkata',
    dateStyle: 'medium',
    timeStyle: 'short',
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

export default function TranscriptsPage() {
  const navigate = useNavigate();
  const [adminKey, setAdminKey] = useState(() => getStoredAdminKey());
  const [authError, setAuthError] = useState('');

  const [direction, setDirection] = useState('');
  const [outcome, setOutcome] = useState('');
  const [fromDate, setFromDate] = useState('');
  const [toDate, setToDate] = useState('');
  const [searchInput, setSearchInput] = useState('');
  const [appliedSearch, setAppliedSearch] = useState('');
  const [page, setPage] = useState(1);

  const [calls, setCalls] = useState([]);
  const [total, setTotal] = useState(0);
  const [totalPages, setTotalPages] = useState(1);
  const [loading, setLoading] = useState(false);
  const [error, setError] = useState('');

  const handleSaveAdminKey = (key) => {
    setStoredAdminKey(key);
    setAdminKey(key);
    setAuthError('');
    setError('');
  };

  const handleLockSession = () => {
    clearStoredAdminKey();
    setAdminKey('');
    setAuthError('');
  };

  useEffect(() => {
    if (!adminKey) return undefined;
    let cancelled = false;

    const load = async () => {
      setLoading(true);
      setError('');
      try {
        const res = await fetchCalls(
          {
            direction,
            outcome,
            from: fromDate,
            to: toDate,
            search: appliedSearch,
            page,
          },
          adminKey
        );
        if (!cancelled) {
          setCalls(res.calls || []);
          setTotal(res.total ?? 0);
          setTotalPages(res.totalPages ?? 1);
        }
      } catch (err) {
        if (cancelled) return;
        if (err.status === 401) {
          clearStoredAdminKey();
          setAdminKey('');
          setAuthError('Unauthorized — admin key rejected.');
        } else {
          setError(err.message || 'Unable to load transcripts.');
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
  }, [adminKey, direction, outcome, fromDate, toDate, appliedSearch, page]);

  const handleSearchSubmit = (event) => {
    event.preventDefault();
    setPage(1);
    setAppliedSearch(searchInput.trim());
  };

  const handleResetFilters = () => {
    setDirection('');
    setOutcome('');
    setFromDate('');
    setToDate('');
    setSearchInput('');
    setAppliedSearch('');
    setPage(1);
  };

  return (
    <div className="page-section">
      <div className="page-section__header">
        <div>
          <h1>Transcripts</h1>
          <p className="privacy-note">
            Transcripts may contain customer information. Access is limited to the admin key
            holder.
          </p>
        </div>
        {adminKey && (
          <button type="button" className="btn btn--secondary btn--sm" onClick={handleLockSession}>
            Lock admin session
          </button>
        )}
      </div>

      {!adminKey ? (
        <AdminKeyPrompt onSaveKey={handleSaveAdminKey} errorMessage={authError} />
      ) : (
        <>
          <section className="card" aria-label="Transcript filters">
            <form className="filters-bar" onSubmit={handleSearchSubmit}>
              <div className="form-field filters-bar__search">
                <label htmlFor="transcript-search">Search room or masked number</label>
                <input
                  id="transcript-search"
                  type="search"
                  value={searchInput}
                  onChange={(e) => setSearchInput(e.target.value)}
                  placeholder="Room name or XXXXXX3210"
                />
              </div>

              <div className="form-field">
                <label htmlFor="filter-direction">Direction</label>
                <select
                  id="filter-direction"
                  value={direction}
                  onChange={(e) => {
                    setDirection(e.target.value);
                    setPage(1);
                  }}
                >
                  <option value="">All</option>
                  <option value="test">Test</option>
                  <option value="outbound">Outbound</option>
                </select>
              </div>

              <div className="form-field">
                <label htmlFor="filter-outcome">Outcome</label>
                <select
                  id="filter-outcome"
                  value={outcome}
                  onChange={(e) => {
                    setOutcome(e.target.value);
                    setPage(1);
                  }}
                >
                  {OUTCOME_OPTIONS.map((opt) => (
                    <option key={opt || 'all'} value={opt}>
                      {opt || 'All'}
                    </option>
                  ))}
                </select>
              </div>

              <div className="form-field">
                <label htmlFor="filter-from">From</label>
                <input
                  id="filter-from"
                  type="date"
                  value={fromDate}
                  onChange={(e) => {
                    setFromDate(e.target.value);
                    setPage(1);
                  }}
                />
              </div>

              <div className="form-field">
                <label htmlFor="filter-to">To</label>
                <input
                  id="filter-to"
                  type="date"
                  value={toDate}
                  onChange={(e) => {
                    setToDate(e.target.value);
                    setPage(1);
                  }}
                />
              </div>

              <div className="filters-bar__actions">
                <button type="submit" className="btn btn--primary btn--sm">
                  Search
                </button>
                <button
                  type="button"
                  className="btn btn--secondary btn--sm"
                  onClick={handleResetFilters}
                >
                  Reset
                </button>
              </div>
            </form>
          </section>

          {error && (
            <div className="error-banner" role="alert">
              {error}
            </div>
          )}

          <section className="card" aria-label="Call transcript history">
            {loading ? (
              <p className="transcript-empty">Loading call transcripts...</p>
            ) : calls.length === 0 ? (
              <p className="transcript-empty">No calls match your current filters.</p>
            ) : (
              <div className="table-scroll">
                <table className="transcripts-table">
                  <thead>
                    <tr>
                      <th>Date &amp; Time (IST)</th>
                      <th>Direction</th>
                      <th>Number</th>
                      <th>Duration</th>
                      <th>Outcome</th>
                      <th>Status</th>
                    </tr>
                  </thead>
                  <tbody>
                    {calls.map((call) => (
                      <tr
                        key={call.id}
                        className="transcripts-table__row"
                        tabIndex={0}
                        onClick={() => navigate(`/transcripts/${call.id}`)}
                        onKeyDown={(e) => {
                          if (e.key === 'Enter' || e.key === ' ') {
                            e.preventDefault();
                            navigate(`/transcripts/${call.id}`);
                          }
                        }}
                      >
                        <td>
                          <div>{formatIstDateTime(call.started_at)}</div>
                          <div className="table-subtext">{call.room_name}</div>
                        </td>
                        <td>
                          <span className={`dir-badge dir-badge--${call.direction}`}>
                            {call.direction === 'outbound' ? 'Outbound' : 'Test'}
                          </span>
                        </td>
                        <td>
                          {call.direction === 'test'
                            ? 'Browser'
                            : call.phone_masked || '—'}
                        </td>
                        <td>{formatDuration(call.duration_seconds)}</td>
                        <td>{call.outcome || '—'}</td>
                        <td>
                          <span className={`status-badge status-badge--${call.status}`}>
                            {call.status}
                          </span>
                        </td>
                      </tr>
                    ))}
                  </tbody>
                </table>
              </div>
            )}

            <div className="pagination-bar">
              <span className="pagination-bar__info">
                Showing page {page} of {totalPages} ({total} total calls)
              </span>
              <div className="pagination-bar__buttons">
                <button
                  type="button"
                  className="btn btn--secondary btn--sm"
                  disabled={page <= 1 || loading}
                  onClick={() => setPage((p) => Math.max(1, p - 1))}
                >
                  Previous
                </button>
                <button
                  type="button"
                  className="btn btn--secondary btn--sm"
                  disabled={page >= totalPages || loading}
                  onClick={() => setPage((p) => Math.min(totalPages, p + 1))}
                >
                  Next
                </button>
              </div>
            </div>
          </section>
        </>
      )}
    </div>
  );
}
