/**
 * Rules said in chat, and one receipt per task, against a real database (paying spec 3, part O4; acceptance tests 7 and 12, rules part).
 * What only the database can show: a rule is made once, held where room is taken, counted from the books and from held room, and a
 * receipt reads only what was recorded. Runs only with ROLES_DB_TEST=yes and a DATABASE_URL to a migrated THROWAWAY database:
 *
 *   ROLES_DB_TEST=yes DATABASE_URL=postgres://... npx jest __tests__/api/spend-rules-db.test.ts --runInBand
 */
import { createHash, randomUUID } from 'node:crypto';
import { Prisma } from '@prisma/client';
import { NextRequest } from 'next/server';

jest.mock('@/lib/service-tokens', () => ({ requireServiceToken: jest.fn() }));
jest.mock('@/lib/auth-session', () => ({ getSessionUser: jest.fn(async () => null) }));
jest.mock('@sentry/nextjs', () => ({ captureMessage: jest.fn(), captureException: jest.fn(), addBreadcrumb: jest.fn() }));

import { prisma } from '@/lib/db';
import * as meter from '@/lib/meter';
import { createBrick } from '@/lib/brick-create';
import { getSessionUser } from '@/lib/auth-session';
import { saveMeterSettings } from '@/lib/meter';
import { releaseRoom, renewRoom, reserveRoom, settleRoom } from '@/lib/meter-allowance';
import { memberUsage } from '@/lib/meter-usage';
import { changeRule, checkSpend, chatRuleKey, endRule, listRules, ownerSpendAllowed, proposeRule } from '@/lib/spend-rules';
import { activityFor, closeReceipt, openReceipt } from '@/lib/task-receipts';
import { OUTCOME_WORDS, STOPPED_AT_RULE } from '@/lib/task-receipt-words';
import { POST as postRule, GET as getRules } from '@/app/api/bots/[id]/spend-rules/route';
import { POST as postReceipt } from '@/app/api/bots/[id]/task-receipts/route';
import { GET as getPaidBy } from '@/app/api/bots/[id]/paid-by/route';
import { POST as postJob } from '@/app/api/bots/[id]/computer-jobs/route';
import { FakeComputerProvider, setComputerProviderForTests } from '@/lib/computer-provider';
import { finishJob, giveComputer, renewJob, startJob, stopJobForRefusal, sweepComputers } from '@/lib/computer';
import { recordFaults } from '@/lib/computer-faults';
import { reportsToTell } from '@/lib/computer-report';
import { HAND_OVER_ALIVE_MS, HAND_OVER_LATEST_MS } from '@/lib/computer-file-cards';
import { mintJobToken } from '@/lib/computer-token';
import { authorizeModelCall, settleModelCall } from '@/lib/computer-calls';
import { createInstantFunds } from '@/lib/funding/instant-funds';
import { seedGiveBackLimits, clearGiveBackLimits } from '../helpers/give-back-limits';
import { PATCH as patchRule, DELETE as deleteRule } from '@/app/api/me/spend-rules/[ruleId]/route';

// The books' own writer, wrapped so a test can make its writes fail (the reporting outage) and every other one run as it always does
const actualRecord = jest.requireActual('@/lib/meter').recordMeterEvent as typeof meter.recordMeterEvent;
jest.mock('@/lib/meter', () => {
  const actual = jest.requireActual('@/lib/meter');
  return { ...actual, recordMeterEvent: jest.fn(actual.recordMeterEvent) };
});

// Delegates to the real room-taking; one test makes it hold up a moment to let another try claim the job (see "a try refused by a rule")
jest.mock('@/lib/meter-allowance', () => {
  const actual = jest.requireActual('@/lib/meter-allowance');
  return { ...actual, reserveRoom: jest.fn(actual.reserveRoom), settleRoom: jest.fn(actual.settleRoom) };
});

const run = process.env.ROLES_DB_TEST === 'yes' ? describe : describe.skip;

const tag = randomUUID().slice(0, 8);
const NOW = new Date('2026-11-15T12:00:00Z');
const LAST_MONTH = new Date('2026-10-20T12:00:00Z');
const people: Array<{ id: string; uuid: string }> = [];
const universes: string[] = [];
let made = 0;

async function person(name: string): Promise<{ id: string; uuid: string; brickId: string }> {
  const unique = `${name}-${tag}-${++made}`;
  const user = await prisma.user.create({ data: { uuid: unique, email: `${unique}@example.test`, name } });
  people.push({ id: user.id, uuid: user.uuid });
  const brick = await createBrick({ ownerId: user.id, name: `${name}'s Brick` });
  return { id: user.id, uuid: user.uuid, brickId: brick.id };
}

/** A room bot in a universe the given person owns. */
async function roomBot(ownerId: string): Promise<string> {
  const universe = await prisma.universe.create({ data: { slug: `rules-${tag}-${++made}`, name: 'BAWES Universe', ownerId } });
  universes.push(universe.id);
  const world = await prisma.world.create({ data: { universeId: universe.id, slug: 'hq', name: 'HQ' } });
  const room = await prisma.room.create({ data: { worldId: world.id, slug: 'lobby', name: 'Lobby' } });
  return (await prisma.bot.create({ data: { roomId: room.id, name: 'Nora', createdById: ownerId, behaviorConfig: {} } })).id;
}

let eventNo = 0;
/** A paid step in the books: a computer's time (the meter's books), or an Instant run (the funding books: a settled hold that took the credit). */
async function spend(personId: string, botId: string, micros: number, over: { jobId?: string | null; at?: Date; instant?: boolean } = {}) {
  if (over.instant) {
    await prisma.creditHold.create({
      data: {
        holdKey: `rules-${tag}-${++eventNo}`,
        personId,
        botId,
        category: 'instant_apps',
        chargeClass: 'instant',
        jobKey: over.jobId ?? null,
        state: 'settled',
        amountMicros: BigInt(micros),
        customerMicros: BigInt(micros),
        expiresAt: new Date((over.at ?? NOW).getTime() + 600_000),
        createdAt: over.at ?? NOW,
        closedAt: over.at ?? NOW,
      },
    });
  }
  // The meter's own record of the step (what a receipt is made from): an Instant use, or a computer's time
  await prisma.meterEvent.create({
    data: {
      eventId: `rules-${tag}-${++eventNo}`,
      kind: over.instant ? 'app_use' : 'computer_time',
      pool: over.instant ? 'chat' : 'computer',
      occurredAt: over.at ?? NOW,
      personKey: `person:${personId}`,
      personId,
      botId,
      brick: true,
      payerKind: 'universe',
      route: over.instant ? 'instant' : 'computer',
      jobId: over.jobId ?? null,
      quantity: over.instant ? 1 : 60,
      unit: over.instant ? 'use' : 'second',
      costMicros: BigInt(micros),
      basis: 'measured',
    },
  });
}

const json = (url: string, method: string, body?: unknown) => new NextRequest(`http://localhost${url}`, { method, ...(body === undefined ? {} : { body: JSON.stringify(body), headers: { 'content-type': 'application/json' } }) });
const ctx = (id: string) => ({ params: Promise.resolve({ id }) });

const wipe = async () => {
  const ids = people.map((one) => one.id);
  await prisma.spendRule.deleteMany({ where: { ownerPersonId: { in: ids } } });
  await prisma.taskReceipt.deleteMany({ where: { personId: { in: ids } } });
  await prisma.computerJob.deleteMany({ where: { personId: { in: ids } } });
  await prisma.meterEvent.deleteMany({ where: { personKey: { in: ids.map((id) => `person:${id}`) } } });
  await prisma.meterReservation.deleteMany({ where: { personKey: { in: ids.map((id) => `person:${id}`) } } });
  await prisma.creditAllocation.deleteMany({ where: { lot: { personId: { in: ids } } } });
  await prisma.creditHold.deleteMany({ where: { personId: { in: ids } } });
  await prisma.creditLot.deleteMany({ where: { personId: { in: ids } } });
  await prisma.fundingAccount.deleteMany({ where: { kind: 'person', ownerKey: { in: ids } } });
};

run('rules said in chat and task receipts, in a real database', () => {
  beforeEach(async () => {
    await wipe();
    await saveMeterSettings({ memberAllowanceMicros: 100_000_000, poolCeilingMicros: 1_000_000_000, reserveMicros: 0, storageMicrosPerGbMonth: 0, atOnceMember: 100, atOnceAll: 100, renewMinutes: 10 }, 'admin');
    // A failed job the runner calls ours is decided by the give-back Limits (as production has them), never left to a missing setting
    await seedGiveBackLimits();
  });
  afterAll(async () => {
    await wipe();
    await clearGiveBackLimits();
    await prisma.universe.deleteMany({ where: { id: { in: universes } } });
    await prisma.user.deleteMany({ where: { id: { in: people.map((one) => one.id) } } });
    await prisma.appSetting.deleteMany({ where: { key: 'meter' } });
    await prisma.$disconnect();
  });

  describe('saying a rule', () => {
    it('is saved once per message: the same message again finds the rule, and nothing of what was said is kept', async () => {
      const sara = await person('sara');
      const first = await proposeRule({ botId: sara.brickId, speakerId: sara.id, sayingKey: 'm1', scope: 'bot', period: 'month', capMicros: 1_000_000 });
      const again = await proposeRule({ botId: sara.brickId, speakerId: sara.id, sayingKey: 'm1', scope: 'bot', period: 'month', capMicros: 1_000_000 });
      expect(first).toMatchObject({ ok: true, created: true, rule: { words: "No more than $1.00 a month from your credit for sara's Brick" } });
      expect(again).toMatchObject({ ok: true, created: false });
      expect(await prisma.spendRule.count({ where: { ownerPersonId: sara.id } })).toBe(1);
      // Only meanings are columns: there is no place for the words a person wrote
      const columns = Object.keys((await prisma.spendRule.findFirst({ where: { ownerPersonId: sara.id } })) ?? {});
      for (const forbidden of ['text', 'message', 'said']) expect(columns).not.toContain(forbidden);
    });

    it('the same message id said by two people is two rules: a replay never finds or shows another person\'s rule', async () => {
      const sara = await person('sara');
      const omar = await person('omar');
      const a = await proposeRule({ botId: sara.brickId, speakerId: sara.id, sayingKey: 'shared-id', scope: 'person', period: 'month', capMicros: 1_000_000 });
      // Omar says a different rule under the same message id, on Sara's Brick (a person-wide rule is about his own credit)
      const b = await proposeRule({ botId: sara.brickId, speakerId: omar.id, sayingKey: 'shared-id', scope: 'person', period: 'day', capMicros: 2_000_000 });
      expect(a).toMatchObject({ ok: true, created: true });
      expect(b).toMatchObject({ ok: true, created: true, rule: { words: expect.stringContaining('$2.00 a day') } });
      expect(await prisma.spendRule.count({ where: { ownerPersonId: sara.id } })).toBe(1);
      expect(await prisma.spendRule.count({ where: { ownerPersonId: omar.id } })).toBe(1);
      // The same person and message id with a different cap is not that message again: nothing is saved and no rule is shown
      const clash = await proposeRule({ botId: sara.brickId, speakerId: omar.id, sayingKey: 'shared-id', scope: 'person', period: 'day', capMicros: 9_000_000 });
      expect(clash).toEqual({ ok: false, reason: 'key_reused' });
      expect(await prisma.spendRule.count({ where: { ownerPersonId: omar.id } })).toBe(1);
      // Each person's own replay still finds their own rule
      expect(await proposeRule({ botId: sara.brickId, speakerId: omar.id, sayingKey: 'shared-id', scope: 'person', period: 'day', capMicros: 2_000_000 })).toMatchObject({ ok: true, created: false, rule: { words: expect.stringContaining('$2.00 a day') } });
    });

    it('a message id is a replay only of what that message said, even after the rule was corrected', async () => {
      const sara = await person('sara');
      const made = await proposeRule({ botId: sara.brickId, speakerId: sara.id, sayingKey: 'edited-id', scope: 'person', period: 'month', capMicros: 1_000_000 });
      if (!made.ok) throw new Error('not made');
      expect((await changeRule(made.rule.id, sara.id, { capMicros: 3_000_000 })).ok).toBe(true);
      // Another proposal under the same id is not that message: nothing is saved and nothing shown
      expect(await proposeRule({ botId: sara.brickId, speakerId: sara.id, sayingKey: 'edited-id', scope: 'person', period: 'month', capMicros: 50_000_000 })).toEqual({ ok: false, reason: 'key_reused' });
      // The same message again still finds its rule, as it stands now
      expect(await proposeRule({ botId: sara.brickId, speakerId: sara.id, sayingKey: 'edited-id', scope: 'person', period: 'month', capMicros: 1_000_000 })).toMatchObject({ ok: true, created: false });
    });

    it('asks one short question when it is not clear, saves nothing, and saves when it is answered', async () => {
      const sara = await person('sara');
      const asked = await proposeRule({ botId: sara.brickId, speakerId: sara.id, sayingKey: 'm2', scope: 'bot', capMicros: 1_000_000 });
      expect(asked).toMatchObject({ ok: false, reason: 'needs_answer', ask: { about: 'period' } });
      // The question about where it applies names the Brick
      expect(await proposeRule({ botId: sara.brickId, speakerId: sara.id, capMicros: 500_000, period: 'month' })).toMatchObject({
        ok: false,
        reason: 'needs_answer',
        ask: { about: 'scope', question: "Is that just for sara's Brick, or for all your Bricks?" },
      });
      expect(await prisma.spendRule.count({ where: { ownerPersonId: sara.id } })).toBe(0);
      const answered = await proposeRule({ botId: sara.brickId, speakerId: sara.id, sayingKey: 'm2', scope: 'bot', capMicros: 1_000_000, period: 'task' });
      expect(answered).toMatchObject({ ok: true, created: true, rule: { period: 'task' } });
    });

    it('is only for the person who pays: a Brick’s owner, a room bot’s universe owner, and everyone’s own "everything I pay for"', async () => {
      const sara = await person('sara');
      const omar = await person('omar');
      const bot = await roomBot(sara.id);
      expect(await proposeRule({ botId: sara.brickId, speakerId: omar.id, scope: 'bot', period: 'day', capMicros: 1 })).toEqual({ ok: false, reason: 'not_allowed' });
      expect(await proposeRule({ botId: bot, speakerId: omar.id, scope: 'bot', period: 'day', capMicros: 1 })).toEqual({ ok: false, reason: 'not_allowed' });
      expect(await proposeRule({ botId: bot, speakerId: sara.id, scope: 'bot', period: 'day', capMicros: 1 })).toMatchObject({ ok: true });
      // Omar talking to Sara's Brick can still say it about his own credit
      expect(await proposeRule({ botId: sara.brickId, speakerId: omar.id, scope: 'person', onlyOwnAccounts: true })).toMatchObject({ ok: true, rule: { scope: 'person' } });
      expect((await prisma.spendRule.findFirst({ where: { ownerPersonId: omar.id } }))?.ownerPersonId).toBe(omar.id);
      expect(await proposeRule({ botId: randomUUID(), speakerId: omar.id, scope: 'person', onlyOwnAccounts: true })).toEqual({ ok: false, reason: 'not_allowed' });
    });

    it('can be seen, corrected and ended only by the person it protects', async () => {
      const sara = await person('sara');
      const omar = await person('omar');
      const made = await proposeRule({ botId: sara.brickId, speakerId: sara.id, scope: 'bot', period: 'month', capMicros: 1_000_000 });
      if (!made.ok) throw new Error('not made');
      expect((await listRules(sara.id)).map((rule) => rule.id)).toEqual([made.rule.id]);
      expect(await listRules(omar.id)).toEqual([]);
      expect(await changeRule(made.rule.id, omar.id, { capMicros: 99 })).toEqual({ ok: false, reason: 'not_found' });
      expect(await endRule(made.rule.id, omar.id)).toEqual({ ok: false, reason: 'not_found' });
      const changed = await changeRule(made.rule.id, sara.id, { capMicros: 2_500_000, period: 'day' });
      expect(changed).toMatchObject({ ok: true, rule: { capMicros: 2_500_000, period: 'day', version: 2 } });
      expect(await changeRule(made.rule.id, sara.id, { capMicros: null })).toMatchObject({ ok: false, reason: 'invalid' });
      expect(await endRule(made.rule.id, sara.id)).toEqual({ ok: true });
      expect(await endRule(made.rule.id, sara.id)).toEqual({ ok: true });
      expect(await listRules(sara.id)).toEqual([]);
      // It stays in the books as ended
      expect((await prisma.spendRule.findUnique({ where: { id: made.rule.id } }))?.state).toBe('ended');
    });
  });

  describe('holding a step to the rules', () => {
    it('counts this month’s credit spend and room still held, not last month’s, not settled room, not someone else’s, not another Brick’s', async () => {
      const sara = await person('sara');
      const omar = await person('omar');
      const second = await createBrickFor(sara.id);
      await proposeRule({ botId: sara.brickId, speakerId: sara.id, scope: 'bot', period: 'month', capMicros: 1_000_000 });
      const ask = (micros: number) => checkSpend({ payerPersonId: sara.id, botId: sara.brickId, taskKey: null, chargeClass: 'computer', amountMicros: micros }, NOW);
      expect(await ask(1_000_000)).toEqual({ ok: true });
      await spend(sara.id, sara.brickId, 400_000);
      await spend(sara.id, sara.brickId, 9_000_000, { at: LAST_MONTH });
      await spend(omar.id, sara.brickId, 9_000_000);
      await spend(sara.id, second, 9_000_000);
      expect(await ask(600_000)).toEqual({ ok: true });
      expect(await ask(600_001)).toMatchObject({ ok: false, why: 'cap', leftMicros: 600_000 });
      // Room held for a running job counts as taken; room that was settled is in the books already and is not counted twice
      await prisma.meterReservation.create({ data: { reservationKey: `held-${tag}`, personKey: `person:${sara.id}`, personId: sara.id, botId: sara.brickId, amountMicros: BigInt(500_000), state: 'held', expiresAt: new Date(NOW.getTime() + 600_000), createdAt: NOW } });
      expect(await ask(100_001)).toMatchObject({ ok: false, leftMicros: 100_000 });
      await prisma.meterReservation.updateMany({ where: { reservationKey: `held-${tag}` }, data: { state: 'settled' } });
      expect(await ask(600_000)).toEqual({ ok: true });
      // The rule reaches only Sara's own paid steps for that Brick
      expect(await checkSpend({ payerPersonId: sara.id, botId: second, taskKey: null, chargeClass: 'computer', amountMicros: 1 }, NOW)).toEqual({ ok: true });
      expect(await checkSpend({ payerPersonId: omar.id, botId: sara.brickId, taskKey: null, chargeClass: 'computer', amountMicros: 99_000_000 }, NOW)).toEqual({ ok: true });
    });

    it('reads no totals for a rule that is not about the step: another Brick’s', async () => {
      const sara = await person('sara');
      const second = await createBrickFor(sara.id);
      await proposeRule({ botId: sara.brickId, speakerId: sara.id, scope: 'bot', period: 'month', capMicros: 1_000 });
      await spend(sara.id, sara.brickId, 5_000);
      const reads = jest.spyOn(prisma.meterEvent, 'aggregate');
      try {
        // Another Brick is not held to it, and nothing the rule counts is read for it
        expect(await checkSpend({ payerPersonId: sara.id, botId: second, taskKey: null, chargeClass: 'computer', amountMicros: 1 }, NOW)).toEqual({ ok: true });
        expect(reads).not.toHaveBeenCalled();
        // The rule's own step does read, and is held
        expect(await checkSpend({ payerPersonId: sara.id, botId: sara.brickId, taskKey: null, chargeClass: 'computer', amountMicros: 1 }, NOW)).toMatchObject({ ok: false, why: 'cap' });
        expect(reads).toHaveBeenCalled();
      } finally {
        reads.mockRestore();
      }
    });

    it('a day’s cap starts again at 00:00 UTC, and a task’s cap counts that task only', async () => {
      const sara = await person('sara');
      await proposeRule({ botId: sara.brickId, speakerId: sara.id, scope: 'person', period: 'day', capMicros: 300_000 });
      await spend(sara.id, sara.brickId, 300_000, { at: new Date('2026-11-14T23:59:00Z') });
      expect(await checkSpend({ payerPersonId: sara.id, botId: sara.brickId, taskKey: null, chargeClass: 'computer', amountMicros: 300_000 }, NOW)).toEqual({ ok: true });
      await spend(sara.id, sara.brickId, 250_000, { at: new Date('2026-11-15T01:00:00Z') });
      expect(await checkSpend({ payerPersonId: sara.id, botId: sara.brickId, taskKey: null, chargeClass: 'computer', amountMicros: 100_000 }, NOW)).toMatchObject({ ok: false, leftMicros: 50_000 });

      const rita = await person('rita');
      await proposeRule({ botId: rita.brickId, speakerId: rita.id, scope: 'bot', period: 'task', capMicros: 200_000 });
      await spend(rita.id, rita.brickId, 150_000, { jobId: 'job-a' });
      await spend(rita.id, rita.brickId, 150_000, { jobId: 'job-b' });
      const forTask = (taskKey: string | null, micros: number) => checkSpend({ payerPersonId: rita.id, botId: rita.brickId, taskKey, chargeClass: 'computer', amountMicros: micros }, NOW);
      expect(await forTask('job-a', 50_000)).toEqual({ ok: true });
      expect(await forTask('job-a', 50_001)).toMatchObject({ ok: false, leftMicros: 50_000 });
      expect(await forTask('job-c', 200_000)).toEqual({ ok: true });
      expect(await forTask(null, 200_001)).toMatchObject({ ok: false });
    });

    it('a rule said during one task holds that task only, and a rule about Instant Apps credit counts Instant runs only', async () => {
      const sara = await person('sara');
      await proposeRule({ botId: sara.brickId, speakerId: sara.id, taskKey: 'job-1', capMicros: 1_200_000, covers: 'apps' });
      await spend(sara.id, sara.brickId, 1_000_000, { jobId: 'job-1' });
      const instant = (taskKey: string | null, micros: number) => checkSpend({ payerPersonId: sara.id, botId: sara.brickId, taskKey, chargeClass: 'apps', amountMicros: micros }, NOW);
      // A computer's minutes are not Instant Apps credit
      expect(await instant('job-1', 1_200_000)).toEqual({ ok: true });
      await spend(sara.id, sara.brickId, 1_000_000, { jobId: 'job-1', instant: true });
      expect(await instant('job-1', 200_001)).toMatchObject({ ok: false, leftMicros: 200_000 });
      expect(await instant('job-2', 5_000_000)).toEqual({ ok: true });
      expect(await checkSpend({ payerPersonId: sara.id, botId: sara.brickId, taskKey: 'job-1', chargeClass: 'computer', amountMicros: 9_000_000 }, NOW)).toEqual({ ok: true });
    });

    it('the strictest of several rules decides, and an ended rule holds nothing', async () => {
      const sara = await person('sara');
      const small = await proposeRule({ botId: sara.brickId, speakerId: sara.id, scope: 'bot', period: 'month', capMicros: 100_000 });
      await proposeRule({ botId: sara.brickId, speakerId: sara.id, scope: 'person', period: 'month', capMicros: 50_000_000 });
      const ask = () => checkSpend({ payerPersonId: sara.id, botId: sara.brickId, taskKey: null, chargeClass: 'computer', amountMicros: 150_000 }, NOW);
      expect(await ask()).toMatchObject({ ok: false, leftMicros: 100_000 });
      if (small.ok) await endRule(small.rule.id, sara.id);
      expect(await ask()).toEqual({ ok: true });
    });
  });

  describe('review findings on the rule checks', () => {
    const attemptOf = (sara: { id: string; brickId: string }, micros: number) => ({ payerPersonId: sara.id, botId: sara.brickId, taskKey: null, chargeClass: 'computer' as const, amountMicros: micros });

    it('a cap lowered while a step waits for the person’s lock is the cap the step is held to', async () => {
      const sara = await person('sara');
      const made = await proposeRule({ botId: sara.brickId, speakerId: sara.id, scope: 'person', period: 'month', capMicros: 10_000_000 });
      if (!made.ok) throw new Error('not made');
      let release: () => void = () => undefined;
      const held = new Promise<void>((resolve) => { release = resolve; });
      let locked: () => void = () => undefined;
      const lockTaken = new Promise<void>((resolve) => { locked = resolve; });
      // Another step has the person's lock
      const other = prisma.$transaction(async (tx) => {
        await tx.$executeRaw`SELECT pg_advisory_xact_lock(hashtext(${`spend-check:${sara.id}`}))`;
        locked();
        await held;
      });
      await lockTaken;
      const waiting = prisma.$transaction((tx) => checkSpend(attemptOf(sara, 5_000_000), NOW, tx));
      await new Promise((resolve) => setTimeout(resolve, 300));
      await changeRule(made.rule.id, sara.id, { capMicros: 2_000_000 });
      release();
      await other;
      expect(await waiting).toMatchObject({ ok: false, why: 'cap', leftMicros: 2_000_000 });
    });

    it('a first rule added while a step waits for the lock is held too', async () => {
      const sara = await person('sara');
      let release: () => void = () => undefined;
      const held = new Promise<void>((resolve) => { release = resolve; });
      let locked: () => void = () => undefined;
      const lockTaken = new Promise<void>((resolve) => { locked = resolve; });
      const other = prisma.$transaction(async (tx) => {
        await tx.$executeRaw`SELECT pg_advisory_xact_lock(hashtext(${`spend-check:${sara.id}`}))`;
        locked();
        await held;
      });
      await lockTaken;
      const waiting = prisma.$transaction((tx) => checkSpend(attemptOf(sara, 5_000_000), NOW, tx));
      await new Promise((resolve) => setTimeout(resolve, 300));
      await proposeRule({ botId: sara.brickId, speakerId: sara.id, scope: 'person', period: 'month', capMicros: 1_000_000 });
      release();
      await other;
      expect(await waiting).toMatchObject({ ok: false, why: 'cap' });
    });

    it('ending a rule waits for an edit that is in the middle of saving it, so the edit never lands on an ended rule', async () => {
      const sara = await person('sara');
      const made = await proposeRule({ botId: sara.brickId, speakerId: sara.id, scope: 'person', period: 'month', capMicros: 1_000_000 });
      if (!made.ok) throw new Error('not made');
      let release: () => void = () => undefined;
      const held = new Promise<void>((resolve) => { release = resolve; });
      let locked: () => void = () => undefined;
      const lockTaken = new Promise<void>((resolve) => { locked = resolve; });
      // An edit has the rule's lock
      const editing = prisma.$transaction(async (tx) => {
        await tx.$executeRaw`SELECT pg_advisory_xact_lock(hashtext(${`spend-rule:${made.rule.id}`}))`;
        locked();
        await held;
        await tx.spendRule.updateMany({ where: { id: made.rule.id, state: 'active' }, data: { capMicros: BigInt(9_000_000) } });
      });
      await lockTaken;
      let ended = false;
      const ending = endRule(made.rule.id, sara.id).then((answer) => { ended = true; return answer; });
      await new Promise((resolve) => setTimeout(resolve, 300));
      expect(ended).toBe(false);
      release();
      await editing;
      expect(await ending).toEqual({ ok: true });
      expect((await prisma.spendRule.findUnique({ where: { id: made.rule.id } }))?.state).toBe('ended');
      expect(await changeRule(made.rule.id, sara.id, { capMicros: 2_000_000 })).toMatchObject({ ok: false, reason: 'not_found' });
    });

    it('two long message ids that start the same are two messages, not one', async () => {
      const sara = await person('sara');
      const long = 'x'.repeat(300);
      const first = await proposeRule({ botId: sara.brickId, speakerId: sara.id, sayingKey: `${long}-a`, scope: 'bot', period: 'month', capMicros: 1_000_000 });
      const second = await proposeRule({ botId: sara.brickId, speakerId: sara.id, sayingKey: `${long}-b`, scope: 'bot', period: 'month', capMicros: 5_000_000 });
      expect(first).toMatchObject({ ok: true, created: true });
      expect(second).toMatchObject({ ok: true, created: true });
      // The same long message again still finds its rule
      expect(await proposeRule({ botId: sara.brickId, speakerId: sara.id, sayingKey: `${long}-a`, scope: 'bot', period: 'month', capMicros: 1_000_000 })).toMatchObject({ ok: true, created: false });
    });

    it('a rule made from a long message id is saved under a hashed key and with the fingerprint of what the message said, never under a cut key', async () => {
      const sara = await person('sara');
      for (const sayingKey of [`m-${'a'.repeat(300)}`, `m-${'a'.repeat(300)}-b`]) {
        const made = await proposeRule({ botId: sara.brickId, speakerId: sara.id, sayingKey, scope: 'bot', period: 'month', capMicros: 1_000_000 });
        if (!made.ok) throw new Error('not made');
        const row = await prisma.spendRule.findUniqueOrThrow({ where: { id: made.rule.id } });
        // The key is shorter than the column and carries the hash of the whole id: two ids that start alike never share a key, so a row under a
        // cut key (and without a fingerprint) can only come from before the change, in a development database: spend rules were never in production
        expect(row.ruleKey.length).toBeLessThan(255);
        expect(row.ruleKey).toBe(chatRuleKey(sara.brickId, sara.id, sayingKey));
        // The hashed key has a top-level name of its own ("chat-sha256:", slice 4's 0259e569): under "chat:" a literal id reading "sha256:<digest>" would make the
        // same key as the long id that digest was made from
        expect(row.ruleKey).toMatch(/^chat-sha256:/);
        expect(row.ruleKey).not.toBe(`chat:${sara.brickId}:${sara.id}:${sayingKey}`.slice(0, 255));
        expect(row.proposalFingerprint).not.toBeNull();
      }
    });

    it('a rule saved before long ids were hashed (under the key cut to 255 characters) is never taken as this message\'s rule, whatever its state, and is never changed by it', async () => {
      const long = `m-${'y'.repeat(300)}`;
      // Active and as made, edited since, ended, and one that says another thing: none of them is "the rule of this message"
      for (const [name, over] of [
        ['active', {}],
        ['edited', { version: 2, capMicros: BigInt(2_000_000) }],
        ['ended', { state: 'ended' }],
      ] as const) {
        const sara = await person(`legacy-${name}`);
        const first = await proposeRule({ botId: sara.brickId, speakerId: sara.id, sayingKey: long, scope: 'bot', period: 'month', capMicros: 1_000_000 });
        if (!first.ok) throw new Error('not made');
        // Put the rule back under the key the earlier code gave it, as a rule with no fingerprint (the earlier code did not keep one)
        const old = `chat:${sara.brickId}:${sara.id}:${long}`.slice(0, 255);
        await prisma.spendRule.update({ where: { id: first.rule.id }, data: { ruleKey: old, proposalFingerprint: null, ...over } });
        const again = await proposeRule({ botId: sara.brickId, speakerId: sara.id, sayingKey: long, scope: 'bot', period: 'month', capMicros: 1_000_000 });
        // The message makes its own rule under its hashed key; the old row is left exactly as it was
        expect(again).toMatchObject({ ok: true, created: true });
        if (!again.ok) throw new Error('not made');
        expect(again.rule.id).not.toBe(first.rule.id);
        const left = await prisma.spendRule.findUniqueOrThrow({ where: { id: first.rule.id } });
        expect(left.ruleKey).toBe(old);
        expect(left.state).toBe(over.state ?? 'active');
        expect(left.version).toBe(over.version ?? 1);
        // And a second send of it finds the rule it made, not the old one
        expect(await proposeRule({ botId: sara.brickId, speakerId: sara.id, sayingKey: long, scope: 'bot', period: 'month', capMicros: 1_000_000 })).toMatchObject({ ok: true, created: false, rule: { id: again.rule.id } });
      }
    });

    it('an active rule under a cut legacy key is not told to another message that starts the same, with the same words', async () => {
      const sara = await person('sara');
      const long = `m-${'q'.repeat(300)}`;
      const first = await proposeRule({ botId: sara.brickId, speakerId: sara.id, sayingKey: `${long}-a`, scope: 'bot', period: 'month', capMicros: 1_000_000 });
      if (!first.ok) throw new Error('not made');
      await prisma.spendRule.update({ where: { id: first.rule.id }, data: { ruleKey: `chat:${sara.brickId}:${sara.id}:${long}-a`.slice(0, 255), proposalFingerprint: null } });
      const second = await proposeRule({ botId: sara.brickId, speakerId: sara.id, sayingKey: `${long}-b`, scope: 'bot', period: 'month', capMicros: 1_000_000 });
      expect(second).toMatchObject({ ok: true, created: true });
      // Ending the old rule does not end the new message's rule
      await prisma.spendRule.update({ where: { id: first.rule.id }, data: { state: 'ended' } });
      expect(await prisma.spendRule.count({ where: { ownerPersonId: sara.id, state: 'active' } })).toBe(1);
    });

    it('a cut legacy key is not an identity: an ended rule under it is not replayed for another message that starts the same', async () => {
      const sara = await person('sara');
      const long = `m-${'z'.repeat(300)}`;
      const first = await proposeRule({ botId: sara.brickId, speakerId: sara.id, sayingKey: `${long}-a`, scope: 'bot', period: 'month', capMicros: 1_000_000 });
      if (!first.ok) throw new Error('not made');
      const old = `chat:${sara.brickId}:${sara.id}:${long}-a`.slice(0, 255);
      await prisma.spendRule.update({ where: { id: first.rule.id }, data: { ruleKey: old, state: 'ended' } });
      // Another message, the same words: it must have a rule of its own, not be told the ended one is its rule
      const second = await proposeRule({ botId: sara.brickId, speakerId: sara.id, sayingKey: `${long}-b`, scope: 'bot', period: 'month', capMicros: 1_000_000 });
      expect(second).toMatchObject({ ok: true, created: true });
      expect(await prisma.spendRule.count({ where: { ownerPersonId: sara.id, state: 'active' } })).toBe(1);
    });

    it('a renewal at the exact cap goes on when the job can cost no more than it already could', async () => {
      const sara = await person('sara');
      // 100 millionths for a 10-minute stretch: a first stretch renewed with 33 more, five minutes in, can still cost 100
      await proposeRule({ botId: sara.brickId, speakerId: sara.id, scope: 'person', period: 'month', capMicros: 100 });
      const key = `k-${tag}-exact`;
      expect((await reserveRoom({ key, personId: sara.id, amountMicros: 100, botId: sara.brickId, jobId: 'jx' }, NOW)).ok).toBe(true);
      await prisma.meterReservation.update({ where: { reservationKey: key }, data: { createdAt: NOW } });
      expect(await renewRoom({ key, moreMicros: 33 }, new Date(NOW.getTime() + 300_000))).toMatchObject({ ok: true });
      await releaseRoom({ key }, NOW);
    });

    it('a renewal that waited for the lock past the end of its lease is a lapsed hold, not a renewed one', async () => {
      const sara = await person('sara');
      const key = `k-${tag}-lapse`;
      await prisma.meterReservation.create({ data: { reservationKey: key, personKey: `person:${sara.id}`, personId: sara.id, botId: sara.brickId, jobId: 'jl', amountMicros: BigInt(100), state: 'held', expiresAt: new Date(Date.now() + 1_000) } });
      let release: () => void = () => undefined;
      const held = new Promise<void>((resolve) => { release = resolve; });
      let locked: () => void = () => undefined;
      const lockTaken = new Promise<void>((resolve) => { locked = resolve; });
      const other = prisma.$transaction(async (tx) => {
        await tx.$executeRaw`SELECT pg_advisory_xact_lock(hashtext('meter:pool'))`;
        locked();
        await held;
      });
      await lockTaken;
      const renewing = renewRoom({ key, moreMicros: 0 });
      await new Promise((resolve) => setTimeout(resolve, 1_500));
      release();
      await other;
      expect(await renewing).toEqual({ ok: false, reason: 'closed' });
    });

    it('a message id that reads like a hashed key never makes the same rule as the long id it was made from', async () => {
      const sara = await person('sara');
      const long = 'x'.repeat(300);
      const digest = createHash('sha256').update(long).digest('hex');
      const first = await proposeRule({ botId: sara.brickId, speakerId: sara.id, sayingKey: long, scope: 'bot', period: 'month', capMicros: 1_000_000 });
      const second = await proposeRule({ botId: sara.brickId, speakerId: sara.id, sayingKey: `sha256:${digest}`, scope: 'bot', period: 'month', capMicros: 5_000_000 });
      expect(first).toMatchObject({ ok: true, created: true });
      expect(second).toMatchObject({ ok: true, created: true });
    });

    it('a call priced between the two reads of a check is never missed: its cost or its room is counted, whichever read ran first', async () => {
      const sara = await person('sara');
      await proposeRule({ botId: sara.brickId, speakerId: sara.id, scope: 'person', period: 'month', capMicros: 100_000 });
      const jobId = randomUUID();
      const eventId = `computer:${jobId}:call:c1`;
      await prisma.meterEvent.create({
        data: { eventId, kind: 'model_call', pool: 'computer', occurredAt: NOW, personKey: `person:${sara.id}`, personId: sara.id, botId: sara.brickId, brick: true, payerKind: 'universe', route: 'computer', jobId, quantity: BigInt(1), unit: 'call', costMicros: null, basis: 'measured' },
      });
      await prisma.meterReservation.create({
        data: { reservationKey: `computer:call:${jobId}:c1`, personKey: `person:${sara.id}`, personId: sara.id, botId: sara.brickId, jobId, amountMicros: BigInt(90_000), settledMicros: BigInt(90_000), state: 'settled', expiresAt: NOW },
      });
      // The price is written (as settleModelCall does for a call reported after the sweep wrote it unknown) right after the first of the two reads
      let priced = false;
      const price = async () => {
        if (priced) return;
        priced = true;
        await prisma.meterEvent.updateMany({ where: { eventId, costMicros: null }, data: { costMicros: BigInt(90_000), basis: 'measured' } });
      };
      const realAggregate = prisma.meterEvent.aggregate.bind(prisma.meterEvent) as (args: unknown) => Promise<unknown>;
      const realFind = prisma.meterEvent.findMany.bind(prisma.meterEvent) as (args: unknown) => Promise<unknown>;
      const aggregate = jest.spyOn(prisma.meterEvent, 'aggregate').mockImplementation(((args: unknown) => realAggregate(args).then(async (row) => (await price(), row))) as never);
      const find = jest.spyOn(prisma.meterEvent, 'findMany').mockImplementation(((args: unknown) => realFind(args).then(async (row) => (await price(), row))) as never);
      try {
        // 90,000 of the 100,000 was spent, so 20,000 more is over the cap
        expect(await checkSpend(attemptOf(sara, 20_000), NOW)).toMatchObject({ ok: false, why: 'cap' });
        expect(priced).toBe(true);
      } finally {
        aggregate.mockRestore();
        find.mockRestore();
      }
    });

    it('a model call whose id holds ":call:" still finds the room it settled', async () => {
      const sara = await person('sara');
      await proposeRule({ botId: sara.brickId, speakerId: sara.id, scope: 'person', period: 'month', capMicros: 100_000 });
      const jobId = randomUUID();
      const callId = 'part:call:2';
      await prisma.meterEvent.create({
        data: { eventId: `computer:${jobId}:call:${callId}`, kind: 'model_call', pool: 'computer', occurredAt: NOW, personKey: `person:${sara.id}`, personId: sara.id, botId: sara.brickId, brick: true, payerKind: 'universe', route: 'computer', jobId, quantity: BigInt(1), unit: 'call', costMicros: null, basis: 'measured' },
      });
      await prisma.meterReservation.create({
        data: { reservationKey: `computer:call:${jobId}:${callId}`, personKey: `person:${sara.id}`, personId: sara.id, botId: sara.brickId, jobId, amountMicros: BigInt(90_000), settledMicros: BigInt(90_000), state: 'settled', expiresAt: NOW },
      });
      // The 90,000 the call took is counted, so 20,000 more is over the 100,000
      expect(await checkSpend(attemptOf(sara, 20_000), NOW)).toMatchObject({ ok: false, why: 'cap' });
    });
  });

  describe('Instant Apps credit and calls with no price', () => {
    const appsStep = (personId: string, botId: string, taskKey: string | null, micros: number) => checkSpend({ payerPersonId: personId, botId, taskKey, chargeClass: 'apps', amountMicros: micros }, NOW);
    const hold = (personId: string, botId: string, key: string, over: { state: 'held' | 'settled'; amount: number; took?: number; refunded?: number }) =>
      prisma.creditHold.create({
        data: { holdKey: `${key}-${tag}`, personId, botId, category: 'instant_apps', chargeClass: 'instant', state: over.state, amountMicros: BigInt(over.amount), customerMicros: over.took === undefined ? null : BigInt(over.took), refundedMicros: BigInt(over.refunded ?? 0), expiresAt: new Date(NOW.getTime() + 600_000), createdAt: NOW },
      });

    it('counts Instant credit from the funding books: held room, and what settled holds took less what was given back', async () => {
      const sara = await person('sara');
      await proposeRule({ botId: sara.brickId, speakerId: sara.id, scope: 'bot', period: 'month', capMicros: 10_000, covers: 'apps' });
      await hold(sara.id, sara.brickId, 'held-1', { state: 'held', amount: 6_000 });
      await hold(sara.id, sara.brickId, 'done-1', { state: 'settled', amount: 5_000, took: 2_000 });
      expect(await appsStep(sara.id, sara.brickId, null, 2_000)).toEqual({ ok: true });
      expect(await appsStep(sara.id, sara.brickId, null, 2_001)).toMatchObject({ ok: false, why: 'cap', leftMicros: 2_000 });
      // What was given back is not counted any more
      await hold(sara.id, sara.brickId, 'done-2', { state: 'settled', amount: 9_000, took: 9_000, refunded: 9_000 });
      expect(await appsStep(sara.id, sara.brickId, null, 2_000)).toEqual({ ok: true });
      // A computer's time is a different class of credit
      expect(await checkSpend({ payerPersonId: sara.id, botId: sara.brickId, taskKey: null, chargeClass: 'computer', amountMicros: 10_000 }, NOW)).toEqual({ ok: true });
    });

    it('holds an Instant step to a rule before any credit is held, with the rule’s words, and leaves a hold that already exists alone', async () => {
      const sara = await person('sara');
      await proposeRule({ botId: sara.brickId, speakerId: sara.id, scope: 'bot', period: 'month', capMicros: 10_000, covers: 'apps' });
      const funds = createInstantFunds(() => NOW);
      const step = (key: string, micros: number) => funds.reserve({ key, personId: sara.id, amountMicros: micros, botId: sara.brickId, runId: 'run-1', charge: { class: 'instant', route: 'instant', provider: 'composio' } });
      const refused = await step(`instant-a-${tag}`, 50_000);
      expect(refused).toEqual({ ok: false, reason: 'rule', ruleId: expect.any(String), why: 'cap', leftMicros: 10_000, words: expect.stringContaining('No more than $0.01 a month') });
      expect(await prisma.creditHold.count({ where: { personId: sara.id } })).toBe(0);
      // Within the rule it goes on to the books, which are funded here, and takes the whole of the rule's room in one hold
      const account = await prisma.fundingAccount.create({ data: { kind: 'person', ownerKey: sara.id, name: 'Sara', budgetMicros: BigInt(100_000_000) } });
      await prisma.creditLot.create({
        data: { slotKey: 'base:instant_apps', subjectKey: `person:${sara.id}`, periodKey: '2026-11', fundingAccountId: account.id, personId: sara.id, source: 'default', amountMicros: BigInt(1_000_000), covers: ['instant_apps'], startsAt: new Date('2026-11-01T00:00:00Z') },
      });
      const key = `instant-b-${tag}`;
      expect(await step(key, 10_000)).toMatchObject({ ok: true });
      expect(await prisma.creditHold.count({ where: { personId: sara.id, state: 'held' } })).toBe(1);
      // A hold that is already there is asked about again: it is that hold, not a new step (as a new one it would be over the rule's room, which is all used)
      expect(await step(key, 10_000)).toMatchObject({ ok: true, created: false });
      expect(await prisma.creditHold.count({ where: { personId: sara.id, state: 'held' } })).toBe(1);
      expect(await step(`instant-new-${tag}`, 10_000)).toMatchObject({ ok: false, reason: 'rule' });
    });

    it('two Instant steps asked at the same moment meet at the person’s lock: a cap with room for one lets exactly one through', async () => {
      const sara = await person('sara');
      await proposeRule({ botId: sara.brickId, speakerId: sara.id, scope: 'bot', period: 'month', capMicros: 10_000, covers: 'apps' });
      const account = await prisma.fundingAccount.create({ data: { kind: 'person', ownerKey: sara.id, name: 'Sara', budgetMicros: BigInt(100_000_000) } });
      await prisma.creditLot.create({
        data: { slotKey: 'base:instant_apps', subjectKey: `person:${sara.id}`, periodKey: '2026-11', fundingAccountId: account.id, personId: sara.id, source: 'default', amountMicros: BigInt(1_000_000), covers: ['instant_apps'], startsAt: new Date('2026-11-01T00:00:00Z') },
      });
      const funds = createInstantFunds(() => NOW);
      const step = (key: string) => funds.reserve({ key: `${key}-${tag}`, personId: sara.id, amountMicros: 6_000, botId: sara.brickId, runId: null, charge: { class: 'instant', route: 'instant', provider: 'composio' } });
      const answers = await Promise.all([step('race-a'), step('race-b'), step('race-c')]);
      expect(answers.filter((one) => one.ok)).toHaveLength(1);
      expect(answers.filter((one) => !one.ok && one.reason === 'rule')).toHaveLength(2);
      expect(await prisma.creditHold.count({ where: { personId: sara.id, state: 'held' } })).toBe(1);
    });
  });

  describe('one rule over both kinds of credit', () => {
    it('a computer step and an Instant step asked at the same moment meet at one lock: a cap with room for one lets exactly one through', async () => {
      const funds = createInstantFunds(() => NOW);
      for (let round = 0; round < 20; round++) {
        const sara = await person(`sara${round}`);
        await proposeRule({ botId: sara.brickId, speakerId: sara.id, scope: 'person', period: 'month', capMicros: 100_000, covers: 'all' });
        const account = await prisma.fundingAccount.create({ data: { kind: 'person', ownerKey: sara.id, name: 'Sara', budgetMicros: BigInt(100_000_000) } });
        await prisma.creditLot.create({
          data: { slotKey: 'base:instant_apps', subjectKey: `person:${sara.id}`, periodKey: '2026-11', fundingAccountId: account.id, personId: sara.id, source: 'default', amountMicros: BigInt(1_000_000), covers: ['instant_apps'], startsAt: new Date('2026-11-01T00:00:00Z') },
        });
        const computer = reserveRoom({ key: `mix-c-${round}-${tag}`, personId: sara.id, amountMicros: 60_000, botId: sara.brickId, jobId: `mix-job-${round}` }, NOW);
        const instant = funds.reserve({ key: `mix-i-${round}-${tag}`, personId: sara.id, amountMicros: 60_000, botId: sara.brickId, runId: null, charge: { class: 'instant', route: 'instant', provider: 'composio' } });
        const [a, b] = await Promise.all([computer, instant]);
        expect([a.ok, b.ok].filter(Boolean)).toHaveLength(1);
        // The one that did not get through was stopped by the rule, not by anything else
        expect([a, b].filter((one) => !one.ok)).toEqual([expect.objectContaining({ reason: 'rule' })]);
      }
    });
  });

  describe('a message id used for a different rule', () => {
    it('through the route: answers 409 in plain words with none of the other rule, and saves nothing', async () => {
      const sara = await person('sara');
      expect((await postRule(json('/x', 'POST', { userId: sara.uuid, sayingKey: 'say-clash', scope: 'bot', period: 'month', capMicros: 1_000_000 }), ctx(sara.brickId))).status).toBe(201);
      const clash = await postRule(json('/x', 'POST', { userId: sara.uuid, sayingKey: 'say-clash', scope: 'bot', period: 'month', capMicros: 5_000_000 }), ctx(sara.brickId));
      expect(clash.status).toBe(409);
      const body = await clash.json();
      expect(body).toEqual({ error: expect.stringContaining('already used for a different rule') });
      expect(Object.keys(body)).toEqual(['error']);
      expect(JSON.stringify(body)).not.toMatch(/\$|capMicros|words/);
      expect(await prisma.spendRule.count({ where: { ownerPersonId: sara.id } })).toBe(1);
    });
  });

  describe('where room is taken', () => {
    it('refuses room a rule does not allow, takes nothing, and says it is the rule: never "your allowance", so more credit is not offered', async () => {
      const sara = await person('sara');
      await proposeRule({ botId: sara.brickId, speakerId: sara.id, scope: 'bot', period: 'month', capMicros: 60_000 });
      const no = await reserveRoom({ key: `k-${tag}-1`, personId: sara.id, amountMicros: 70_000, botId: sara.brickId, jobId: 'j1' }, NOW);
      expect(no).toMatchObject({ ok: false, reason: 'rule', why: 'cap', leftMicros: 60_000 });
      expect(no.ok === false && no.reason).not.toBe('allowance');
      expect(await prisma.meterReservation.count({ where: { personKey: `person:${sara.id}` } })).toBe(0);
      const yes = await reserveRoom({ key: `k-${tag}-2`, personId: sara.id, amountMicros: 60_000, botId: sara.brickId, jobId: 'j2' }, NOW);
      expect(yes).toMatchObject({ ok: true, created: true });
      // The same room asked for again is the same room: the rule does not see it as new spending
      expect(await reserveRoom({ key: `k-${tag}-2`, personId: sara.id, amountMicros: 60_000, botId: sara.brickId, jobId: 'j2' }, NOW)).toMatchObject({ ok: true, created: false });
      // With 60,000 held, nothing more fits under a 60,000 cap
      expect(await reserveRoom({ key: `k-${tag}-3`, personId: sara.id, amountMicros: 1, botId: sara.brickId, jobId: 'j3' }, NOW)).toMatchObject({ ok: false, reason: 'rule', leftMicros: 0 });
    });

    it('a job that keeps running may not go on past what the rule allows, and a corrected rule lets it', async () => {
      const sara = await person('sara');
      const made = await proposeRule({ botId: sara.brickId, speakerId: sara.id, scope: 'person', period: 'month', capMicros: 100_000 });
      if (!made.ok) throw new Error('not made');
      const key = `k-${tag}-4`;
      const room = await reserveRoom({ key, personId: sara.id, amountMicros: 60_000, botId: sara.brickId, jobId: 'j4' }, NOW);
      expect(room.ok).toBe(true);
      // The test clock is not the database's: the room starts when the test says it did
      await prisma.meterReservation.update({ where: { reservationKey: key }, data: { createdAt: NOW } });
      const at = (seconds: number) => new Date(NOW.getTime() + seconds * 1000);
      // Five minutes in, the job has used half a stretch and still has one stretch of lease: 90,000 can still be spent, under 100,000
      expect(await renewRoom({ key, moreMicros: 60_000 }, at(300))).toMatchObject({ ok: true });
      // Ten minutes in the job could cost 120,000 by the end of its lease: that is over, so it stops safely with the room it holds
      // (the lease it holds ends at minute 15 and can cost 90,000 whatever the clock says, so 10,000 is left of the cap: not enough for the 30,000 the renewal adds)
      expect(await renewRoom({ key, moreMicros: 60_000 }, at(600))).toMatchObject({ ok: false, reason: 'rule', leftMicros: 10_000 });
      expect((await prisma.meterReservation.findUnique({ where: { reservationKey: key } }))?.amountMicros).toBe(BigInt(120_000));
      await changeRule(made.rule.id, sara.id, { capMicros: 500_000 });
      expect(await renewRoom({ key, moreMicros: 60_000 }, at(600))).toMatchObject({ ok: true });
      await releaseRoom({ key }, NOW);
    });

    it('a renewal of room taken in an earlier month is held to this month’s rule for all it adds, not for the difference to room that rule never counted', async () => {
      const sara = await person('sara');
      // This month's cap of 100,000. The job's room was taken last month (its createdAt is before this month began), so this month's rule counts none of it
      const made = await proposeRule({ botId: sara.brickId, speakerId: sara.id, scope: 'person', period: 'month', capMicros: 100_000 });
      if (!made.ok) throw new Error('not made');
      const key = `k-${tag}-boundary`;
      expect((await reserveRoom({ key, personId: sara.id, amountMicros: 60_000, botId: sara.brickId, jobId: 'jb' }, NOW)).ok).toBe(true);
      const lastMonth = new Date(NOW.getTime() - 40 * 86_400_000);
      await prisma.meterReservation.update({ where: { reservationKey: key }, data: { createdAt: lastMonth, expiresAt: new Date(NOW.getTime() + 300_000), terms: [{ at: lastMonth.getTime(), micros: 60_000, stretchMs: 600_000 }] } });
      // Renewing adds 80,000 of room: the room is then 140,000, over the cap of 100,000 that this month never counted any of. Only the difference (80,000) was asked before, and passed
      expect(await renewRoom({ key, moreMicros: 80_000 }, NOW)).toMatchObject({ ok: false, reason: 'rule' });
      await releaseRoom({ key }, NOW);
    });

    it('room renewed across the end of a month counts in the new month: the next step may take only what is left of the cap, not the whole cap', async () => {
      const sara = await person('sara');
      const made = await proposeRule({ botId: sara.brickId, speakerId: sara.id, scope: 'person', period: 'month', capMicros: 100_000 });
      if (!made.ok) throw new Error('not made');
      const key = `k-${tag}-boundary-after`;
      expect((await reserveRoom({ key, personId: sara.id, amountMicros: 60_000, botId: sara.brickId, jobId: 'jb2' }, NOW)).ok).toBe(true);
      // Taken last month (its createdAt is before this month began), lease still running
      const lastMonth = new Date(NOW.getTime() - 40 * 86_400_000);
      await prisma.meterReservation.update({ where: { reservationKey: key }, data: { createdAt: lastMonth, expiresAt: new Date(NOW.getTime() + 300_000), terms: [{ at: lastMonth.getTime(), micros: 60_000, stretchMs: 600_000 }] } });
      // Renewed by 20,000 this month: passes (80,000 of the 100,000)
      expect(await renewRoom({ key, moreMicros: 20_000 }, NOW)).toMatchObject({ ok: true });
      // The renewal is now part of this month: a new step of 30,000 is over what is left (20,000), and one of 20,000 is not
      const attempt = (amountMicros: number) => ({ payerPersonId: sara.id, botId: sara.brickId, taskKey: 'other', chargeClass: 'computer' as const, amountMicros });
      expect(await checkSpend(attempt(30_000), NOW)).toMatchObject({ ok: false, why: 'cap', leftMicros: 20_000 });
      expect(await checkSpend(attempt(20_000), NOW)).toMatchObject({ ok: true });
      // A second renewal in the same month is asked for the difference only (the room is already counted)
      expect(await renewRoom({ key, moreMicros: 10_000 }, new Date(NOW.getTime() + 60_000))).toMatchObject({ ok: true });
      await releaseRoom({ key }, NOW);
    });

    describe('a computer lease that crosses the end of a month (N1)', () => {
      // 5 minutes into November. A 10 minute stretch is 60,000. The lease began at 23:55 on 31 October and was renewed once (120,000 held), now ending at 00:15:
      // 15 of its 20 minutes fall in November: 90,000 of November's cap of 100,000 is taken, and 10,000 is left
      const BOUNDARY = new Date('2026-11-01T00:05:00Z');
      const crossing = async (name: string) => {
        const sara = await person(name);
        const made = await proposeRule({ botId: sara.brickId, speakerId: sara.id, scope: 'person', period: 'month', capMicros: 100_000 });
        if (!made.ok) throw new Error('not made');
        const key = `k-${tag}-${name}`;
        expect((await reserveRoom({ key, personId: sara.id, amountMicros: 60_000, botId: sara.brickId, jobId: `j-${name}` }, new Date('2026-10-31T23:55:00Z'))).ok).toBe(true);
        await prisma.meterReservation.update({ where: { reservationKey: key }, data: { createdAt: new Date('2026-10-31T23:55:00Z'), expiresAt: new Date('2026-11-01T00:15:00Z'), amountMicros: BigInt(120_000), renewals: 1 } });
        const ask = (micros: number, class_: 'apps' | 'computer' = 'apps') => checkSpend({ payerPersonId: sara.id, botId: sara.brickId, taskKey: null, chargeClass: class_, amountMicros: micros }, BOUNDARY);
        return { sara, key, made, ask };
      };

      it('is seen by an Instant App in the new month before any renewal: exactly what is left passes, one micro more is refused', async () => {
        const { key, ask } = await crossing('mia');
        expect(await ask(10_000)).toEqual({ ok: true });
        expect(await ask(10_001)).toMatchObject({ ok: false, why: 'cap', leftMicros: 10_000 });
        await releaseRoom({ key }, BOUNDARY);
      });

      it('is renewed for the growth of what the month counts of it, not for all of it', async () => {
        const { key } = await crossing('noa');
        // Renewed at 00:10, the lease would end at 00:20 and cover 20 minutes of November (120,000): 30,000 more than the 90,000 it counts now, with 10,000 left
        expect(await renewRoom({ key, moreMicros: 60_000 }, new Date('2026-11-01T00:10:00Z'))).toMatchObject({ ok: false, reason: 'rule', leftMicros: 10_000 });
        // Renewed at 00:05 it would end at 00:15, where it already ends: November's count does not grow, so it goes on though it is over the cap's last 10,000 for any new step
        expect(await renewRoom({ key, moreMicros: 60_000 }, BOUNDARY)).toMatchObject({ ok: true });
        await releaseRoom({ key }, BOUNDARY);
      });

      it('counts the same after the job ends: the job’s cost is split by the time before and after the boundary', async () => {
        const { sara, key, ask } = await crossing('oli');
        await releaseRoom({ key }, BOUNDARY);
        // The job ran 20 minutes (23:55 to 00:15) and cost 120,000, written as one event when it ended at 00:15: 15 minutes of it are November's, 90,000
        await prisma.meterEvent.create({
          data: { eventId: `rules-${tag}-cross`, kind: 'computer_time', pool: 'computer', occurredAt: new Date('2026-11-01T00:15:00Z'), personKey: `person:${sara.id}`, personId: sara.id, botId: sara.brickId, brick: true, payerKind: 'universe', route: 'computer', jobId: 'jx', quantity: 1200, unit: 'second', costMicros: BigInt(120_000), basis: 'measured', detail: { startedMs: Date.parse('2026-10-31T23:55:00Z') } },
        });
        const later = (micros: number) => checkSpend({ payerPersonId: sara.id, botId: sara.brickId, taskKey: null, chargeClass: 'apps', amountMicros: micros }, new Date('2026-11-01T00:16:00Z'));
        expect(await later(10_000)).toEqual({ ok: true });
        expect(await later(10_001)).toMatchObject({ ok: false, why: 'cap', leftMicros: 10_000 });
        void ask;
      });

      it('splits a job that was charged for seconds after it ended (a hand over) over all the seconds charged', async () => {
        const sara = await person('vic');
        await proposeRule({ botId: sara.brickId, speakerId: sara.id, scope: 'person', period: 'month', capMicros: 1_000_000 });
        // Held from 23:59:50 to 00:00:10 (20 seconds) and 20 more seconds handing over files: 40 seconds, 400,000. A quarter of it, 100,000, is October's
        await prisma.meterEvent.create({
          data: { eventId: `rules-${tag}-handover`, kind: 'computer_time', pool: 'computer', occurredAt: new Date('2026-11-01T00:00:10Z'), personKey: `person:${sara.id}`, personId: sara.id, botId: sara.brickId, brick: true, payerKind: 'universe', route: 'computer', jobId: 'jh', quantity: 40, unit: 'second', costMicros: BigInt(400_000), basis: 'measured', detail: { startedMs: Date.parse('2026-10-31T23:59:50Z') } },
        });
        const answer = await checkSpend({ payerPersonId: sara.id, botId: sara.brickId, taskKey: null, chargeClass: 'apps', amountMicros: 700_001 }, new Date('2026-11-01T00:16:00Z'));
        expect(answer).toMatchObject({ ok: false, why: 'cap', leftMicros: 700_000 });
      });

      it('counts a job event written without its start (older) whole in the month it ended in', async () => {
        const sara = await person('pat');
        await proposeRule({ botId: sara.brickId, speakerId: sara.id, scope: 'person', period: 'month', capMicros: 100_000 });
        await prisma.meterEvent.create({
          data: { eventId: `rules-${tag}-legacy`, kind: 'computer_time', pool: 'computer', occurredAt: new Date('2026-11-01T00:15:00Z'), personKey: `person:${sara.id}`, personId: sara.id, botId: sara.brickId, brick: true, payerKind: 'universe', route: 'computer', jobId: 'jy', quantity: 1200, unit: 'second', costMicros: BigInt(120_000), basis: 'measured' },
        });
        expect(await checkSpend({ payerPersonId: sara.id, botId: sara.brickId, taskKey: null, chargeClass: 'apps', amountMicros: 1 }, new Date('2026-11-01T00:16:00Z'))).toMatchObject({ ok: false, why: 'cap', leftMicros: 0 });
      });

      it('a job that crossed into the month and was written while the cap was being counted is counted whole, never taken off without being added', async () => {
        const sara = await person('stu');
        await proposeRule({ botId: sara.brickId, speakerId: sara.id, scope: 'person', period: 'month', capMicros: 100_000 });
        // The job's event lands between the cap's two reads of the books (whichever it makes first)
        let landed = false;
        const land = async () => {
          if (landed) return;
          landed = true;
          await prisma.meterEvent.create({
            data: { eventId: `rules-${tag}-between`, kind: 'computer_time', pool: 'computer', occurredAt: new Date('2026-11-01T00:15:00Z'), personKey: `person:${sara.id}`, personId: sara.id, botId: sara.brickId, brick: true, payerKind: 'universe', route: 'computer', jobId: 'jz', quantity: 1200, unit: 'second', costMicros: BigInt(120_000), basis: 'measured', detail: { startedMs: Date.parse('2026-10-31T23:55:00Z') } },
          });
        };
        const events = prisma.meterEvent as unknown as { aggregate: (...args: unknown[]) => Promise<unknown>; findMany: (...args: unknown[]) => Promise<unknown> };
        const aggregate = events.aggregate;
        const findMany = events.findMany;
        let reads = 0;
        const spies = [
          jest.spyOn(events, 'aggregate').mockImplementation(async (...args) => { const out = await aggregate.apply(prisma.meterEvent, args); await land(); return out; }),
          // The check reads the calls with no price first, then what crossed into the month, then the total: the event lands after the second read (the
          // crossed one), so the total has it and the crossed part does not (the order that must never take it off without adding it)
          jest.spyOn(events, 'findMany').mockImplementation(async (...args) => { const out = await findMany.apply(prisma.meterEvent, args); reads += 1; if (reads >= 2) await land(); return out; }),
        ];
        try {
          const answer = await checkSpend({ payerPersonId: sara.id, botId: sara.brickId, taskKey: null, chargeClass: 'apps', amountMicros: 1 }, new Date('2026-11-01T00:16:00Z'));
          expect(answer).toMatchObject({ ok: false, why: 'cap' });
        } finally {
          for (const spy of spies) spy.mockRestore();
        }
      });

      it('two admissions at the same moment never both take the last room', async () => {
        const sara = await person('quin');
        await proposeRule({ botId: sara.brickId, speakerId: sara.id, scope: 'person', period: 'month', capMicros: 100_000 });
        const take = (index: number) => reserveRoom({ key: `k-${tag}-par-${index}`, personId: sara.id, amountMicros: 60_000, botId: sara.brickId, jobId: `jp-${index}` }, NOW);
        const answers = await Promise.all([take(1), take(2)]);
        expect(answers.filter((one) => one.ok)).toHaveLength(1);
        for (const index of [1, 2]) await releaseRoom({ key: `k-${tag}-par-${index}` }, NOW);
      });

      it('a cap lowered while a step waited is the cap it is held to', async () => {
        const { sara, made, key } = await crossing('rae');
        await releaseRoom({ key }, BOUNDARY);
        await changeRule(made.rule.id, sara.id, { capMicros: 30_000 });
        expect(await reserveRoom({ key: `k-${tag}-cap`, personId: sara.id, amountMicros: 60_000, botId: sara.brickId, jobId: 'jcap' }, BOUNDARY)).toMatchObject({ ok: false, reason: 'rule' });
      });
    });

    it('a price that changed in the middle of a lease counts each stretch at its own price: $0.25 through minute 15, not the $0.225 an average gives', async () => {
      const sara = await person('sara');
      // A stretch is 10 minutes. The first is held at 100,000; renewed at minute 5 for 200,000 (the price doubled): 5 minutes at 100,000 per ten and 10 at 200,000 per ten
      const made = await proposeRule({ botId: sara.brickId, speakerId: sara.id, scope: 'person', period: 'month', capMicros: 240_000 });
      if (!made.ok) throw new Error('not made');
      const key = `k-${tag}-price`;
      expect((await reserveRoom({ key, personId: sara.id, amountMicros: 100_000, botId: sara.brickId, jobId: 'jprice' }, NOW)).ok).toBe(true);
      await prisma.meterReservation.update({ where: { reservationKey: key }, data: { createdAt: NOW } });
      const at = (seconds: number) => new Date(NOW.getTime() + seconds * 1000);
      // Equal stretches would count 225,000, under 240,000; at its own prices the lease can cost 250,000, which is over
      expect(await renewRoom({ key, moreMicros: 200_000 }, at(300))).toMatchObject({ ok: false, reason: 'rule' });
      await changeRule(made.rule.id, sara.id, { capMicros: 250_000 });
      expect(await renewRoom({ key, moreMicros: 200_000 }, at(300))).toMatchObject({ ok: true });
      const stored = await prisma.meterReservation.findUniqueOrThrow({ where: { reservationKey: key } });
      expect(stored.terms).toEqual([{ at: NOW.getTime(), micros: 100_000, stretchMs: 600_000 }, { at: at(300).getTime(), micros: 200_000, stretchMs: 600_000 }]);
      // Another step sees the same $0.25: exactly what is left of the cap passes nothing, one micro more is refused
      expect(await checkSpend({ payerPersonId: sara.id, botId: sara.brickId, taskKey: null, chargeClass: 'apps', amountMicros: 1 }, at(301))).toMatchObject({ ok: false, why: 'cap', leftMicros: 0 });
      await releaseRoom({ key }, NOW);
    });

    it('a lease taken before terms were recorded is counted as equal stretches', async () => {
      const sara = await person('sara');
      await proposeRule({ botId: sara.brickId, speakerId: sara.id, scope: 'person', period: 'month', capMicros: 100_000 });
      const key = `k-${tag}-legacy`;
      expect((await reserveRoom({ key, personId: sara.id, amountMicros: 60_000, botId: sara.brickId, jobId: 'jleg' }, NOW)).ok).toBe(true);
      await prisma.meterReservation.update({ where: { reservationKey: key }, data: { createdAt: NOW, terms: Prisma.DbNull, amountMicros: BigInt(120_000), renewals: 1, expiresAt: new Date(NOW.getTime() + 900_000) } });
      // 120,000 held over two stretches, covering 15 minutes: 90,000, so 10,000 is left
      expect(await checkSpend({ payerPersonId: sara.id, botId: sara.brickId, taskKey: null, chargeClass: 'apps', amountMicros: 10_000 }, new Date(NOW.getTime() + 60_000))).toEqual({ ok: true });
      expect(await checkSpend({ payerPersonId: sara.id, botId: sara.brickId, taskKey: null, chargeClass: 'apps', amountMicros: 10_001 }, new Date(NOW.getTime() + 60_000))).toMatchObject({ ok: false, why: 'cap' });
      await releaseRoom({ key }, NOW);
    });

    it('renewing often does not stop a job early: a rule counts what the job can really cost, not the room stacked up by every renewal', async () => {
      const sara = await person('sara');
      // $0.15 is 25 minutes of a computer at 6,000 a minute: with one stretch (10 minutes, 60,000) of lease on top, the job may use 15 minutes
      await proposeRule({ botId: sara.brickId, speakerId: sara.id, scope: 'person', period: 'month', capMicros: 150_000 });
      const key = `k-${tag}-8`;
      expect((await reserveRoom({ key, personId: sara.id, amountMicros: 60_000, botId: sara.brickId, jobId: 'j8' }, NOW)).ok).toBe(true);
      await prisma.meterReservation.update({ where: { reservationKey: key }, data: { createdAt: NOW } });
      const at = (seconds: number) => new Date(NOW.getTime() + seconds * 1000);
      // Asked every 4 minutes (0.4 of a stretch), each renewal holds a whole stretch more: the held room is 300,000 by the fourth renewal
      for (const seconds of [240, 480, 720, 840]) {
        expect(await renewRoom({ key, moreMicros: 60_000 }, at(seconds))).toMatchObject({ ok: true });
      }
      // Sixteen minutes in the job could cost 156,000: that is what the rule stops
      expect(await renewRoom({ key, moreMicros: 60_000 }, at(960))).toMatchObject({ ok: false, reason: 'rule' });
      await releaseRoom({ key }, NOW);
    });

    it('a first stretch is not renewed when the lease it would add could take the job past the cap, though one more millionth would still fit', async () => {
      const sara = await person('sara');
      await proposeRule({ botId: sara.brickId, speakerId: sara.id, scope: 'person', period: 'month', capMicros: 80_000 });
      const key = `k-${tag}-9`;
      expect((await reserveRoom({ key, personId: sara.id, amountMicros: 60_000, botId: sara.brickId, jobId: 'j9' }, NOW)).ok).toBe(true);
      await prisma.meterReservation.update({ where: { reservationKey: key }, data: { createdAt: NOW } });
      // At the end of the first stretch, renewing would let the job use ten minutes more (120,000 in all): over 80,000, so it stops with what it holds
      expect(await renewRoom({ key, moreMicros: 60_000 }, new Date(NOW.getTime() + 600_000 - 1000))).toMatchObject({ ok: false, reason: 'rule' });
      expect((await prisma.meterReservation.findUnique({ where: { reservationKey: key } }))?.renewals).toBe(0);
      await releaseRoom({ key }, NOW);
    });

    it('"only my own accounts" refuses any paid step charged to credit, and being asked by someone else changes nothing for them', async () => {
      const sara = await person('sara');
      const omar = await person('omar');
      await proposeRule({ botId: sara.brickId, speakerId: sara.id, scope: 'person', onlyOwnAccounts: true });
      expect(await reserveRoom({ key: `k-${tag}-5`, personId: sara.id, amountMicros: 1, botId: sara.brickId, jobId: 'j5' }, NOW)).toMatchObject({ ok: false, reason: 'rule', why: 'own_accounts' });
      expect(await reserveRoom({ key: `k-${tag}-6`, personId: sara.id, amountMicros: 1, botId: sara.brickId, jobId: 'j6', chargeClass: 'apps' }, NOW)).toMatchObject({ ok: false, reason: 'rule' });
      // Omar's credit and Omar's Brick are not touched by Sara's rule, and nothing falls back to anyone's account
      expect(await reserveRoom({ key: `k-${tag}-7`, personId: omar.id, amountMicros: 10_000, botId: omar.brickId, jobId: 'j7' }, NOW)).toMatchObject({ ok: true });
    });
  });

  describe('a computer job under a rule', () => {
    const env = process.env.COMPUTER_PROVIDER;
    beforeAll(() => {
      process.env.COMPUTER_PROVIDER = 'fake';
      setComputerProviderForTests(new FakeComputerProvider());
    });
    afterAll(() => {
      setComputerProviderForTests(null);
      process.env.COMPUTER_PROVIDER = env;
    });

    it('is refused at the start with the rule’s words, leaves no job behind, and is not a wait in line that would be retried', async () => {
      const sara = await person('sara');
      await giveComputer(sara.brickId, sara.id);
      // Under the cap for a first step of 1 millionth, over it for a stretch of room (60,000)
      await proposeRule({ botId: sara.brickId, speakerId: sara.id, scope: 'bot', period: 'month', capMicros: 10_000 });
      const started = await startJob({ botId: sara.brickId, personId: sara.id, title: 'Make the report' }, NOW);
      expect(started).toEqual({ ok: false, reason: 'rule', words: expect.stringContaining('No more than $0.01 a month') });
      expect(await prisma.computerJob.count({ where: { botId: sara.brickId } })).toBe(0);
      expect(await prisma.meterReservation.count({ where: { personKey: `person:${sara.id}` } })).toBe(0);
    });

    it('a start asked again for a run that already has its job finds that job, even when its own held room used the cap up exactly', async () => {
      const sara = await person('sara');
      await giveComputer(sara.brickId, sara.id);
      await proposeRule({ botId: sara.brickId, speakerId: sara.id, scope: 'bot', period: 'month', capMicros: 60_000 });
      const job = await prisma.computerJob.create({ data: { botId: sara.brickId, personId: sara.id, title: 'Report', status: 'running', runId: 'run-x', startedAt: NOW } });
      await prisma.meterReservation.create({ data: { reservationKey: `own-${tag}`, personKey: `person:${sara.id}`, personId: sara.id, botId: sara.brickId, jobId: job.id, amountMicros: BigInt(60_000), state: 'held', expiresAt: new Date(NOW.getTime() + 600_000), createdAt: NOW } });
      // The job's own room is the whole cap: asked again for the same run it is that job, not a refusal; for anything else nothing is left
      expect(await ownerSpendAllowed(sara.brickId, sara.id, 'computer', NOW, 'run-x')).toEqual({ ok: true });
      expect(await ownerSpendAllowed(sara.brickId, sara.id, 'computer', NOW, 'run-other')).toMatchObject({ ok: false, why: 'cap' });
      expect(await ownerSpendAllowed(sara.brickId, sara.id, 'computer', NOW, null)).toMatchObject({ ok: false, why: 'cap' });
    });

    it('a start asked again with the key of a start that already made its job finds that job, even when its own held room used the cap up exactly; a new key still gets the rule', async () => {
      const sara = await person('sara');
      await giveComputer(sara.brickId, sara.id);
      await proposeRule({ botId: sara.brickId, speakerId: sara.id, scope: 'bot', period: 'month', capMicros: 60_000 });
      const first = await startJob({ botId: sara.brickId, personId: sara.id, title: 'Make the report', startKey: 'key-first-1' }, NOW);
      expect(first).toMatchObject({ ok: true });
      const jobId = first.ok ? first.job.id : '';
      // The first start's own room is the whole cap now: the pre-check the route makes before a start still lets the same key through, and the start answers the job it made
      expect(await ownerSpendAllowed(sara.brickId, sara.id, 'computer', NOW, null, 'key-first-1')).toEqual({ ok: true });
      const again = await startJob({ botId: sara.brickId, personId: sara.id, title: 'Make the report', startKey: 'key-first-1' }, NOW);
      expect(again.ok && again.job.id).toBe(jobId);
      expect(await prisma.computerJob.count({ where: { botId: sara.brickId } })).toBe(1);
      // A key that has no job gets the rule as before, and so does no key; another person's key never exempts
      expect(await ownerSpendAllowed(sara.brickId, sara.id, 'computer', NOW, null, 'key-new-2')).toMatchObject({ ok: false, why: 'cap' });
      expect(await ownerSpendAllowed(sara.brickId, sara.id, 'computer', NOW, null, null)).toMatchObject({ ok: false, why: 'cap' });
      const omar = await person('omar');
      expect(await ownerSpendAllowed(sara.brickId, omar.id, 'computer', NOW, null, 'key-first-1')).toEqual({ ok: true });
    });

    it('a queued job for a run, asked again after a rule is said, is refused with the rule’s words and taken away, not reported as started', async () => {
      const sara = await person('sara');
      await giveComputer(sara.brickId, sara.id);
      await proposeRule({ botId: sara.brickId, speakerId: sara.id, scope: 'bot', period: 'month', capMicros: 10_000 });
      const item = await prisma.brickItem.create({ data: { ownerId: sara.id, botId: sara.brickId, kind: 'goal', words: 'Make the report', outcome: 'Done', cadence: { type: 'none' }, timeZone: 'Asia/Kuwait', computer: true } as never });
      const run = await prisma.brickItemRun.create({ data: { itemId: item.id, dueAt: NOW, revision: 1, leaseUntil: new Date(NOW.getTime() + 600_000) } });
      await prisma.computerJob.create({ data: { botId: sara.brickId, personId: sara.id, title: 'Report', status: 'queued', runId: run.id } });
      const again = await startJob({ botId: sara.brickId, personId: sara.id, title: 'Report', runId: run.id }, NOW);
      expect(again).toEqual({ ok: false, reason: 'rule', words: expect.stringContaining('No more than $0.01 a month') });
      expect(await prisma.computerJob.count({ where: { botId: sara.brickId } })).toBe(0);
    });

    it('a second ask for a run, made while the first is being refused by a rule, gets the same rule words: never "started" and never "controls not set up"', async () => {
      const sara = await person('sara');
      await giveComputer(sara.brickId, sara.id);
      await proposeRule({ botId: sara.brickId, speakerId: sara.id, scope: 'bot', period: 'month', capMicros: 10_000 });
      const item = await prisma.brickItem.create({ data: { ownerId: sara.id, botId: sara.brickId, kind: 'goal', words: 'Make the report', outcome: 'Done', cadence: { type: 'none' }, timeZone: 'Asia/Kuwait', computer: true } as never });
      // The job the first ask has just stopped for the rule, not yet taken away
      const run = await prisma.brickItemRun.create({ data: { itemId: item.id, dueAt: NOW, revision: 1, leaseUntil: new Date(NOW.getTime() + 600_000) } });
      await prisma.computerJob.create({ data: { botId: sara.brickId, personId: sara.id, title: 'Report', status: 'stopped', endedBy: 'rule', endedAt: NOW, runId: run.id } });
      expect(await startJob({ botId: sara.brickId, personId: sara.id, title: 'Report', runId: run.id }, NOW)).toEqual({ ok: false, reason: 'rule', words: expect.stringContaining('No more than $0.01 a month') });
      expect(await prisma.computerJob.count({ where: { botId: sara.brickId } })).toBe(0);
      // Then the real thing, many times: two asks at once for one run are both the rule's refusal, whichever got there first
      for (let round = 0; round < 15; round++) {
        const again = await prisma.brickItemRun.create({ data: { itemId: item.id, dueAt: new Date(NOW.getTime() + (round + 1) * 60_000), revision: 1, leaseUntil: new Date(NOW.getTime() + 600_000) } });
        const ask = () => startJob({ botId: sara.brickId, personId: sara.id, title: 'Report', runId: again.id }, NOW);
        const answers = await Promise.all([ask(), ask(), ask()]);
        for (const answer of answers) expect(answer).toEqual({ ok: false, reason: 'rule', words: expect.stringContaining('No more than $0.01 a month') });
      }
      expect(await prisma.computerJob.count({ where: { botId: sara.brickId } })).toBe(0);
    });

    it('a replay for a run whose job a task rule has just stopped gets that rule’s words, not the generic ones', async () => {
      const sara = await person('sara');
      await giveComputer(sara.brickId, sara.id);
      const item = await prisma.brickItem.create({ data: { ownerId: sara.id, botId: sara.brickId, kind: 'goal', words: 'Make the report', outcome: 'Done', cadence: { type: 'none' }, timeZone: 'Asia/Kuwait', computer: true } as never });
      const run = await prisma.brickItemRun.create({ data: { itemId: item.id, dueAt: NOW, revision: 1, leaseUntil: new Date(NOW.getTime() + 600_000) } });
      const stopped = await prisma.computerJob.create({ data: { botId: sara.brickId, personId: sara.id, title: 'Report', status: 'stopped', endedBy: 'rule', endedAt: NOW, runId: run.id } });
      const made = await proposeRule({ botId: sara.brickId, speakerId: sara.id, scope: 'task', taskKey: stopped.id, period: 'task', capMicros: 10_000 });
      expect(made.ok).toBe(true);
      const again = await startJob({ botId: sara.brickId, personId: sara.id, title: 'Report', runId: run.id }, NOW);
      expect(again).toMatchObject({ ok: false, reason: 'rule' });
      expect(again.ok === false && 'words' in again && again.words).not.toBe('A rule you said stopped this job');
      expect(await prisma.computerJob.count({ where: { botId: sara.brickId } })).toBe(0);
    });

    it('a job that ran and was stopped later by a rule is never removed when its run is asked for again: it is over, returned as it stands', async () => {
      const sara = await person('sara');
      await giveComputer(sara.brickId, sara.id);
      await proposeRule({ botId: sara.brickId, speakerId: sara.id, scope: 'bot', period: 'month', capMicros: 10_000 });
      const item = await prisma.brickItem.create({ data: { ownerId: sara.id, botId: sara.brickId, kind: 'goal', words: 'Make the report', outcome: 'Done', cadence: { type: 'none' }, timeZone: 'Asia/Kuwait', computer: true } as never });
      const run = await prisma.brickItemRun.create({ data: { itemId: item.id, dueAt: NOW, revision: 1, leaseUntil: new Date(NOW.getTime() + 600_000) } });
      const ran = await prisma.computerJob.create({ data: { botId: sara.brickId, personId: sara.id, title: 'Report', status: 'stopped', endedBy: 'rule', startedAt: NOW, endedAt: NOW, runId: run.id } });
      const again = await startJob({ botId: sara.brickId, personId: sara.id, title: 'Report', runId: run.id }, NOW);
      expect(again).toMatchObject({ ok: true, job: { id: ran.id, status: 'stopped' } });
      expect(await prisma.computerJob.count({ where: { id: ran.id } })).toBe(1);
    });

    it('through the route: what is left is above the first millionth but under a stretch of room, so the pre-check passes and the start itself is refused, still with the rule’s words', async () => {
      const sara = await person('sara');
      await giveComputer(sara.brickId, sara.id);
      await proposeRule({ botId: sara.brickId, speakerId: sara.id, scope: 'bot', period: 'month', capMicros: 10_000 });
      const body = await (await postJob(json('/x', 'POST', { userId: sara.uuid, title: 'Make the report' }), ctx(sara.brickId))).json();
      expect(body).toEqual({ ok: false, reason: 'rule', rule: { id: null, why: null, leftMicros: null, words: expect.stringContaining('No more than $0.01 a month') } });
      expect(await prisma.computerJob.count({ where: { botId: sara.brickId } })).toBe(0);
    });

    it('through the route: a replayed start for a run whose job is still queued gets the same refusal with the words, and no job is left', async () => {
      const sara = await person('sara');
      await giveComputer(sara.brickId, sara.id);
      await proposeRule({ botId: sara.brickId, speakerId: sara.id, scope: 'bot', period: 'month', capMicros: 10_000 });
      const item = await prisma.brickItem.create({ data: { ownerId: sara.id, botId: sara.brickId, kind: 'goal', words: 'Make the report', outcome: 'Done', cadence: { type: 'none' }, timeZone: 'Asia/Kuwait', computer: true } as never });
      const run = await prisma.brickItemRun.create({ data: { itemId: item.id, dueAt: NOW, revision: 1, leaseUntil: new Date(NOW.getTime() + 600_000) } });
      await prisma.computerJob.create({ data: { botId: sara.brickId, personId: sara.id, title: 'Report', status: 'queued', runId: run.id } });
      const body = await (await postJob(json('/x', 'POST', { userId: sara.uuid, title: 'Report', runId: run.id }), ctx(sara.brickId))).json();
      expect(body).toEqual({ ok: false, reason: 'rule', rule: { id: null, why: null, leftMicros: null, words: expect.stringContaining('No more than $0.01 a month') } });
      expect(await prisma.computerJob.count({ where: { botId: sara.brickId } })).toBe(0);
    });

    it('a model call inside a running job that a rule does not allow is refused as the rule, with its words, not as "pool"', async () => {
      const sara = await person('sara');
      await giveComputer(sara.brickId, sara.id);
      // The job holds 60,000 of the 100,000; a call asking 50,000 more does not fit under the rule
      await proposeRule({ botId: sara.brickId, speakerId: sara.id, scope: 'bot', period: 'month', capMicros: 100_000 });
      const started = await startJob({ botId: sara.brickId, personId: sara.id, title: 'Long job' }, NOW);
      if (!started.ok) throw new Error(`not started: ${started.reason}`);
      const minted = await mintJobToken(started.job.id, 'model', NOW);
      if (!minted.ok) throw new Error('no key');
      const refused = await authorizeModelCall({ token: minted.token, callId: 'call-1', estimateMicros: 50_000, payer: 'universe' }, NOW);
      expect(refused).toEqual({ ok: false, reason: 'rule', ruleId: expect.any(String), why: 'cap', leftMicros: 40_000, words: expect.stringContaining('No more than $0.10 a month') });
      // Nothing was held for it, and the job pauses as "rule" (as a refused renewal pauses it): its key is no longer good, so no call goes after it
      expect(await prisma.meterReservation.count({ where: { jobId: started.job.id, reservationKey: { contains: 'call' } } })).toBe(0);
      expect(await prisma.computerJob.findUniqueOrThrow({ where: { id: started.job.id } })).toMatchObject({ status: 'queued', queuedFor: 'paused', pausedWhy: 'rule', endedBy: null });
      expect(await authorizeModelCall({ token: minted.token, callId: 'call-2', estimateMicros: 30_000, payer: 'universe' }, NOW)).toEqual({ ok: false, reason: 'refused' });
    });

    it('a try refused by a rule leaves alone a job another try put on the machine at the same moment', async () => {
      const sara = await person('sara');
      await giveComputer(sara.brickId, sara.id);
      await proposeRule({ botId: sara.brickId, speakerId: sara.id, scope: 'bot', period: 'month', capMicros: 10_000 });
      // The other try claims the job just before this one hears the rule's refusal
      const reserve = reserveRoom as jest.MockedFunction<typeof reserveRoom>;
      const real = jest.requireActual('@/lib/meter-allowance').reserveRoom as typeof reserveRoom;
      reserve.mockImplementationOnce(async (input, at) => {
        await prisma.computerJob.updateMany({ where: { botId: sara.brickId, status: 'queued' }, data: { status: 'running', reservationKey: 'other-try', startedAt: NOW, stretchStarted: NOW } });
        return real(input, at);
      });
      const started = await startJob({ botId: sara.brickId, personId: sara.id, title: 'Make the report' }, NOW);
      expect(started).toMatchObject({ ok: true, job: { status: 'running' } });
      expect(await prisma.computerJob.findMany({ where: { botId: sara.brickId }, select: { status: true, endedBy: true } })).toEqual([{ status: 'running', endedBy: null }]);
    });

    it('counts a model call with no price at the room it held, never as nothing', async () => {
      const sara = await person('sara');
      await giveComputer(sara.brickId, sara.id);
      await proposeRule({ botId: sara.brickId, speakerId: sara.id, scope: 'bot', period: 'month', capMicros: 100_000 });
      const started = await startJob({ botId: sara.brickId, personId: sara.id, title: 'Long job' }, NOW);
      if (!started.ok) throw new Error(`not started: ${started.reason}`);
      const minted = await mintJobToken(started.job.id, 'model', NOW);
      if (!minted.ok) throw new Error('no key');
      const call = await authorizeModelCall({ token: minted.token, callId: 'unknown-1', estimateMicros: 30_000, payer: 'universe' }, NOW);
      expect(call).toMatchObject({ ok: true, reservedMicros: 30_000 });
      // The call ran and its price is not known: its room settles, and its event has no cost
      expect(await settleModelCall(started.job.id, 'unknown-1', { costMicros: null, basis: 'unknown', payer: { kind: 'universe' }, route: 'universe-ai' }, NOW)).toEqual({ ok: true });
      // The job holds 60,000 and the call took 30,000: 10,000 is left, not 40,000
      expect(await checkSpend({ payerPersonId: sara.id, botId: sara.brickId, taskKey: null, chargeClass: 'computer', amountMicros: 10_001 }, NOW)).toMatchObject({ ok: false, leftMicros: 10_000 });
      expect(await checkSpend({ payerPersonId: sara.id, botId: sara.brickId, taskKey: null, chargeClass: 'computer', amountMicros: 10_000 }, NOW)).toEqual({ ok: true });
    });

    it('does not count a model call on the owner\'s own key against a cap on the platform credit', async () => {
      const sara = await person('sara');
      await giveComputer(sara.brickId, sara.id);
      await proposeRule({ botId: sara.brickId, speakerId: sara.id, scope: 'bot', period: 'month', capMicros: 100_000 });
      const started = await startJob({ botId: sara.brickId, personId: sara.id, title: 'Long job' }, NOW);
      if (!started.ok) throw new Error(`not started: ${started.reason}`);
      const minted = await mintJobToken(started.job.id, 'model', NOW);
      if (!minted.ok) throw new Error('no key');
      // The call ran on her own key and cost $0.50: no room was taken, and her credit paid none of it
      expect(await authorizeModelCall({ token: minted.token, callId: 'own-1', estimateMicros: 500_000, payer: 'own-key' }, NOW)).toMatchObject({ ok: true, reservedMicros: null });
      expect(await settleModelCall(started.job.id, 'own-1', { costMicros: 500_000, basis: 'measured', payer: { kind: 'person', personId: sara.id }, route: 'own-key' }, NOW)).toEqual({ ok: true });
      // Only the job's own held room (60,000) counts: 40,000 is left under 100,000
      expect(await checkSpend({ payerPersonId: sara.id, botId: sara.brickId, taskKey: null, chargeClass: 'computer', amountMicros: 40_000 }, NOW)).toEqual({ ok: true });
      expect(await checkSpend({ payerPersonId: sara.id, botId: sara.brickId, taskKey: null, chargeClass: 'computer', amountMicros: 40_001 }, NOW)).toMatchObject({ ok: false, leftMicros: 40_000 });
    });

    it('a job that is running when a rule stops more room pauses as "rule", saying so, not as "our room is used up"', async () => {
      const sara = await person('sara');
      await giveComputer(sara.brickId, sara.id);
      const made = await proposeRule({ botId: sara.brickId, speakerId: sara.id, scope: 'bot', period: 'month', capMicros: 100_000 });
      if (!made.ok) throw new Error('not made');
      const started = await startJob({ botId: sara.brickId, personId: sara.id, title: 'Long job' }, NOW);
      if (!started.ok) throw new Error(`not started: ${started.reason}`);
      expect(started.job.status).toBe('running');
      await prisma.meterReservation.updateMany({ where: { jobId: started.job.id }, data: { createdAt: NOW } });
      // 60,000 is held. A minute in, the job can still cost 66,000 by the end of its lease: that fits
      expect(await renewJob(started.job.id, new Date(NOW.getTime() + 60_000))).toMatchObject({ ok: true });
      // Ten minutes in it could cost 120,000, which is over 100,000
      const renewed = await renewJob(started.job.id, new Date(NOW.getTime() + 600_000));
      expect(renewed).toEqual({ ok: false, reason: 'paused', why: 'rule' });
      const paused = await prisma.computerJob.findUnique({ where: { id: started.job.id } });
      expect(paused).toMatchObject({ status: 'queued', queuedFor: 'paused', pausedWhy: 'rule', endedBy: null });
    });

    describe('what the payer reads on the receipt of a job stopped at their spending rule (GPT observation 2)', () => {
      /** A job that ran, then stopped at a rule the person said, with its receipt closed the way the bot server closes it ("done"). A rule now PAUSES a running job; a job ended at a rule (before that, or by the
       * refusal's ending path) still reads this way, so it is ended here through that path directly. */
      async function stoppedAtRule(title: string) {
        const sara = await person('sara');
        await giveComputer(sara.brickId, sara.id);
        const made = await proposeRule({ botId: sara.brickId, speakerId: sara.id, scope: 'bot', period: 'month', capMicros: 100_000 });
        if (!made.ok) throw new Error('not made');
        const started = await startJob({ botId: sara.brickId, personId: sara.id, title }, NOW);
        if (!started.ok) throw new Error(`not started: ${started.reason}`);
        await openReceipt({ botId: sara.brickId, personId: sara.id, taskKey: started.job.id, title, category: 'computer' }, NOW);
        await prisma.meterReservation.updateMany({ where: { jobId: started.job.id }, data: { createdAt: NOW } });
        expect(await renewJob(started.job.id, new Date(NOW.getTime() + 60_000))).toMatchObject({ ok: true });
        await stopJobForRefusal(started.job.id, { reason: 'rule', words: 'No more than $0.10 a month' }, new Date(NOW.getTime() + 600_000));
        expect(await prisma.computerJob.findUniqueOrThrow({ where: { id: started.job.id } })).toMatchObject({ status: 'stopped', endedBy: 'rule', startedAt: expect.any(Date) });
        await closeReceipt({ botId: sara.brickId, taskKey: started.job.id, personId: sara.id, state: 'done' }, new Date(NOW.getTime() + 601_000));
        return { sara, jobId: started.job.id };
      }

      it('says "Stopped at your spending rule" and never Done: starting a computer is not proof that it finished', async () => {
        const { sara, jobId } = await stoppedAtRule('Make the report');
        // The stored receipt does not say done either
        expect((await prisma.taskReceipt.findFirstOrThrow({ where: { taskKey: jobId } })).outcome).not.toBe('done');
        const [item, ...rest] = (await activityFor(sara.id)).filter((one) => one.title === 'Make the report');
        expect(rest).toEqual([]);
        expect(item).toMatchObject({ state: 'done', outcome: 'stopped', outcomeText: STOPPED_AT_RULE, actions: [] });
        expect(item.outcomeText).not.toBe(OUTCOME_WORDS.done);
        expect(item.outcomeNote).toMatch(/^It stopped before it finished, and nothing was confirmed as done\./);
        // Without a receipt of its own (the job alone) it reads the same
        await prisma.taskReceipt.deleteMany({ where: { taskKey: jobId } });
        expect((await activityFor(sara.id)).find((one) => one.title === 'Make the report')).toMatchObject({ outcome: 'stopped', outcomeText: STOPPED_AT_RULE });
      });

      it('verified work and the computer’s usage are shown apart: a Gmail that went out is partly done with its own charge, and the rule stop is still said', async () => {
        const { sara, jobId } = await stoppedAtRule('Mail then stopped');
        const run = await prisma.instantRun.create({
          data: { runKey: `k-${randomUUID()}`, botId: sara.brickId, personId: sara.id, taskKey: jobId, toolSlug: 'GMAIL_SEND_EMAIL', toolkit: 'gmail', argsHash: `h-${randomUUID().slice(0, 6)}`, priceVersion: 'v', topMicros: BigInt(10_000), holdMicros: BigInt(10_000), state: 'succeeded', customerState: 'charged', customerMicros: BigInt(9_000), providerUserId: `u-${randomUUID().slice(0, 6)}` } as never,
        });
        await prisma.meterEvent.create({
          data: { eventId: `instant:${run.id}`, kind: 'app_use', pool: 'chat', occurredAt: NOW, personKey: `person:${sara.id}`, personId: sara.id, botId: sara.brickId, brick: true, payerKind: 'universe', route: 'instant', jobId: null, quantity: BigInt(1), unit: 'use', costMicros: BigInt(7_000), basis: 'measured', detail: { instant: true, taskKey: jobId, runId: run.id, app: 'gmail', customerMicros: 9_000 } } as never,
        });
        const { settleReceipt } = await import('@/lib/task-receipts');
        await settleReceipt({ botId: sara.brickId, personId: sara.id, taskKey: jobId }, new Date(NOW.getTime() + 700_000));
        const item = (await activityFor(sara.id)).find((one) => one.title === 'Mail then stopped');
        expect(item).toMatchObject({ outcome: 'partial', outcomeText: OUTCOME_WORDS.partial });
        expect(item?.actions).toEqual([{ label: 'gmail', outcome: 'worked', text: 'Gmail · worked', takenText: null, amountMicros: 9_000 }]);
        expect(item?.outcomeNote).toContain('The computer stopped at your spending rule.');
        expect(item?.outcomeNote).toContain('Gmail charged $0.009.');
      });
    });

    describe('whatever stopped a job before it finished, the receipt and the Brick’s report never say done (Opus R1b)', () => {
      const LATER = new Date(NOW.getTime() + 86_400_000);
      /** A job that ran and was then ended as `stopped` by `endedBy`, its receipt closed the way the bot server closes it ("done"). */
      async function stoppedBy(endedBy: string, title: string) {
        const sara = await person('sara');
        await giveComputer(sara.brickId, sara.id);
        const started = await startJob({ botId: sara.brickId, personId: sara.id, title }, NOW);
        if (!started.ok) throw new Error(`not started: ${started.reason}`);
        await openReceipt({ botId: sara.brickId, personId: sara.id, taskKey: started.job.id, title, category: 'computer' }, NOW);
        await prisma.computerJob.update({ where: { id: started.job.id }, data: { status: 'stopped', endedBy, startedAt: NOW, endedAt: new Date(NOW.getTime() + 60_000) } });
        await closeReceipt({ botId: sara.brickId, taskKey: started.job.id, personId: sara.id, state: 'done' }, new Date(NOW.getTime() + 61_000));
        return { sara, jobId: started.job.id };
      }

      it.each([
        // Our own capacity cut-off is given back (the #1024 rule), so its receipt is refunded and says so; the others are the person's and stay as they were
        ['rule', 'done', STOPPED_AT_RULE, 'rule'],
        ['allowance', 'done', 'Stopped: your computer time ran out', 'month'],
        ['person', 'done', 'Stopped by you', null],
        ['pool', 'refunded', 'Stopped: our computers were busy, and its time was given back', 'failed'],
        // Sentry on #1025: the computer turned off or the Brick deleted ends a job that ran as `stopped` too. Such a job did not finish, so its receipt is not done either, and what the person reads is the stopped line (never "It didn't finish"); Brick says nothing (they did it)
        ['off', 'done', OUTCOME_WORDS.stopped, null],
        ['deleted', 'done', OUTCOME_WORDS.stopped, null],
      ])('stopped by %s: the receipt is %s and says "%s", and the report kind is %s, never done', async (endedBy, state, words, kind) => {
        const { sara, jobId } = await stoppedBy(endedBy, `Stopped by ${endedBy}`);
        const item = (await activityFor(sara.id)).find((one) => one.title === `Stopped by ${endedBy}`);
        expect(item).toMatchObject({ state, outcome: 'stopped', outcomeText: words });
        expect(item?.outcomeText).not.toBe(OUTCOME_WORDS.done);
        // A job we cut off ourselves is given back, so it ran nothing for the person: its stored word stays the bot server's, and what Activity and the report say is put right at read time (refunded, above). The others ran, so their stored outcome is already not done
        if (endedBy !== 'pool') expect((await prisma.taskReceipt.findFirstOrThrow({ where: { taskKey: jobId } })).outcome).not.toBe('done');
        const reports = (await reportsToTell(50, LATER)).filter((report) => report.jobId === jobId);
        expect(reports.map((report) => report.kind)).toEqual(kind === null ? [] : [kind]);
        expect(reports.map((report) => report.kind)).not.toContain('done');
      });
    });

    it('a model call a rule refuses pauses the job right there as "rule", so a later "failed, ours" from the runner changes nothing and nothing is given back', async () => {
      const sara = await person('sara');
      await giveComputer(sara.brickId, sara.id);
      const made = await proposeRule({ botId: sara.brickId, speakerId: sara.id, scope: 'bot', period: 'month', capMicros: 100_000 });
      if (!made.ok) throw new Error('not made');
      const started = await startJob({ botId: sara.brickId, personId: sara.id, title: 'Long job' }, NOW);
      if (!started.ok) throw new Error(`not started: ${started.reason}`);
      const minted = await mintJobToken(started.job.id, 'model', NOW);
      if (!minted.ok) throw new Error('no key');
      // 60,000 is the job's own room; a call for 30,000 fits under 100,000, and the next for 30,000 does not
      expect(await authorizeModelCall({ token: minted.token, callId: 'c1', estimateMicros: 30_000, payer: 'universe' }, NOW)).toMatchObject({ ok: true });
      await settleModelCall(started.job.id, 'c1', { costMicros: 30_000, basis: 'measured', payer: { kind: 'universe' }, route: 'universe-ai' }, NOW);
      expect(await authorizeModelCall({ token: minted.token, callId: 'c2', estimateMicros: 30_000, payer: 'universe' }, NOW)).toMatchObject({ ok: false, reason: 'rule' });
      expect(await prisma.computerJob.findUniqueOrThrow({ where: { id: started.job.id } })).toMatchObject({ status: 'queued', queuedFor: 'paused', pausedWhy: 'rule', endedBy: null });
      await finishJob(started.job.id, 'failed', NOW, 'Three turns failed', 'ours');
      expect(await prisma.computerJob.findUniqueOrThrow({ where: { id: started.job.id } })).toMatchObject({ status: 'queued', queuedFor: 'paused', pausedWhy: 'rule', endedBy: null });
      expect(await prisma.meterEvent.findUniqueOrThrow({ where: { eventId: `computer:${started.job.id}:call:c1` } })).toMatchObject({ personKey: `person:${sara.id}`, personId: sara.id });
    });
  });

  describe('a job whose time the books could not take (the $1 rule)', () => {
    const env = process.env.COMPUTER_PROVIDER;
    const record = meter.recordMeterEvent as jest.Mock;
    beforeAll(() => {
      process.env.COMPUTER_PROVIDER = 'fake';
      setComputerProviderForTests(new FakeComputerProvider());
    });
    afterAll(() => {
      setComputerProviderForTests(null);
      process.env.COMPUTER_PROVIDER = env;
    });
    afterEach(() => record.mockImplementation(actualRecord));
    const ask = (sara: { id: string; brickId: string }, micros: number, at: Date) => checkSpend({ payerPersonId: sara.id, botId: sara.brickId, taskKey: null, chargeClass: 'computer', amountMicros: micros }, at);
    const minutes = (count: number) => new Date(NOW.getTime() + count * 60_000);

    it('a five-minute job of $0.03 whose event is missing is counted by the next paid step all through settlement and repair: $0.97 passes and one millionth more is refused, before and after', async () => {
      const sara = await person('sara');
      await giveComputer(sara.brickId, sara.id);
      expect((await proposeRule({ botId: sara.brickId, speakerId: sara.id, scope: 'person', period: 'month', capMicros: 1_000_000 })).ok).toBe(true);
      const started = await startJob({ botId: sara.brickId, personId: sara.id, title: 'Make the report' }, NOW);
      if (!started.ok) throw new Error(`not started: ${started.reason}`);
      // The books refuse the write of its time (the reporting outage): the room still settles
      record.mockRejectedValue(new Error('books down'));
      await finishJob(started.job.id, 'done', minutes(5));
      expect(await prisma.meterEvent.count({ where: { eventId: `computer:${started.job.id}:time` } })).toBe(0);
      expect(await prisma.meterReservation.findFirstOrThrow({ where: { jobId: started.job.id } })).toMatchObject({ state: 'settled', settledMicros: BigInt(30_000) });
      // During settlement: the $0.03 is seen although its event is not in the books
      expect(await ask(sara, 970_000, minutes(6))).toEqual({ ok: true });
      expect(await ask(sara, 970_001, minutes(6))).toMatchObject({ ok: false, why: 'cap', leftMicros: 970_000 });
      // A sweep while the books are still down changes nothing
      await sweepComputers(minutes(10));
      expect(await prisma.meterEvent.count({ where: { eventId: `computer:${started.job.id}:time` } })).toBe(0);
      expect(await ask(sara, 970_000, minutes(10))).toEqual({ ok: true });
      expect(await ask(sara, 970_001, minutes(10))).toMatchObject({ ok: false, why: 'cap', leftMicros: 970_000 });
      // The books come back and the sweep writes the event: the same answers, and the $0.03 is counted once (never as the room and as the event)
      record.mockImplementation(actualRecord);
      await sweepComputers(minutes(11));
      expect(await prisma.meterEvent.count({ where: { eventId: `computer:${started.job.id}:time` } })).toBe(1);
      expect(await ask(sara, 970_000, minutes(12))).toEqual({ ok: true });
      expect(await ask(sara, 970_001, minutes(12))).toMatchObject({ ok: false, why: 'cap', leftMicros: 970_000 });
      // Another sweep writes nothing twice
      await sweepComputers(minutes(13));
      expect(await prisma.meterEvent.count({ where: { eventId: `computer:${started.job.id}:time` } })).toBe(1);
      expect(await ask(sara, 970_001, minutes(14))).toMatchObject({ ok: false, why: 'cap', leftMicros: 970_000 });
    });

    it('a room left held when its job ended is settled at what the job ran when it lapses, never given back: the time is counted between the room and the books', async () => {
      const sara = await person('sara');
      await giveComputer(sara.brickId, sara.id);
      expect((await proposeRule({ botId: sara.brickId, speakerId: sara.id, scope: 'person', period: 'month', capMicros: 1_000_000 })).ok).toBe(true);
      const started = await startJob({ botId: sara.brickId, personId: sara.id, title: 'Make the report' }, NOW);
      if (!started.ok) throw new Error(`not started: ${started.reason}`);
      // Neither the time nor the closing of its room gets through when it ends
      record.mockRejectedValue(new Error('books down'));
      (settleRoom as jest.Mock).mockRejectedValueOnce(new Error('books down'));
      await finishJob(started.job.id, 'done', minutes(5));
      expect(await prisma.meterReservation.findFirstOrThrow({ where: { jobId: started.job.id } })).toMatchObject({ state: 'held' });
      expect(await prisma.meterEvent.count({ where: { eventId: `computer:${started.job.id}:time` } })).toBe(0);
      // The room lapses (ten minutes) and the sweep closes it while the books are still down: at the $0.03 it ran, not given back
      await sweepComputers(minutes(11));
      expect(await prisma.meterReservation.findFirstOrThrow({ where: { jobId: started.job.id } })).toMatchObject({ state: 'settled', settledMicros: BigInt(30_000) });
      expect(await ask(sara, 970_000, minutes(12))).toEqual({ ok: true });
      expect(await ask(sara, 970_001, minutes(12))).toMatchObject({ ok: false, why: 'cap', leftMicros: 970_000 });
      // The books come back: its time is written once, at the same $0.03, and the answers do not move
      record.mockImplementation(actualRecord);
      await sweepComputers(minutes(13));
      expect(await prisma.meterEvent.findMany({ where: { eventId: `computer:${started.job.id}:time` }, select: { costMicros: true } })).toEqual([{ costMicros: BigInt(30_000) }]);
      expect(await ask(sara, 970_000, minutes(14))).toEqual({ ok: true });
      expect(await ask(sara, 970_001, minutes(14))).toMatchObject({ ok: false, why: 'cap', leftMicros: 970_000 });
    });

    describe('a lapsed room of an ended job is not settled while its files are still being handed over', () => {
      // The job ran 5 minutes ($0.03) and ended, its room left held with the books down; the hand-over adds its seconds to the job's time and settles the room itself
      const endedWithRoomHeld = async () => {
        const sara = await person('sara');
        await giveComputer(sara.brickId, sara.id);
        expect((await proposeRule({ botId: sara.brickId, speakerId: sara.id, scope: 'person', period: 'month', capMicros: 1_000_000 })).ok).toBe(true);
        const started = await startJob({ botId: sara.brickId, personId: sara.id, title: 'Make the report' }, NOW);
        if (!started.ok) throw new Error(`not started: ${started.reason}`);
        record.mockRejectedValue(new Error('books down'));
        (settleRoom as jest.Mock).mockRejectedValueOnce(new Error('books down'));
        await finishJob(started.job.id, 'done', minutes(5));
        expect(await prisma.meterReservation.findFirstOrThrow({ where: { jobId: started.job.id } })).toMatchObject({ state: 'held' });
        return { sara, jobId: started.job.id };
      };
      const room = (jobId: string) => prisma.meterReservation.findFirstOrThrow({ where: { jobId } });

      it('a hand-over beating for this job keeps the room held; once the beat is stale the room is settled at what the job ran', async () => {
        const { jobId } = await endedWithRoomHeld();
        await prisma.computerJob.update({ where: { id: jobId }, data: { handOverAliveAt: new Date(minutes(11).getTime() - 5_000) } });
        await sweepComputers(minutes(11));
        expect(await room(jobId)).toMatchObject({ state: 'held' });
        // The beat is older than HAND_OVER_ALIVE_MS: the hand-over was abandoned, so the room is settled at what it ran
        await sweepComputers(new Date(minutes(11).getTime() + HAND_OVER_ALIVE_MS + 1_000));
        expect(await room(jobId)).toMatchObject({ state: 'settled', settledMicros: BigInt(30_000) });
      });

      it('the machine’s files being claimed keeps the room held; once the claim is stale the room is settled at what the job ran', async () => {
        const { sara, jobId } = await endedWithRoomHeld();
        await prisma.brickComputer.update({ where: { botId: sara.brickId }, data: { filesClaimedAt: minutes(10) } });
        await sweepComputers(minutes(11));
        expect(await room(jobId)).toMatchObject({ state: 'held' });
        await sweepComputers(new Date(minutes(10).getTime() + HAND_OVER_LATEST_MS + 1_000));
        expect(await room(jobId)).toMatchObject({ state: 'settled', settledMicros: BigInt(30_000) });
      });

      it('a job with no hand-over under way is settled at once, as before', async () => {
        const { jobId } = await endedWithRoomHeld();
        await sweepComputers(minutes(11));
        expect(await room(jobId)).toMatchObject({ state: 'settled', settledMicros: BigInt(30_000) });
      });
    });

    it('the sweep that writes a job’s missing time closes its room at the same time, so the room is never left held beside an event', async () => {
      const sara = await person('sara');
      await giveComputer(sara.brickId, sara.id);
      expect((await proposeRule({ botId: sara.brickId, speakerId: sara.id, scope: 'person', period: 'month', capMicros: 1_000_000 })).ok).toBe(true);
      const started = await startJob({ botId: sara.brickId, personId: sara.id, title: 'Make the report' }, NOW);
      if (!started.ok) throw new Error(`not started: ${started.reason}`);
      // Renewed at minute 4, so its room does not lapse before the sweep that repairs it
      expect(await renewJob(started.job.id, minutes(4))).toMatchObject({ ok: true });
      record.mockRejectedValue(new Error('books down'));
      (settleRoom as jest.Mock).mockRejectedValueOnce(new Error('books down'));
      await finishJob(started.job.id, 'done', minutes(5));
      expect(await prisma.meterReservation.findFirstOrThrow({ where: { jobId: started.job.id } })).toMatchObject({ state: 'held' });
      record.mockImplementation(actualRecord);
      await sweepComputers(minutes(11));
      expect(await prisma.meterEvent.count({ where: { eventId: `computer:${started.job.id}:time` } })).toBe(1);
      expect(await prisma.meterReservation.findFirstOrThrow({ where: { jobId: started.job.id } })).toMatchObject({ state: 'settled', settledMicros: BigInt(30_000) });
      expect(await ask(sara, 970_000, minutes(12))).toEqual({ ok: true });
      expect(await ask(sara, 970_001, minutes(12))).toMatchObject({ ok: false, why: 'cap', leftMicros: 970_000 });
    });

    it('a job that crossed the end of a month and whose time is unwritten counts in the new month only by the part that ran in it, before and after repair', async () => {
      const sara = await person('sara');
      await giveComputer(sara.brickId, sara.id);
      expect((await proposeRule({ botId: sara.brickId, speakerId: sara.id, scope: 'person', period: 'month', capMicros: 1_000_000 })).ok).toBe(true);
      // 23:55 to 00:05: 5 minutes in each month, $0.006 a minute
      const started = await startJob({ botId: sara.brickId, personId: sara.id, title: 'Make the report' }, new Date('2026-10-31T23:55:00Z'));
      if (!started.ok) throw new Error(`not started: ${started.reason}`);
      record.mockRejectedValue(new Error('books down'));
      await finishJob(started.job.id, 'done', new Date('2026-11-01T00:05:00Z'));
      expect(await prisma.meterEvent.count({ where: { eventId: `computer:${started.job.id}:time` } })).toBe(0);
      const later = new Date('2026-11-01T00:20:00Z');
      expect(await ask(sara, 970_000, later)).toEqual({ ok: true });
      expect(await ask(sara, 970_001, later)).toMatchObject({ ok: false, why: 'cap', leftMicros: 970_000 });
      record.mockImplementation(actualRecord);
      await sweepComputers(new Date('2026-11-01T00:30:00Z'));
      expect(await prisma.meterEvent.count({ where: { eventId: `computer:${started.job.id}:time` } })).toBe(1);
      expect(await ask(sara, 970_000, later)).toEqual({ ok: true });
      expect(await ask(sara, 970_001, later)).toMatchObject({ ok: false, why: 'cap', leftMicros: 970_000 });
    });

    it('a room the sweep settles after midnight for a job that ended before it counts in the old month only: the event it becomes is written at the job’s end', async () => {
      const sara = await person('sara');
      await giveComputer(sara.brickId, sara.id);
      expect((await proposeRule({ botId: sara.brickId, speakerId: sara.id, scope: 'person', period: 'month', capMicros: 1_000_000 })).ok).toBe(true);
      // 23:53 to 23:58 on the last day of November: $0.03
      const started = await startJob({ botId: sara.brickId, personId: sara.id, title: 'Make the report' }, new Date('2026-11-30T23:53:00Z'));
      if (!started.ok) throw new Error(`not started: ${started.reason}`);
      record.mockRejectedValue(new Error('books down'));
      (settleRoom as jest.Mock).mockRejectedValueOnce(new Error('books down'));
      await finishJob(started.job.id, 'done', new Date('2026-11-30T23:58:00Z'));
      // Its room lapses at 00:03 and the sweep settles it at 00:20 in December, the books still down
      await sweepComputers(new Date('2026-12-01T00:20:00Z'));
      expect(await prisma.meterReservation.findFirstOrThrow({ where: { jobId: started.job.id } })).toMatchObject({ state: 'settled', settledMicros: BigInt(30_000) });
      expect(await prisma.meterEvent.count({ where: { eventId: `computer:${started.job.id}:time` } })).toBe(0);
      // December's cap sees none of it (it ran in November), and November's cap sees all of it
      const december = new Date('2026-12-01T00:30:00Z');
      expect(await ask(sara, 1_000_000, december)).toEqual({ ok: true });
      expect(await ask(sara, 970_000, new Date('2026-11-30T23:59:00Z'))).toEqual({ ok: true });
      expect(await ask(sara, 970_001, new Date('2026-11-30T23:59:00Z'))).toMatchObject({ ok: false, why: 'cap', leftMicros: 970_000 });
      // Written later it is the same: the event is November's
      record.mockImplementation(actualRecord);
      await sweepComputers(new Date('2026-12-01T00:40:00Z'));
      expect((await prisma.meterEvent.findUniqueOrThrow({ where: { eventId: `computer:${started.job.id}:time` } })).occurredAt).toEqual(new Date('2026-11-30T23:58:00Z'));
      expect(await ask(sara, 1_000_000, december)).toEqual({ ok: true });
    });

    it('a renewal taken while the provider’s rate was not known (1 micro of room) does not pull the job’s price down: that stretch is priced by its neighbour', async () => {
      const sara = await person('sara');
      await giveComputer(sara.brickId, sara.id);
      const provider = new FakeComputerProvider();
      setComputerProviderForTests(provider);
      const rate = jest.spyOn(provider, 'microsPerMinute').mockReturnValue(6000);
      try {
        const started = await startJob({ botId: sara.brickId, personId: sara.id, title: 'Make the report' }, NOW);
        if (!started.ok) throw new Error(`not started: ${started.reason}`);
        // The rate is not known at the renewal at minute 4 (it holds 1 micro), and known again when the job ends at minute 8
        rate.mockReturnValue(null);
        expect(await renewJob(started.job.id, minutes(4))).toMatchObject({ ok: true });
        expect((await prisma.meterReservation.findFirstOrThrow({ where: { jobId: started.job.id } })).terms).toEqual([expect.objectContaining({ micros: 60_000 }), expect.objectContaining({ micros: 1 })]);
        rate.mockReturnValue(6000);
        await finishJob(started.job.id, 'done', minutes(8));
        // 8 minutes at 6,000: 48,000 (counting the 1 micro as a price would say about 24,000)
        expect((await prisma.meterEvent.findUniqueOrThrow({ where: { eventId: `computer:${started.job.id}:time` } })).costMicros).toBe(BigInt(48_000));
      } finally {
        rate.mockRestore();
      }
    });

    it('a job that failed on our side is not counted while its time is unwritten: it takes nothing from the person', async () => {
      const sara = await person('sara');
      await giveComputer(sara.brickId, sara.id);
      expect((await proposeRule({ botId: sara.brickId, speakerId: sara.id, scope: 'person', period: 'month', capMicros: 1_000_000 })).ok).toBe(true);
      const started = await startJob({ botId: sara.brickId, personId: sara.id, title: 'Make the report' }, NOW);
      if (!started.ok) throw new Error(`not started: ${started.reason}`);
      record.mockRejectedValue(new Error('books down'));
      // "Ours" is judged from what the relay recorded (a confirmed fault of ours), not from the runner's word alone
      await recordFaults(sara.brickId, started.job.id, [{ turn: 1, callId: 'c-ours-1', kind: 'fault', reason: 'relay_down', source: 'universe-ai', route: 'universe-ai/model-a', at: minutes(4) }]);
      await finishJob(started.job.id, 'failed', minutes(5), 'The machine broke', 'ours', [1]);
      expect(await prisma.meterEvent.count({ where: { eventId: `computer:${started.job.id}:time` } })).toBe(0);
      expect(await ask(sara, 1_000_000, minutes(6))).toEqual({ ok: true });
    });

    it('a job is priced at what its lease was priced at, not at the provider’s rate when it closed, and a month boundary splits it by those prices', async () => {
      const sara = await person('sara');
      await giveComputer(sara.brickId, sara.id);
      expect((await proposeRule({ botId: sara.brickId, speakerId: sara.id, scope: 'person', period: 'month', capMicros: 1_000_000 })).ok).toBe(true);
      const provider = new FakeComputerProvider();
      setComputerProviderForTests(provider);
      const rate = jest.spyOn(provider, 'microsPerMinute').mockReturnValue(6000);
      try {
        // 23:55 on the last day of October at $0.006 a minute; the price doubles at 00:03; it ends at 00:10 (15 minutes: 8 at the old price, 7 at the new)
        const start = new Date('2026-10-31T23:55:00Z');
        const doubled = new Date('2026-11-01T00:03:00Z');
        const end = new Date('2026-11-01T00:10:00Z');
        const started = await startJob({ botId: sara.brickId, personId: sara.id, title: 'Make the report' }, start);
        if (!started.ok) throw new Error(`not started: ${started.reason}`);
        rate.mockReturnValue(12_000);
        expect(await renewJob(started.job.id, doubled)).toMatchObject({ ok: true });
        await finishJob(started.job.id, 'done', end);
        // 8 minutes at 6,000 and 7 at 12,000: 132,000, not the 180,000 the closing rate would give
        const event = await prisma.meterEvent.findUniqueOrThrow({ where: { eventId: `computer:${started.job.id}:time` } });
        expect(event.costMicros).toBe(BigInt(132_000));
        // November's part is what ran from 00:00: 3 minutes at 6,000 and 7 at 12,000 = 102,000 (a split by duration alone would say 88,000)
        expect(await ask(sara, 898_000, new Date('2026-11-01T00:20:00Z'))).toEqual({ ok: true });
        expect(await ask(sara, 898_001, new Date('2026-11-01T00:20:00Z'))).toMatchObject({ ok: false, why: 'cap', leftMicros: 898_000 });
      } finally {
        rate.mockRestore();
      }
    });
  });

  describe('through the bot server’s routes', () => {
    it('POST saves a rule, answers the one question, refuses a guest and someone who does not pay, and GET lists what reaches the Brick', async () => {
      const sara = await person('sara');
      const omar = await person('omar');
      const asked = await (await postRule(json('/x', 'POST', { userId: sara.uuid, scope: 'bot', capMicros: 1_000_000 }), ctx(sara.brickId))).json();
      expect(asked).toMatchObject({ ok: false, reason: 'needs_answer', ask: { question: 'Is $1.00 for each task, each day or each month?' } });
      const saved = await postRule(json('/x', 'POST', { userId: sara.uuid, sayingKey: 'say-1', scope: 'bot', period: 'month', capMicros: 1_000_000 }), ctx(sara.brickId));
      expect(saved.status).toBe(201);
      const again = await postRule(json('/x', 'POST', { userId: sara.uuid, sayingKey: 'say-1', scope: 'bot', period: 'month', capMicros: 1_000_000 }), ctx(sara.brickId));
      expect(again.status).toBe(200);
      expect(await (await postRule(json('/x', 'POST', { userId: omar.uuid, scope: 'bot', period: 'day', capMicros: 5 }), ctx(sara.brickId))).json()).toEqual({ ok: false, reason: 'not_allowed' });
      expect(await (await postRule(json('/x', 'POST', { userId: 'guest-1', isGuest: true, scope: 'person', onlyOwnAccounts: true }), ctx(sara.brickId))).json()).toEqual({ ok: false, reason: 'not_allowed' });
      expect((await postRule(json('/x', 'POST', { userId: sara.uuid, nothing: true }), ctx(sara.brickId))).status).toBe(400);
      expect((await postRule(json('/x', 'POST', { userId: sara.uuid, scope: 'bot' }), ctx(sara.brickId))).status).toBe(400);
      const listed = await (await getRules(new NextRequest(`http://localhost/x?userId=${sara.uuid}`), ctx(sara.brickId))).json();
      expect(listed.rules).toHaveLength(1);
      expect(listed.rules[0].words).toContain('No more than $1.00 a month');
    });

    it('a computer job is refused with the rule’s words before any job exists, and only for the Brick’s own owner', async () => {
      const sara = await person('sara');
      const omar = await person('omar');
      await proposeRule({ botId: sara.brickId, speakerId: sara.id, scope: 'bot', period: 'month', capMicros: 0 });
      const refused = await (await postJob(json('/x', 'POST', { userId: sara.uuid, title: 'Make the report' }), ctx(sara.brickId))).json();
      expect(refused).toMatchObject({ ok: false, reason: 'rule', rule: { why: 'cap', leftMicros: 0 } });
      expect(await prisma.computerJob.count({ where: { botId: sara.brickId } })).toBe(0);
      // Someone who is not the Brick's owner hears "not_owner" from the start itself, not a rule of theirs
      expect(await (await postJob(json('/x', 'POST', { userId: omar.uuid, title: 'x' }), ctx(sara.brickId))).json()).toEqual({ ok: false, reason: 'not_owner' });
    });

    it('the person corrects and ends a rule on their own page; someone else’s rule is not found', async () => {
      const sara = await person('sara');
      const omar = await person('omar');
      const made = await proposeRule({ botId: sara.brickId, speakerId: sara.id, scope: 'bot', period: 'month', capMicros: 1_000_000 });
      if (!made.ok) throw new Error('not made');
      const call = (verb: 'PATCH' | 'DELETE', body?: unknown) => (verb === 'PATCH' ? patchRule : deleteRule)(json('/x', verb, body), { params: Promise.resolve({ ruleId: made.rule.id }) });
      (getSessionUser as jest.Mock).mockResolvedValue({ id: omar.id });
      expect((await call('PATCH', { capMicros: 5 })).status).toBe(404);
      expect((await call('DELETE')).status).toBe(404);
      (getSessionUser as jest.Mock).mockResolvedValue({ id: sara.id });
      const patched = await call('PATCH', { capMicros: 3_000_000, period: 'day' });
      expect(patched.status).toBe(200);
      expect((await patched.json()).rule).toMatchObject({ capMicros: 3_000_000, period: 'day', version: 2 });
      expect((await call('PATCH', { capMicros: -4 })).status).toBe(400);
      expect((await call('DELETE')).status).toBe(204);
      (getSessionUser as jest.Mock).mockResolvedValue(null);
    });
  });

  describe('receipts', () => {
    it('opens once per Brick and task, with a link the reply can carry and the words for who pays; the first title stands', async () => {
      const sara = await person('sara');
      const first = await openReceipt({ botId: sara.brickId, personId: sara.id, taskKey: 'task-1', title: 'Welcome video', category: 'apps', boundMicros: 1_200_000 }, NOW);
      const again = await openReceipt({ botId: sara.brickId, personId: sara.id, taskKey: 'task-1', title: 'Another name' }, NOW);
      expect(first).toMatchObject({ created: true, link: expect.stringMatching(/^\[What it used\]\(#usage=act_.+\)$/) });
      expect(again).toMatchObject({ created: false, id: first.id });
      expect((await prisma.taskReceipt.findFirst({ where: { personId: sara.id } }))?.title).toBe('Welcome video');
      await expect(openReceipt({ botId: sara.brickId, personId: (await person('omar')).id, taskKey: 'task-1', title: 'Mine' }, NOW)).rejects.toThrow(RangeError);
      await expect(openReceipt({ botId: sara.brickId, personId: sara.id, taskKey: '', title: 'x' }, NOW)).rejects.toThrow(RangeError);
    });

    it('lists a finished task with what it used from the books, what it took and who paid; a running task is not listed yet', async () => {
      const sara = await person('sara');
      await openReceipt({ botId: sara.brickId, personId: sara.id, taskKey: 'trip', runId: 'run-9', title: 'Trip page: Web Summit Qatar', category: 'apps' }, NOW);
      expect(await activityFor(sara.id)).toEqual([]);
      await spend(sara.id, sara.brickId, 30_000, { jobId: 'trip', instant: true });
      await spend(sara.id, sara.brickId, 30_000, { jobId: 'trip', instant: true });
      await prisma.meterEvent.create({
        data: { eventId: `think-${tag}`, kind: 'model_call', pool: 'chat', occurredAt: NOW, personKey: `person:${sara.id}`, personId: sara.id, botId: sara.brickId, brick: true, payerKind: 'universe', route: 'universe-ai', quantity: BigInt(1), unit: 'call', costMicros: BigInt(1000), basis: 'measured', detail: { runId: 'run-9' } },
      });
      // Another person's task with the same key shows nothing of it here
      await spend(sara.id, sara.brickId, 777_000, { jobId: 'other-task', instant: true });
      // And another person's step under the very same task key on the same Brick is not Sara's either: the receipt is by person as well as by task
      const omar = await person('omar');
      await spend(omar.id, sara.brickId, 888_000, { jobId: 'trip', instant: true });
      expect(await closeReceipt({ botId: sara.brickId, taskKey: 'trip', personId: sara.id, state: 'done', chargedMicros: 60_000 }, NOW)).toMatchObject({ ok: true, state: 'done' });
      const [item] = await activityFor(sara.id);
      expect(item).toMatchObject({
        title: 'Trip page: Web Summit Qatar',
        state: 'done',
        spentMicros: 60_000,
        category: 'apps',
        payer: 'you',
        paidBy: 'Paid by you',
        lines: [
          { label: 'Instant Apps, 2 uses', amountMicros: 60_000 },
          { label: "sara's Brick's own thinking", note: 'Universe AI' },
        ],
      });
      expect(item.id).toMatch(/^act_/);
    });

    it('two tasks of one run do not both show the run\'s own cost, and another job of the run is never added to either', async () => {
      const sara = await person('sara');
      const later = new Date(NOW.getTime() + 1000);
      await openReceipt({ botId: sara.brickId, personId: sara.id, taskKey: 'first', runId: 'run-7', title: 'First', category: 'apps' }, NOW);
      await openReceipt({ botId: sara.brickId, personId: sara.id, taskKey: 'second', runId: 'run-7', title: 'Second', category: 'apps' }, later);
      await prisma.meterEvent.create({
        data: { eventId: `think7-${tag}`, kind: 'model_call', pool: 'chat', occurredAt: NOW, personKey: `person:${sara.id}`, personId: sara.id, botId: sara.brickId, brick: true, payerKind: 'universe', route: 'universe-ai', quantity: BigInt(1), unit: 'call', costMicros: BigInt(1000), basis: 'measured', detail: { runId: 'run-7' } },
      });
      // A job of the same run that took computer time is that job's, never the receipts'
      await prisma.meterEvent.create({
        data: { eventId: `job7-${tag}`, kind: 'computer_time', pool: 'computer', occurredAt: NOW, personKey: `person:${sara.id}`, personId: sara.id, botId: sara.brickId, brick: true, payerKind: 'universe', route: 'computer', jobId: 'other-job', quantity: BigInt(60), unit: 'second', costMicros: BigInt(500_000), basis: 'measured', detail: { runId: 'run-7' } },
      });
      await closeReceipt({ botId: sara.brickId, taskKey: 'first', personId: sara.id, state: 'done' }, NOW);
      await closeReceipt({ botId: sara.brickId, taskKey: 'second', personId: sara.id, state: 'done' }, later);
      const items = await activityFor(sara.id);
      const first = items.find((one) => one.title === 'First');
      const second = items.find((one) => one.title === 'Second');
      // The run's own thinking is on the first receipt only; the other job's computer time is on neither
      expect(first?.lines).toEqual([expect.objectContaining({ note: 'Universe AI' })]);
      expect(second?.lines).toEqual([]);
    });

    it('a Brick\'s own thinking for a task is the owner\'s usage: the owner\'s receipt lists it, a receipt of someone else who asked does not (it would add a line they did not pay and name a key that is not theirs)', async () => {
      const sara = await person('sara');
      const omar = await person('omar');
      // Omar, who does not own the Brick, asked it for a task; the Brick's model calls for the run are the owner's (the ai-usage report counts a task's calls under the owner)
      await openReceipt({ botId: sara.brickId, personId: omar.id, taskKey: 'omar-task', runId: 'run-own', title: 'Omar asked', category: 'apps' }, NOW);
      await openReceipt({ botId: sara.brickId, personId: sara.id, taskKey: 'sara-task', runId: 'run-own', title: 'Sara asked', category: 'apps' }, new Date(NOW.getTime() + 1000));
      await prisma.meterEvent.create({
        data: { eventId: `owner-think-${tag}`, kind: 'model_call', pool: 'chat', occurredAt: NOW, personKey: `person:${sara.id}`, personId: sara.id, botId: sara.brickId, brick: true, payerKind: 'person', payerPersonId: sara.id, route: 'own-key', quantity: BigInt(1), unit: 'call', costMicros: BigInt(1000), basis: 'measured', detail: { runId: 'run-own', channel: 'task' } },
      });
      await closeReceipt({ botId: sara.brickId, taskKey: 'omar-task', personId: omar.id, state: 'done' }, NOW);
      await closeReceipt({ botId: sara.brickId, taskKey: 'sara-task', personId: sara.id, state: 'done' }, new Date(NOW.getTime() + 1000));
      const [asked] = await activityFor(omar.id);
      expect(asked).toMatchObject({ title: 'Omar asked', lines: [] });
      const [owned] = await activityFor(sara.id);
      expect(owned.lines).toEqual([expect.objectContaining({ note: 'Your own key' })]);
    });

    it('a refunded Apps receipt of someone who asked is hidden when only the owner has events on its key or run, and the owner\'s own refunded receipt with books of their own still shows', async () => {
      const sara = await person('sara');
      const omar = await person('omar');
      const event = (eventId: string, detail: { runId?: string; taskKey?: string; instant?: boolean }) =>
        prisma.meterEvent.create({
          data: { eventId: `${eventId}-${tag}`, kind: 'app_use', pool: 'chat', occurredAt: NOW, personKey: `person:${sara.id}`, personId: sara.id, botId: sara.brickId, brick: true, payerKind: 'universe', route: 'instant', jobId: null, quantity: BigInt(1), unit: 'use', costMicros: BigInt(1000), basis: 'measured', detail },
        });
      // Omar asked and was refunded; the books hold the owner's events on the same task key and run, and nothing of Omar's
      await openReceipt({ botId: sara.brickId, personId: omar.id, taskKey: 'omar-key', runId: 'run-omar', title: 'Omar refunded by key', category: 'apps' }, NOW);
      await event('omar-key', { instant: true, taskKey: 'omar-key' });
      await openReceipt({ botId: sara.brickId, personId: omar.id, taskKey: 'omar-run', runId: 'run-omar', title: 'Omar refunded by run', category: 'apps' }, new Date(NOW.getTime() + 1000));
      await event('run-omar', { runId: 'run-omar' });
      await closeReceipt({ botId: sara.brickId, taskKey: 'omar-key', personId: omar.id, state: 'refunded' }, NOW);
      await closeReceipt({ botId: sara.brickId, taskKey: 'omar-run', personId: omar.id, state: 'refunded' }, new Date(NOW.getTime() + 1000));
      // The owner's own refunded receipt with a charge of their own in the books is listed as before
      await openReceipt({ botId: sara.brickId, personId: sara.id, taskKey: 'sara-key', title: 'Sara refunded with books', category: 'apps' }, NOW);
      await event('sara-key', { instant: true, taskKey: 'sara-key' });
      await closeReceipt({ botId: sara.brickId, taskKey: 'sara-key', personId: sara.id, state: 'refunded' }, NOW);
      expect((await activityFor(omar.id)).map((item) => item.title)).toEqual([]);
      expect((await activityFor(sara.id)).map((item) => item.title)).toEqual(['Sara refunded with books']);
    });

    it('a job a rule refused before it ever ran is not an Activity line, and one that ran and was stopped by a rule is', async () => {
      const sara = await person('sara');
      await prisma.computerJob.create({ data: { botId: sara.brickId, personId: sara.id, title: 'Never ran', status: 'stopped', endedBy: 'rule', endedAt: NOW } });
      await prisma.computerJob.create({ data: { botId: sara.brickId, personId: sara.id, title: 'Ran then stopped', status: 'stopped', endedBy: 'rule', startedAt: NOW, endedAt: new Date(NOW.getTime() + 1000) } });
      // Jobs with nothing said about how they ended are listed as before (a missing value is not "not a rule")
      await prisma.computerJob.create({ data: { botId: sara.brickId, personId: sara.id, title: 'Plain done', status: 'done', endedAt: new Date(NOW.getTime() + 2000) } });
      expect((await activityFor(sara.id)).map((item) => item.title)).toEqual(['Plain done', 'Ran then stopped']);
    });

    it('closing says what happened and then stays: done and refunded do not change, checking can still become either', async () => {
      const sara = await person('sara');
      await openReceipt({ botId: sara.brickId, personId: sara.id, taskKey: 'vid', title: 'Welcome video', category: 'apps' }, NOW);
      expect(await closeReceipt({ botId: sara.brickId, taskKey: 'vid', personId: sara.id, state: 'checking' }, NOW)).toMatchObject({ ok: true, state: 'checking' });
      // A task being looked up is not listed: nobody reads a state they cannot act on. It shows once it settles.
      expect(await activityFor(sara.id)).toEqual([]);
      expect(await closeReceipt({ botId: sara.brickId, taskKey: 'vid', personId: sara.id, state: 'refunded', chargedMicros: 920_000 }, NOW)).toMatchObject({ ok: true, state: 'refunded' });
      // A refund took nothing, whatever figure came with it; an Apps task that came to nothing (no run, nothing in the books) is not listed
      expect(await prisma.taskReceipt.findFirstOrThrow({ where: { botId: sara.brickId, taskKey: 'vid' } })).toMatchObject({ state: 'refunded', chargedMicros: BigInt(0) });
      expect(await activityFor(sara.id)).toEqual([]);
      expect(await closeReceipt({ botId: sara.brickId, taskKey: 'vid', personId: sara.id, state: 'done', chargedMicros: 5 }, NOW)).toMatchObject({ ok: true, state: 'refunded' });
      expect(await closeReceipt({ botId: sara.brickId, taskKey: 'nope', personId: sara.id, state: 'done' }, NOW)).toEqual({ ok: false, reason: 'not_found' });
    });

    it('a replayed open answers with the payer stored on the receipt, not whoever pays now', async () => {
      const sara = await person('sara');
      const first = await openReceipt({ botId: sara.brickId, personId: sara.id, taskKey: 'pay-1', title: 'Flights', payer: { kind: 'sponsor', name: 'BAWES Universe' } }, NOW);
      expect(first.payer).toEqual({ kind: 'sponsor', name: 'BAWES Universe' });
      const again = await openReceipt({ botId: sara.brickId, personId: sara.id, taskKey: 'pay-1', title: 'Flights', payer: { kind: 'person', personId: sara.id, name: null } }, NOW);
      expect(again).toMatchObject({ created: false, payer: { kind: 'sponsor', name: 'BAWES Universe' } });
    });

    it('a task’s total is what the books say, whatever charge came with the close, and the charge only stands in when the books have none', async () => {
      const sara = await person('sara');
      await openReceipt({ botId: sara.brickId, personId: sara.id, taskKey: 'tot-1', title: 'Report', category: 'apps' }, NOW);
      await spend(sara.id, sara.brickId, 500_000, { jobId: 'tot-1', instant: true });
      await closeReceipt({ botId: sara.brickId, taskKey: 'tot-1', personId: sara.id, state: 'done', chargedMicros: 0 }, NOW);
      await openReceipt({ botId: sara.brickId, personId: sara.id, taskKey: 'tot-2', title: 'Other', category: 'apps' }, NOW);
      await spend(sara.id, sara.brickId, 500_000, { jobId: 'tot-2', instant: true });
      await closeReceipt({ botId: sara.brickId, taskKey: 'tot-2', personId: sara.id, state: 'done', chargedMicros: 900_000 }, NOW);
      await openReceipt({ botId: sara.brickId, personId: sara.id, taskKey: 'tot-3', title: 'Nothing recorded', category: 'apps' }, NOW);
      await closeReceipt({ botId: sara.brickId, taskKey: 'tot-3', personId: sara.id, state: 'done', chargedMicros: 70_000 }, NOW);
      const byTitle = new Map((await activityFor(sara.id)).map((item) => [item.title, item.spentMicros]));
      expect(byTitle.get('Report')).toBe(500_000);
      expect(byTitle.get('Other')).toBe(500_000);
      expect(byTitle.get('Nothing recorded')).toBe(70_000);
    });

    it('the newest finished task is listed when there are more than the list holds, even if it began first', async () => {
      const sara = await person('sara');
      const at = (minutes: number) => new Date(NOW.getTime() + minutes * 60_000);
      await openReceipt({ botId: sara.brickId, personId: sara.id, taskKey: 'long', title: 'Began first, ended last', category: 'apps' }, at(0));
      await openReceipt({ botId: sara.brickId, personId: sara.id, taskKey: 'a', title: 'A', category: 'apps' }, at(1));
      await openReceipt({ botId: sara.brickId, personId: sara.id, taskKey: 'b', title: 'B', category: 'apps' }, at(2));
      await closeReceipt({ botId: sara.brickId, taskKey: 'a', personId: sara.id, state: 'done' }, at(3));
      await closeReceipt({ botId: sara.brickId, taskKey: 'b', personId: sara.id, state: 'done' }, at(4));
      await closeReceipt({ botId: sara.brickId, taskKey: 'long', personId: sara.id, state: 'done' }, at(60));
      expect((await activityFor(sara.id, 2)).map((item) => item.title)).toEqual(['Began first, ended last', 'B']);
    });

    it('a failed computer job is "refunded" only when the books show nothing was taken: a price not known yet is not nothing', async () => {
      const sara = await person('sara');
      await prisma.brickComputer.upsert({ where: { botId: sara.brickId }, create: { botId: sara.brickId, enabled: true, provider: 'fake' }, update: {} });
      const unknown = await prisma.computerJob.create({ data: { botId: sara.brickId, personId: sara.id, title: 'Price unknown', status: 'failed', endedBy: 'error', startedAt: NOW, endedAt: new Date(NOW.getTime() + 1000) } });
      await prisma.meterEvent.create({
        data: { eventId: `unk-${tag}`, kind: 'computer_time', pool: 'computer', occurredAt: NOW, personKey: `person:${sara.id}`, personId: sara.id, botId: sara.brickId, brick: true, payerKind: 'universe', route: 'computer', jobId: unknown.id, quantity: BigInt(60), unit: 'second', costMicros: null, basis: 'unknown' },
      });
      await prisma.computerJob.create({ data: { botId: sara.brickId, personId: sara.id, title: 'Took nothing', status: 'failed', endedBy: 'error', endedAt: new Date(NOW.getTime() + 2000) } });
      const byTitle = new Map((await activityFor(sara.id)).map((item) => [item.title, item.state]));
      expect(byTitle.get('Price unknown')).toBe('done');
      expect(byTitle.get('Took nothing')).toBe('refunded');
    });

    it('a computer’s job whose receipt is still being looked up (checking) is not listed as the job’s own line either', async () => {
      const sara = await person('sara');
      await prisma.brickComputer.upsert({ where: { botId: sara.brickId }, create: { botId: sara.brickId, enabled: true, provider: 'fake' }, update: {} });
      const job = await prisma.computerJob.create({ data: { botId: sara.brickId, personId: sara.id, title: 'Hidden while checked', status: 'done', startedAt: NOW, endedAt: new Date(NOW.getTime() + 1000) } });
      await openReceipt({ botId: sara.brickId, personId: sara.id, taskKey: job.id, title: 'Hidden while checked', category: 'computer' }, NOW);
      await prisma.taskReceipt.updateMany({ where: { personId: sara.id, taskKey: job.id }, data: { state: 'checking' } });
      expect((await activityFor(sara.id)).map((item) => item.title)).not.toContain('Hidden while checked');
      await prisma.taskReceipt.updateMany({ where: { personId: sara.id, taskKey: job.id }, data: { state: 'done', endedAt: NOW } });
      expect((await activityFor(sara.id)).filter((item) => item.title === 'Hidden while checked')).toHaveLength(1);
    });

    it('names a sponsor that pays, to the person it paid for, with nothing taken from their credit', async () => {
      const sara = await person('sara');
      await openReceipt({ botId: sara.brickId, personId: sara.id, taskKey: 'flights', title: 'Flights to Doha', payer: { kind: 'sponsor', name: 'BAWES Universe' } }, NOW);
      await closeReceipt({ botId: sara.brickId, taskKey: 'flights', personId: sara.id, state: 'done', chargedMicros: 0 }, NOW);
      expect((await activityFor(sara.id))[0]).toMatchObject({ payer: 'sponsor', payerName: 'BAWES Universe', paidBy: 'Paid by BAWES Universe', spentMicros: null });
    });

    it('a computer’s job shows without anyone opening a receipt, newest first, and one that failed and took nothing is "refunded"', async () => {
      const sara = await person('sara');
      await prisma.brickComputer.upsert({ where: { botId: sara.brickId }, create: { botId: sara.brickId, enabled: true, provider: 'fake' }, update: {} });
      const done = await prisma.computerJob.create({ data: { botId: sara.brickId, personId: sara.id, title: 'Weekly sales report', status: 'done', startedAt: new Date('2026-11-14T10:00:00Z'), endedAt: new Date('2026-11-14T10:10:00Z') } });
      const failed = await prisma.computerJob.create({ data: { botId: sara.brickId, personId: sara.id, title: 'Broken start', status: 'failed', endedBy: 'error', endedAt: new Date('2026-11-15T09:00:00Z') } });
      await prisma.computerJob.create({ data: { botId: sara.brickId, personId: sara.id, title: 'Still going', status: 'running', startedAt: NOW } });
      await spend(sara.id, sara.brickId, 410_000, { jobId: done.id, at: new Date('2026-11-14T10:10:00Z') });
      const list = await activityFor(sara.id);
      expect(list.map((item) => item.title)).toEqual(['Broken start', 'Weekly sales report']);
      expect(list[0]).toMatchObject({ state: 'refunded', spentMicros: null, category: 'computer' });
      expect(list[1]).toMatchObject({ state: 'done', spentMicros: 410_000, category: 'computer', paidBy: 'Paid by you', lines: [{ label: 'Computer, 1 minute', amountMicros: 410_000 }] });
      expect(list[1].id).toBe(`act_job_${done.id}`);
      expect(failed.id).toBeTruthy();
    });

    it('through the routes: open, close and the Usage page’s Activity, and the words for who pays', async () => {
      const sara = await person('sara');
      const opened = await postReceipt(json('/x', 'POST', { userId: sara.uuid, taskKey: 'route-1', action: 'open', title: 'Welcome video', category: 'apps', boundMicros: 1_200_000 }), ctx(sara.brickId));
      expect(opened.status).toBe(201);
      expect(await opened.json()).toMatchObject({ link: expect.stringContaining('#usage=act_'), paidBy: { payer: 'you', label: 'Paid by you' }, created: true });
      expect((await postReceipt(json('/x', 'POST', { userId: sara.uuid, taskKey: 'route-1', action: 'open', title: 'Welcome video' }), ctx(sara.brickId))).status).toBe(200);
      expect((await postReceipt(json('/x', 'POST', { userId: sara.uuid, taskKey: 'route-1', action: 'open' }), ctx(sara.brickId))).status).toBe(400);
      expect((await postReceipt(json('/x', 'POST', { userId: sara.uuid, taskKey: 'route-1', action: 'close' }), ctx(sara.brickId))).status).toBe(400);
      expect(await (await postReceipt(json('/x', 'POST', { userId: sara.uuid, taskKey: 'route-1', action: 'close', state: 'done', chargedMicros: 920_000 }), ctx(sara.brickId))).json()).toMatchObject({ ok: true, state: 'done' });
      expect(await (await postReceipt(json('/x', 'POST', { userId: 'g', isGuest: true, taskKey: 'g', action: 'open', title: 'x' }), ctx(sara.brickId))).json()).toEqual({ ok: false, reason: 'not_allowed' });
      const usage = await memberUsage(sara.id);
      expect(usage.activity).toHaveLength(1);
      expect(usage.activity[0]).toMatchObject({ title: 'Welcome video', spentMicros: 920_000, payer: 'you' });
      // There is no "Didn’t work?" any more: nothing on an Activity item offers it
      expect(usage.activity[0]).not.toHaveProperty('canReport');
    });

    it('says who pays for a Brick to its owner ("you") and to anyone else (the owner, named)', async () => {
      const sara = await person('sara');
      const omar = await person('omar');
      const forSara = await (await getPaidBy(new NextRequest(`http://localhost/x?userId=${sara.uuid}`), ctx(sara.brickId))).json();
      const forOmar = await (await getPaidBy(new NextRequest(`http://localhost/x?userId=${omar.uuid}`), ctx(sara.brickId))).json();
      const forGuest = await (await getPaidBy(new NextRequest('http://localhost/x?userId=g&isGuest=true'), ctx(sara.brickId))).json();
      expect(forSara).toEqual({ payer: 'you', payerName: null, label: 'Paid by you' });
      expect(forOmar).toEqual({ payer: 'sponsor', payerName: 'sara', label: 'Paid by sara' });
      expect(forGuest.label).toBe('Paid by sara');
      const room = await roomBot(sara.id);
      expect((await (await getPaidBy(new NextRequest(`http://localhost/x?userId=${omar.uuid}`), ctx(room))).json()).label).toBe('Paid by Universe');
    });
  });
});

async function createBrickFor(ownerId: string): Promise<string> {
  return (await createBrick({ ownerId, name: `Second Brick ${++made}` })).id;
}
