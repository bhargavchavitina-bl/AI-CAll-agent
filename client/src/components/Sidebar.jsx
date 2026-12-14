import React, { useEffect, useState } from 'react';
import { NavLink } from 'react-router-dom';
import logoUrl from '../assets/logo.svg';
import { fetchHealth } from '../lib/api.js';

const NAV_ITEMS = [
  { to: '/test', label: 'Test Agent' },
  { to: '/outbound', label: 'Outbound Calls' },
];

export default function Sidebar({ isOpen, onClose }) {
  const [healthState, setHealthState] = useState('checking');
  const [healthReason, setHealthReason] = useState('Checking backend connectivity...');

  useEffect(() => {
    let active = true;

    async function pollHealth() {
      try {
        const res = await fetchHealth();
        if (!active) return;
        if (res?.httpStatus === 200 || res?.status === 'ok') {
          setHealthState('ok');
          setHealthReason('Backend online (GET /api/health returned 200)');
        } else {
          setHealthState('offline');
          setHealthReason(`Backend returned unexpected status: ${res?.status || 'unknown'}`);
        }
      } catch (err) {
        if (!active) return;
        setHealthState('offline');
        setHealthReason(err?.message || 'Unable to reach backend health endpoint.');
      }
    }

    void pollHealth();
    const timer = setInterval(pollHealth, 30000);
    return () => {
      active = false;
      clearInterval(timer);
    };
  }, []);

  const healthLabel =
    healthState === 'ok'
      ? 'Backend online'
      : healthState === 'offline'
        ? 'Backend offline'
        : 'Checking backend...';

  return (
    <>
      {isOpen && <div className="sidebar-backdrop" onClick={onClose} aria-hidden="true" />}

      <aside className={`sidebar ${isOpen ? 'sidebar--open' : ''}`} aria-label="Primary navigation">
        <div className="sidebar__brand">
          <img src={logoUrl} alt="AI Calling Agent logo" className="brand-logo" />
          <div className="sidebar__brand-text">
            <span className="sidebar__eyebrow">Voice Console</span>
            <span className="sidebar__title">AI Calling Agent</span>
          </div>
          <button
            type="button"
            className="sidebar__close-btn"
            onClick={onClose}
            aria-label="Close navigation menu"
          >
            ✕
          </button>
        </div>

        <nav className="sidebar__nav">
          {NAV_ITEMS.map((item) => (
            <NavLink
              key={item.to}
              to={item.to}
              onClick={onClose}
              className={({ isActive }) =>
                `sidebar__link ${isActive ? 'sidebar__link--active' : ''}`
              }
            >
              {item.label}
            </NavLink>
          ))}
        </nav>

        <div
          className="sidebar__footer"
          data-testid="backend-health"
          title={healthReason}
        >
          <span
            className={`health-dot health-dot--${healthState}`}
            aria-hidden="true"
          />
          <span className="sidebar__health-label">{healthLabel}</span>
        </div>
      </aside>
    </>
  );
}
