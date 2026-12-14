import React from 'react';
import { fireEvent, render, screen, waitFor } from '@testing-library/react';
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
});

describe('App & Transcript UI', () => {
  it('renders AI Calling Agent branding and logo on header and start screen', () => {
    render(<App />);
    const logos = screen.getAllByAltText('AI Calling Agent logo');
    expect(logos.length).toBeGreaterThanOrEqual(2);
    expect(screen.getByRole('heading', { level: 1 })).toHaveTextContent('AI Calling Agent');
  });

  it('renders Start call button and shows token failure error cleanly', async () => {
    global.fetch = vi.fn().mockResolvedValue({
      ok: false,
      status: 500,
      json: async () => ({ error: 'Token service unavailable' }),
    });

    render(<App />);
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

    render(<App />);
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
