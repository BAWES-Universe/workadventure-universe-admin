/** @jest-environment jsdom */

import React from 'react';
import { render, screen, waitFor, within } from '@testing-library/react';

/** "Computers and money", read only (design v5.1, stage 1): what it shows, in what order, and that it stays out of the way where it is off. */

const fetchMock = jest.fn();
jest.mock('@/lib/client-auth', () => ({ authenticatedFetch: (...args: unknown[]) => fetchMock(...args) }));

import { ComputersAndMoney, segmentsOf } from '@/app/admin/components/computers-money';
import type { ComputerMoney } from '@/lib/computer-money';

const view = (over: Partial<ComputerMoney> = {}): ComputerMoney => ({
  checkedAt: '2026-12-04T18:00:00.000Z',
  month: { start: '2026-12-01T00:00:00.000Z', resetsAt: '2027-01-01T00:00:00.000Z' },
  settings: { allowanceMicros: 5_000_000, allowanceSetAt: '2026-12-04T15:50:00.000Z', allowanceSetBy: 'an admin', scheduled: null, budgetMicros: 10_000_000, reserveMicros: 500_000, storageMicrosPerGbMonth: 20_000, atOnceMember: 1, atOnceAll: 3, renewMinutes: 10, missing: [] },
  budget: { budgetMicros: 10_000_000, spentMicros: 290_000, heldMicros: 220_000, awaitingMicros: 190_000, disksMicros: 1_200_000, reserveMicros: 500_000, availableMicros: 7_600_000, shortfallMicros: 0, setAsideMicros: 2_110_000, totalMicros: 2_400_000, paidByCreditMicros: 0 },
  work: { state: 'open', headline: 'New computer work can start now.', detail: '$7.60 is available under this month’s budget.' },
  jobs: { running: 1, withPerson: 0, waitingForSlot: 1, waitingForBudget: 3, waitingForAllowance: 0, pausedByMember: 1, pausedByMonthOrRule: 1, stoppedRecentlyByBudget: 1, stoppedRecentlyByAllowance: 0, stoppedRecentlyByRule: 0, slotsAll: 3, slotsMember: 1 },
  unpricedCalls: 7,
  funding: { read: false, note: 'Account balances are not read on this screen yet. Nothing here depends on them.' },
  crossCheck: { ok: true, rows: [{ label: 'Spent this month (settled)', rule: '$0.29', recount: '$0.29', same: true }] },
  range: { min: 1, max: 1e15 },
  ...over,
});

const answer = (status: number, body?: unknown) => fetchMock.mockResolvedValue({ ok: status >= 200 && status < 300, status, json: () => Promise.resolve(body) });
beforeEach(() => fetchMock.mockReset());

describe('Computers and money (read only)', () => {
  it('shows nothing, and no error, where the server has it off', async () => {
    answer(404, { error: 'Not found' });
    const { container } = render(<ComputersAndMoney />);
    await waitFor(() => expect(fetchMock).toHaveBeenCalled());
    await waitFor(() => expect(screen.queryByRole('status')).toBeNull());
    expect(screen.queryByRole('region', { name: 'Computers and money' })).toBeNull();
    expect(container).toBeEmptyDOMElement();
  });

  it('shows nothing when another service answers with something that is not this view', async () => {
    answer(200, { settings: {} });
    const { container } = render(<ComputersAndMoney />);
    await waitFor(() => expect(container).toBeEmptyDOMElement());
  });

  it('says it could not load, with a way to try again', async () => {
    answer(500, {});
    render(<ComputersAndMoney />);
    expect(await screen.findByRole('alert')).toHaveTextContent('computers and money');
  });

  it('reads only: it asks once with a GET and offers nothing to save', async () => {
    answer(200, view());
    render(<ComputersAndMoney />);
    expect(await screen.findByRole('region', { name: 'Computers and money' })).toBeInTheDocument();
    // Exactly one request, to the read-only route, a GET (no method or body is sent) and never cached
    expect(fetchMock).toHaveBeenCalledTimes(1);
    expect(fetchMock.mock.calls[0][0]).toBe('/api/admin/computer-money');
    expect(fetchMock.mock.calls[0][1]).toMatchObject({ cache: 'no-store' });
    expect(fetchMock.mock.calls[0][1]?.method ?? 'GET').toBe('GET');
    expect(fetchMock.mock.calls[0][1]?.body).toBeUndefined();
    expect(screen.queryByRole('button')).toBeNull();
    expect(screen.queryByRole('textbox')).toBeNull();
  });

  it('puts the red line above the funding line when work is blocked, never a green banner over a problem', async () => {
    answer(200, view({ work: { state: 'budget', headline: 'New computer work is blocked by the monthly budget.', detail: 'x' } }));
    render(<ComputersAndMoney />);
    const work = await screen.findByTestId('money-work');
    const funding = screen.getByTestId('money-funding');
    expect(work.compareDocumentPosition(funding) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy();
    expect(work).toHaveTextContent('blocked by the monthly budget');
  });

  it('says funding is not read here yet instead of guessing a balance', async () => {
    answer(200, view());
    render(<ComputersAndMoney />);
    expect(await screen.findByTestId('money-funding')).toHaveTextContent('not read here yet');
  });

  it('gives every part of the budget its own label and amount as text, adding up to the whole', async () => {
    const data = view();
    answer(200, data);
    render(<ComputersAndMoney />);
    const parts = await screen.findByTestId('money-parts');
    for (const [label, amount] of [['Spent', '$0.29'], ['Held for active work', '$0.22'], ['Awaiting settlement', '$0.19'], ['Kept disks', '$1.20'], ['Safety reserve', '$0.50'], ['Available under this month’s budget', '$7.60']]) {
      const row = within(parts).getByText(label).closest('li') as HTMLElement;
      expect(row).toHaveTextContent(amount);
    }
    expect(segmentsOf(data).reduce((sum, part) => sum + part.micros, 0)).toBe(10_000_000);
  });

  it('shows the shortfall as its own part when the month is over the budget', () => {
    const data = view({ budget: { ...view().budget, budgetMicros: 2_000_000, availableMicros: 0, shortfallMicros: 400_000 } });
    const parts = segmentsOf(data);
    expect(parts[parts.length - 1]).toMatchObject({ id: 'over', micros: 400_000 });
    expect(parts.some((part) => part.id === 'available')).toBe(false);
  });

  it('draws the bar from the counted parts and marks where the budget ends when the month is over', async () => {
    answer(200, view({ budget: { ...view().budget, budgetMicros: 2_000_000, availableMicros: 0, shortfallMicros: 400_000 } }));
    render(<ComputersAndMoney />);
    await screen.findByTestId('money-bar');
    const bar = screen.getByTestId('money-bar');
    const widths = Array.from(bar.children).map((child) => parseFloat((child as HTMLElement).style.width));
    // the five counted parts fill the bar: no extra slice for the shortfall
    expect(widths.reduce((a, b) => a + b, 0)).toBeCloseTo(100, 5);
    expect(bar.children).toHaveLength(5);
    expect(parseFloat(screen.getByTestId('money-budget-marker').style.left)).toBeCloseTo((2_000_000 / 2_400_000) * 100, 3);
  });

  it('has no Available or Over part when no budget is set', () => {
    const data = view({ budget: { ...view().budget, budgetMicros: null, availableMicros: 0, shortfallMicros: 0 } });
    expect(segmentsOf(data).map((part) => part.id)).toEqual(['spent', 'held', 'awaiting', 'disks', 'reserve']);
  });

  it('gives the phone Spent, Set aside (the four together) and Available', async () => {
    answer(200, view());
    render(<ComputersAndMoney />);
    const phone = await screen.findByTestId('money-parts-phone');
    expect(phone).toHaveTextContent('Spent');
    expect(phone).toHaveTextContent('Set aside');
    expect(phone).toHaveTextContent('$2.11');
    expect(phone).toHaveTextContent('Available');
    expect(phone).toHaveTextContent('$7.60');
  });

  it('counts each kind of job apart, in words a member would use', async () => {
    answer(200, view());
    render(<ComputersAndMoney />);
    const jobs = await screen.findByTestId('money-jobs');
    expect(within(jobs).getByTestId('jobs-waiting-budget')).toHaveTextContent('3');
    expect(within(jobs).getByTestId('jobs-stopped')).toHaveTextContent('1');
    expect(jobs).toHaveTextContent('Paused by the member');
    expect(jobs).toHaveTextContent('only Resume continues it');
    expect(jobs).toHaveTextContent('the member presses Try again');
  });

  it('shows the allowance in force and the scheduled one side by side', async () => {
    answer(200, view({ settings: { ...view().settings, scheduled: { micros: 7_000_000, from: '2027-01-01T00:00:00.000Z' } } }));
    render(<ComputersAndMoney />);
    const row = await screen.findByTestId('money-allowance');
    expect(row).toHaveTextContent('$5.00');
    expect(row).toHaveTextContent('Already scheduled: $7.00');
  });

  it('says the calls with no price yet, once, without a promise about them', async () => {
    answer(200, view());
    render(<ComputersAndMoney />);
    expect(await screen.findByTestId('money-unpriced')).toHaveTextContent('7 computer events with no price yet');
  });

  it('opens the cross-check by itself when the two counts differ', async () => {
    answer(200, view({ crossCheck: { ok: false, rows: [{ label: 'Spent this month (settled)', rule: '$0.29', recount: '$0.30', same: false }] } }));
    render(<ComputersAndMoney />);
    const check = (await screen.findByTestId('money-check')) as HTMLDetailsElement;
    expect(check.open).toBe(true);
    expect(screen.getByTestId('money-check-result')).toHaveTextContent('Differences found');
  });
});
