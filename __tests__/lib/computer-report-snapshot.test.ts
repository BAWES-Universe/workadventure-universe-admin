/**
 * What a report says about a failed try's charge stands on ONE snapshot of the books (CodeRabbit on #1127): the refund state, the give-back decision and the time event are
 * read together, so a report never joins a refund state from before an ending settled with a decision from after it was resolved ("you weren't charged" while credit is owed back).
 */
import { endingFacts } from '@/lib/computer-report';
import { UNREACHABLE_WORDS } from '@/lib/task-receipt-words';
import { prisma } from '@/lib/db';
import { Prisma } from '@prisma/client';

jest.mock('@/lib/db', () => ({
  prisma: {
    $transaction: jest.fn(),
    $queryRaw: jest.fn(),
    computerRefundObligation: { findMany: jest.fn() },
    computerGiveBackDecision: { findMany: jest.fn() },
    meterEvent: { findUnique: jest.fn() },
  },
}));

type World = { holds: Array<{ jobKey: string; holdKey: string; customerMicros: bigint; refundedMicros: bigint }>; decision: boolean; eventDetached: boolean };
const early: World = { holds: [], decision: false, eventDetached: false };
// The ending settled its credit hold, then a late look at the relay resolved the decision and detached the time event; the refund has not run yet
const late: World = { holds: [{ jobKey: 'job-1', holdKey: 'hold-1', customerMicros: BigInt(5000), refundedMicros: BigInt(0) }], decision: true, eventDetached: true };

const db = prisma as unknown as {
  $transaction: jest.Mock; $queryRaw: jest.Mock;
  computerRefundObligation: { findMany: jest.Mock }; computerGiveBackDecision: { findMany: jest.Mock }; meterEvent: { findUnique: jest.Mock };
};

/** A client that reads one world. */
const clientOf = (read: () => World) => ({
  $queryRaw: jest.fn(async () => read().holds),
  computerRefundObligation: { findMany: jest.fn(async () => []) },
  computerGiveBackDecision: { findMany: jest.fn(async () => (read().decision ? [{ jobId: 'job-1' }] : [])) },
  meterEvent: { findUnique: jest.fn(async () => ({ personId: read().eventDetached ? null : 'person-1', detail: { givenBack: read().eventDetached } })) },
});

/** Time moves on between two reads of the live books; inside one transaction every read sees the moment it began. */
function bookKeeping() {
  let moment = 0;
  const worlds = [early, late];
  const now = () => worlds[Math.min(moment, worlds.length - 1)];
  const live = clientOf(now);
  const advancing = (call: jest.Mock) => jest.fn(async (...args: unknown[]) => { const out = await call(...args); moment += 1; return out; });
  db.$queryRaw.mockImplementation(advancing(live.$queryRaw));
  db.computerRefundObligation.findMany.mockImplementation(advancing(live.computerRefundObligation.findMany));
  db.computerGiveBackDecision.findMany.mockImplementation(advancing(live.computerGiveBackDecision.findMany));
  db.meterEvent.findUnique.mockImplementation(advancing(live.meterEvent.findUnique));
  const inTransaction: jest.Mock[] = [];
  db.$transaction.mockImplementation(async (work: unknown) => {
    if (typeof work !== 'function') return Promise.all(work as Promise<unknown>[]);
    const seen = worlds[Math.min(moment, worlds.length - 1)];
    const snapshot = clientOf(() => seen);
    inTransaction.push(snapshot.$queryRaw, snapshot.computerGiveBackDecision.findMany, snapshot.meterEvent.findUnique);
    const out = await work(snapshot);
    moment += 1;
    return out;
  });
  return { inTransaction };
}

const job = { id: 'job-1', status: 'failed', endedBy: 'error', secondsRun: 60, endNote: 'The site would not load' };

beforeEach(() => jest.resetAllMocks());

it('reads the refund state, the decision and the time event as they stood at one moment, so no refund is promised away while credit is still owed', async () => {
  const { inTransaction } = bookKeeping();
  const facts = (await endingFacts([job as never])).get('job-1')!;
  // One moment, whichever it is: either the ending had not settled (nothing is claimed to be given back, the failure note stays)…
  // …or it had, and the credit still owed back keeps the failure note and is said as pending. Never "you weren't charged" with credit pending.
  expect(facts.why).not.toBe(UNREACHABLE_WORDS);
  expect(facts.why).toBe('The site would not load');
  expect(facts.pendingRefund === 0 ? !facts.givenBack : facts.pendingRefund > 0).toBe(true);
  expect(inTransaction.every((read) => read.mock.calls.length > 0)).toBe(true);
  // The live books are not read beside the snapshot
  expect(db.$queryRaw).not.toHaveBeenCalled();
  expect(db.computerGiveBackDecision.findMany).not.toHaveBeenCalled();
  expect(db.meterEvent.findUnique).not.toHaveBeenCalled();
});

it('keeps the approved sentence when the one snapshot shows the decision given and nothing owed back', async () => {
  db.$transaction.mockImplementation(async (work: (tx: unknown) => unknown) => work(clientOf(() => ({ holds: [], decision: true, eventDetached: true }))));
  const facts = (await endingFacts([job as never])).get('job-1')!;
  expect(facts).toEqual({ why: UNREACHABLE_WORDS, givenBack: true, pendingRefund: 0 });
});

it('says the credit still owed back, with the failure note, when the snapshot shows a settled hold', async () => {
  db.$transaction.mockImplementation(async (work: (tx: unknown) => unknown) => work(clientOf(() => late)));
  const facts = (await endingFacts([job as never])).get('job-1')!;
  expect(facts).toEqual({ why: 'The site would not load', givenBack: true, pendingRefund: 5000 });
});

it('takes the snapshot at RepeatableRead: under the default level every read of an interactive transaction would see its own moment again', async () => {
  db.$transaction.mockImplementation(async (work: (tx: unknown) => unknown) => work(clientOf(() => late)));
  await endingFacts([job as never]);
  expect(db.$transaction).toHaveBeenCalledTimes(1);
  expect(db.$transaction.mock.calls[0][1]).toEqual({ isolationLevel: Prisma.TransactionIsolationLevel.RepeatableRead });
});

it('reads no book at all when nothing failed on our side', async () => {
  const facts = await endingFacts([{ ...job, status: 'done', endedBy: null } as never]);
  expect(facts.get('job-1')).toEqual({ why: null, givenBack: false, pendingRefund: 0 });
  expect(db.$transaction).not.toHaveBeenCalled();
});
