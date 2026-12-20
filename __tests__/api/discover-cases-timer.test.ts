import { readFileSync } from 'node:fs';
import { startDiscoverCaseAlerts, stopDiscoverCaseAlerts } from '@/lib/discover-case-alerts';
import { DISCOVER_SWEEP_MS } from '@/lib/discover-sweep';

jest.mock('@/lib/db', () => ({ prisma: {} }));
jest.mock('@sentry/nextjs', () => ({}));

it('starts once on the server, skips overlapping ticks and retries a failed sweep without logging the error', async () => {
  const instrumentation = readFileSync('instrumentation.ts', 'utf8');
  expect(instrumentation).toContain('startDiscoverCaseAlerts();');
  jest.useFakeTimers();
  const error = jest.spyOn(console, 'error').mockImplementation(() => {});
  try {
    let finish!: () => void;
    const first = new Promise<number>((resolve) => { finish = () => resolve(1); });
    const run = jest.fn().mockReturnValueOnce(first).mockRejectedValueOnce(new Error('private text')).mockResolvedValue(1);
    startDiscoverCaseAlerts(run);
    startDiscoverCaseAlerts(run);
    await jest.advanceTimersByTimeAsync(2 * DISCOVER_SWEEP_MS);
    expect(run).toHaveBeenCalledTimes(1);
    finish();
    await jest.advanceTimersByTimeAsync(2 * DISCOVER_SWEEP_MS);
    expect(run).toHaveBeenCalledTimes(3);
    expect(error.mock.calls).toEqual([['[Discover] Could not send case alerts.']]);
  } finally {
    stopDiscoverCaseAlerts();
    error.mockRestore();
    jest.useRealTimers();
  }
});
