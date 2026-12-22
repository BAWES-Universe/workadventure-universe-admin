/** @jest-environment jsdom */
import { render, screen, waitFor } from '@testing-library/react';
import { InstantStopped, instantStopWords } from '@/app/admin/components/instant-stopped';
import { authenticatedFetch } from '@/lib/client-auth';

jest.mock('@/lib/client-auth', () => ({ authenticatedFetch: jest.fn() }));

const fetching = authenticatedFetch as jest.Mock;
const answer = (pause: unknown) => ({ ok: true, json: async () => ({ pause }) });

describe('what the team sees while Instant has stopped itself', () => {
  beforeEach(() => fetching.mockReset());

  it('says why and that it comes back by itself, with nothing to press', async () => {
    fetching.mockResolvedValue(answer({ paused: true, reason: 'failure_rate', at: new Date().toISOString(), retryAt: new Date().toISOString() }));
    render(<InstantStopped />);
    expect((await screen.findByTestId('instant-stopped')).textContent).toMatch(/Instant Apps stopped itself at .*too many runs failed.*tries again by itself after/);
    expect(screen.queryByRole('button')).toBeNull();
    expect(fetching).toHaveBeenCalledWith('/api/admin/instant');
  });

  it('shows nothing while Instant runs', async () => {
    fetching.mockResolvedValue(answer({ paused: false, reason: null, at: null }));
    render(<InstantStopped />);
    await waitFor(() => expect(fetching).toHaveBeenCalled());
    expect(screen.queryByTestId('instant-stopped')).toBeNull();
  });

  it('says a price stop comes back once the price is right, not just after a wait', () => {
    expect(instantStopWords({ reason: 'price_drift', at: null, retryAt: null }).next).toMatch(/once every price reads no higher than expected/);
  });
});
