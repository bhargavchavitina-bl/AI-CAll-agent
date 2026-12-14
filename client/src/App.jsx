import React, { useState } from 'react';
import { Navigate, Route, Routes } from 'react-router-dom';
import logoUrl from './assets/logo.svg';
import Sidebar from './components/Sidebar.jsx';
import OutboundCallsPage from './pages/OutboundCallsPage.jsx';
import TestAgentPage from './pages/TestAgentPage.jsx';

export default function App() {
  const [drawerOpen, setDrawerOpen] = useState(false);

  return (
    <div className="dashboard-layout">
      <Sidebar isOpen={drawerOpen} onClose={() => setDrawerOpen(false)} />

      <div className="dashboard-content">
        <header className="mobile-topbar">
          <button
            type="button"
            className="mobile-menu-btn"
            onClick={() => setDrawerOpen(true)}
            aria-label="Open navigation menu"
          >
            ☰
          </button>
          <div className="mobile-topbar__brand">
            <img src={logoUrl} alt="AI Calling Agent logo" className="brand-logo brand-logo--sm" />
            <span>AI Calling Agent</span>
          </div>
        </header>

        <main className="main-workspace">
          <Routes>
            <Route path="/" element={<Navigate to="/test" replace />} />
            <Route path="/test" element={<TestAgentPage />} />
            <Route path="/outbound" element={<OutboundCallsPage />} />
            <Route path="*" element={<Navigate to="/test" replace />} />
          </Routes>
        </main>
      </div>
    </div>
  );
}
