import { budgetPartsOf, workLineOf, readComputerMoney, type BudgetParts } from '@/lib/computer-money';
import type { Envelope } from '@/lib/meter-allowance';

const executed: string[] = [];
const writes: string[] = [];
const queryRaw = jest.fn();
const groupBy = jest.fn();
const count = jest.fn();
const transactionOptions: unknown[] = [];

jest.mock('@/lib/db', () => ({
  prisma: {
    $transaction: jest.fn(async (work: (tx: unknown) => unknown, options: unknown) => {
      transactionOptions.push(options);
      const tx = {
        $executeRaw: (strings: TemplateStringsArray) => {
          executed.push(strings.join('?'));
          return Promise.resolve(0);
        },
        $queryRaw: (...args: unknown[]) => queryRaw(...args),
        appSetting: { findUnique: jest.fn().mockResolvedValue({ value: { memberAllowanceLater: { micros: 7_000_000, from: '2027-01-01T00:00:00.000Z' } } }), upsert: () => writes.push('appSetting.upsert') },
        meterAllowanceChange: { findFirst: jest.fn().mockResolvedValue({ createdAt: new Date('2026-12-04T15:50:00Z'), createdById: 'admin-1' }), create: () => writes.push('meterAllowanceChange.create') },
        computerJob: { groupBy: (...args: unknown[]) => groupBy(...args), count: (...args: unknown[]) => count(...args), updateMany: () => writes.push('computerJob.updateMany') },
      };
      return work(tx);
    }),
  },
}));
jest.mock('@/lib/meter', () => ({
  getMeterSettingsStrict: jest.fn().mockResolvedValue({
    memberAllowanceMicros: 5_000_000,
    poolCeilingMicros: 10_000_000,
    reserveMicros: 500_000,
    storageMicrosPerGbMonth: 20_000,
    atOnceMember: 1,
    atOnceAll: 3,
    renewMinutes: 10,
  }),
}));
jest.mock('@/lib/meter-allowance', () => ({
  USUAL_CALL_ROOM_MICROS: 20_000,
  envelopeIn: jest.fn(),
}));
jest.mock('@/lib/capability-pause', () => ({ computersArePaused: jest.fn().mockResolvedValue(false) }));
jest.mock('@/lib/computer', () => ({ isWindingDown: jest.fn().mockResolvedValue(false) }));
jest.mock('@/lib/computer-provider', () => ({ getComputerProvider: jest.fn(() => ({ microsPerMinute: () => 6_000 })) }));

import { envelopeIn } from '@/lib/meter-allowance';
import { computersArePaused } from '@/lib/capability-pause';
import { isWindingDown } from '@/lib/computer';
import { getComputerProvider } from '@/lib/computer-provider';

const envelope = (over: Partial<Envelope> = {}): Envelope => ({
  committedMicros: 290_000,
  reservedMicros: 220_000,
  unsettledMicros: 190_000,
  keptStorageMicros: 1_200_000,
  reserveMicros: 500_000,
  totalMicros: 2_400_000,
  paidByCredit: { spentMicros: 0, heldMicros: 0, awaitingMicros: 0 },
  freeMicros: 2_400_000,
  unknownEvents: 7,
  chatMicros: 0,
  jobsRunning: 1,
  lapsed: { count: 1, micros: 100_000, oldestLapsedAt: null },
  ...over,
});

describe('the budget in its parts', () => {
  it('counts every recorded cost as spent (nothing settles events yet), and awaiting only what has no final figure', () => {
    const parts = budgetPartsOf(envelope(), 10_000_000, 60_000);
    // 290,000 settled + (190,000 not settled - 100,000 lapsed holds - 60,000 unbooked pauses) = 320,000 recorded
    expect(parts.spentMicros).toBe(320_000);
    expect(parts.awaitingMicros).toBe(160_000);
  });

  it('with settled events at 0 (as in the live books) still shows the spend as Spent, never $0.00', () => {
    const parts = budgetPartsOf(envelope({ committedMicros: 0, unsettledMicros: 290_000 + 100_000, lapsed: { count: 1, micros: 100_000, oldestLapsedAt: null } }), 10_000_000, 0);
    expect(parts.spentMicros).toBe(290_000);
    expect(parts.awaitingMicros).toBe(100_000);
  });

  it('adds up to the amount the admission rule counts, with available the rest', () => {
    const parts = budgetPartsOf(envelope(), 10_000_000, 60_000);
    expect(parts.spentMicros + parts.heldMicros + parts.awaitingMicros + parts.disksMicros + parts.reserveMicros).toBe(parts.totalMicros);
    expect(parts.availableMicros).toBe(10_000_000 - 2_400_000);
    expect(parts.shortfallMicros).toBe(0);
    expect(parts.setAsideMicros).toBe(220_000 + 160_000 + 1_200_000 + 500_000);
  });

  it('shows the shortfall when the month is over the budget, never a negative amount available', () => {
    const parts = budgetPartsOf(envelope(), 2_000_000, 60_000);
    expect(parts.availableMicros).toBe(0);
    expect(parts.shortfallMicros).toBe(400_000);
  });

  it('says nothing is available or over when no budget is set', () => {
    const parts = budgetPartsOf(envelope(), null, 60_000);
    expect(parts.availableMicros).toBe(0);
    expect(parts.shortfallMicros).toBe(0);
  });

  it('fills the whole budget when available is 0: parts plus shortfall equal the counted amount', () => {
    const parts = budgetPartsOf(envelope({ totalMicros: 2_400_000 }), 2_400_000, 60_000);
    expect(parts.availableMicros).toBe(0);
    expect(parts.spentMicros + parts.heldMicros + parts.awaitingMicros + parts.disksMicros + parts.reserveMicros).toBe(2_400_000);
  });
});

describe('what blocks new work', () => {
  const base = (over: Partial<Parameters<typeof workLineOf>[0]> = {}, parts?: BudgetParts) => workLineOf({ paused: false, winding: false, missing: [], parts: parts ?? budgetPartsOf(envelope(), 10_000_000, 60_000), running: 0, slotsAll: 3, ...over });

  it('is open when there is room and a slot', () => expect(base().state).toBe('open'));
  it('says paused first, whatever else is true', () => expect(base({ paused: true, winding: true, missing: ['poolCeilingMicros'] }).state).toBe('paused'));
  it('says a setting is empty rather than showing zeros', () => expect(base({ missing: ['poolCeilingMicros'] }).state).toBe('not_set'));
  it('names our budget as the blocker, and says topping up does not clear it', () => {
    const line = base({}, budgetPartsOf(envelope(), 2_000_000, 60_000));
    expect(line.state).toBe('budget');
    expect(line.detail).toMatch(/Topping up an account does not clear this/);
  });
  it('says a small amount cannot cover the next step', () => {
    const line = base({}, budgetPartsOf(envelope(), 2_410_000, 60_000));
    expect(line.state).toBe('budget_too_small');
    expect(line.headline).toMatch(/cannot cover the next step/);
  });
  it('says every slot is busy only when money is fine', () => expect(base({ running: 3 }).state).toBe('slots_busy'));
  it('asks for exactly what a start reserves, not more: a small real start fits where one usual call would not', () => {
    // 10 minutes at 100 micros a minute is 1,000; 10,000 is left, and a usual model call (20,000) is not what a start asks for
    const line = base({ startRoomMicros: 1_087 }, budgetPartsOf(envelope({ totalMicros: 0 }), 2_400_000 + 10_000, 60_000));
    expect(line.state).toBe('open');
  });
  it('says there is no provider instead of open when none is set up, whatever the budget', () => {
    const line = base({ providerReady: false });
    expect(line.state).toBe('no_provider');
    expect(line.headline).toMatch(/no computer provider/);
    expect(base({ providerReady: true }).state).toBe('open');
  });
  it('does not say open when the money left cannot cover the first stretch a start asks for', () => {
    // 10 minutes at 6,000 micros a minute is 60,000; 40,000 is left
    const line = base({ startRoomMicros: 60_000 }, budgetPartsOf(envelope({ totalMicros: 0 }), 2_400_000 + 40_000, 60_000));
    expect(line.state).toBe('budget_too_small');
    expect(line.detail).toMatch(/needs about \$0\.06/);
  });
});

describe('the read-only look', () => {
  beforeEach(() => {
    executed.length = 0;
    writes.length = 0;
    transactionOptions.length = 0;
    (envelopeIn as jest.Mock).mockResolvedValue(envelope());
    queryRaw
      .mockReset()
      // the events recount, the holds recount, the unbooked pauses
      .mockResolvedValueOnce([{ committed: BigInt(290_000), unsettled: BigInt(30_000), unknown: BigInt(7) }])
      .mockResolvedValueOnce([{ live: BigInt(220_000), lapsed: BigInt(100_000), running: BigInt(2) }])
      .mockResolvedValueOnce([{ micros: BigInt(60_000) }]);
    groupBy.mockReset().mockImplementation((args: { by: string[] }) =>
      Promise.resolve(
        args.by.includes('status')
          ? [
              { status: 'running', queuedFor: null, pausedWhy: null, _count: { _all: 1 } },
              { status: 'waiting', queuedFor: null, pausedWhy: null, _count: { _all: 1 } },
              { status: 'queued', queuedFor: 'pool', pausedWhy: null, _count: { _all: 2 } },
              { status: 'queued', queuedFor: 'busy', pausedWhy: null, _count: { _all: 1 } },
              { status: 'queued', queuedFor: 'paused', pausedWhy: 'person', _count: { _all: 1 } },
              { status: 'queued', queuedFor: 'paused', pausedWhy: 'allowance', _count: { _all: 3 } },
            ]
          : [],
      ),
    );
    // stopped by the budget (ended by the pool or refused with pool_busy), by allowance, by a rule, in that call order
    count.mockReset().mockResolvedValueOnce(3).mockResolvedValueOnce(0).mockResolvedValueOnce(0);
  });

  it('is one snapshot that the database itself keeps from writing', async () => {
    await readComputerMoney(new Date('2026-12-04T18:00:00Z'));
    expect(executed[0]).toMatch(/SET TRANSACTION READ ONLY/);
    expect(transactionOptions[0]).toMatchObject({ isolationLevel: 'RepeatableRead' });
    expect(writes).toEqual([]);
  });

  it('counts each kind of job apart and a stopped job once, never the one that was tried again', async () => {
    const view = await readComputerMoney(new Date('2026-12-04T18:00:00Z'));
    expect(view.jobs).toMatchObject({ running: 1, withPerson: 1, waitingForBudget: 2, waitingForSlot: 1, pausedByMember: 1, pausedByMonthOrRule: 3, stoppedRecentlyByBudget: 3, slotsAll: 3 });
    // a job waiting for its person holds a slot and a room like a running one: the query must read it
    expect(groupBy.mock.calls[0]?.[0]?.where?.status).toEqual({ in: ['queued', 'running', 'waiting'] });
    // December's jobs were refused mid-run and ended by the runner as failed: they are counted through the pool_busy refusal, once each, and not again once tried again
    const budgetQuery = count.mock.calls[0][0];
    expect(budgetQuery.where.status).toEqual({ in: ['stopped', 'failed'] });
    expect(budgetQuery.where.continuedBy).toEqual({ is: null });
    const refusal = { faults: { some: { reason: 'pool_busy', at: { gte: expect.any(Date) } } } };
    // A refusal counts only when the runner ended the job: a person's stop or an allowance ending keeps its own reason
    expect(budgetQuery.where.OR).toEqual([{ endedBy: 'pool' }, { endedBy: { in: ['error'] }, ...refusal }, { endedBy: null, ...refusal }]);
    expect(count.mock.calls[1][0].where).toMatchObject({ endedBy: 'allowance' });
    expect(count.mock.calls[1][0].where.NOT).toBeUndefined();
  });

  it('keeps a scheduled allowance next to the one in force', async () => {
    const view = await readComputerMoney(new Date('2026-12-04T18:00:00Z'));
    expect(view.settings.allowanceMicros).toBe(5_000_000);
    expect(view.settings.scheduled).toEqual({ micros: 7_000_000, from: '2027-01-01T00:00:00.000Z' });
  });

  it('agrees with its own recount, and says so row by row', async () => {
    const view = await readComputerMoney(new Date('2026-12-04T18:00:00Z'));
    expect(view.crossCheck.ok).toBe(true);
    expect(view.crossCheck.rows.every((row) => row.same)).toBe(true);
    expect(view.unpricedCalls).toBe(7);
    expect(view.funding.read).toBe(false);
  });

  it('reports a difference instead of hiding it', async () => {
    queryRaw.mockReset().mockResolvedValueOnce([{ committed: BigInt(291_000), unsettled: BigInt(30_000), unknown: BigInt(7) }]).mockResolvedValueOnce([{ live: BigInt(220_000), lapsed: BigInt(100_000), running: BigInt(1) }]).mockResolvedValueOnce([{ micros: BigInt(60_000) }]);
    const view = await readComputerMoney(new Date('2026-12-04T18:00:00Z'));
    expect(view.crossCheck.ok).toBe(false);
    expect(view.crossCheck.rows[0].same).toBe(false);
  });

  it('reads the team blockers inside the same snapshot, and a failed read fails the look instead of showing open', async () => {
    const view = await readComputerMoney(new Date('2026-12-04T18:00:00Z'));
    expect((computersArePaused as jest.Mock).mock.calls[0][0]).toHaveProperty('appSetting');
    expect((isWindingDown as jest.Mock).mock.calls[0][0]).toHaveProperty('appSetting');
    expect(view.work.state).toBe('open');
    (isWindingDown as jest.Mock).mockRejectedValueOnce(new Error('db down'));
    await expect(readComputerMoney(new Date('2026-12-04T18:00:00Z'))).rejects.toThrow('db down');
  });

  it('shows no provider as such, not as a start that can go ahead', async () => {
    (getComputerProvider as jest.Mock).mockReturnValueOnce(null);
    const view = await readComputerMoney(new Date('2026-12-04T18:00:00Z'));
    expect(view.work.state).toBe('no_provider');
  });

  it('counts the slots as admission does (held rooms), not the job table', async () => {
    (envelopeIn as jest.Mock).mockResolvedValue(envelope({ jobsRunning: 3 }));
    const view = await readComputerMoney(new Date('2026-12-04T18:00:00Z'));
    expect(view.jobs.running).toBe(1);
    expect(view.work.state).toBe('slots_busy');
  });

  it('puts the pause above everything on the work line', async () => {
    (computersArePaused as jest.Mock).mockResolvedValueOnce(true);
    const view = await readComputerMoney(new Date('2026-12-04T18:00:00Z'));
    expect(view.work.state).toBe('paused');
  });
});
