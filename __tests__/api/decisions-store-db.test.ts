/**
 * Universe AI "Decisions" on the real Prisma store: the migration's tables, the compare-and-set that keeps two workers or two
 * super admins from both winning, a promotion that moves its pointers and states together, and a Brick's key never being a
 * route. FAKE routes only (no call, no key, no money). Runs only with ROLES_DB_TEST=yes and a DATABASE_URL to a migrated throwaway database.
 */
import { randomUUID } from 'node:crypto';
import { prisma } from '@/lib/db';
import { clearAdapters } from '@/lib/decisions/adapters';
import { createConfigService } from '@/lib/decisions/config';
import { createEngine } from '@/lib/decisions/engine';
import { FakeRoutes } from '@/lib/decisions/fake-provider';
import { decisionStoreFor, prismaDecisionStore as store } from '@/lib/decisions/store-prisma';
import { subjectOf, TestGate } from '../helpers/decisions-world';

const run = process.env.ROLES_DB_TEST === 'yes' ? describe : describe.skip;
const tag = randomUUID().replace(/-/g, '').slice(0, 8);
const SERVER_A = `dec-a-${tag}`;
const SERVER_B = `dec-b-${tag}`;
const KEY_OF_A_BRICK_OWNER = `dec-own-${tag}`;
let ownerId = '';
const connection = (id: string, company: string) => ({ id, company, model: 'made-up-' + id, name: 'Made up', url: 'https://' + id + '.example.test', apiKeyEncrypted: 'sealed', keyLast4: 'fake', priceIn: 0, priceOut: 0, termsSeen: '2026-12-23' });

run('Universe AI Decisions on the Prisma store', () => {
  const routes = new FakeRoutes();
  const gate = new TestGate();
  const engine = createEngine({ store, gate, timeoutMs: 500, logger: { warn: () => undefined } });
  const config = createConfigService({ store, engine, routeTimeoutMs: 500 });

  beforeAll(async () => {
    clearAdapters();
    routes.register();
    const owner = await prisma.user.create({ data: { uuid: randomUUID(), email: `dec-${tag}@example.test`, name: 'Dec' } });
    ownerId = owner.id;
    await prisma.decisionConnection.createMany({
      data: [connection(SERVER_A, 'perplexity'), connection(SERVER_B, 'typesafe')],
    });
    // A key someone typed for chatting is in another table altogether
    await prisma.botsAiProvider.create({ data: { providerId: KEY_OF_A_BRICK_OWNER, name: 'fake-own', type: 'openai', enabled: true, ownerId } });
    // The slots are shared with the rest of the database: start from none
    await prisma.decisionJob.deleteMany({});
    await prisma.decisionLog.deleteMany({});
    await prisma.decisionEvent.deleteMany({});
    await prisma.decisionRevision.deleteMany({});
    await prisma.decisionSlot.deleteMany({});
  });

  afterAll(async () => {
    clearAdapters();
    await prisma.decisionJob.deleteMany({});
    await prisma.decisionLog.deleteMany({});
    await prisma.decisionEvent.deleteMany({});
    await prisma.decisionRevision.deleteMany({});
    await prisma.decisionSlot.deleteMany({});
    await prisma.decisionConnection.deleteMany({ where: { id: { in: [SERVER_A, SERVER_B] } } });
    await prisma.botsAiProvider.deleteMany({ where: { providerId: KEY_OF_A_BRICK_OWNER } });
    await prisma.user.deleteMany({ where: { id: ownerId } });
    await prisma.$disconnect();
  });

  it('starts with no route: Choose provider, and a version waits as Checking', async () => {
    const view = await config.view('discover-check');
    expect(view).toMatchObject({ chooseProvider: true, live: null, candidate: null });
    gate.put(subjectOf('db-v1', 'A word search game about animals.'));
    expect((await engine.enqueue('discover-check', 'db-v1', 'fp-db-v1-1')).status).toBe('waiting');
    expect(await engine.runNext('discover-check')).toBeNull();
  });

  it('only a connected decision model can be a route, never a key typed for chatting', async () => {
    await expect(config.save('discover-check', { providerId: KEY_OF_A_BRICK_OWNER, protocol: 'decision', model: 'm', policyVersion: 'p1' }, 'admin')).rejects.toMatchObject({ code: 'provider_not_allowed' });
    await expect(config.save('discover-check', { providerId: 'does-not-exist', protocol: 'decision', model: 'm', policyVersion: 'p1' }, 'admin')).rejects.toMatchObject({ code: 'provider_not_allowed' });
  });

  it('saves, validates, promotes, runs the waiting version, swaps and rolls back', async () => {
    const first = await config.save('discover-check', { providerId: SERVER_A, protocol: 'decision', model: 'model-a', policyVersion: 'p1' }, 'admin');
    expect(first.number).toBe(1);
    expect((await config.validate('discover-check', first.id, 'admin')).state).toBe('candidate');
    await config.promote('discover-check', 'db test evidence', 'admin');
    // The version that was waiting is put behind the route that went live, and decided
    expect(await engine.runNext('discover-check')).toMatchObject({ kind: 'committed', verdict: { kind: 'eligible' } });
    expect(gate.commits).toHaveLength(1);
    const log = await prisma.decisionLog.findMany({});
    expect(log).toHaveLength(1);
    expect(log[0]).toMatchObject({ verdict: 'eligible', provider: 'Perplexity', model: 'model-a', revisionId: first.id });

    const second = await config.save('discover-check', { providerId: SERVER_B, protocol: 'structured-chat', model: 'model-b', policyVersion: 'p2' }, 'admin');
    expect(second.number).toBe(2);
    await config.validate('discover-check', second.id, 'admin');
    const promoted = await config.promote('discover-check', 'second route evidence', 'admin');
    expect(promoted).toMatchObject({ live: { id: second.id }, rollbackTo: { id: first.id, state: 'retired' }, candidate: null });
    const back = await config.rollback('discover-check', 'back to A', 'admin');
    expect(back).toMatchObject({ live: { id: first.id }, rollbackTo: null });
    expect((await prisma.decisionEvent.findMany({ orderBy: { createdAt: 'asc' } })).map((event) => event.action)).toEqual(expect.arrayContaining(['save', 'candidate', 'promote', 'rollback']));
  });

  it('two super admins promoting the same Candidate: one wins, the other is told the settings changed', async () => {
    const next = await config.save('discover-check', { providerId: SERVER_B, protocol: 'structured-chat', model: 'model-c', policyVersion: 'p3' }, 'admin');
    await config.validate('discover-check', next.id, 'admin');
    const results = await Promise.allSettled([config.promote('discover-check', 'e1', 'a1'), config.promote('discover-check', 'e2', 'a2')]);
    expect(results.filter((result) => result.status === 'fulfilled')).toHaveLength(1);
    expect((await store.getSlot('discover-check')).liveRevisionId).toBe(next.id);
  });

  it('a job is deduplicated by its key, and two workers never take the same job', async () => {
    gate.put(subjectOf('db-v2', 'Another game.'));
    const [a, b] = await Promise.all([engine.enqueue('discover-check', 'db-v2', 'fp-db-v2-1'), engine.enqueue('discover-check', 'db-v2', 'fp-db-v2-1')]);
    expect([a.status, b.status].sort()).toEqual(['deduplicated', 'queued']);
    const claims = await Promise.all([store.claimNext('discover-check', 'live', new Date(), 300_000), store.claimNext('discover-check', 'live', new Date(), 300_000)]);
    expect(claims.filter((claim) => claim !== null)).toHaveLength(1);
  });

  it('two validations of two settings at once: neither is left Validating, and the Candidate is one of them', async () => {
    const x = await config.save('picture-check', { providerId: SERVER_A, protocol: 'decision', model: 'model-vision', policyVersion: 'p1' }, 'admin');
    const y = await config.save('picture-check', { providerId: SERVER_B, protocol: 'structured-chat', model: 'model-vision-b', policyVersion: 'p1' }, 'admin');
    await Promise.allSettled([config.validate('picture-check', x.id, 'a'), config.validate('picture-check', y.id, 'b')]);
    const states = (await store.listRevisions('picture-check')).map((revision) => revision.state);
    expect(states).not.toContain('validating');
    const slot = await store.getSlot('picture-check');
    expect([x.id, y.id]).toContain(slot.candidateRevisionId);
    expect(states.filter((state) => state === 'candidate')).toHaveLength(1);
  });

  it('two admins taking over the same stuck Validating setting: only one takeover wins, even when both would run side by side', async () => {
    const z = await config.save('picture-check', { providerId: SERVER_A, protocol: 'decision', model: 'model-vision-z', policyVersion: 'p1' }, 'admin');
    await store.updateRevision(z.id, { state: 'validating', validatingSince: new Date(Date.now() - 10 * 60_000) });
    // A barrier after a takeover has succeeded: whoever got in waits (briefly) for the other, so that if both got in they run side by side
    const update = store.updateRevision.bind(store);
    let tookOver = 0;
    const spy = jest.spyOn(store, 'updateRevision').mockImplementation(async (id, patch, from, since) => {
      const done = await update(id, patch, from, since);
      if (done && id === z.id && patch.state === 'validating') {
        tookOver += 1;
        const until = Date.now() + 400;
        while (tookOver < 2 && Date.now() < until) await new Promise((resolve) => setTimeout(resolve, 10));
      }
      return done;
    });
    try {
      const results = await Promise.allSettled([config.validate('picture-check', z.id, 'a'), config.validate('picture-check', z.id, 'b')]);
      expect(results.filter((result) => result.status === 'fulfilled')).toHaveLength(1);
      expect(results.filter((result) => result.status === 'rejected')).toMatchObject([{ reason: { code: 'not_saved', status: 409 } }]);
    } finally {
      spy.mockRestore();
    }
    expect((await store.getRevision(z.id))?.state).toBe('candidate');
  });

  it('many callers enqueueing at once never go past the bound', async () => {
    const bounded = createEngine({ store, gate, timeoutMs: 500, maxOpenJobs: 3, logger: { warn: () => undefined } });
    await prisma.decisionJob.deleteMany({ where: { slot: 'discover-check' } });
    const results = await Promise.all(Array.from({ length: 10 }, (_, i) => bounded.enqueue('discover-check', `bound-${i}`, 'fp')));
    expect(results.filter((result) => result.status === 'queued')).toHaveLength(3);
    expect(results.filter((result) => result.status === 'refused')).toHaveLength(7);
    expect(await store.countOpenJobs('discover-check')).toBe(3);
  });

  it('a worker that lost its claim cannot change the job, and a settled verdict is kept on the job', async () => {
    await prisma.decisionJob.deleteMany({ where: { slot: 'discover-check' } });
    gate.put(subjectOf('claim-1', 'A game.'));
    await engine.enqueue('discover-check', 'claim-1', 'fp-claim-1-1');
    const job = await store.claimNext('discover-check', 'live', new Date(), 300_000);
    expect(job).toMatchObject({ attempts: 1, claim: 1 });
    expect(await store.updateJob(job?.id as string, { status: 'done' }, ['running'], 7)).toBe(false);
    expect(await store.updateJob(job?.id as string, { status: 'queued', verdict: { kind: 'eligible', reasonCode: 'clean', severity: null, shelf: 'games', retry: false } }, ['running'], 1)).toBe(true);
    expect(await store.getJob(job?.id as string)).toMatchObject({ status: 'queued', verdict: { kind: 'eligible', shelf: 'games' } });
  });

  it('a claim returns the row this worker itself took, and anyone else moving the job counts the claim up', async () => {
    await prisma.decisionJob.deleteMany({ where: { slot: 'discover-check' } });
    gate.put(subjectOf('claim-2', 'A game.'));
    await engine.enqueue('discover-check', 'claim-2', 'fp-claim-2-1');
    const results = await Promise.all([1, 2, 3].map(() => store.claimNext('discover-check', 'live', new Date(), 300_000)));
    const taken = results.filter((job) => job !== null);
    expect(taken).toHaveLength(1);
    expect(taken[0]).toMatchObject({ claim: 1, attempts: 1, status: 'running' });
    // A repin (no claim given) counts it up, so the worker that was running it is fenced out at once
    expect(await store.updateJob(taken[0]?.id as string, { status: 'waiting', revisionId: null }, ['running'])).toBe(true);
    expect((await store.getJob(taken[0]?.id as string))?.claim).toBe(2);
    expect(await store.updateJob(taken[0]?.id as string, { status: 'done' }, ['waiting', 'running'], 1)).toBe(false);
  });

  it('confirming the owner takes a share lock: a repin cannot commit until the transaction that writes the verdict has ended', async () => {
    await prisma.decisionJob.deleteMany({ where: { slot: 'discover-check' } });
    gate.put(subjectOf('claim-3', 'A game.'));
    await engine.enqueue('discover-check', 'claim-3', 'fp-claim-3-1');
    const job = (await store.claimNext('discover-check', 'live', new Date(), 300_000)) as NonNullable<Awaited<ReturnType<typeof store.claimNext>>>;
    const order: string[] = [];
    let release: () => void = () => undefined;
    const hold = new Promise<void>((resolve) => (release = resolve));
    // The listing side's own transaction: it confirms the owner and writes its row in the same transaction (a decision event stands in for its listing row)
    const writer = prisma.$transaction(async (tx) => {
      expect(await engine.verifyHandOver({ jobId: job.id, claim: job.claim, revisionId: job.revisionId as string }, decisionStoreFor(tx))).toBe(true);
      order.push('verified');
      await tx.decisionEvent.create({ data: { slot: 'discover-check', revisionId: job.revisionId as string, action: 'listing-stand-in', actorId: 'listing' } });
      await hold; // the listing side finishes its write here
      order.push('written');
    });
    await new Promise((resolve) => setTimeout(resolve, 100));
    const repin = store.updateJob(job.id, { status: 'waiting', revisionId: null }, ['running']).then(() => order.push('repinned'));
    await new Promise((resolve) => setTimeout(resolve, 200));
    expect(order).toEqual(['verified']); // the repin waits for the share lock
    release();
    await Promise.all([writer, repin]);
    expect(order).toEqual(['verified', 'written', 'repinned']);
    expect(await engine.verifyHandOver({ jobId: job.id, claim: job.claim, revisionId: job.revisionId as string }, store)).toBe(false);
  });

  it('a promotion is fenced too: it waits for the transaction that confirmed the owner, and one that already committed (repin not run yet) makes the confirmation false', async () => {
    await prisma.decisionJob.deleteMany({ where: { slot: 'discover-check' } });
    gate.put(subjectOf('claim-4', 'A game.'));
    await engine.enqueue('discover-check', 'claim-4', 'fp-claim-4-1');
    const job = (await store.claimNext('discover-check', 'live', new Date(), 300_000)) as NonNullable<Awaited<ReturnType<typeof store.claimNext>>>;
    const next = await config.save('discover-check', { providerId: SERVER_B, protocol: 'structured-chat', model: 'model-b', policyVersion: 'p9' }, 'admin');
    await config.validate('discover-check', next.id, 'admin');
    const handOver = { jobId: job.id, claim: job.claim, revisionId: job.revisionId as string };
    // 1. a listing transaction has confirmed the owner: the promotion's own transaction (the slot row) cannot commit until that transaction ends.
    // The repin that follows a promotion is stubbed here, so this part of the test sees the slot lock only: the repin waits on the JOB row, and would
    // keep `promote` pending on its own even if the slot lock were gone
    const order: string[] = [];
    let release: () => void = () => undefined;
    const hold = new Promise<void>((resolve) => (release = resolve));
    let ready: () => void = () => undefined;
    const verified = new Promise<void>((resolve) => (ready = resolve));
    const stubbedRepin = jest.spyOn(engine, 'repinAfterChange').mockImplementation(async () => undefined);
    let writer: Promise<void>;
    let promotion: Promise<unknown>;
    try {
      writer = prisma.$transaction(async (tx) => {
        expect(await engine.verifyHandOver(handOver, decisionStoreFor(tx))).toBe(true);
        order.push('verified');
        ready();
        await hold;
        order.push('written');
      });
      await verified; // the writer holds its locks now: no guessing with a sleep
      promotion = config.promote('discover-check', 'evidence', 'admin').then(() => order.push('promoted'));
      await Promise.race([promotion, new Promise((resolve) => setTimeout(resolve, 400))]);
      expect(order).toEqual(['verified']); // the promotion's transaction waits for the share lock on the slot row
      release();
      await Promise.all([writer, promotion]);
    } finally {
      release();
      stubbedRepin.mockRestore();
    }
    expect(order).toEqual(['verified', 'written', 'promoted']);
    // 2. a roll back that committed before any repin ran: the job is still running and pinned to the old route, and the confirmation is false anyway
    await prisma.decisionJob.deleteMany({ where: { slot: 'discover-check' } });
    gate.put(subjectOf('claim-5', 'A game.'));
    await engine.enqueue('discover-check', 'claim-5', 'fp-claim-5-1');
    const second = (await store.claimNext('discover-check', 'live', new Date(), 300_000)) as NonNullable<Awaited<ReturnType<typeof store.claimNext>>>;
    const secondHandOver = { jobId: second.id, claim: second.claim, revisionId: second.revisionId as string };
    expect(await engine.verifyHandOver(secondHandOver, store)).toBe(true);
    const repin = jest.spyOn(engine, 'repinAfterChange').mockImplementation(async () => undefined);
    try {
      await config.rollback('discover-check', null, 'admin');
    } finally {
      repin.mockRestore();
    }
    expect(await store.getJob(second.id)).toMatchObject({ status: 'running', revisionId: second.revisionId });
    expect(await engine.verifyHandOver(secondHandOver, store)).toBe(false);
  });

  it('every change of the pointers counts the slot\'s generation up (a change and its undoing is still seen), and a refused change does not', async () => {
    const before = await store.getSlot('picture-check');
    expect(await store.setSlot('picture-check', { candidateRevisionId: 'gen-a' }, { candidateRevisionId: before.candidateRevisionId })).toBe(true);
    expect(await store.setSlot('picture-check', { candidateRevisionId: before.candidateRevisionId }, { candidateRevisionId: 'gen-a' })).toBe(true);
    const after = await store.getSlot('picture-check');
    expect(after.candidateRevisionId).toBe(before.candidateRevisionId); // the pointers are what they were...
    expect(after.generation).toBe(before.generation + 2); // ...and the generation says it moved twice
    expect(await store.setSlot('picture-check', { candidateRevisionId: 'gen-b' }, { candidateRevisionId: 'not-current' })).toBe(false);
    expect((await store.getSlot('picture-check')).generation).toBe(before.generation + 2);
  });

  it('a transaction that fails moves nothing', async () => {
    const before = await store.getSlot('picture-check');
    await expect(
      store.transaction(async (tx) => {
        await tx.setSlot('picture-check', { liveRevisionId: 'ghost' });
        throw new Error('stop');
      }),
    ).rejects.toThrow('stop');
    expect(await store.getSlot('picture-check')).toEqual(before);
  });

  it('keeps what the daily test said, and keeps it off the list of what people did', async () => {
    const revisionId = `test-${tag}`;
    const add = (action: string, evidence: object) => store.addEvent({ slot: 'voice-check', revisionId, action, actorId: null, evidence });
    expect(await store.lastSelfTest('voice-check', revisionId)).toBeNull();
    await add('selftest', { passed: null });
    await add('selftest', { passed: false });
    expect(await store.lastSelfTest('voice-check', revisionId)).toMatchObject({ passed: false, finished: true });
    await add('selftest', { passed: null });
    expect(await store.lastSelfTest('voice-check', revisionId)).toMatchObject({ passed: false, finished: false, doubt: false });
    for (let run = 0; run < 12; run += 1) await add('selftest', { passed: null });
    expect(await store.lastSelfTest('voice-check', revisionId)).toMatchObject({ passed: false, finished: false });
    await add('selftest', { passed: true });
    await add('selftest', { passed: null, doubt: true });
    expect(await store.lastSelfTest('voice-check', revisionId)).toMatchObject({ passed: true, finished: false, doubt: true });
    const hourAgo = new Date(Date.now() - 60 * 60_000);
    expect(await store.countStandInCalls('discover-check', `l:${tag}`, hourAgo)).toBe(0);
    const entry = { jobId: 'j', slot: 'discover-check' as const, revisionId, mode: 'live' as const, subjectRef: `l:${tag}`, verdict: 'wait' as const, provider: 'Universe AI', model: null, usage: null, latencyMs: null, usedFallback: false };
    await store.addLog({ ...entry, reasonCode: 'stand_in_call', errorCode: null });
    await store.addLog({ ...entry, reasonCode: 'fallback_failed', errorCode: 'provider_http_503' });
    expect(await store.countStandInCalls('discover-check', `l:${tag}`, hourAgo)).toBe(1);
    expect(await store.countStandInCalls('discover-check', `l:${tag}`, new Date(Date.now() + 60_000))).toBe(0);
    // Once it settles the page, the count starts again
    await new Promise((resolve) => setTimeout(resolve, 5));
    await store.addLog({ ...entry, verdict: 'eligible', reasonCode: 'clean', errorCode: null });
    expect(await store.countStandInCalls('discover-check', `l:${tag}`, hourAgo)).toBe(0);
    // Its errors never count against the page
    expect(await store.countPaidRejects('discover-check', `l:${tag}`)).toBe(0);
    await store.addLog({ ...entry, provider: null, reasonCode: 'bad_schema', errorCode: 'bad_schema' });
    expect(await store.countPaidRejects('discover-check', `l:${tag}`)).toBe(1);
    await add('stood_in', { why: 'slow' });
    const listed = await store.listEvents('voice-check', 50);
    expect(listed.filter((event) => event.revisionId === revisionId)).toEqual([]);
  });

  describe('H1: the spending ledger', () => {
    const slot = 'picture-check' as const;
    const clear = async () => { await prisma.decisionSpend.deleteMany({}); await prisma.decisionMonth.deleteMany({}); };
    beforeEach(clear);
    afterAll(async () => { await clear(); await prisma.decisionLog.deleteMany({}); });
    const spent = async () => (await store.getMonth()).spentMicros;
    const reserve = async (on: 'picture-check' | 'voice-check', micros: number) => (await store.reserveSpend(on, micros)).period;

    it('starts at nothing and needs no amount: the first call is counted', async () => {
      expect(await store.getSpend(slot)).toEqual({ committedMicros: 0, paidRejectRetries: null });
      expect(await store.getMonth()).toEqual({ spentMicros: 0 });
      await store.setSpend(slot, { paidRejectRetries: 3 });
      expect(await reserve(slot, 1)).toMatch(/^\d{4}-\d{2}$/);
      expect(await store.getSpend(slot)).toEqual({ committedMicros: 1, paidRejectRetries: 3 });
    });

    it('many counts at once, over two jobs, lose none', async () => {
      const periods = await Promise.all(Array.from({ length: 20 }, (_, index) => reserve(index % 2 ? slot : 'voice-check', 10)));
      expect(periods).toHaveLength(20);
      expect(await spent()).toBe(200);
      expect((await store.getSpend(slot)).committedMicros + (await store.getSpend('voice-check')).committedMicros).toBe(200);
    });

    it('a settled call counts what it cost, an unreported one its maximum, and an over-charge what was charged', async () => {
      const period = await reserve(slot, 10);
      await store.settleSpend(slot, period, 10, 7);
      expect(await spent()).toBe(7);
      await reserve(slot, 10);
      await store.settleSpend(slot, period, 10, null);
      expect(await spent()).toBe(17);
      await reserve(slot, 10);
      await store.settleSpend(slot, period, 10, 12);
      expect(await spent()).toBe(29);
      expect((await store.getSpend(slot)).committedMicros).toBe(29);
    });

    it('a new month starts from nothing, and a late charge of the old month does not touch it', async () => {
      await reserve(slot, 1);
      await prisma.decisionMonth.update({ where: { id: 'all' }, data: { period: '2000-01', committedMicros: BigInt(100) } });
      expect(await spent()).toBe(0);
      const period = await reserve(slot, 60);
      expect(period).not.toBe('2000-01');
      await store.settleSpend(slot, '2000-01', 60, 1);
      expect(await spent()).toBe(60);
    });

    it('the tables themselves refuse a negative count', async () => {
      await expect(prisma.$executeRaw`INSERT INTO decision_month (id, committed_micros) VALUES ('all', -1)`).rejects.toThrow();
      await expect(prisma.$executeRaw`INSERT INTO decision_spend (slot, paid_reject_retries) VALUES ('discover-check', -1)`).rejects.toThrow();
      await expect(prisma.$executeRaw`INSERT INTO decision_spend (slot, committed_micros) VALUES ('discover-check', -1)`).rejects.toThrow();
    });

    it('counts, per slot and subject, only answers that were paid for and rejected', async () => {
      const log = (subjectRef: string, errorCode: string | null, logSlot: 'discover-check' | 'picture-check' = slot) => prisma.decisionLog.create({ data: {
        jobId: 'j-' + randomUUID(), slot: logSlot, mode: 'live', subjectRef, verdict: 'wait', reasonCode: errorCode ?? 'ok', errorCode, usedFallback: false,
      } });
      await log('l:x', 'bad_schema');
      await log('l:x', 'route_mismatch');
      await log('l:x', 'provider_http_502');
      await log('l:x', 'timeout');
      await log('l:x', null);
      await log('l:x', 'bad_schema', 'discover-check');
      await log('l:y', 'bad_schema');
      expect(await store.countPaidRejects(slot, 'l:x')).toBe(3);
      expect(await store.countPaidRejects('discover-check', 'l:x')).toBe(1);
      expect(await store.countPaidRejects(slot, 'l:none')).toBe(0);
    });
  });
});
