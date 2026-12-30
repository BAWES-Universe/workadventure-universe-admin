/** Synthetic reservations in a migrated throwaway database. Never contacts an App. */
jest.mock('@sentry/nextjs', () => ({ captureMessage: jest.fn(), getClient: jest.fn(), flush: jest.fn() }));
jest.mock('@/lib/auth-session', () => ({ getSessionUser: jest.fn(async () => ({ id: 'admin', email: 'admin@example.com' })) }));
jest.mock('@/lib/super-admin', () => ({ isSuperAdmin: jest.fn(() => true) }));

import * as Sentry from '@sentry/nextjs';
import { NextRequest } from 'next/server';
import { GET as instantAnswer } from '@/app/api/admin/instant/route';
import { randomUUID } from 'node:crypto';
import type { AppSetting, Prisma } from '@prisma/client';
import type { InstantLog } from '@/lib/app-adapter/types';
import { checkPendingAppReceipts, finishOwnAppUse, reconcileAppUse, recordAppOutcome, repairAppResolutions, reserveOwnAppUse } from '@/lib/app-use-accounting';
import { alertReceiptCollisions, collisionActivityIdOf, givenBackAgainActivity, receiptCollisionCount, recordReceiptCollision } from '@/lib/app-use-collisions';
import { appUseHasRoom, recordAppUseWithinCap } from '@/lib/app-use-cap';
import type { InstantFunds } from '@/lib/instant/funds';
import { sweepInstant } from '@/lib/instant/sweep';
import { prisma } from '@/lib/db';
import { recordMeterEvent } from '@/lib/meter';
import { APP_RECEIPT_SHARED_NOTE, APP_RECEIPT_SHARED_TITLE } from '@/lib/task-receipt-words';
import { activityFor } from '@/lib/task-receipts';
import type { MeterEventInput } from '@/lib/meter-values';

const run = process.env.ROLES_DB_TEST === 'yes' ? describe : describe.skip;
const botId = randomUUID();
const personId = randomUUID();
const month = new Date('2038-01-31T23:59:59Z');
const event = (call: string, cost = 30, exposure = 50, exempt = false): MeterEventInput => ({
  eventId: `app:${botId}:${call}`, kind: 'app_use', pool: 'chat', occurredAt: month, personKey: `person:${personId}`, personId, botId,
  brick: true, payerKind: 'universe', payerPersonId: null, route: 'app', jobId: null, quantity: 1, unit: 'use',
  costMicros: cost, basis: 'estimated', sourceRef: null,
  detail: { kind: 'execution', tool: 'TEST_READ', provider: 'composio', providerExposureMicros: exposure, capExempt: exempt },
});
const hold = (call: string, cost?: number, exposure?: number, exempt = false) =>
  recordAppUseWithinCap(event(call, cost, exposure, exempt), month, { exempt });
const observe = (call: string, outcome: 'ok' | 'failed' | 'unknown', providerCallId: string | null = null) =>
  recordAppOutcome({ eventId: event(call).eventId, provider: 'composio', appKey: 'test', outcome, providerCallId });
const reader = (id: string, status: InstantLog['status'] = 'failed', tool = 'TEST_READ') => ({
  log: jest.fn(async () => ({ log: { id, status, userId: personId, tool, atMs: month.getTime(), chargeMicros: null, credentialSource: null }, response: null })),
});

run('App reservations, receipts and allowance releases', () => {
  let before: AppSetting | null;
  beforeAll(async () => {
    before = await prisma.appSetting.findUnique({ where: { key: 'meter' } });
    const value = { appUseMemberCeilingMicros: 30, appUseCeilingMicros: 100 };
    await prisma.appSetting.upsert({ where: { key: 'meter' }, update: { value }, create: { key: 'meter', value } });
  });
  afterEach(async () => {
    const where = { eventId: { startsWith: `app:${botId}:` } };
    await prisma.appUseCollision.deleteMany({ where });
    await prisma.appUseResolution.deleteMany({ where });
    await prisma.appUseOutcome.deleteMany({ where });
    await prisma.meterEvent.deleteMany({ where });
  });
  afterAll(async () => {
    const where = { key: 'meter' };
    if (before) await prisma.appSetting.update({ where, data: { value: before.value as Prisma.InputJsonValue } });
    else await prisma.appSetting.deleteMany({ where });
    await prisma.$disconnect();
  });

  it('returns the member share exactly once, retains provider exposure and never rewrites the hold', async () => {
    expect(await hold('one')).toMatchObject({ recorded: true });
    const where = { eventId: event('one').eventId };
    const original = await prisma.meterEvent.findUniqueOrThrow({ where });
    expect(await hold('two')).toMatchObject({ stopped: 'person' });
    await Promise.all([observe('one', 'failed'), observe('one', 'failed')]);
    expect(await prisma.meterEvent.findUnique({ where })).toEqual(original);
    expect(await prisma.appUseResolution.findUnique({ where })).toMatchObject({ action: 'release', evidence: 'reply' });
    expect(await hold('one')).toEqual({ recorded: false, conflict: false });
    expect(await hold('two')).toMatchObject({ recorded: true });
    await observe('two', 'failed');
    expect(await hold('three')).toMatchObject({ stopped: 'month' });
    const next = new Date('2038-02-01T00:00:00Z');
    expect(await recordAppUseWithinCap({ ...event('next'), occurredAt: next }, next)).toMatchObject({ recorded: true });
  });

  it('checks independent exposure even under a zero override, with keyed calls excluded on both sides', async () => {
    expect(await hold('key', 500, 500, true)).toMatchObject({ recorded: true });
    expect(await hold('override', 0, 100)).toMatchObject({ recorded: true });
    expect(await hold('would-overrun', 0, 1)).toMatchObject({ stopped: 'month' });
  });

  it('counts historical hosted estimates separately from member prices at a mid-month cutover', async () => {
    const old = { ...event('old-price', 5), detail: { provider: 'composio', listMicros: 90 } };
    const local = { ...event('local', 5), detail: { provider: 'universe', listMicros: 80 } };
    expect(await recordAppUseWithinCap(old, month)).toMatchObject({ recorded: true });
    expect(await recordAppUseWithinCap(local, month)).toMatchObject({ recorded: true });
    // Provider exposure is 90 + 5, member spend is 5 + 5.
    expect(await hold('over-provider', 1, 6)).toMatchObject({ stopped: 'month' });
    expect(await hold('over-member', 21, 1)).toMatchObject({ stopped: 'person' });
    expect(await hold('fits', 20, 5)).toMatchObject({ recorded: true });
    expect(await prisma.meterEvent.findUnique({ where: { eventId: old.eventId } })).toMatchObject({ costMicros: BigInt(5), detail: old.detail });
  });

  it('serializes competing reservations for the last member share', async () => {
    const results = await Promise.all([hold('a'), hold('b')]);
    expect(results.filter((r) => r.recorded)).toHaveLength(1);
    expect(results.filter((r) => r.stopped === 'person')).toHaveLength(1);
  });

  it('holds an uncertain use until one exact receipt confirms it, and preserves the first response', async () => {
    const receipt = randomUUID();
    await hold('a');
    await observe('a', 'unknown', receipt);
    const where = { eventId: event('a').eventId };
    const original = await prisma.appUseOutcome.findUniqueOrThrow({ where });
    expect(original).toMatchObject({ outcome: 'unknown', providerCallId: receipt });
    const wrong = reader(randomUUID());
    expect(await reconcileAppUse('', wrong)).toBe(false);
    expect(wrong.log).not.toHaveBeenCalled();
    expect(await reconcileAppUse(receipt, wrong)).toBe(false);
    expect(await reconcileAppUse(receipt, reader(receipt, 'unknown'))).toBe(false);
    expect(await reconcileAppUse(receipt, reader(receipt, 'failed', 'OTHER'))).toBe(false);
    expect(await hold('b')).toMatchObject({ stopped: 'person' });
    const late = reader(receipt);
    await checkPendingAppReceipts(late, 50);
    expect(late.log).toHaveBeenCalledWith(receipt);
    late.log.mockClear();
    await checkPendingAppReceipts(late, 50);
    expect(late.log).not.toHaveBeenCalledWith(receipt);
    expect(await reconcileAppUse(receipt, reader(receipt, 'success'))).toBe(false);
    expect(await prisma.appUseOutcome.findUnique({ where })).toEqual(original);
    expect(await prisma.appUseResolution.findUnique({ where })).toMatchObject({ action: 'release', evidence: 'receipt' });
    expect(await hold('b')).toMatchObject({ recorded: true });
  });

  it('stops using a receipt-only release on a later collision without reversing an accepted hold', async () => {
    const receipt = randomUUID();
    await hold('first', 15, 20);
    await hold('other', 15, 20);
    await observe('first', 'unknown', receipt);
    expect(await reconcileAppUse(receipt, reader(receipt))).toBe(true);
    expect(await appUseHasRoom(personId, 15, month)).toBe(true);
    const where = { eventId: event('first').eventId };
    const historical = await prisma.appUseResolution.findUniqueOrThrow({ where });
    expect(await hold('accepted', 5, 5)).toMatchObject({ recorded: true });
    await observe('other', 'unknown', receipt);
    expect(await appUseHasRoom(personId, 1, month)).toBe(false);
    expect(await hold('too-late', 1, 1)).toMatchObject({ stopped: 'person' });
    expect(await prisma.meterEvent.findUnique({ where: { eventId: event('accepted').eventId } })).toMatchObject({ costMicros: BigInt(5) });
    expect(await prisma.appUseResolution.findUnique({ where })).toEqual(historical);
    expect(await reconcileAppUse(receipt, reader(receipt))).toBe(false);
  });

  describe('a receipt that matched two calls (D12 Add 1 and Add 2)', () => {
    // The alert reads every collision still waiting, so rows another suite left in the shared test database would be told first
    beforeEach(async () => {
      await prisma.appUseCollision.deleteMany();
    });
    const collision = (call: string) => prisma.appUseCollision.findUnique({ where: { eventId: event(call).eventId } });
    const released = async (receipt: string) => {
      await hold('first', 15, 20);
      await hold('other', 15, 20);
      await observe('first', 'unknown', receipt);
      expect(await reconcileAppUse(receipt, reader(receipt))).toBe(true);
    };

    it('shows the person one dated line when a release that rested on the receipt alone goes back on hold, and nothing is taken for it', async () => {
      const receipt = randomUUID();
      await released(receipt);
      expect(await givenBackAgainActivity(personId, 10)).toEqual([]);
      const books = () => prisma.meterEvent.findMany({ where: { eventId: { startsWith: `app:${botId}:` } }, orderBy: { eventId: 'asc' }, select: { eventId: true, costMicros: true } });
      const beforeWindow = await books();
      await observe('other', 'unknown', receipt);
      // The window moves no money: no meter line is written or changed, none goes below zero, and the person's holds stay as they were
      expect(await books()).toEqual(beforeWindow);
      expect((await books()).every((one) => one.costMicros === null || one.costMicros >= BigInt(0))).toBe(true);
      const row = await collision('other');
      expect(row).toMatchObject({ provider: 'composio', otherEventIds: [event('first').eventId], heldAgainEventIds: [event('first').eventId], alertedAt: null });
      const lines = await givenBackAgainActivity(personId, 10);
      expect(lines).toHaveLength(1);
      expect(lines[0]).toMatchObject({
        id: collisionActivityIdOf(event('first').eventId), title: APP_RECEIPT_SHARED_TITLE, outcomeNote: APP_RECEIPT_SHARED_NOTE, category: 'apps',
        outcome: 'unconfirmed', spentMicros: null, actions: [], lines: [], at: row?.recordedAt.toISOString(),
      });
      expect(lines[0].title).toBe('Given back, now being checked again');
      // Plain words only: the technical reason is for the admin screen
      expect(JSON.stringify(lines[0])).not.toMatch(/receipt|provider|two calls/i);
      expect(lines[0].outcomeNote).toBe('Nothing more is taken from you while we check.');
      // It is in the person's own Activity, and nobody else's
      expect((await activityFor(personId)).map((item) => item.id)).toContain(collisionActivityIdOf(event('first').eventId));
      expect(await givenBackAgainActivity(randomUUID(), 10)).toEqual([]);
      expect(await activityFor(randomUUID())).toEqual([]);
      // The call that found it is checked again too, with nothing settled from the receipt
      expect(await reconcileAppUse(receipt, reader(receipt))).toBe(false);
    });

    it('logs each collision as its own error line with the provider, the day and the day’s count, and never the receipt', async () => {
      const errors = jest.spyOn(console, 'error').mockImplementation(() => undefined);
      try {
        const first = await pair('log-one', new Date().toISOString());
        const second = await pair('log-two', new Date().toISOString());
        const lines = errors.mock.calls.map((call) => String(call[0])).filter((line) => line.startsWith('[Apps] A provider receipt matched two calls.'));
        expect(lines).toHaveLength(2);
        const today = new Date().toISOString().slice(0, 10);
        expect(lines[0]).toMatch(new RegExp(`^\\[Apps\\] A provider receipt matched two calls\\. provider=composio day=${today} count=\\d+$`));
        const counts = lines.map((line) => Number(line.split('count=')[1]));
        expect(counts[1]).toBe(counts[0] + 1);
        expect(JSON.stringify(errors.mock.calls)).not.toContain(first);
        expect(JSON.stringify(errors.mock.calls)).not.toContain(second);
        // A repeated observation of the same call is not a second collision, so it is not logged again
        const before = errors.mock.calls.length;
        await observe('log-two-b', 'unknown', second);
        expect(errors.mock.calls.slice(before).filter((call) => String(call[0]).includes('matched two calls'))).toHaveLength(0);
      } finally {
        errors.mockRestore();
      }
    });

    it('says it once: a third call on a receipt that was already shared changes nothing for anyone, and a repeated observation adds nothing', async () => {
      const receipt = randomUUID();
      await released(receipt);
      await observe('other', 'unknown', receipt);
      await hold('third', 1, 1);
      await observe('third', 'unknown', receipt);
      await observe('other', 'unknown', receipt);
      expect(await collision('third')).toMatchObject({ heldAgainEventIds: [], otherEventIds: expect.any(Array) });
      expect((await collision('third'))?.otherEventIds).toHaveLength(2);
      expect(await prisma.appUseCollision.count({ where: { eventId: { startsWith: `app:${botId}:` } } })).toBe(2);
      expect(await givenBackAgainActivity(personId, 10)).toHaveLength(1);
    });

    it('counts and records a shared receipt even when nothing had been released, and shows the person no line for it', async () => {
      const receipt = randomUUID();
      await hold('first', 15, 20);
      await hold('other', 15, 20);
      await observe('first', 'unknown', receipt);
      await observe('other', 'unknown', receipt);
      expect(await collision('other')).toMatchObject({ heldAgainEventIds: [] });
      expect(await givenBackAgainActivity(personId, 10)).toEqual([]);
      expect((await receiptCollisionCount()).total).toBeGreaterThanOrEqual(1);
    });

    it('shows no line for a release that a matched reply proved on its own: it stays released', async () => {
      const receipt = randomUUID();
      await hold('first', 15, 20);
      await hold('other', 15, 20);
      await observe('first', 'failed', receipt);
      await observe('other', 'unknown', receipt);
      expect(await collision('other')).toMatchObject({ otherEventIds: [event('first').eventId], heldAgainEventIds: [] });
      expect(await givenBackAgainActivity(personId, 10)).toEqual([]);
    });

    // A pair of calls that share a receipt: the second one is the collision, recorded at the given time
    const pair = async (tag: string, at: string) => {
      const receipt = randomUUID();
      await hold(`${tag}-a`, 1, 1);
      await hold(`${tag}-b`, 1, 1);
      await observe(`${tag}-a`, 'unknown', receipt);
      await observe(`${tag}-b`, 'unknown', receipt);
      await prisma.appUseCollision.update({ where: { eventId: event(`${tag}-b`).eventId }, data: { recordedAt: new Date(at) } });
      return receipt;
    };
    const told = (tag: string) => prisma.appUseCollision.findUniqueOrThrow({ where: { eventId: event(`${tag}-b`).eventId } }).then((row) => row.alertedAt);
    const mine = (capture: jest.Mock, step: string) => capture.mock.calls.filter((call) => call[1]?.tags?.step === step);

    it('alerts admins once at the first collision of a day and sends the rest as one summary after the day is over, retried until Sentry confirms, never naming the receipt', async () => {
      const capture = Sentry.captureMessage as jest.Mock;
      const flush = Sentry.flush as jest.Mock;
      (Sentry.getClient as jest.Mock).mockReturnValue({});
      flush.mockResolvedValue(true);
      capture.mockClear();
      const receipts = [await pair('one', '2037-05-01T01:00:00Z'), await pair('two', '2037-05-01T02:00:00Z'), await pair('three', '2037-05-01T03:00:00Z')];
      const sweep = (at: string) => alertReceiptCollisions(new Date(at), 1000);
      // The first collision of the day is told; the others wait for the summary, and every one is still counted
      expect(await sweep('2037-05-01T12:00:00Z')).toBe(1);
      expect(await told('one')).toEqual(new Date('2037-05-01T12:00:00Z'));
      expect(await told('two')).toBeNull();
      expect(await told('three')).toBeNull();
      expect(mine(capture, 'receipt_collision')).toHaveLength(1);
      expect(mine(capture, 'receipt_collision')[0][1]).toMatchObject({ level: 'error', tags: { area: 'apps', provider: 'composio' }, extra: { day: '2037-05-01', eventId: event('one-b').eventId } });
      // Later the same day: still nothing more, the day is not over
      expect(await sweep('2037-05-01T23:59:00Z')).toBe(0);
      expect(capture).toHaveBeenCalledTimes(1);
      // Sentry does not confirm the summary: nothing is marked, and the next sweep tells it again
      flush.mockResolvedValue(false);
      expect(await sweep('2037-05-02T00:30:00Z')).toBe(0);
      expect(await told('two')).toBeNull();
      expect(await told('three')).toBeNull();
      flush.mockResolvedValue(true);
      expect(await sweep('2037-05-02T00:45:00Z')).toBe(1);
      const summary = mine(capture, 'receipt_collision_summary').at(-1)!;
      expect(summary[1]).toMatchObject({ level: 'warning', extra: { day: '2037-05-01', count: 2, heldAgain: 0 } });
      expect(await told('two')).toEqual(new Date('2037-05-02T00:45:00Z'));
      expect(await told('three')).toEqual(new Date('2037-05-02T00:45:00Z'));
      expect(await told('one')).toEqual(new Date('2037-05-01T12:00:00Z'));
      // Neither alert carries a receipt
      for (const receipt of receipts) expect(JSON.stringify(capture.mock.calls)).not.toContain(receipt);
      // Told: nothing more is said about that day
      capture.mockClear();
      expect(await sweep('2037-05-03T00:00:00Z')).toBe(0);
      expect(capture).not.toHaveBeenCalled();
      // The next day has its own first
      await pair('four', '2037-05-02T05:00:00Z');
      expect(await sweep('2037-05-02T06:00:00Z')).toBe(1);
      expect(mine(capture, 'receipt_collision')).toHaveLength(1);
    });

    it('keeps the first alert of a day unmarked when Sentry does not confirm it, and tells it again on the next sweep', async () => {
      const capture = Sentry.captureMessage as jest.Mock;
      const flush = Sentry.flush as jest.Mock;
      (Sentry.getClient as jest.Mock).mockReturnValue({});
      capture.mockClear();
      await pair('retry', '2037-07-01T01:00:00Z');
      flush.mockResolvedValue(false);
      expect(await alertReceiptCollisions(new Date('2037-07-01T05:00:00Z'), 1000)).toBe(0);
      expect(await told('retry')).toBeNull();
      expect(mine(capture, 'receipt_collision')).toHaveLength(1);
      flush.mockResolvedValue(true);
      expect(await alertReceiptCollisions(new Date('2037-07-01T06:00:00Z'), 1000)).toBe(1);
      expect(await told('retry')).toEqual(new Date('2037-07-01T06:00:00Z'));
      expect(mine(capture, 'receipt_collision')).toHaveLength(2);
      // Told now: it is not told a third time
      expect(await alertReceiptCollisions(new Date('2037-07-01T07:00:00Z'), 1000)).toBe(0);
      expect(mine(capture, 'receipt_collision')).toHaveLength(2);
    });

    it('tells the first collision of a day once when two sweeps run at the same time (the day is locked)', async () => {
      const capture = Sentry.captureMessage as jest.Mock;
      const flush = Sentry.flush as jest.Mock;
      (Sentry.getClient as jest.Mock).mockReturnValue({});
      capture.mockClear();
      await pair('race-a', '2037-08-01T01:00:00Z');
      await pair('race-b', '2037-08-01T02:00:00Z');
      // A slow confirmation keeps the first sweep's transaction open while the second one looks
      flush.mockImplementation(() => new Promise((done) => setTimeout(() => done(true), 400)));
      try {
        const results = await Promise.all([alertReceiptCollisions(new Date('2037-08-01T05:00:00Z'), 1000), alertReceiptCollisions(new Date('2037-08-01T05:00:00Z'), 1000)]);
        expect(results.reduce((sum, one) => sum + one, 0)).toBe(1);
        expect(mine(capture, 'receipt_collision')).toHaveLength(1);
        expect([await told('race-a'), await told('race-b')].filter((at) => at !== null)).toHaveLength(1);
      } finally {
        flush.mockResolvedValue(true);
      }
    });

    it('does not tell the first of a day again when a later sweep finds more of it, and a quiet day sends no summary', async () => {
      const capture = Sentry.captureMessage as jest.Mock;
      (Sentry.getClient as jest.Mock).mockReturnValue({});
      (Sentry.flush as jest.Mock).mockResolvedValue(true);
      capture.mockClear();
      await pair('solo', '2037-06-01T01:00:00Z');
      expect(await alertReceiptCollisions(new Date('2037-06-03T00:00:00Z'), 1000)).toBe(1);
      expect(mine(capture, 'receipt_collision_summary')).toHaveLength(0);
      await pair('late', '2037-06-01T02:00:00Z');
      await pair('next', '2037-06-02T01:00:00Z');
      // The summary of one day holds that day's collisions only; the next day has its own first
      expect(await alertReceiptCollisions(new Date('2037-06-03T00:00:00Z'), 1000)).toBe(2);
      expect(mine(capture, 'receipt_collision')).toHaveLength(2);
      expect(mine(capture, 'receipt_collision_summary')).toHaveLength(1);
      expect(mine(capture, 'receipt_collision_summary')[0][1]).toMatchObject({ extra: { day: '2037-06-01', count: 1 } });
      expect(await told('next')).toEqual(new Date('2037-06-03T00:00:00Z'));
    });

    it('is told by the sweep that already runs, with no provider to ask, and saving the same observation twice keeps one row', async () => {
      const capture = Sentry.captureMessage as jest.Mock;
      (Sentry.getClient as jest.Mock).mockReturnValue({});
      (Sentry.flush as jest.Mock).mockResolvedValue(true);
      const receipt = randomUUID();
      await hold('first', 15, 20);
      await hold('other', 15, 20);
      await observe('first', 'unknown', receipt);
      await observe('other', 'unknown', receipt);
      await prisma.$transaction((tx) => recordReceiptCollision(tx, { eventId: event('other').eventId, provider: 'composio' }, [event('first').eventId]));
      expect(await prisma.appUseCollision.count({ where: { eventId: event('other').eventId } })).toBe(1);
      expect((await collision('other'))?.alertedAt).toBeNull();
      capture.mockClear();
      await sweepInstant({ funds: {} as InstantFunds, adapter: null, now: new Date('2038-01-02T00:00:00Z') });
      expect((await collision('other'))?.alertedAt).toEqual(new Date('2038-01-02T00:00:00Z'));
      expect(capture.mock.calls.filter((call) => JSON.stringify(call).includes(event('other').eventId))).toHaveLength(1);
    });

    it('is in the answer the admin screen reads, for super admins', async () => {
      const receipt = randomUUID();
      await hold('first', 15, 20);
      await hold('other', 15, 20);
      await observe('first', 'unknown', receipt);
      const answer = async () => (await (await instantAnswer(new NextRequest('http://localhost/api/admin/instant'))).json()) as { receiptCollisions: { days: number; recent: number; total: number } | null };
      const before = (await answer()).receiptCollisions;
      expect(before).toMatchObject({ days: 30 });
      await observe('other', 'unknown', receipt);
      const after = (await answer()).receiptCollisions;
      expect(after).toMatchObject({ days: 30, recent: (before?.recent ?? 0) + 1, total: (before?.total ?? 0) + 1 });
    });

    it('counts the last days apart from all of them', async () => {
      const receipt = randomUUID();
      await hold('first', 15, 20);
      await hold('other', 15, 20);
      await observe('first', 'unknown', receipt);
      await observe('other', 'unknown', receipt);
      const now = new Date();
      const before = await receiptCollisionCount(now);
      await prisma.appUseCollision.update({ where: { eventId: event('other').eventId }, data: { recordedAt: new Date(now.getTime() - 31 * 24 * 60 * 60 * 1000) } });
      const after = await receiptCollisionCount(now);
      expect(after).toMatchObject({ days: 30, recent: before.recent - 1, total: before.total });
    });
  });

  it('retains a release proved independently by a matched reply when a receipt is later reused', async () => {
    const receipt = randomUUID();
    await hold('first', 15, 20);
    await hold('other', 15, 20);
    await observe('first', 'failed', receipt);
    await observe('other', 'unknown', receipt);
    expect(await appUseHasRoom(personId, 15, month)).toBe(true);
    expect(await appUseHasRoom(personId, 16, month)).toBe(false);
  });

  it('does not choose among two identical receipts even if the account, tool and time all agree', async () => {
    const receipt = randomUUID();
    await hold('a', 15);
    await hold('b', 15);
    await observe('a', 'unknown', receipt);
    await observe('b', 'failed', receipt);
    const ambiguous = reader(receipt);
    await checkPendingAppReceipts(ambiguous, 50);
    expect(ambiguous.log).not.toHaveBeenCalledWith(receipt);
    expect(await reconcileAppUse(receipt, reader(receipt))).toBe(false);
    expect(await prisma.appUseOutcome.count({ where: { providerCallId: receipt, outcome: 'unknown' } })).toBe(2);
    expect(await prisma.appUseResolution.count({ where: { eventId: { in: [event('a').eventId, event('b').eventId] } } })).toBe(0);
  });

  it('keeps the hold when the provider log names another person than the one who held the use', async () => {
    const receipt = randomUUID();
    await hold('a');
    await observe('a', 'unknown', receipt);
    const other = { log: jest.fn(async () => ({ log: { id: receipt, status: 'failed' as const, userId: randomUUID(), tool: 'TEST_READ', atMs: month.getTime(), chargeMicros: null, credentialSource: null }, response: null })) };
    expect(await reconcileAppUse(receipt, other)).toBe(false);
    expect(other.log).toHaveBeenCalledWith(receipt);
    expect(await prisma.appUseResolution.findUnique({ where: { eventId: event('a').eventId } })).toBeNull();
    expect(await hold('b')).toMatchObject({ stopped: 'person' });
    // The person it names is the person who held it: the same log now releases
    expect(await reconcileAppUse(receipt, reader(receipt))).toBe(true);
  });

  it('never lets a repeated reply complete a pending outcome: only an authenticated report does', async () => {
    const receipt = randomUUID();
    await hold('a');
    expect(await observe('a', 'unknown', receipt)).toBe('unknown');
    const where = { eventId: event('a').eventId };
    // The same call answers again with a final word (a repeated quick-connect reply): it is not an independent receipt
    expect(await observe('a', 'failed', receipt)).toBeNull();
    expect(await observe('a', 'ok', receipt)).toBeNull();
    expect(await prisma.appUseOutcome.findUniqueOrThrow({ where })).toMatchObject({ outcome: 'unknown' });
    expect(await prisma.appUseResolution.findUnique({ where })).toBeNull();
    expect(await hold('b')).toMatchObject({ stopped: 'person' });
  });

  it('lets a later own report complete the pending unknown of the same call, and nothing after that change it (game #2335 relies on this)', async () => {
    const call = { botId, serverId: randomUUID(), callId: 'inflight', connectionId: null, credentialOwnerId: personId, payerPersonId: personId, payerUniverseId: null };
    const where = { eventId: event('inflight').eventId };
    expect(await reserveOwnAppUse(call)).toBe(true);
    // A scan of the game reports `unknown` while the App call is still running, then the call's own result follows
    expect(await finishOwnAppUse({ ...call, outcome: 'unknown' })).toBe(true);
    expect(await prisma.appUseResolution.findUnique({ where })).toBeNull();
    expect(await finishOwnAppUse({ ...call, outcome: 'failed' })).toBe(true);
    expect(await prisma.appUseResolution.findUniqueOrThrow({ where })).toMatchObject({ action: 'release', evidence: 'report' });
    // A late `unknown` or a second final word cannot take the result back or turn it round
    expect(await finishOwnAppUse({ ...call, outcome: 'unknown' })).toBe(true);
    expect(await finishOwnAppUse({ ...call, outcome: 'ok' })).toBe(false);
    expect(await prisma.appUseResolution.findUniqueOrThrow({ where })).toMatchObject({ action: 'release', evidence: 'report' });
  });

  it('retries only the idempotent reply write after a transient transaction failure', async () => {
    const id = randomUUID();
    await hold('retry-write');
    const write = jest.spyOn(prisma, '$transaction').mockRejectedValueOnce(new Error('lost connection'));
    try {
      expect(await observe('retry-write', 'failed', id)).toBe('failed');
      // Two attempts to store the receipt, then a separate transaction to check and settle.
      expect(write).toHaveBeenCalledTimes(3);
    } finally {
      write.mockRestore();
    }
    const where = { eventId: event('retry-write').eventId };
    expect(await prisma.appUseOutcome.findUnique({ where })).toMatchObject({ providerCallId: id, outcome: 'failed' });
    expect(await prisma.appUseResolution.findUnique({ where })).toMatchObject({ action: 'release' });
  });

  it('rechecks a receipt that became ambiguous between saving the answer and releasing the hold', async () => {
    const id = randomUUID();
    await hold('left', 15);
    await hold('right', 15);
    const transact = prisma.$transaction.bind(prisma);
    const write = jest.spyOn(prisma, '$transaction').mockImplementationOnce(async (fn) => {
      const saved = await transact(fn);
      await observe('right', 'failed', id);
      return saved;
    });
    try {
      expect(await observe('left', 'failed', id)).toBe('unknown');
    } finally {
      write.mockRestore();
    }
    expect(await prisma.appUseResolution.count({ where: { eventId: { startsWith: `app:${botId}:` } } })).toBe(0);
  });

  it('returns a saved successful result when only the disposition fails and repairs it without another action', async () => {
    const input = event('durable');
    const where = { eventId: input.eventId };
    await recordAppUseWithinCap({ ...input, detail: { ...input.detail, fees: {} } }, month);
    const transact = prisma.$transaction.bind(prisma);
    const write = jest.spyOn(prisma, '$transaction').mockImplementationOnce((fn) => transact(fn)).mockRejectedValueOnce(new Error('temporarily offline'));
    try {
      expect(await observe('durable', 'ok', randomUUID())).toBe('ok');
    } finally {
      write.mockRestore();
    }
    expect(await prisma.appUseResolution.findUnique({ where })).toBeNull();
    expect(await prisma.appUseOutcome.findUnique({ where })).toMatchObject({ outcome: 'ok' });
    await repairAppResolutions(50);
    expect(await prisma.appUseResolution.findUnique({ where })).toMatchObject({ action: 'settle' });
  });

  it('repairs a stored reply after an interruption without asking the App or choosing a duplicate receipt', async () => {
    const duplicate = randomUUID();
    for (const [call, receipt] of [['confirmed', randomUUID()], ['a', duplicate], ['b', duplicate]]) {
      const input = event(call, 5, 10);
      await recordAppUseWithinCap({ ...input, detail: { ...input.detail, fees: {} } }, month);
      await prisma.appUseOutcome.create({ data: { eventId: input.eventId, appKey: 'test', provider: 'composio', outcome: 'failed', providerCallId: receipt } });
    }
    await Promise.all([repairAppResolutions(50), repairAppResolutions(50)]);
    const rows = await prisma.appUseResolution.findMany({ where: { eventId: { startsWith: `app:${botId}:` } } });
    expect(rows).toEqual([expect.objectContaining({ eventId: event('confirmed').eventId, action: 'release', evidence: 'reply' })]);
  });

  it('leaves a legacy failure counted without explicit evidence for a release', async () => {
    await hold('old');
    await prisma.appUseOutcome.create({ data: { eventId: event('old').eventId, appKey: 'test', provider: 'composio', outcome: 'failed' } });
    await repairAppResolutions(50);
    expect(await hold('new')).toMatchObject({ stopped: 'person' });
  });

  it('withdraws only the permission request whose reply was lost, in either delivery order', async () => {
    const request = { botId, serverId: randomUUID(), callId: 'lost', attemptId: randomUUID(), connectionId: randomUUID(), credentialOwnerId: personId, payerPersonId: personId, payerUniverseId: null };
    const earlier = { ...request, attemptId: randomUUID(), callId: 'early' };
    const withdraw = (input: typeof request) => finishOwnAppUse({ ...input, outcome: 'failed' });
    try {
      expect(await reserveOwnAppUse(request)).toBe(true);
      expect(await withdraw({ ...request, attemptId: randomUUID() })).toBe(false);
      expect(await finishOwnAppUse({ ...request, outcome: 'ok' })).toBe(false);
      const where = { eventId: event(request.callId).eventId };
      expect(await prisma.appUseResolution.count({ where })).toBe(0);
      expect(await withdraw(request)).toBe(true);
      expect(await withdraw(request)).toBe(true);
      expect(await prisma.appUseResolution.findUnique({ where })).toMatchObject({ action: 'release' });
      expect(await finishOwnAppUse({ ...earlier, attemptId: earlier.attemptId.toUpperCase(), outcome: 'failed' })).toBe(true);
      expect(await withdraw(earlier)).toBe(true);
      expect(await reserveOwnAppUse(earlier)).toBe(false);
      expect(await prisma.meterEvent.count({ where: { eventId: event(earlier.callId).eventId } })).toBe(0);
      expect(await reserveOwnAppUse({ ...earlier, attemptId: randomUUID() })).toBe(true);
    } finally {
      await prisma.appUseWithdrawal.deleteMany({ where: { attemptId: earlier.attemptId } });
    }
  });

  it('matches UUID case across reservations, withdrawals and older snapshots without changing the originals', async () => {
    const attemptId = randomUUID().replace(/^./, 'a');
    const upper = attemptId.toUpperCase();
    const request = { botId, serverId: randomUUID(), callId: 'case', connectionId: randomUUID(), credentialOwnerId: personId, payerPersonId: personId, payerUniverseId: null };
    expect(await reserveOwnAppUse({ ...request, attemptId: upper })).toBe(true);
    const where = { eventId: event(request.callId).eventId };
    expect(await prisma.meterEvent.findUnique({ where })).toMatchObject({ detail: { attemptId } });
    expect(await finishOwnAppUse({ ...request, attemptId, outcome: 'failed' })).toBe(true);
    expect(await finishOwnAppUse({ ...request, attemptId: upper, outcome: 'failed' })).toBe(true);
    expect(await prisma.appUseResolution.findUnique({ where })).toMatchObject({ action: 'release' });

    const older = { ...request, callId: 'older', attemptId: randomUUID().replace(/^./, 'b') };
    const original = { kind: 'mcp', provider: 'own', serverId: older.serverId, attemptId: older.attemptId.toUpperCase() };
    const previous = { eventId: event(older.callId).eventId };
    expect(await recordMeterEvent({ ...event(older.callId, 0), route: 'own-app', detail: original })).toMatchObject({ recorded: true });
    expect(await finishOwnAppUse({ ...older, outcome: 'failed' })).toBe(true);
    expect(await prisma.appUseResolution.findUnique({ where: previous })).toMatchObject({ action: 'release' });
    expect(await prisma.meterEvent.findUnique({ where: previous })).toMatchObject({ detail: original });
  });

  it('keeps one grant across permission races and out-of-order delivery of the unknown dispatch receipt', async () => {
    const call = { botId, serverId: randomUUID(), callId: 'race', connectionId: null, credentialOwnerId: personId, payerPersonId: personId, payerUniverseId: null };
    const ask = () => reserveOwnAppUse({ ...call, attemptId: randomUUID() });
    expect((await Promise.all([ask(), ask()])).sort()).toEqual([false, true]);
    const where = { eventId: event('race').eventId };
    const pending = () => finishOwnAppUse({ ...call, outcome: 'unknown' });
    expect(await pending()).toBe(true);
    expect(await ask()).toBe(false);
    expect(await prisma.appUseResolution.count({ where })).toBe(0);
    expect(await finishOwnAppUse({ ...call, outcome: 'ok' })).toBe(true);
    const decision = await prisma.appUseResolution.findUniqueOrThrow({ where });
    expect(decision.action).toBe('settle');
    expect(await pending()).toBe(true);
    expect(await ask()).toBe(false);
    expect(await prisma.appUseResolution.findUnique({ where })).toEqual(decision);
    expect(await prisma.meterEvent.count({ where })).toBe(1);
  });

  it('keeps the credential, lender, connector and unknown external cost separate and binds the report to this server', async () => {
    const request = { botId, serverId: randomUUID(), callId: 'own', connectionId: randomUUID(), credentialOwnerId: randomUUID(), payerPersonId: personId, payerUniverseId: null, tool: 'TEST_READ' };
    expect(await reserveOwnAppUse(request)).toBe(true);
    expect(await reserveOwnAppUse(request)).toBe(false);
    const where = { eventId: event('own').eventId };
    const line = await prisma.meterEvent.findUniqueOrThrow({ where });
    expect(line).toMatchObject({
      route: 'own-app', costMicros: BigInt(0), payerPersonId: personId,
      detail: { credential: { personId: request.credentialOwnerId }, fees: {
        connector: { micros: 0 }, provider: { micros: null }, app: { micros: null, payer: { personId } }, model: { micros: null, basis: 'unknown' },
      } },
    });
    expect(await finishOwnAppUse({ ...request, serverId: randomUUID(), outcome: 'failed' })).toBe(false);
    expect(await finishOwnAppUse({ ...request, outcome: 'unknown' })).toBe(true);
    expect(await finishOwnAppUse({ ...request, outcome: 'ok' })).toBe(true);
    expect(await finishOwnAppUse({ ...request, outcome: 'ok' })).toBe(true);
    expect(await finishOwnAppUse({ ...request, outcome: 'failed' })).toBe(false);
    expect(await prisma.appUseResolution.findUnique({ where })).toMatchObject({ action: 'settle', evidence: 'report' });
  });
});
