import { useState } from 'react';

export function AdminKeyPrompt({ onSaveKey, errorMessage = '' }) {
  const [value, setValue] = useState('');

  const handleSubmit = (event) => {
    event.preventDefault();
    const trimmed = value.trim();
    if (!trimmed) return;
    onSaveKey(trimmed);
  };

  return (
    <section className="card admin-prompt" aria-label="Admin access required">
      <h2 className="section-title">Admin Access Required</h2>
      <p className="section-subtitle">
        Enter the admin API key to manage outbound SIP calls and view customer transcripts. The key is
        stored in <code>sessionStorage</code> for this browser session only.
      </p>

      {errorMessage && (
        <div className="error-banner" role="alert">
          <strong>Unauthorized:</strong> {errorMessage}
        </div>
      )}

      <form className="admin-prompt__form" onSubmit={handleSubmit}>
        <div className="form-field">
          <label htmlFor="admin-key-input">Admin API key</label>
          <input
            id="admin-key-input"
            type="password"
            autoComplete="off"
            value={value}
            onChange={(e) => setValue(e.target.value)}
            placeholder="Enter ADMIN_API_KEY"
            required
          />
        </div>
        <button type="submit" className="btn btn--primary" disabled={!value.trim()}>
          Unlock session
        </button>
      </form>
    </section>
  );
}
