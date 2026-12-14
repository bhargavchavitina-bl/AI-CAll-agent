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
const FINAL_STATUSES = new Set(['ended', 'failed']);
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
      return 2;
    case 'ended':
      return 3;
    default:
      return -1;
  }
}

function normalizeCallPayload(payload) {
  const src = payload?.call || payload || {};
  return {
    id: src.id,
    roomName: src.roomName || src.room_name || '',
    phoneMasked: src.phoneMasked || src.phone_masked || '',
    status: src.status || 'dialing',
    failureReason: src.failureReason ?? src.failure_reason ?? null,
    dndStatus: src.dndStatus || src.dnd_status || 'not_checked',
    dndWarning: src.dndWarning || null,
    startedAt: src.startedAt || src.started_at || null,
    answeredAt: src.answeredAt || src.answered_at || null,
    endedAt: src.endedAt || src.ended_at || null,
  };
}

function mapOutboundError(err) {
  if (err?.kind === 'config' || err?.kind === 'network' || err?.kind === 'not_found' || err?.kind === 'server') {
    return err.message;
  }
  if (err?.kind === 'unauthorized' || err?.status === 401) {
    return 'Unauthorized. Check the admin key.';
  }
  if (err?.code === 'OUTSIDE_CALLING_HOURS') {
    return 'Calls can only be placed between 9:00 AM and 8:00 PM IST.';
  }
  if (err?.code === 'CONSENT_REQUIRED') {
    return 'Please confirm the customer has agreed to receive this call.';
  }
  if (err?.status === 429 || err?.code === 'NUMBER_RATE_LIMITED' || err?.code === 'RATE_LIMITED') {
    return 'Too many calls to this number. Try again later.';
  }
  return err?.message || 'Failed to place outbound call.';
}

export default function OutboundCallsPage() {
  const [adminKey, setAdminKey] = useState(() => getStoredAdminKey());
  const [authError, setAuthError] = useState('');

  const [phone, setPhone] = useState('');
  const [purpose, setPurpose] = useState(ALLOWED_CALL_PURPOSES[0]);
  const [firstName, setFirstName] = useState('');
  const [consent, setConsent] = useState(false);

  const [submitting, setSubmitting] = useState(false);
  const [formError, setFormError] = useState('');
  const [sipNotice, setSipNotice] = useState('');
  const [dndWarning, setDndWarning] = useState('');
  const [activeCall, setActiveCall] = useState(null);

  const trimmedPhone = phone.trim();
  const isPhoneValid = E164_REGEX.test(trimmedPhone);
  const phoneInlineError =
    phone.length > 0 && !isPhoneValid
      ? 'Enter a valid E.164 number: + followed by 8 to 15 digits (for example +919876543210).'
      : '';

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

  const handleResetForm = () => {
    setPhone('');
    setPurpose(ALLOWED_CALL_PURPOSES[0]);
    setFirstName('');
    setConsent(false);
    setFormError('');
    setSipNotice('');
    setDndWarning('');
    setActiveCall(null);
  };

  useEffect(() => {
    if (!adminKey || !activeCall?.id) return undefined;
    if (FINAL_STATUSES.has(activeCall.status)) return undefined;

    let cancelled = false;
    const poll = async () => {
      try {
        const result = await fetchCallStatus(activeCall.id, adminKey);
        if (!cancelled) {
          const normalized = normalizeCallPayload(result);
          setActiveCall((prev) => ({
            ...prev,
            ...normalized,
          }));
        }
      } catch (err) {
        if (cancelled) return;
        if (err.status === 401) {
          clearStoredAdminKey();
          setAdminKey('');
          setAuthError('Unauthorized. Check the admin key.');
        } else {
          setFormError(mapOutboundError(err));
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
    setSipNotice('');
    setDndWarning('');

    if (!consent) {
      setFormError('Please confirm the customer has agreed to receive this call.');
      return;
    }

    if (!isPhoneValid) {
      setFormError('Enter a valid E.164 phone number (+ followed by 8 to 15 digits).');
      return;
    }

    if (!ALLOWED_CALL_PURPOSES.includes(purpose)) {
      setFormError('Select a valid call purpose.');
      return;
    }

    setSubmitting(true);
    try {
      const response = await createOutboundCall(
        {
          phone: trimmedPhone,
          purpose,
          firstName: firstName.trim(),
          consent: true,
        },
        adminKey
      );

      const normalized = normalizeCallPayload(response);
      const sipNotConfigured =
        response.httpStatus === 202 ||
        normalized.failureReason === 'sip_not_configured' ||
        response.code === 'SIP_NOT_CONFIGURED';

      setActiveCall({
        ...normalized,
        purpose,
        startedAt: normalized.startedAt || new Date().toISOString(),
      });

      if (sipNotConfigured) {
        setSipNotice(
          'Calling is not yet connected to a phone line. The call was recorded but not placed.'
        );
      }
      if (normalized.dndWarning) {
        setDndWarning(normalized.dndWarning);
      }

      // Remove plaintext phone number from UI immediately after submission
      setPhone('');
    } catch (err) {
      if (err.status === 401) {
        clearStoredAdminKey();
        setAdminKey('');
        setAuthError('Unauthorized. Check the admin key.');
      } else {
        setFormError(mapOutboundError(err));
      }
    } finally {
      setSubmitting(false);
    }
  };

  if (!adminKey) {
    return (
      <div className="page-section">
        <div className="page-section__header">
          <div>
            <h1>Outbound Calls</h1>
            <p className="section-subtitle">
              Enter a customer's phone number. The agent calls that number and speaks with the
              customer.
            </p>
          </div>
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
            Enter a customer's phone number. The agent calls that number and speaks with the
            customer.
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

      {sipNotice && (
        <div className="warning-banner" role="status">
          {sipNotice}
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
                value={phone}
                onChange={(e) => setPhone(e.target.value)}
                placeholder="+91XXXXXXXXXX"
                autoComplete="off"
                aria-invalid={Boolean(phoneInlineError)}
                aria-describedby={phoneInlineError ? 'phone-inline-error' : undefined}
                required
              />
              {phoneInlineError ? (
                <span id="phone-inline-error" className="field-error" role="status">
                  {phoneInlineError}
                </span>
              ) : (
                <span className="field-hint">
                  Format: + followed by 8 to 15 digits. Full numbers are masked after submission.
                </span>
              )}
            </div>

            <div className="form-field">
              <label htmlFor="outbound-firstname">Customer first name (optional)</label>
              <input
                id="outbound-firstname"
                type="text"
                maxLength={40}
                value={firstName}
                onChange={(e) => setFirstName(e.target.value)}
                placeholder="e.g. Aarav"
              />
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
              disabled={!isPhoneValid || !consent || submitting}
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

            {isFailed && activeCall.failureReason && (
              <p className="call-status-panel__failure" role="alert">
                <strong>Failure reason:</strong> {activeCall.failureReason}
              </p>
            )}

            <dl className="call-meta-grid">
              <div>
                <dt>Number</dt>
                <dd>{activeCall.phoneMasked}</dd>
              </div>
              <div>
                <dt>Room name</dt>
                <dd>
                  <code>{activeCall.roomName}</code>
                </dd>
              </div>
              <div>
                <dt>Started (IST)</dt>
                <dd>{formatIstDateTime(activeCall.startedAt)}</dd>
              </div>
              <div>
                <dt>Purpose</dt>
                <dd>{activeCall.purpose}</dd>
              </div>
            </dl>

            <div className="call-status-panel__actions">
              <button
                type="button"
                className="btn btn--secondary btn--sm"
                onClick={handleResetForm}
              >
                Place another call
              </button>
            </div>
          </section>
        )}
      </div>
    </div>
  );
}
