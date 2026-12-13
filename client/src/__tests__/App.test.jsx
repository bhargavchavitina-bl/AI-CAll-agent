import React from 'react';
import { fireEvent, render, screen, waitFor } from '@testing-library/react';
import { describe, expect, it, vi } from 'vitest';
import App from '../App.jsx';
import Transcript from '../components/Transcript.jsx';

vi.mock('@livekit/components-react', () => ({
  LiveKitRoom: ({ children }) => <div data-testid="livekit-room">{children}</div>,
  RoomAudioRenderer: () => null,
  useRoomContext: () => null,
  useLocalParticipant: () => ({
    isMicrophoneEnabled: true,
    localParticipant: { setMicrophoneEnabled: vi.fn() },
  }),
  useVoiceAssistant: () => ({ state: 'listening' }),
}));

describe('App & Transcript UI', () => {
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

  it('renders SourceBadge alongside agent transcript turns that used the knowledge base', () => {
    render(
      <Transcript
        entries={[
          {
            id: '1',
            role: 'user',
            text: 'Slow data in Hyderabad',
            timestamp: 1700000000000,
          },
          {
            id: '2',
            role: 'agent',
            text: 'I cannot confirm a local outage yet.',
            timestamp: 1700000001000,
            sources: [
              {
                source_file: 'india-telecom-network-intelligence-kb.pdf',
                page: 4,
                evidence_level: 'general_hypothesis',
              },
            ],
          },
        ]}
      />
    );

    expect(screen.getByText('Slow data in Hyderabad')).toBeInTheDocument();
    expect(screen.getByText('I cannot confirm a local outage yet.')).toBeInTheDocument();
    expect(screen.getByText(/india-telecom-network-intelligence-kb\.pdf · p\.4/)).toBeInTheDocument();
    expect(screen.getByText('General Guidance')).toBeInTheDocument();
  });
});
