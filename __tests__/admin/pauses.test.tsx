/**
 * @jest-environment jsdom
 */
import '@testing-library/jest-dom';
import { act, fireEvent, render, screen, waitFor } from '@testing-library/react';
import StatusPage from '@/app/admin/status/page';

const fetchMock = jest.fn();
jest.mock('@/lib/client-auth', () => ({ authenticatedFetch: (...args: unknown[]) => fetchMock(...args) }));
jest.mock('@/app/admin/orbit-frame-context', () => ({ useReplacePage: () => replaced }));
jest.mock('@/components/ui/toast', () => ({ useToast: () => ({ addToast }) }));
const replaced = jest.fn();
const addToast = jest.fn();
const stopped = { key: 'computers', title: 'Brick computers are stopped', cause: 'Stopped by the team.', since: null, people: 0, link: null, fix: '', after: 'It stays stopped until you do.', action: 'start-again', jobsWaiting: 2 };
const status = (stops: object[]) => ({
  ok: true,
  status: 200,
  json: async () => ({ stops, working: [], checked: ['Brick computers'], missing: [], checkedAt: new Date().toISOString(), lastFullAt: null }),
});

beforeEach(() => {
  fetchMock.mockReset();
  addToast.mockReset();
});

describe('legacy pauses on Status', () => {
  it('shows the first read with no pause or wind-down controls', async () => {
    fetchMock.mockResolvedValueOnce(status([stopped]));
    render(<StatusPage />);
    expect(await screen.findByText(stopped.title)).toBeVisible();
    expect(screen.queryByRole('button', { name: /pause|end them|wind down/i })).not.toBeInTheDocument();
    expect(fetchMock).toHaveBeenCalledTimes(1);
  });

  it('an earlier read cannot put a stop back after it is lifted', async () => {
    jest.useFakeTimers();
    try {
      let complete!: (answer: unknown) => void;
      fetchMock.mockResolvedValueOnce(status([stopped])).mockImplementationOnce(() => new Promise((resolve) => { complete = resolve; })).mockResolvedValueOnce(status([]));
      render(<StatusPage />);
      const start = await screen.findByRole('button', { name: 'Start again' });
      await act(() => jest.advanceTimersByTimeAsync(30_000));
      expect(fetchMock).toHaveBeenCalledTimes(2);
      fireEvent.click(start);
      expect(await screen.findByText('No problems found')).toBeVisible();
      await act(async () => complete(status([stopped])));
      expect(screen.queryByText(stopped.title)).not.toBeInTheDocument();
    } finally {
      jest.useRealTimers();
    }
  });

  it('reads again on a failed restart so a completed change does not leave a stale button', async () => {
    fetchMock.mockResolvedValueOnce(status([stopped])).mockRejectedValueOnce(new Error('lost reply')).mockResolvedValueOnce(status([]));
    render(<StatusPage />);
    fireEvent.click(await screen.findByRole('button', { name: 'Start again' }));
    await waitFor(() => expect(screen.getByText('No problems found')).toBeVisible());
    expect(fetchMock).toHaveBeenCalledTimes(3);
    expect(fetchMock.mock.calls[1][1]).toMatchObject({ method: 'POST', body: JSON.stringify({ key: 'computers', action: 'start-again' }) });
    expect(addToast).toHaveBeenCalledWith(expect.objectContaining({ variant: 'error' }));
  });
});
