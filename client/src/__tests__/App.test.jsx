import React from 'react';
import { fireEvent, render, screen, waitFor } from '@testing-library/react';
import { MemoryRouter } from 'react-router-dom';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import App from '../App.jsx';
import { ActiveCallControls } from '../components/CallPanel.jsx';
import Transcript from '../components/Transcript.jsx';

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
  it('renders sidebar navigation, branding, logo, and routes to /transcripts on load', async () => {
    renderApp('/transcripts');
    expect(screen.getAllByAltText('AI Calling Agent logo').length).toBeGreaterThanOrEqual(1);
    expect(screen.getByRole('link', { name: 'Test Agent' })).toBeInTheDocument();
    expect(screen.getByRole('link', { name: 'Outbound Calls' })).toBeInTheDocument();
    expect(screen.getByRole('link', { name: 'Transcripts' })).toBeInTheDocument();
    expect(screen.getByRole('heading', { level: 1 })).toHaveTextContent('Transcripts');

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
      expect(screen.getByRole('alert')).toHaveTextContent('Token service unavailable');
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
  it('requires admin key, validates E.164 & consent, places call, and polls until ended', async () => {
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
        return {
          ok: true,
          status: 201,
          json: async () => ({
            id: '22222222-2222-4222-8222-222222222201',
            roomName: 'outbound-12345678',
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
            call: {
              id: '22222222-2222-4222-8222-222222222201',
              room_name: 'outbound-12345678',
              phone_masked: 'XXXXXXXX3210',
              purpose: 'Network support follow-up',
              status: 'ended',
              started_at: '2026-04-15T06:00:00.000Z',
            },
          }),
        };
      }
      throw new Error(`Unexpected fetch: ${url}`);
    });
    global.fetch = fetchMock;

    renderApp('/outbound');

    // Admin prompt shows first when sessionStorage has no key
    fireEvent.change(screen.getByLabelText(/admin api key/i), {
      target: { value: 'test-admin-secret-value-at-least-32' },
    });
    fireEvent.click(screen.getByRole('button', { name: /unlock session/i }));

    const placeButton = screen.getByRole('button', { name: /place call/i });
    expect(placeButton).toBeDisabled();

    // Check invalid phone rejection
    fireEvent.change(screen.getByLabelText(/phone number/i), { target: { value: '9876543210' } });
    fireEvent.click(screen.getByLabelText(/agreed to receive this call/i));
    expect(placeButton).toBeEnabled();
    fireEvent.click(placeButton);
    expect(screen.getByRole('alert')).toHaveTextContent(/E\.164/i);

    // Valid E.164 phone + poll until final status
    vi.useFakeTimers();
    fireEvent.change(screen.getByLabelText(/phone number/i), {
      target: { value: '+919876543210' },
    });
    fireEvent.click(placeButton);

    await vi.waitFor(() => {
      expect(screen.getByText('XXXXXXXX3210')).toBeInTheDocument();
    });
    expect(screen.getByText(/outbound-12345678/)).toBeInTheDocument();
    expect(screen.getByText(/DND Notice:/i)).toBeInTheDocument();

    // Advance 2s polling interval -> status updates to ended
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
    vi.useRealTimers();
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
        json: async () => ({ error: 'Unauthorized: invalid admin key' }),
      };
    });

    renderApp('/outbound');
    fireEvent.change(screen.getByLabelText(/phone number/i), {
      target: { value: '+919876543210' },
    });
    fireEvent.click(screen.getByLabelText(/agreed to receive this call/i));
    fireEvent.click(screen.getByRole('button', { name: /place call/i }));

    await waitFor(() => {
      expect(screen.getByRole('alert')).toHaveTextContent(/Unauthorized/i);
    });
    expect(window.sessionStorage.getItem('ai_calling_agent_admin_key')).toBeNull();
  });
});

describe('Transcripts Pages', () => {
  it('renders paginated transcripts list, filters by direction/search, opens detail view, and copies transcript', async () => {
    window.sessionStorage.setItem('ai_calling_agent_admin_key', 'test-admin-secret-value-at-least-32');
    const writeText = vi.fn().mockResolvedValue(undefined);
    Object.assign(navigator, { clipboard: { writeText } });

    const callId = '44444444-4444-4444-8444-444444444401';
    global.fetch = vi.fn(async (url, options = {}) => {
      const urlStr = String(url);
      if (urlStr.endsWith('/api/health')) {
        return {
          ok: true,
          status: 200,
          json: async () => ({ status: 'ok', supabase: { ok: true } }),
        };
      }
      if (urlStr.includes(`/api/calls/${callId}/export`)) {
        expect(options.headers['x-admin-key']).toBe('test-admin-secret-value-at-least-32');
        return {
          ok: true,
          status: 200,
          headers: {
            get: () => 'attachment; filename="transcript-outbound-abc123.txt"',
          },
          text: async () => 'Call ID: 44444444\nNumber: XXXXXX3210\n',
        };
      }
      if (urlStr.includes(`/api/calls/${callId}/turns`)) {
        expect(options.headers['x-admin-key']).toBe('test-admin-secret-value-at-least-32');
        return {
          ok: true,
          status: 200,
          json: async () => ({
            call: {
              id: callId,
              room_name: 'outbound-abc123',
              direction: 'outbound',
              phone_masked: 'XXXXXX3210',
              purpose: 'Ticket update',
              customer_first_name: 'Aarav',
              status: 'ended',
              outcome: 'completed',
              started_at: '2026-04-22T06:00:00.000Z',
              duration_seconds: 95,
            },
            turns: [
              {
                id: 't1',
                turn_index: 0,
                speaker: 'customer',
                text: 'What is my ticket update?',
                sources: [],
                latency_ms: null,
                created_at: '2026-04-22T06:00:02.000Z',
              },
              {
                id: 't2',
                turn_index: 1,
                speaker: 'agent',
                text: 'Your support ticket is under review.',
                sources: [
                  {
                    source_file: 'india-telecom-knowledge-base-and-plans.pdf',
                    page: 3,
                    evidence_level: 'operator_published',
                  },
                ],
                latency_ms: 820,
                created_at: '2026-04-22T06:00:05.000Z',
              },
            ],
          }),
        };
      }
      if (urlStr.includes('/api/calls')) {
        return {
          ok: true,
          status: 200,
          json: async () => ({
            calls: [
              {
                id: callId,
                room_name: 'outbound-abc123',
                direction: 'outbound',
                phone_masked: 'XXXXXX3210',
                status: 'ended',
                outcome: 'completed',
                started_at: '2026-04-22T06:00:00.000Z',
                duration_seconds: 95,
              },
              {
                id: '44444444-4444-4444-8444-444444444402',
                room_name: 'telecom-support-999',
                direction: 'test',
                phone_masked: null,
                status: 'ended',
                outcome: 'completed',
                started_at: '2026-04-21T06:00:00.000Z',
                duration_seconds: 40,
              },
            ],
            page: 1,
            pageSize: 20,
            total: 2,
            totalPages: 1,
          }),
        };
      }
      throw new Error(`Unexpected fetch: ${urlStr}`);
    });

    renderApp('/transcripts');

    expect(
      screen.getByText(/Transcripts may contain customer information\. Access is limited/i)
    ).toBeInTheDocument();

    await waitFor(() => {
      expect(screen.getByText('outbound-abc123')).toBeInTheDocument();
    });
    expect(screen.getByText('XXXXXX3210')).toBeInTheDocument();
    expect(screen.getByText('Browser')).toBeInTheDocument();
    expect(screen.getByText('1m 35s')).toBeInTheDocument();

    // Open detail view
    fireEvent.click(screen.getByText('outbound-abc123'));

    await waitFor(() => {
      expect(screen.getByText('Your support ticket is under review.')).toBeInTheDocument();
    });
    expect(screen.getByText('820 ms')).toBeInTheDocument();
    expect(screen.getByText(/india-telecom-knowledge-base-and-plans\.pdf · p\.3/)).toBeInTheDocument();

    fireEvent.click(screen.getByRole('button', { name: /copy transcript/i }));
    await waitFor(() => {
      expect(writeText).toHaveBeenCalledTimes(1);
    });
    expect(writeText.mock.calls[0][0]).toContain('XXXXXX3210');
    expect(writeText.mock.calls[0][0]).toContain('Agent [820 ms]: Your support ticket is under review.');

    // Verify Download .txt fetches authenticated export endpoint and triggers Blob download
    const createObjectUrlMock = vi.fn(() => 'blob:mock-transcript-url');
    const revokeObjectUrlMock = vi.fn();
    URL.createObjectURL = createObjectUrlMock;
    URL.revokeObjectURL = revokeObjectUrlMock;
    const clickSpy = vi.spyOn(HTMLAnchorElement.prototype, 'click').mockImplementation(() => {});

    fireEvent.click(screen.getByRole('button', { name: /download \.txt/i }));
    await waitFor(() => {
      expect(createObjectUrlMock).toHaveBeenCalledTimes(1);
    });
    expect(clickSpy).toHaveBeenCalledTimes(1);
    expect(revokeObjectUrlMock).toHaveBeenCalledWith('blob:mock-transcript-url');
    clickSpy.mockRestore();
  });
});
