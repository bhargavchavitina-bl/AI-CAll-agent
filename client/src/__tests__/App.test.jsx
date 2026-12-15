import React from 'react';
import { fireEvent, render, screen, waitFor } from '@testing-library/react';
import { MemoryRouter } from 'react-router-dom';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import App from '../App.jsx';
import { ActiveCallControls } from '../components/CallPanel.jsx';
import Transcript from '../components/Transcript.jsx';
import { ApiError, apiFetch, resolveApiBaseUrl } from '../lib/api.js';

let mockUserSpeaking = false;
let mockAgentState = 'listening';

vi.mock('@livekit/components-react', () => ({
  LiveKitRoom: ({ children }) => <div data-testid="livekit-room">{children}</div>,
  RoomAudioRenderer: () => null,
  useRoomContext: () => null,
  useIsSpeaking: () => mockUserSpeaking,
  useLocalParticipant: () => ({
    isMicrophoneEnabled: true,
    localParticipant: { setMicrophoneEnabled: vi.fn() },
  }),
  useVoiceAssistant: () => ({ state: mockAgentState }),
}));

beforeEach(() => {
  mockUserSpeaking = false;
  mockAgentState = 'listening';
  window.sessionStorage.clear();
  vi.useRealTimers();
  Object.defineProperty(global.navigator, 'mediaDevices', {
    configurable: true,
    value: {
      getUserMedia: vi.fn().mockResolvedValue({
        getTracks: () => [{ stop: vi.fn() }],
      }),
    },
  });
  global.fetch = vi.fn().mockResolvedValue({
    ok: true,
    status: 200,
    json: async () => ({ status: 'ok', supabase: { ok: true } }),
  });
});

function renderApp(initialPath = '/test') {
  return render(
    <MemoryRouter initialEntries={[initialPath]}>
      <App />
    </MemoryRouter>
  );
}

describe('Dashboard Navigation & Test Agent', () => {
  it('renders two-item sidebar navigation, branding, logo, and redirects /transcripts to /test', async () => {
    renderApp('/transcripts');
    expect(screen.getAllByAltText('AI Calling Agent logo').length).toBeGreaterThanOrEqual(1);
    expect(screen.getByRole('link', { name: 'Test Agent' })).toBeInTheDocument();
    expect(screen.getByRole('link', { name: 'Outbound Calls' })).toBeInTheDocument();
    expect(screen.queryByRole('link', { name: 'Transcripts' })).not.toBeInTheDocument();
    expect(screen.getByRole('heading', { level: 1 })).toHaveTextContent('Test Agent');

    await waitFor(() => {
      expect(screen.getByTestId('backend-health')).toHaveTextContent('Backend online');
    });

    fireEvent.click(screen.getByRole('link', { name: 'Outbound Calls' }));
    expect(screen.getByRole('heading', { level: 1 })).toHaveTextContent('Outbound Calls');

    fireEvent.click(screen.getByRole('link', { name: 'Test Agent' }));
    expect(screen.getByRole('heading', { level: 1 })).toHaveTextContent('Test Agent');
  });

  it('renders Start call button and shows token failure error cleanly', async () => {
    global.fetch = vi.fn().mockImplementation((url) => {
      if (String(url).includes('/api/health')) {
        return Promise.resolve({ ok: true, status: 200, json: async () => ({ status: 'ok' }) });
      }
      return Promise.resolve({
        ok: false,
        status: 500,
        json: async () => ({ error: 'Token service unavailable' }),
      });
    });

    renderApp('/test');
    const btn = screen.getByRole('button', { name: /start call/i });
    fireEvent.click(btn);

    await waitFor(() => {
      expect(screen.getByRole('alert')).toHaveTextContent(
        'The server had an error. Try again in a moment.'
      );
    });
  });

  it('shows microphone permission denied error when getUserMedia rejects', async () => {
    Object.defineProperty(global.navigator, 'mediaDevices', {
      configurable: true,
      value: {
        getUserMedia: vi.fn().mockRejectedValue(new DOMException('Permission denied', 'NotAllowedError')),
      },
    });

    renderApp('/test');
    fireEvent.click(screen.getByRole('button', { name: /start call/i }));

    await waitFor(() => {
      expect(screen.getByRole('alert')).toHaveTextContent(/microphone permission was denied/i);
    });
  });

  it('shows "Thinking..." immediately when user stops speaking and switches to "Speaking..." on agent playback', () => {
    mockUserSpeaking = true;
    mockAgentState = 'listening';

    const { rerender } = render(
      <ActiveCallControls onTranscriptEntry={vi.fn()} onEndCall={vi.fn()} />
    );
    expect(screen.getByTestId('agent-state')).toHaveTextContent('Listening (speaking...)');

    const t0 = performance.now();
    mockUserSpeaking = false;
    rerender(<ActiveCallControls onTranscriptEntry={vi.fn()} onEndCall={vi.fn()} />);
    const elapsedMs = performance.now() - t0;

    expect(screen.getByTestId('agent-state')).toHaveTextContent('Thinking...');
    expect(elapsedMs).toBeLessThan(100);

    mockAgentState = 'speaking';
    rerender(<ActiveCallControls onTranscriptEntry={vi.fn()} onEndCall={vi.fn()} />);
    expect(screen.getByTestId('agent-state')).toHaveTextContent('Speaking...');
  });

  it('renders live partial user transcripts and SourceBadge alongside agent answers', () => {
    render(
      <Transcript
        entries={[
          {
            id: '1',
            role: 'user',
            text: 'Slow data in Hyd...',
            isFinal: false,
            timestamp: 1700000000000,
          },
          {
            id: '2',
            role: 'agent',
            text: 'I cannot confirm a local outage yet.',
            timestamp: 1700000001000,
            sources: [
              {
                source_file: 'india-telecom-knowledge-base-and-plans.pdf',
                page: 4,
                evidence_level: 'general_hypothesis',
              },
            ],
          },
        ]}
      />
    );

    expect(screen.getByText('Slow data in Hyd...')).toBeInTheDocument();
    expect(screen.getByText(/\(live\.\.\.\)/)).toBeInTheDocument();
    expect(screen.getByText('I cannot confirm a local outage yet.')).toBeInTheDocument();
    expect(
      screen.getByText(/india-telecom-knowledge-base-and-plans\.pdf · p\.4/)
    ).toBeInTheDocument();
    expect(screen.getByText('General Guidance')).toBeInTheDocument();
  });
});

describe('Outbound Calls Page', () => {
  it('validates phone on input, requires consent, submits {phone,purpose,firstName,consent}, polls until ended, and resets', async () => {
    const fetchMock = vi.fn(async (url, options = {}) => {
      if (String(url).endsWith('/api/health')) {
        return {
          ok: true,
          status: 200,
          json: async () => ({ status: 'ok', supabase: { ok: true } }),
        };
      }
      if (String(url).endsWith('/api/calls') && options.method === 'POST') {
        expect(options.headers['x-admin-key']).toBe('test-admin-secret-value-at-least-32');
        expect(JSON.parse(options.body)).toEqual({
          phone: '+919876543210',
          purpose: 'Network support follow-up',
          firstName: 'Aarav',
          consent: true,
        });
        return {
          ok: true,
          status: 201,
          json: async () => ({
            id: '22222222-2222-4222-8222-222222222201',
            roomName: 'call-12345678',
            status: 'ringing',
            phoneMasked: 'XXXXXXXX3210',
            dndStatus: 'not_checked',
            dndWarning: 'DND check is not configured (DND_PROVIDER=none).',
            startedAt: '2026-04-15T06:00:00.000Z',
          }),
        };
      }
      if (String(url).includes('/api/calls/22222222-2222-4222-8222-222222222201')) {
        return {
          ok: true,
          status: 200,
          json: async () => ({
            id: '22222222-2222-4222-8222-222222222201',
            roomName: 'call-12345678',
            phoneMasked: 'XXXXXXXX3210',
            status: 'ended',
            failureReason: null,
            startedAt: '2026-04-15T06:00:00.000Z',
            answeredAt: '2026-04-15T06:00:04.000Z',
            endedAt: '2026-04-15T06:01:00.000Z',
          }),
        };
      }
      throw new Error(`Unexpected fetch: ${url}`);
    });
    global.fetch = fetchMock;

    renderApp('/outbound');

    fireEvent.change(screen.getByLabelText(/admin api key/i), {
      target: { value: 'test-admin-secret-value-at-least-32' },
    });
    fireEvent.click(screen.getByRole('button', { name: /unlock session/i }));

    const placeButton = screen.getByRole('button', { name: /place call/i });
    expect(placeButton).toBeDisabled();

    // Invalid phone shows inline error on input and keeps Place call disabled even when consent is checked
    const phoneInput = screen.getByLabelText(/phone number/i);
    fireEvent.change(phoneInput, { target: { value: '9876543210' } });
    expect(screen.getByText(/valid E\.164 number/i)).toBeInTheDocument();
    fireEvent.click(screen.getByLabelText(/agreed to receive this call/i));
    expect(placeButton).toBeDisabled();

    // Valid E.164 phone + optional first name enables Place call
    vi.useFakeTimers();
    fireEvent.change(phoneInput, { target: { value: '+919876543210' } });
    fireEvent.change(screen.getByLabelText(/customer first name/i), {
      target: { value: 'Aarav' },
    });
    expect(placeButton).toBeEnabled();
    fireEvent.click(placeButton);

    await vi.waitFor(() => {
      expect(screen.getByText('XXXXXXXX3210')).toBeInTheDocument();
    });
    expect(phoneInput).toHaveValue('');
    expect(screen.getByText(/call-12345678/)).toBeInTheDocument();
    expect(screen.getByText(/DND Notice:/i)).toBeInTheDocument();

    // Poll every 2s -> updates to ended and stops polling
    await vi.advanceTimersByTimeAsync(2100);
    await vi.waitFor(() => {
      expect(screen.getByText('ended')).toBeInTheDocument();
    });

    const pollCallsBefore = fetchMock.mock.calls.filter((c) =>
      String(c[0]).includes('/api/calls/22222222')
    ).length;
    await vi.advanceTimersByTimeAsync(4500);
    const pollCallsAfter = fetchMock.mock.calls.filter((c) =>
      String(c[0]).includes('/api/calls/22222222')
    ).length;
    expect(pollCallsAfter).toBe(pollCallsBefore);

    // Place another call resets form and status panel
    fireEvent.click(screen.getByRole('button', { name: /place another call/i }));
    expect(screen.queryByText(/call-12345678/)).not.toBeInTheDocument();
    expect(screen.getByLabelText(/agreed to receive this call/i)).not.toBeChecked();
    vi.useRealTimers();
  });

  it('shows exact message on 202 sip_not_configured and preserves phone number on server/network errors', async () => {
    window.sessionStorage.setItem('ai_calling_agent_admin_key', 'test-admin-secret-value-at-least-32');

    // First: 403 outside calling hours keeps phone number in input
    global.fetch = vi.fn(async (url) => {
      if (String(url).endsWith('/api/health')) {
        return { ok: true, status: 200, json: async () => ({ status: 'ok', supabase: { ok: true } }) };
      }
      return {
        ok: false,
        status: 403,
        json: async () => ({ code: 'OUTSIDE_CALLING_HOURS', error: 'Outside hours' }),
      };
    });

    renderApp('/outbound');
    const phoneInput = screen.getByLabelText(/phone number/i);
    fireEvent.change(phoneInput, { target: { value: '+919876543210' } });
    fireEvent.click(screen.getByLabelText(/agreed to receive this call/i));
    fireEvent.click(screen.getByRole('button', { name: /place call/i }));

    await waitFor(() => {
      expect(screen.getByRole('alert')).toHaveTextContent(
        'Calls can only be placed between 9:00 AM and 8:00 PM IST.'
      );
    });
    expect(phoneInput).toHaveValue('+919876543210');

    // Second: 202 SIP not configured displays exact notice + failed status panel
    global.fetch = vi.fn(async (url) => {
      if (String(url).endsWith('/api/health')) {
        return { ok: true, status: 200, json: async () => ({ status: 'ok', supabase: { ok: true } }) };
      }
      return {
        ok: true,
        status: 202,
        json: async () => ({
          id: '22222222-2222-4222-8222-222222222209',
          roomName: 'call-99999999',
          status: 'failed',
          failureReason: 'sip_not_configured',
          phoneMasked: 'XXXXXXXX3210',
          startedAt: '2026-04-15T06:00:00.000Z',
        }),
      };
    });

    fireEvent.click(screen.getByRole('button', { name: /place call/i }));
    await waitFor(() => {
      expect(
        screen.getByText(
          'Calling is not yet connected to a phone line. The call was recorded but not placed.'
        )
      ).toBeInTheDocument();
    });
    expect(screen.getByText(/sip_not_configured/)).toBeInTheDocument();
  });

  it('shows Unauthorized and clears stored key when server rejects x-admin-key with 401', async () => {
    window.sessionStorage.setItem('ai_calling_agent_admin_key', 'bad-key');
    global.fetch = vi.fn(async (url) => {
      if (String(url).endsWith('/api/health')) {
        return {
          ok: true,
          status: 200,
          json: async () => ({ status: 'ok', supabase: { ok: true } }),
        };
      }
      return {
        ok: false,
        status: 401,
        json: async () => ({ error: 'Unauthorized. Check the admin key and try again.' }),
      };
    });

    renderApp('/outbound');
    fireEvent.change(screen.getByLabelText(/phone number/i), {
      target: { value: '+919876543210' },
    });
    fireEvent.click(screen.getByLabelText(/agreed to receive this call/i));
    fireEvent.click(screen.getByRole('button', { name: /place call/i }));

    await waitFor(() => {
      expect(screen.getByRole('alert')).toHaveTextContent(
        'Unauthorized. Check the admin key.'
      );
    });
    expect(window.sessionStorage.getItem('ai_calling_agent_admin_key')).toBeNull();
  });
});

describe('API client & health status indicator', () => {
  it('supports localhost dev fallback, same-origin /api/* on Vercel when VITE_API_URL is omitted, and strict requireBaseUrl config error', async () => {
    expect(resolveApiBaseUrl({ viteApiUrl: '', isDev: true })).toBe('http://localhost:3001');
    expect(resolveApiBaseUrl({ viteApiUrl: '', isDev: false })).toBe('');
    expect(resolveApiBaseUrl({ viteApiUrl: 'https://api.example.com/api/', isDev: false })).toBe(
      'https://api.example.com'
    );

    const fetchSpy = vi.fn().mockResolvedValue({
      ok: true,
      status: 200,
      json: async () => ({ token: 'ok' }),
    });
    global.fetch = fetchSpy;

    // Option 2 same-origin mode: when baseUrl is empty, calls relative /api/token
    await apiFetch('/api/token', { baseUrl: '' });
    expect(fetchSpy).toHaveBeenCalledWith('/api/token', expect.any(Object));

    fetchSpy.mockClear();
    await expect(apiFetch('/api/token', { baseUrl: '', requireBaseUrl: true })).rejects.toMatchObject({
      name: 'ApiError',
      kind: 'config',
      message:
        'The app is not connected to its backend. The site owner needs to set VITE_API_URL and redeploy.',
    });
    expect(fetchSpy).not.toHaveBeenCalled();
  });

  it('maps network/CORS, 404, 401, and 5xx responses to typed ApiError instances without port numbers', async () => {
    global.fetch = vi.fn().mockRejectedValue(new TypeError('Failed to fetch'));
    await expect(
      apiFetch('/api/token', { baseUrl: 'https://telecom-api.onrender.com' })
    ).rejects.toMatchObject({
      kind: 'network',
      message:
        'Cannot reach the server at telecom-api.onrender.com. Check that the backend is running and that CORS_ORIGIN includes this site.',
    });

    global.fetch = vi.fn().mockResolvedValue({
      ok: false,
      status: 404,
      json: async () => ({ error: 'Route not found' }),
    });
    await expect(
      apiFetch('/api/token', { baseUrl: 'https://telecom-api.onrender.com' })
    ).rejects.toMatchObject({
      kind: 'not_found',
      message:
        'The backend is reachable but this endpoint was not found. Check the API version.',
    });

    global.fetch = vi.fn().mockResolvedValue({
      ok: false,
      status: 503,
      json: async () => ({ error: 'Down' }),
    });
    await expect(
      apiFetch('/api/health', { baseUrl: 'https://telecom-api.onrender.com' })
    ).rejects.toBeInstanceOf(ApiError);
    await expect(
      apiFetch('/api/health', { baseUrl: 'https://telecom-api.onrender.com' })
    ).rejects.toMatchObject({
      kind: 'server',
      message: 'The server had an error. Try again in a moment.',
    });
  });

  it('shows red Backend offline dot with failure reason in hover tooltip when /api/health fails', async () => {
    global.fetch = vi.fn().mockRejectedValue(new TypeError('Network error'));
    renderApp('/test');

    const healthEl = screen.getByTestId('backend-health');
    await waitFor(() => {
      expect(healthEl).toHaveTextContent('Backend offline');
    });
    expect(healthEl.querySelector('.health-dot--offline')).not.toBeNull();
    expect(healthEl.getAttribute('title')).toMatch(/Cannot reach the server/i);
  });

  it('times out POST /api/token at 8s cleanly and shows Connecting... + 10s deadline Retry button on TestAgentPage', async () => {
    vi.useFakeTimers();

    // Test 8s fetch timeout inside apiFetch
    global.fetch = vi.fn((_url, options = {}) => {
      return new Promise((_resolve, reject) => {
        options.signal?.addEventListener('abort', () => {
          reject(new DOMException('The operation was aborted', 'AbortError'));
        });
      });
    });

    const timeoutPromise = apiFetch('/api/token', {
      baseUrl: 'https://api.example.com',
      timeoutMs: 8000,
    });
    const assertion = expect(timeoutPromise).rejects.toMatchObject({
      kind: 'timeout',
      message: 'Timed out waiting for the server to mint a call token. Please retry.',
    });
    await vi.advanceTimersByTimeAsync(8100);
    await assertion;

    // Test 10s connection deadline while waiting for agent to join + Retry button
    let tokenAttempts = 0;
    global.fetch = vi.fn(async (url) => {
      if (String(url).includes('/api/health')) {
        return { ok: true, status: 200, json: async () => ({ status: 'ok' }) };
      }
      tokenAttempts += 1;
      return {
        ok: true,
        status: 200,
        json: async () => ({
          token: 'jwt-part1.jwt-part2.jwt-part3',
          url: 'wss://example.livekit.cloud',
          roomName: `room-${tokenAttempts}`,
          requestId: 'req-1',
        }),
      };
    });

    renderApp('/test');
    fireEvent.click(screen.getByRole('button', { name: /start call/i }));

    await vi.waitFor(() => {
      expect(screen.getByTestId('agent-state')).toHaveTextContent('Connecting...');
    });

    // Advance past 10s agent-join deadline
    await vi.advanceTimersByTimeAsync(10100);
    await vi.waitFor(() => {
      expect(screen.getByRole('alert')).toHaveTextContent(/more than 10 seconds/i);
    });
    const retryBtn = screen.getByRole('button', { name: /retry/i });
    fireEvent.click(retryBtn);

    await vi.waitFor(() => {
      expect(tokenAttempts).toBe(2);
    });
    vi.useRealTimers();
  });
});
