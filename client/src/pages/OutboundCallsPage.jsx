import { useEffect, useState } from 'react';
import { AdminKeyPrompt } from '../components/AdminKeyPrompt';
import {
  clearStoredAdminKey,
  createOutboundCall,
  fetchCallStatus,
  getStoredAdminKey,
  setStoredAdminKey,
} from '../lib/api';

export const ALLOWED_CALL_PURPOSES = [
  'Network support follow-up',
  'Plan information',
  'Ticket update',
];

const E164_REGEX = /^\+[1-9]\d{7,14}$/;
const FINAL_STATUSES = new Set(['ended', 'failed', 'completed', 'no_answer', 'busy', 'rejected']);
const CALL_STAGE_ORDER = [
  { key: 'dialing', label: 'Dialing' },
  { key: 'ringing', label: 'Ringing' },
  { key: 'connected', label: 'Connected' },
  { key: 'ended', label: 'Ended' },
];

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

function getStageIndex(status) {
  switch (status) {
    case 'dialing':
      return 0;
    case 'ringing':
      return 1;
    case 'connected':
    case 'active':
    case 'in_progress':
      return 2;
    case 'ended':
    case 'completed':
    case 'no_answer':
    case 'busy':
    case 'rejected':
      return 3;
    default:
      return -1;
  }
}

export default function OutboundCallsPage() {
  const [adminKey, setAdminKey] = useState(() => getStoredAdminKey());
  const [authError, setAuthError] = useState('');

  const [phoneNumber, setPhoneNumber] = useState('');
  const [purpose, setPurpose] = useState(ALLOWED_CALL_PURPOSES[0]);
  const [customerFirstName, setCustomerFirstName] = useState('');
  const [consent, setConsent] = useState(false);

  const [submitting, setSubmitting] = useState(false);
  const [formError, setFormError] = useState('');
  const [activeCall, setActiveCall] = useState(null);
  const [dndWarning, setDndWarning] = useState('');

  const handleSaveAdminKey = (key) => {
    setStoredAdminKey(key);
    setAdminKey(key);
    setAuthError('');
    setFormError('');
  };

  const handleLockSession = () => {
    clearStoredAdminKey();
    setAdminKey('');
    setAuthError('');
  };

  useEffect(() => {
    if (!adminKey || !activeCall?.id) return undefined;
    if (FINAL_STATUSES.has(activeCall.status)) return undefined;

    let cancelled = false;
    const poll = async () => {
      try {
        const result = await fetchCallStatus(activeCall.id, adminKey);
        if (!cancelled && result?.call) {
          setActiveCall(result.call);
        }
      } catch (err) {
        if (cancelled) return;
        if (err.status === 401) {
          clearStoredAdminKey();
          setAdminKey('');
          setAuthError('Unauthorized — admin key rejected.');
        } else {
          setFormError(err.message || 'Unable to refresh call status.');
        }
      }
    };

    const intervalId = window.setInterval(poll, 2000);
    return () => {
      cancelled = true;
      window.clearInterval(intervalId);
    };
  }, [adminKey, activeCall?.id, activeCall?.status]);

  const handleSubmit = async (event) => {
    event.preventDefault();
    setFormError('');
    setDndWarning('');

    const normalizedPhone = phoneNumber.trim();
    if (!E164_REGEX.test(normalizedPhone)) {
      setFormError('Enter a valid E.164 phone number (for example +919876543210).');
      return;
    }

    if (!ALLOWED_CALL_PURPOSES.includes(purpose)) {
      setFormError('Select a valid call purpose.');
      return;
    }

    if (!consent) {
      setFormError('Confirm customer consent before placing the call.');
      return;
    }

    setSubmitting(true);
    try {
      const created = await createOutboundCall(
        {
          phoneNumber: normalizedPhone,
          purpose,
          customerFirstName: customerFirstName.trim(),
          consent: true,
        },
        adminKey
      );

      setActiveCall({
        id: created.id,
        room_name: created.roomName,
        phone_masked: created.phoneMasked,
        purpose,
        customer_first_name: customerFirstName.trim() || null,
        status: created.status || 'dialing',
        dnd_status: created.dndStatus || 'not_checked',
        started_at: created.startedAt || new Date().toISOString(),
        failure_reason: null,
      });
      setDndWarning(created.dndWarning || '');
      setPhoneNumber('');
    } catch (err) {
      if (err.status === 401) {
        clearStoredAdminKey();
        setAdminKey('');
        setAuthError('Unauthorized — admin key rejected.');
      } else {
        setFormError(err.message || 'Failed to place outbound call.');
      }
    } finally {
      setSubmitting(false);
    }
  };

  if (!adminKey) {
    return (
      <div className="page-section">
        <div className="page-section__header">
          <h1>Outbound Calls</h1>
        </div>
        <AdminKeyPrompt onSaveKey={handleSaveAdminKey} errorMessage={authError} />
      </div>
    );
  }

  const activeStageIndex = getStageIndex(activeCall?.status);
  const isFailed = activeCall?.status === 'failed';

  return (
    <div className="page-section">
      <div className="page-section__header">
        <div>
          <h1>Outbound Calls</h1>
          <p className="section-subtitle">
            Place supervised SIP outbound calls between 09:00 and 20:00 IST with explicit customer
            consent.
          </p>
        </div>
        <button type="button" className="btn btn--secondary btn--sm" onClick={handleLockSession}>
          Lock admin session
        </button>
      </div>

      {formError && (
        <div className="error-banner" role="alert">
          {formError}
        </div>
      )}

      {dndWarning && (
        <div className="warning-banner" role="status">
          <strong>DND Notice:</strong> {dndWarning}
        </div>
      )}

      <div className="outbound-grid">
        <section className="card" aria-label="Outbound call form">
          <h2 className="section-title">New Outbound Call</h2>
          <form className="outbound-form" onSubmit={handleSubmit} noValidate>
            <div className="form-field">
              <label htmlFor="outbound-phone">Phone number (E.164)</label>
              <input
                id="outbound-phone"
                type="tel"
                value={phoneNumber}
                onChange={(e) => setPhoneNumber(e.target.value)}
                placeholder="+919876543210"
                autoComplete="off"
                required
              />
              <span className="field-hint">
                Stored masked &amp; hashed only; full numbers are never written to the database.
              </span>
            </div>

            <div className="form-field">
              <label htmlFor="outbound-purpose">Call purpose</label>
              <select
                id="outbound-purpose"
                value={purpose}
                onChange={(e) => setPurpose(e.target.value)}
              >
                {ALLOWED_CALL_PURPOSES.map((option) => (
                  <option key={option} value={option}>
                    {option}
                  </option>
                ))}
              </select>
            </div>

            <div className="form-field">
              <label htmlFor="outbound-firstname">Customer first name (optional)</label>
              <input
                id="outbound-firstname"
                type="text"
                maxLength={40}
                value={customerFirstName}
                onChange={(e) => setCustomerFirstName(e.target.value)}
                placeholder="e.g. Aarav"
              />
            </div>

            <label className="checkbox-field" htmlFor="outbound-consent">
              <input
                id="outbound-consent"
                type="checkbox"
                checked={consent}
                onChange={(e) => setConsent(e.target.checked)}
              />
              <span>The customer has agreed to receive this call.</span>
            </label>

            <button
              type="submit"
              className="btn btn--primary"
              disabled={!consent || submitting}
            >
              {submitting ? 'Placing call...' : 'Place call'}
            </button>
          </form>
        </section>

        {activeCall && (
          <section className="card call-status-panel" aria-label="Call status">
            <div className="call-status-panel__header">
              <h2 className="section-title">Call Status</h2>
              <span
                className={`status-badge status-badge--${isFailed ? 'failed' : activeCall.status}`}
              >
                {isFailed ? 'Failed' : activeCall.status}
              </span>
            </div>

            <ol className="call-stage-list" aria-label="Call state progression">
              {CALL_STAGE_ORDER.map((stage, idx) => {
                const isCurrent = !isFailed && activeStageIndex === idx;
                const isComplete = !isFailed && activeStageIndex > idx;
                return (
                  <li
                    key={stage.key}
                    className={`call-stage ${
                      isCurrent ? 'call-stage--current' : isComplete ? 'call-stage--done' : ''
                    }`}
                  >
                    <span className="call-stage__dot" aria-hidden="true" />
                    <span>{stage.label}</span>
                  </li>
                );
              })}
              {isFailed && (
                <li className="call-stage call-stage--failed">
                  <span className="call-stage__dot" aria-hidden="true" />
                  <span>Failed</span>
                </li>
              )}
            </ol>

            {isFailed && activeCall.failure_reason && (
              <p className="call-status-panel__failure" role="alert">
                <strong>Failure reason:</strong> {activeCall.failure_reason}
              </p>
            )}

            <dl className="call-meta-grid">
              <div>
                <dt>Number</dt>
                <dd>{activeCall.phone_masked}</dd>
              </div>
              <div>
                <dt>Room name</dt>
                <dd>
                  <code>{activeCall.room_name}</code>
                </dd>
              </div>
              <div>
                <dt>Started (IST)</dt>
                <dd>{formatIstDateTime(activeCall.started_at)}</dd>
              </div>
              <div>
                <dt>Purpose</dt>
                <dd>{activeCall.purpose}</dd>
              </div>
            </dl>
          </section>
        )}
      </div>
    </div>
  );
}
