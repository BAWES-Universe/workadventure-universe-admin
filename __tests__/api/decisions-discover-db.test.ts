/**
 * The listing side of the ten acceptance checks in docs/decisions/README.md.
 * Run against a migrated throwaway database with ROLES_DB_TEST=yes, in band
 * (like decisions-store-db, this owns the two shared slot rows for the run).
 * Only the object store and the remote providers are fixtures.
 */
import { randomUUID } from 'node:crypto';
import { prisma } from '@/lib/db';
import { Prisma } from '@prisma/client';
import { artifactFiles } from '@/lib/artifact-storage';
import { createBrick } from '@/lib/brick-create';
import { lookAtTemplate, setTemplateDiscover, shareTemplate } from '@/lib/brick-templates';
import { acceptCheckResult, holdListing, reconcileDiscover, setOnDiscover } from '@/lib/discover';
import { clearAdapters } from '@/lib/decisions/adapters';
import { createConfigService } from '@/lib/decisions/config';
import { listingFingerprint } from '@/lib/decisions/content';
import { backoffMs, createEngine, LEASE_MS, type DecisionEngine } from '@/lib/decisions/engine';
import { FakeRoutes } from '@/lib/decisions/fake-provider';
import { consumeFailures } from '@/lib/decisions/runner';
import { decisionScreen } from '@/lib/decisions/screen';
import { prismaDecisionStore as store } from '@/lib/decisions/store-prisma';
import { createDiscoverGate, type CommittedVerdict } from '@/lib/decisions/subject-gate';
import type { DecisionSlotId, Verdict } from '@/lib/decisions/types';

// Pictures are not checked, so the real reader marks no version as holding one. The engine still has a Picture check, and these cases
// keep it honest: here a page with an inline picture is marked as the reader used to mark it.
jest.mock('@/lib/decisions/content', () => {
  const actual = jest.requireActual<typeof import('@/lib/decisions/content')>('@/lib/decisions/content');
  const readSubject: typeof actual.readSubject = async (...args) => {
    const result = await actual.readSubject(...args);
    if (!result.ok || !result.subject.text.includes('data:image/png;base64,…')) return result;
    return { ...result, subject: { ...result.subject, contains: [...result.subject.contains, 'image'], media: [{ kind: 'image', ref: 'data:image/png;base64,iVBORw0KGgo=' }] } };
  };
  return { ...actual, readSubject };
});

const run = process.env.ROLES_DB_TEST === 'yes' ? describe : describe.skip;
const discover = 'discover-check';
const picture = 'picture-check';
const id = randomUUID();
const pass: Verdict = { kind: 'eligible', reasonCode: 'clean', severity: null, shelf: null, retry: false };
const refuse: Verdict = { ...pass, kind: 'not_listed', reasonCode: 'policy_flag', severity: 'flag' };
const files = new Map<string, Buffer>();
const png = '<img src="data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+A8AAQUBAScY42YAAAAASUVORK5CYII=">';
const sources = new Set<string>();
const items = new Set<string>();
let owner: string;

// Deliberately give the owner a newer draft with different content.
async function page(body = '<p>Coral</p>') {
  const publicKey = randomUUID() + '/one.html';
  const draftKey = randomUUID() + '/two.html';
  files.set(publicKey, Buffer.from(body));
  files.set(draftKey, Buffer.from('PRIVATE_DRAFT'));
  const publishedAt = new Date();
  const { id: pageId } = await prisma.artifact.create({
    data: {
      ownerId: owner, makerBotId: id, makerName: 'Pico', title: 'New draft', kind: 'page', openScope: 'link',
      latestVersion: 2, publishedVersion: 1, publishedTitle: 'Reef', publishedAt,
      versions: { create: [
        { number: 1, fileKey: publicKey, publishedAt, sizeBytes: Buffer.byteLength(body), summary: 'PRIVATE_HISTORY' },
        { number: 2, fileKey: draftKey, sizeBytes: Buffer.byteLength('PRIVATE_DRAFT') },
      ] },
    },
  });
  const ref = { kind: 'artifact', id: pageId } as const;
  sources.add(pageId);
  await setOnDiscover(ref, { on: true }, owner);
  const row = await prisma.discoverListing.findFirstOrThrow({ where: { item: { artifactId: pageId } } });
  expect(row.state).toBe('checking');
  items.add(row.itemId);
  const read = () => prisma.discoverListing.findUniqueOrThrow({ where: { id: row.id } });
  const events = () => prisma.discoverEvent.count({ where: { itemId: row.itemId, kind: { in: ['shelf', 'listing'] } } });
  return { ref, row, subject: 'l:' + row.id, read, events };
}

function world(maxAttempts = 2) {
  let offset = 0;
  const gate = createDiscoverGate((verdict, tx) => engine.verifyHandOver(verdict, tx));
  const now = () => new Date(Date.now() + offset);
  const engine: DecisionEngine = createEngine({ store, gate, now, maxAttempts, logger: { warn: () => undefined } });
  const config = createConfigService({ store, engine });
  const routes = new FakeRoutes();
  routes.register();
  async function candidate(model: string, slot: DecisionSlotId = discover) {
    const revision = await config.save(slot, { providerId: id, protocol: 'decision', model, policyVersion: 'v1' }, owner);
    expect((await config.validate(slot, revision.id, owner)).state).toBe('candidate');
    return revision.id;
  }
  async function live(model = 'first', slot: DecisionSlotId = discover) {
    const revision = await candidate(model, slot);
    await config.promote(slot, 'Local fixtures passed', owner, revision);
    return revision;
  }
  async function enqueue(subject: string, slot: DecisionSlotId = discover, mode: 'live' | 'shadow' = 'live') {
    const loaded = await gate.load(subject, mode);
    if (!loaded.ok) throw new Error(loaded.reason);
    const queued = await engine.enqueue(slot, subject, loaded.subject.fingerprint, mode);
    if (queued.status === 'refused') throw new Error(queued.reason);
    return queued.job;
  }
  /** Hold a real claim open between handover and acknowledgement. */
  async function settle(subject: string, mode: 'live' | 'shadow' = 'live', slot: DecisionSlotId = discover): Promise<CommittedVerdict> {
    const queued = await enqueue(subject, slot, mode);
    const job = await store.claimNext(slot, mode, now(), LEASE_MS);
    if (!job?.revisionId || job.id !== queued.id) throw new Error('missing claim');
    expect(await store.updateJob(job.id, { verdict: pass }, ['running'], job.claim)).toBe(true);
    return { subjectRef: subject, claim: job.claim, jobId: job.id, slot, revisionId: job.revisionId, fingerprint: job.fingerprint, verdict: pass };
  }
  return { engine, gate, config, routes, candidate, live, enqueue, settle, retry: (attempts = 1) => { offset += backoffMs(attempts); } };
}

type World = ReturnType<typeof world>;

/** Let the old worker deliver its verdict, then swap the route before it can acknowledge the handover. */
async function swap(w: World, subject: string) {
  await w.live();
  w.routes.set('Perplexity', 'first', { mode: 'always-clean' });
  const next = await w.candidate('second');
  const job = await w.enqueue(subject);
  const deliver = w.gate.commit.bind(w.gate);
  const spy = jest.spyOn(w.gate, 'commit').mockImplementationOnce(async (answer) => {
    await deliver(answer);
    await w.config.promote(discover, 'Checked second fixture', owner, next);
  });
  expect(await w.engine.runNext(discover)).toMatchObject({ kind: 'dropped', jobId: job.id });
  expect(await store.getJob(job.id)).toMatchObject({ status: 'queued', revisionId: next, verdict: null });
  return { job, deliver, spy };
}

const receipt = (jobId: string) => prisma.decisionReceipt.findUnique({ where: { jobId } });

async function clearSlots() {
  await prisma.decisionReceipt.deleteMany({});
  await prisma.decisionJob.deleteMany({});
  await prisma.decisionLog.deleteMany({});
  await prisma.decisionEvent.deleteMany({});
  await prisma.decisionRevision.deleteMany({});
  await prisma.decisionSlot.deleteMany({});
}

/** Wait for the lock dependency PostgreSQL actually observes, not a presumed scheduling delay. */
async function blockedBy(pid: number) {
  const until = Date.now() + 1200;
  do {
    const [row] = await prisma.$queryRaw<Array<{ pid: number }>>`
      SELECT pid FROM pg_stat_activity WHERE datname = current_database() AND ${pid}::int = ANY(pg_blocking_pids(pid))`;
    if (row) return row.pid;
    await new Promise((resolve) => setTimeout(resolve, 5));
  } while (Date.now() < until);
  throw new Error('expected a transaction waiting on the same writer');
}

run('Discover decision handover in PostgreSQL', () => {
  beforeAll(async () => {
    owner = (await prisma.user.create({ data: { uuid: id, email: id + '@example.test', name: 'Lina' } })).id;
    await prisma.decisionConnection.create({ data: { id: id, company: 'perplexity', model: 'made-up-' + id, name: 'Made up', url: 'https://' + id + '.example.test', apiKeyEncrypted: 'sealed', keyLast4: 'fake', priceIn: 0, priceOut: 0, termsSeen: '2026-12-23' } });
    await clearSlots();
  });
  beforeEach(() => {
    jest.spyOn(artifactFiles, 'read').mockImplementation(async (key) => {
      const bytes = files.get(key);
      if (!bytes) throw new Error('unexpected object');
      return bytes;
    });
  });
  afterEach(async () => {
    jest.restoreAllMocks();
    clearAdapters();
    await clearSlots();
  });
  afterAll(async () => {
    await prisma.decisionConnection.deleteMany({ where: { id } });
    // Without an owner (the setup failed) these two would lose their filter and match every row
    if (owner !== undefined) {
      await prisma.bot.deleteMany({ where: { ownerId: owner } });
      await prisma.user.deleteMany({ where: { id: owner } });
    }
    await prisma.discoverEvent.deleteMany({ where: { itemId: { in: [...items] } } });
    await prisma.discoverHold.deleteMany({ where: { sourceId: { in: [...sources] } } });
    await prisma.discoverGate.deleteMany({ where: { subjectId: { in: [...sources] } } });
    await prisma.$disconnect();
  });

  it('counts every unsure answer of today on the Automatic checks page, whatever came of it', async () => {
    const count = async () => (await decisionScreen()).unsureToday['discover-check']!;
    const subjectRef = 'mixed-history-' + randomUUID();
    const before = await count();
    const row = (verdict: string, reasonCode: string, usedFallback = false) => ({ jobId: randomUUID(), slot: 'discover-check', mode: 'live', subjectRef, verdict, reasonCode, usedFallback });
    // Listed while unsure, kept off for a doubt, and answered by a second model that found something: then two it was sure of
    await prisma.decisionLog.createMany({ data: [row('eligible', 'route_unsure'), row('not_listed', 'doubt'), row('not_listed', 'policy_flag', true), row('eligible', 'clean'), row('not_listed', 'policy_flag')] });
    try {
      expect(await count()).toBe(before + 3);
    } finally {
      await prisma.decisionLog.deleteMany({ where: { subjectRef } });
    }
  });

  it('1, 2, 9: concurrent duplicate deliveries write once, then a higher replay advances the receipt only', async () => {
    const w = world();
    await w.live();
    const p = await page();
    const message = await w.settle(p.subject);
    await Promise.all([w.gate.commit(message), w.gate.commit(message)]);
    const listed = await p.read();
    expect(listed).toMatchObject({ state: 'on_discover', epoch: p.row.epoch });
    expect(await prisma.discoverEvent.count({ where: { listingId: p.row.id, kind: 'listing' } })).toBe(2);
    const logSize = await p.events();
    const claim = message.claim + 1;
    await prisma.decisionJob.update({ where: { id: message.jobId }, data: { claim } });
    await w.gate.commit({ ...message, claim });
    expect(await receipt(message.jobId)).toMatchObject({ claim, applied: true, verdict: pass });
    // Even if the producer replays a conflicting result for a claim it already delivered,
    // the receiver's high-water mark protects the listing independently of the job fence.
    for (const stale of [claim, message.claim]) {
      await prisma.decisionJob.update({ where: { id: message.jobId }, data: { claim: stale, verdict: { ...refuse } } });
      await w.gate.commit({ ...message, claim: stale, verdict: refuse });
      expect(await receipt(message.jobId)).toMatchObject({ claim, verdict: pass });
    }
    expect(await p.read()).toEqual(listed);
    expect(await p.events()).toBe(logSize);
    await setOnDiscover(p.ref, { on: false }, owner);
    await w.gate.commit(message); // The lost acknowledgment can arrive after withdrawal.
    expect((await p.read()).state).toBe('off');
    for (const patch of [{ fingerprint: 'foreign' }, { slot: picture } as const, { subjectRef: 'l:foreign' }]) {
      await expect(w.gate.commit({ ...message, ...patch })).rejects.toThrow();
    }
  });

  it('2, 3: promote and roll back immediately after delivery replace eligible → refusal → eligible under increasing claims', async () => {
    const w = world();
    const p = await page('[[stand-in:flag]]');
    const { job, deliver, spy } = await swap(w, p.subject);
    const first = await receipt(job.id);
    expect(first).toMatchObject({ applied: true, verdict: { kind: 'eligible' } });
    expect((await p.read()).state).toBe('on_discover');
    spy.mockImplementationOnce(async (answer) => {
      await deliver(answer);
      await w.config.rollback(discover, 'Restore first fixture', owner);
    });
    expect(await w.engine.runNext(discover)).toMatchObject({ kind: 'dropped', jobId: job.id });
    const second = await receipt(job.id);
    expect(second?.claim).toBeGreaterThan(first!.claim);
    expect(second?.verdict).toMatchObject({ kind: 'not_listed' });
    expect((await prisma.discoverEvent.findMany({ where: { listingId: p.row.id } })).map(({ data }) => data))
      .toContainEqual(expect.objectContaining({ from: 'on_discover', to: 'needs_changes' }));
    expect(await p.read()).toMatchObject({ state: 'needs_changes', epoch: p.row.epoch, listedAt: null });
    expect(await w.engine.runNext(discover)).toMatchObject({ kind: 'committed', jobId: job.id, verdict: { kind: 'eligible' } });
    expect((await receipt(job.id))?.claim).toBeGreaterThan(second!.claim);
    expect(await p.read()).toMatchObject({ state: 'on_discover', epoch: p.row.epoch, heldReason: null, reasonCode: null });
    expect(await store.getJob(job.id)).toMatchObject({ status: 'done', verdict: { kind: 'eligible' } });
    const changes = await prisma.decisionEvent.findMany({ where: { action: { in: ['promote', 'rollback'] } } });
    expect(changes.map((event) => event.action).sort()).toEqual(['promote', 'promote', 'rollback']);
    for (const event of changes) expect(event).toMatchObject({ actorId: owner, createdAt: expect.any(Date) });
  });

  it('4: replacing the publication during the second decision keeps the earlier receipt and drops the new answer', async () => {
    const w = world();
    const p = await page('[[stand-in:flag]]');
    const { job, spy } = await swap(w, p.subject);
    const first = await receipt(job.id);
    const recheck = w.gate.recheck.bind(w.gate);
    jest.spyOn(w.gate, 'recheck').mockImplementationOnce(async (ref, mode) => {
      await prisma.$transaction(async (tx) => {
        await tx.artifact.update({ where: { id: p.ref.id }, data: { publishedVersion: 2, publishedTitle: 'A second reef' } });
        await reconcileDiscover(tx, p.ref);
      });
      return recheck(ref, mode);
    });
    expect(await w.engine.runNext(discover)).toMatchObject({ kind: 'stale', jobId: job.id });
    expect(spy).toHaveBeenCalledTimes(1);
    expect(await receipt(job.id)).toEqual(first);
    expect(await store.getJob(job.id)).toMatchObject({ status: 'stale', verdict: null });
    expect(await p.read()).toMatchObject({ state: 'off', reasonCode: 'new_version' });
    expect(await prisma.discoverListing.findFirst({ where: { itemId: p.row.itemId, versionNumber: 2 } })).toMatchObject({ state: 'checking' });
  });

  it('4: an Off after the route recheck but before delivery makes the settled job stale', async () => {
    const w = world();
    await w.live();
    const p = await page();
    const job = await w.enqueue(p.subject);
    const commit = w.gate.commit.bind(w.gate);
    jest.spyOn(w.gate, 'commit').mockImplementationOnce(async (answer) => {
      await setOnDiscover(p.ref, { on: false }, owner);
      return commit(answer);
    });
    expect(await w.engine.runNext(discover)).toMatchObject({ kind: 'stale' });
    expect(await store.getJob(job.id)).toMatchObject({ status: 'stale', verdict: null });
    expect(await p.read()).toMatchObject({ state: 'off' });
    expect(await receipt(job.id)).toBeNull();
  });

  it('5: an unavailable replacement retries with backoff, then fails without overwriting an applied verdict', async () => {
    const w = world(3); // The first claim was delivered before the new route took over.
    const p = await page();
    const { job, spy } = await swap(w, p.subject);
    const first = await p.read();
    w.routes.set('Perplexity', 'second', { mode: 'fail' });
    expect(await w.engine.runNext(discover)).toMatchObject({ kind: 'retry' });
    expect(await w.engine.runNext(discover)).toBeNull();
    w.retry(2);
    expect(await w.engine.runNext(discover)).toMatchObject({ kind: 'failed' });
    await consumeFailures();
    expect(await store.getJob(job.id)).toMatchObject({ status: 'failed', verdict: null });
    expect(spy).toHaveBeenCalledTimes(1);
    expect(await p.read()).toEqual(first);
    expect(first.state).toBe('on_discover');
  });

  it('6: the exact PostgreSQL transaction writing the listing blocks promotion, with no reliance on a subsequent repin', async () => {
    const w = world();
    await w.live();
    await w.candidate('second');
    const p = await page();
    const message = await w.settle(p.subject);
    jest.spyOn(w.engine, 'repinAfterChange').mockResolvedValue(undefined);
    let writer: Promise<void> | undefined;
    let promote: Promise<unknown> | undefined;
    try {
      await prisma.$transaction(async (locker) => {
        // Pause the real write in PostgreSQL with the least restrictive row lock that blocks an UPDATE.
        const [row] = await locker.$queryRaw<Array<{ pid: number }>>`
          SELECT pg_backend_pid() AS pid FROM discover_listings WHERE id = ${p.row.id} FOR SHARE`;
        writer = w.gate.commit(message);
        const listingWriter = await Promise.race([blockedBy(row.pid), writer.then(() => { throw new Error('no listing write'); })]);
        promote = w.config.promote(discover, 'Second fixture checked', owner);
        // An independent or earlier verification would have released the slot lock, or would be on another backend.
        await Promise.race([blockedBy(listingWriter), promote.then(() => { throw new Error('promotion escaped the write fence'); })]);
        expect(await p.read()).toEqual(p.row);
      });
    } finally {
      await Promise.all([writer, promote]);
    }
    expect((await p.read()).state).toBe('on_discover');
    expect((await store.getSlot(discover)).liveRevisionId).not.toBe(message.revisionId);
    // Independently of stale job detection, a false verifyHandOver result must abort.
    const late = await page();
    const stale = await w.settle(late.subject);
    const falseFence = createDiscoverGate(async () => false);
    await expect(falseFence.commit(stale)).rejects.toThrow();
    expect(await late.read()).toEqual(late.row);
    expect(await receipt(stale.jobId)).toBeNull();
  });

  it('6: a still-running job cannot write after another route went live, even before repinning', async () => {
    const w = world();
    await w.live();
    await w.candidate('second');
    const p = await page();
    const message = await w.settle(p.subject);
    jest.spyOn(w.engine, 'repinAfterChange').mockResolvedValue(undefined);
    await w.config.promote(discover, 'Live setting changed', owner);
    expect(await store.getJob(message.jobId)).toMatchObject({ status: 'running', claim: message.claim, revisionId: message.revisionId });
    await expect(w.gate.commit(message)).rejects.toThrow();
    expect(await receipt(message.jobId)).toBeNull();
    expect(await p.read()).toEqual(p.row);
  });

  it('6: no write from a watching claim or a message substituted for the settled verdict', async () => {
    const w = world();
    await w.live();
    await w.config.watch(discover, await w.candidate('second'), owner);
    const p = await page(png);
    const other = await page();
    const watching = await w.settle(p.subject, 'shadow');
    await expect(w.gate.commit(watching)).rejects.toThrow();
    const message = await w.settle(p.subject);
    const substitutions: Partial<CommittedVerdict>[] = [
      { claim: message.claim + 1 }, { revisionId: randomUUID() }, { slot: picture },
      { subjectRef: other.subject }, { fingerprint: 'another' }, { verdict: refuse },
      { verdict: { ...pass, reasonCode: 'changed' } }, { verdict: { ...pass, severity: 'flag' } },
    ];
    for (const patch of substitutions) {
      await expect(w.gate.commit({ ...message, ...patch })).rejects.toThrow();
    }
    // Change one stored field at a time, keeping the message valid for the real listing.
    const where = { id: message.jobId };
    await prisma.decisionJob.update({ where, data: { subjectRef: other.subject } });
    await expect(w.gate.commit(message)).rejects.toThrow();
    await prisma.decisionJob.update({ where, data: { subjectRef: p.subject, fingerprint: 'foreign' } });
    await expect(w.gate.commit(message)).rejects.toThrow();
    await w.live('vision', picture);
    const inapplicable = await w.settle(other.subject, 'live', picture);
    await expect(w.gate.commit(inapplicable)).rejects.toThrow();
    expect(await p.read()).toEqual(p.row);
    expect(await other.read()).toEqual(other.row);
    expect(await prisma.decisionReceipt.count()).toBe(0);
  });

  it('6: an epoch change after the object read is rejected inside the transaction, even for a partial Picture verdict', async () => {
    const w = world();
    await w.live();
    const p = await page(png);
    const message = await w.settle(p.subject);
    const raced = createDiscoverGate(async (answer, tx) => {
      const valid = await w.engine.verifyHandOver(answer, tx);
      await setOnDiscover(p.ref, { on: false }, owner);
      await setOnDiscover(p.ref, { on: true }, owner);
      return valid;
    });
    await expect(raced.commit(message)).rejects.toThrow();
    expect(await receipt(message.jobId)).toBeNull();
    expect(await p.read()).toMatchObject({ state: 'checking', epoch: p.row.epoch + 1 });
  });

  it('7: the exact published text passes alone and a picture waits for a Picture verdict even when there is no route', async () => {
    const w = world();
    await w.live();
    const plain = await page();
    await w.enqueue(plain.subject);
    expect(await w.engine.runNext(discover)).toMatchObject({ kind: 'committed' });
    expect((await plain.read()).state).toBe('on_discover');
    const actual = w.routes.seen.find(({ input }) => input.subjectRef === plain.subject)?.input;
    expect(actual?.text).toContain('Coral');
    expect(actual?.text).toContain('Reef');
    expect(actual?.text).not.toMatch(/PRIVATE|New draft/);
    expect(JSON.stringify(await prisma.decisionLog.findMany({}))).not.toMatch(/Coral|Reef|PRIVATE/);

    const p = await page('<p>Coral</p>' + png);
    const text = await w.enqueue(p.subject);
    const image = await w.enqueue(p.subject, picture);
    expect(image.status).toBe('waiting');
    expect(await w.engine.runNext(discover)).toMatchObject({ kind: 'committed', verdict: { kind: 'eligible' } });
    expect(await receipt(text.id)).toMatchObject({ applied: false });
    expect(await w.engine.runNext(picture)).toBeNull();
    expect(await p.read()).toEqual(p.row);
    await w.live('vision', picture);
    expect(await w.engine.runNext(picture)).toMatchObject({ kind: 'committed', jobId: image.id });
    expect((await p.read()).state).toBe('on_discover');
    expect(w.routes.seen.find(({ input }) => input.subjectRef === p.subject && input.slot === picture)?.input.media)
      .toEqual([{ kind: 'image', ref: expect.stringMatching(/^data:image\/png;base64,/) }]);
  });

  it.each([discover, picture] as const)('7: a refusal from %s applies before the other slot answers', async (slot) => {
    const w = world();
    await w.live();
    await w.live('vision', picture);
    const p = await page((slot === picture ? '[[stand-in:cover-flag]]' : '[[stand-in:flag]]') + png);
    await w.enqueue(p.subject, slot);
    expect(await w.engine.runNext(slot)).toMatchObject({ kind: 'committed', verdict: { kind: 'not_listed' } });
    expect(await p.read()).toMatchObject({ state: 'needs_changes', listedAt: null });
  });

  it('8: only the consumer marks an exhausted job without a verdict, and only on its current epoch', async () => {
    const w = world();
    await w.live();
    w.routes.set('Perplexity', 'first', { mode: 'fail', retryable: false });
    const p = await page();
    const job = await w.enqueue(p.subject);
    expect(await w.engine.runNext(discover)).toMatchObject({ kind: 'failed' });
    expect(await store.getJob(job.id)).toMatchObject({ status: 'failed', verdict: null });
    expect(await p.read()).toEqual(p.row);
    const stale = await page();
    await w.enqueue(stale.subject);
    expect(await w.engine.runNext(discover)).toMatchObject({ kind: 'failed' });
    await setOnDiscover(stale.ref, { on: false }, owner);
    await setOnDiscover(stale.ref, { on: true }, owner);
    await consumeFailures();
    expect(await p.read()).toMatchObject({ state: 'cant_verify', reasonCode: 'check_unavailable' });
    expect(await stale.read()).toMatchObject({ state: 'checking', epoch: stale.row.epoch + 1 });
  });

  it('8: a failed handover has a settled verdict. Only delivery is retried, never the provider call', async () => {
    const w = world();
    await w.live();
    const p = await page();
    const job = await w.enqueue(p.subject);
    const blocked = jest.spyOn(w.gate, 'commit').mockRejectedValue(new Error('fixture_write_outage'));
    expect(await w.engine.runNext(discover)).toMatchObject({ kind: 'retry' });
    w.retry();
    expect(await w.engine.runNext(discover)).toMatchObject({ kind: 'failed' });
    blocked.mockRestore();
    expect(await store.getJob(job.id)).toMatchObject({ status: 'failed', verdict: { kind: 'eligible' } });
    await consumeFailures(undefined, w.engine, w.gate);
    expect(await p.read()).toEqual(p.row);
    expect(await w.engine.runNext(discover)).toMatchObject({ kind: 'committed' });
    expect((await p.read()).state).toBe('on_discover');
    expect(w.routes.seen.filter(({ input }) => input.subjectRef === p.subject)).toHaveLength(1);
  });

  it('7: two slots arriving at once produce one approval and both receipts', async () => {
    const w = world();
    await w.live();
    await w.live('vision', picture);
    const p = await page(png);
    const text = await w.settle(p.subject);
    const image = await w.settle(p.subject, 'live', picture);
    await Promise.all([w.gate.commit(text), w.gate.commit(image)]);
    expect(await p.read()).toMatchObject({ state: 'on_discover' });
    expect(await prisma.decisionReceipt.count({ where: { subjectRef: p.subject, applied: true } })).toBe(2);
    expect(await prisma.discoverEvent.count({ where: { listingId: p.row.id, kind: 'listing' } })).toBe(2);
  });

  it('7: two refusals keep both receipts without overwriting the first refusal', async () => {
    const w = world();
    await w.live();
    await w.live('vision', picture);
    const p = await page(png);
    const text = await w.settle(p.subject);
    const image = await w.settle(p.subject, 'live', picture);
    const first = { ...refuse, reasonCode: 'image_flag' };
    await prisma.decisionJob.update({ where: { id: image.jobId }, data: { verdict: first } });
    await w.gate.commit({ ...image, verdict: first });
    expect((await p.read()).state).toBe('needs_changes');
    const before = await p.events();
    await prisma.decisionJob.update({ where: { id: text.jobId }, data: { verdict: { ...refuse } } });
    await w.gate.commit({ ...text, verdict: refuse });
    expect(await receipt(image.jobId)).toMatchObject({ applied: true, verdict: first });
    expect(await receipt(text.jobId)).toMatchObject({ applied: true, verdict: refuse });
    expect(await p.events()).toBe(before);
  });

  it.each([
    ['a page that loads a code library, so only partly read', '<p>Coral</p><script src="https://cdn.jsdelivr.net/npm/three@0.160.0/build/three.min.js"></script>'],
    ['a page that shows another page inside it', '<p>Coral</p><iframe src="https://example.invalid/"></iframe>'],
    ['a page with sound', '<p>Coral</p><audio src="ding.mp3"></audio>'],
    ['a model that could not say', '<p>Coral [[stand-in:unsure]]</p>'],
  ])('the check is not strict, so a doubt lists: %s', async (_case, body) => {
    const w = world();
    await w.live();
    const p = await page(body);
    await w.enqueue(p.subject);
    expect(await w.engine.runNext(discover)).toMatchObject({ kind: 'committed', verdict: { kind: 'eligible' } });
    expect(await p.read()).toMatchObject({ state: 'on_discover', reasonCode: null, heldReason: null });
  });

  it('a page that may hold a key stays off, and is never told it broke a rule', async () => {
    const w = world();
    await w.live();
    const p = await page('<p>password: Zx9qLm4TvB7n</p>');
    await w.enqueue(p.subject);
    expect(await w.engine.runNext(discover)).toMatchObject({ kind: 'committed', verdict: { kind: 'not_listed', reasonCode: 'doubt' } });
    expect(await p.read()).toMatchObject({ state: 'cant_verify', reasonCode: 'secret_found', heldReason: null, listedAt: null, checkQueuedAt: null });
    // Never the key itself, anywhere it is kept
    expect(JSON.stringify([await p.read(), await prisma.discoverEvent.findMany(), await prisma.decisionLog.findMany()])).not.toContain('Zx9qLm4TvB7n');
  });

  it.each([
    ['in the words', '<p>' + 'coral '.repeat(20_000) + 'password: Zx9qLm4TvB7n</p>'],
    ['in the code', '<script>/*' + ' '.repeat(250_000) + '*/const apiKey = "Zx9qLm4TvB7nQ2"</script>'],
    ['in a comment far longer than one piece', '<script>/*' + 'coral '.repeat(40_000) + 'password: ExampleOnlySecret */</script>'],
    ['in a long text in backticks', '<script>const note = `' + 'coral '.repeat(40_000) + 'password: ExampleOnlySecret`</script>'],
    ['with blank space between the name and the value', '<p>password:' + ' '.repeat(250_000) + 'Zx9qLm4TvB7n</p>'],
  ])('a key past what the model reads still keeps the page off, %s', async (_case, body) => {
    const w = world();
    await w.live();
    const p = await page(body);
    await w.enqueue(p.subject);
    expect(await w.engine.runNext(discover)).toMatchObject({ verdict: { kind: 'not_listed', reasonCode: 'doubt' } });
    expect(await p.read()).toMatchObject({ state: 'cant_verify', reasonCode: 'secret_found' });
  });

  it('a long program that only works out its token still lists', async () => {
    const w = world();
    await w.live();
    const p = await page('<script>/* a game */' + 'move(); '.repeat(30_000) + 'const token = this.nextToken();</script>');
    await w.enqueue(p.subject);
    expect(await w.engine.runNext(discover)).toMatchObject({ verdict: { kind: 'eligible' } });
  });

  it('a long page with no key lists, and one too big to search does not', async () => {
    const w = world();
    await w.live();
    const long = await page('<p>' + 'coral '.repeat(40_000) + '</p>');
    await w.enqueue(long.subject);
    expect(await w.engine.runNext(discover)).toMatchObject({ verdict: { kind: 'eligible' } });
    const huge = await page('<p>' + 'coral '.repeat(1_000_000) + '</p>');
    await w.enqueue(huge.subject);
    expect(await w.engine.runNext(discover)).toMatchObject({ verdict: { kind: 'not_listed', reasonCode: 'doubt' } });
    expect(await huge.read()).toMatchObject({ state: 'cant_verify', heldReason: null });
  });

  it('a new shelf for a listed page keeps the time it went on Discover', async () => {
    const w = world();
    await w.live();
    const p = await page();
    const message = await w.settle(p.subject);
    await w.gate.commit(message);
    const first = await p.read();
    expect(first).toMatchObject({ state: 'on_discover', listedAt: expect.any(Date) });
    await new Promise((resolve) => setTimeout(resolve, 20));
    const claim = message.claim + 1;
    const games = await prisma.discoverShelf.findUniqueOrThrow({ where: { slug: 'games' } });
    const verdict = { ...pass, shelf: games.id };
    await prisma.decisionJob.update({ where: { id: message.jobId }, data: { claim, verdict: { ...verdict } } });
    await w.gate.commit({ ...message, claim, verdict });
    expect(await prisma.discoverItem.findUniqueOrThrow({ where: { id: first.itemId } })).toMatchObject({ shelfAutoId: games.id });
    expect(await p.read()).toMatchObject({ state: 'on_discover', listedAt: first.listedAt });
  });

  it('a later clean answer to the same question replaces a doubt', async () => {
    const w = world();
    await w.live();
    const p = await page();
    const message = await w.settle(p.subject);
    const doubt: Verdict = { ...pass, kind: 'not_listed', reasonCode: 'doubt' };
    await prisma.decisionJob.update({ where: { id: message.jobId }, data: { verdict: { ...doubt } } });
    await w.gate.commit({ ...message, verdict: doubt });
    expect(await p.read()).toMatchObject({ state: 'cant_verify', reasonCode: 'coverage_missing' });
    const claim = message.claim + 1;
    await prisma.decisionJob.update({ where: { id: message.jobId }, data: { claim, verdict: { ...pass } } });
    await w.gate.commit({ ...message, claim });
    expect(await p.read()).toMatchObject({ state: 'on_discover', reasonCode: null, epoch: p.row.epoch });
  });

  it('7: replacing an immediate refusal with a text pass still requires the missing Picture check', async () => {
    const w = world();
    await w.live();
    const p = await page(png);
    const message = await w.settle(p.subject);
    await prisma.decisionJob.update({ where: { id: message.jobId }, data: { verdict: { ...refuse } } });
    await w.gate.commit({ ...message, verdict: refuse });
    expect(await p.read()).toMatchObject({ state: 'needs_changes', reasonCode: 'policy' });
    const claim = message.claim + 1;
    await prisma.decisionJob.update({ where: { id: message.jobId }, data: { claim, verdict: { ...pass } } });
    await w.gate.commit({ ...message, claim });
    expect(await p.read()).toMatchObject({ state: 'checking', listedAt: null, heldReason: null, epoch: p.row.epoch });
    expect(await receipt(message.jobId)).toMatchObject({ applied: false });
    await w.live('vision', picture);
    await w.enqueue(p.subject, picture);
    expect(await w.engine.runNext(picture)).toMatchObject({ kind: 'committed' });
    expect(await p.read()).toMatchObject({ state: 'on_discover', epoch: p.row.epoch });
  });

  it('7: a verdict that a route change took away from its job cannot decide the listing when the other slot answers', async () => {
    const w = world();
    await w.live();
    await w.live('vision', picture);
    const p = await page(png);
    const text = await w.settle(p.subject);
    await w.gate.commit(text); // waits for the Picture check: its receipt is stored, not applied
    expect(await receipt(text.jobId)).toMatchObject({ applied: false });
    const next = await w.candidate('second');
    await w.config.promote(discover, 'Checked second fixture', owner, next); // the repin takes the verdict from the job and asks the new route
    expect(await store.getJob(text.jobId)).toMatchObject({ status: 'queued', revisionId: next, verdict: null });
    const image = await w.settle(p.subject, 'live', picture);
    await w.gate.commit(image);
    expect(await p.read()).toMatchObject({ state: 'checking', listedAt: null });
    expect(await receipt(image.jobId)).toMatchObject({ applied: false });
    // The new route's own answer then decides
    expect(await w.engine.runNext(discover)).toMatchObject({ kind: 'committed', jobId: text.jobId });
    expect(await p.read()).toMatchObject({ state: 'on_discover' });
  });

  it('7: an approval whose Discover verdict was taken away goes back to Checking until the new route answers', async () => {
    const w = world();
    await w.live();
    await w.live('vision', picture);
    const p = await page(png);
    const image = await w.settle(p.subject, 'live', picture);
    const text = await w.settle(p.subject);
    await w.gate.commit(image);
    await w.gate.commit(text);
    expect(await p.read()).toMatchObject({ state: 'on_discover' });
    // The picture slot is asked again with a higher claim while the text job's verdict has been cleared by a requeue
    await prisma.decisionJob.update({ where: { id: text.jobId }, data: { status: 'queued', verdict: Prisma.DbNull } });
    const claim = image.claim + 1;
    await prisma.decisionJob.update({ where: { id: image.jobId }, data: { claim, verdict: { ...pass } } });
    await w.gate.commit({ ...image, claim });
    expect(await p.read()).toMatchObject({ state: 'checking' });
  });

  it('1: a duplicate that read the receipt before the first delivery finished is still acknowledged after the owner withdrew', async () => {
    const w = world();
    await w.live();
    const p = await page();
    const message = await w.settle(p.subject);
    // The duplicate's first look finds nothing. Before it goes on, the first delivery commits and the owner withdraws the version.
    jest.spyOn(prisma.decisionReceipt, 'findUnique').mockImplementationOnce((async () => {
      await w.gate.commit(message);
      await setOnDiscover(p.ref, { on: false }, owner);
      return null;
    }) as unknown as typeof prisma.decisionReceipt.findUnique);
    await expect(w.gate.commit(message)).resolves.toBeUndefined();
    expect((await p.read()).state).toBe('off');
    expect(await receipt(message.jobId)).toMatchObject({ claim: message.claim, applied: true });
  });

  it('1: a duplicate that lost the race to the first delivery inside the fence is acknowledged too, when its receipt is there', async () => {
    const w = world();
    await w.live();
    const p = await page();
    const message = await w.settle(p.subject);
    jest.spyOn(prisma.decisionReceipt, 'findUnique').mockImplementationOnce((async () => {
      await w.gate.commit(message);
      await prisma.decisionJob.update({ where: { id: message.jobId }, data: { claim: message.claim + 1 } }); // the job moved on: the fence now refuses this claim
      return null;
    }) as unknown as typeof prisma.decisionReceipt.findUnique);
    await expect(w.gate.commit(message)).resolves.toBeUndefined();
    expect(await receipt(message.jobId)).toMatchObject({ claim: message.claim, applied: true });
    expect((await p.read()).state).toBe('on_discover');
  });

  it('7: a verdict that was replaced on its job by another answer does not stand either', async () => {
    const w = world();
    await w.live();
    await w.live('vision', picture);
    const p = await page(png);
    const text = await w.settle(p.subject);
    await w.gate.commit(text); // eligible, waiting for the Picture check
    await prisma.decisionJob.update({ where: { id: text.jobId }, data: { verdict: { ...refuse } } }); // asked again: a different answer now sits on the job
    const image = await w.settle(p.subject, 'live', picture);
    await w.gate.commit(image);
    expect(await p.read()).toMatchObject({ state: 'checking', listedAt: null });
  });

  it('7: the other slot\'s job is share-locked while the receipt is combined, so a requeue waits for the commit and cannot slip in between', async () => {
    const w = world();
    await w.live();
    await w.live('vision', picture);
    const p = await page(png);
    const text = await w.settle(p.subject);
    await w.gate.commit(text); // eligible, waiting for the Picture check
    const image = await w.settle(p.subject, 'live', picture);
    let requeue: Promise<unknown> | undefined;
    let commit: Promise<void> | undefined;
    // A second connection holds a plain lock on the text job (what a repin's UPDATE needs), then clears its verdict only after the commit has started
    await prisma.$transaction(async (locker) => {
      const [row] = await locker.$queryRaw<Array<{ pid: number }>>`SELECT pg_backend_pid() AS pid FROM decision_jobs WHERE id = ${text.jobId} FOR UPDATE`;
      commit = w.gate.commit(image);
      // The commit waits behind that lock because it takes the text job FOR SHARE. A plain read would not wait.
      await Promise.race([blockedBy(row.pid), commit.then(() => { throw new Error('the commit did not wait for the other slot job'); })]);
      await locker.decisionJob.update({ where: { id: text.jobId }, data: { status: 'queued', verdict: Prisma.DbNull } });
      requeue = Promise.resolve();
    });
    await commit;
    await requeue;
    // The commit saw the verdict as the requeue left it: gone, so the listing is not approved by it
    expect(await p.read()).toMatchObject({ state: 'checking', listedAt: null });
    expect(await receipt(image.jobId)).toMatchObject({ applied: false });
  });

  it('1: a duplicate with no receipt at all is still refused when the version is gone', async () => {
    const w = world();
    await w.live();
    const p = await page();
    const message = await w.settle(p.subject);
    await setOnDiscover(p.ref, { on: false }, owner);
    await expect(w.gate.commit(message)).rejects.toThrow();
    expect(await receipt(message.jobId)).toBeNull();
  });

  it('9: changing the shelf is a new decision, with no change to the maker’s own choice', async () => {
    const w = world();
    await w.live();
    const p = await page();
    await setOnDiscover(p.ref, { shelf: 'none' }, owner);
    const message = await w.settle(p.subject);
    await w.gate.commit(message);
    const shelf = await prisma.discoverShelf.findUniqueOrThrow({ where: { slug: 'games' } });
    const claim = message.claim + 1;
    const verdict = { ...pass, shelf: shelf.id };
    await prisma.decisionJob.update({ where: { id: message.jobId }, data: { claim, verdict } });
    await w.gate.commit({ ...message, claim, verdict });
    const item = await prisma.discoverItem.findUniqueOrThrow({ where: { id: p.row.itemId } });
    expect(item).toMatchObject({ shelfAutoId: shelf.id, makerShelfState: 'none' });
  });

  it('9: a replacement needs an applied receipt for the same job, subject, claim sequence and fingerprint', async () => {
    const w = world();
    await w.live();
    const p = await page();
    const other = await page();
    const message = await w.settle(p.subject);
    const foreign = await w.settle(other.subject);
    await w.gate.commit(message);
    await w.gate.commit(foreign);
    const listed = await p.read();
    const replace = { jobId: message.jobId, claim: message.claim + 1, fingerprint: message.fingerprint, waitForPicture: false };
    const input = { listingId: p.row.id, epoch: p.row.epoch, outcome: { kind: 'needs_changes', reason: 'policy' } } as const;
    const write = (patch: Partial<typeof replace>) => prisma.$transaction((tx) => acceptCheckResult(input, undefined, { tx, replace: { ...replace, ...patch } }));
    const stale = { accepted: false, why: 'stale' };
    expect(await write({ claim: message.claim })).toEqual(stale);
    expect(await write({ fingerprint: 'wrong' })).toEqual(stale);
    expect(await write({ jobId: foreign.jobId, fingerprint: foreign.fingerprint })).toEqual(stale);
    await prisma.decisionReceipt.update({ where: { jobId: message.jobId }, data: { applied: false } });
    expect(await write({})).toEqual(stale);
    expect(await p.read()).toEqual(listed);
  });

  it('9: the listing core rechecks a new ban even after the handover gate has read its subject', async () => {
    const p = await page();
    const ban = await prisma.ban.create({ data: { userId: owner, worldId: null, universeId: null, isActive: true, reason: 'fixture' } });
    try {
      const result = await prisma.$transaction((tx) => acceptCheckResult({ listingId: p.row.id, epoch: p.row.epoch, outcome: { kind: 'pass' } }, undefined, { tx }));
      expect(result).toEqual({ accepted: false, why: 'stale' });
      expect(await p.read()).toEqual(p.row);
    } finally {
      await prisma.ban.delete({ where: { id: ban.id } });
    }
  });

  it('9: a new epoch between recheck and commit refuses the old claim on the same version and title', async () => {
    const w = world();
    await w.live();
    const p = await page();
    const message = await w.settle(p.subject);
    await setOnDiscover(p.ref, { on: false }, owner);
    await setOnDiscover(p.ref, { on: true }, owner);
    await expect(w.gate.commit(message)).rejects.toThrow();
    expect(await receipt(message.jobId)).toBeNull();
    expect(await p.read()).toMatchObject({ state: 'checking', epoch: p.row.epoch + 1 });
  });

  it('10: an existing approval allows a watching Candidate to log a result only. A live job is stale', async () => {
    const w = world();
    await w.live();
    const candidate = await w.candidate('second');
    await w.config.watch(discover, candidate, owner);
    const p = await page('[[stand-in:flag]]');
    const live = await w.enqueue(p.subject);
    expect(await acceptCheckResult({ listingId: p.row.id, epoch: p.row.epoch, outcome: { kind: 'pass' } })).toMatchObject({ accepted: true });
    const before = await p.read();
    expect(await w.gate.load(p.subject, 'live')).toMatchObject({ ok: false });
    expect(await w.gate.recheck(p.subject, 'live')).toMatchObject({ eligible: false });
    const shadow = await w.enqueue(p.subject, discover, 'shadow');
    expect(await w.engine.runNext(discover, 'live')).toMatchObject({ kind: 'stale', jobId: live.id });
    expect(await w.engine.runNext(discover, 'shadow')).toMatchObject({ kind: 'shadow', verdict: { kind: 'not_listed' } });
    expect(await prisma.decisionLog.findMany({ where: { jobId: shadow.id } })).toMatchObject([{
      revisionId: candidate, mode: 'shadow', verdict: 'not_listed', model: 'second', provider: 'Perplexity',
      usage: { inputTokens: expect.any(Number), outputTokens: expect.any(Number) }, latencyMs: expect.any(Number),
    }]);
    expect(await p.read()).toEqual(before);
    expect(await prisma.decisionReceipt.count()).toBe(0);
  });

  it('10: a different shown title invalidates the receipt even if the version and epoch did not change', async () => {
    const w = world();
    await w.live();
    const p = await page();
    const message = await w.settle(p.subject);
    await w.gate.commit(message);
    expect(await w.gate.recheck(p.subject, 'live')).toMatchObject({ eligible: true, fingerprint: message.fingerprint });
    // Keep the current publication intact and give its only receipt the fingerprint of the old title.
    const prior = listingFingerprint(p.row.id, p.row.epoch, p.row.versionNumber, 'Old reef');
    await prisma.decisionReceipt.update({ where: { jobId: message.jobId }, data: { fingerprint: prior } });
    expect(await w.gate.recheck(p.subject, 'live')).toMatchObject({ eligible: false });
    expect(await w.gate.recheck(p.subject, 'shadow')).toMatchObject({ eligible: true, fingerprint: message.fingerprint });
  });

  it('a future check does not read the version for either purpose', async () => {
    const w = world();
    const p = await page();
    await prisma.discoverListing.update({ where: { id: p.row.id }, data: { checkQueuedAt: new Date(Date.now() + LEASE_MS) } });
    for (const mode of ['live', 'shadow'] as const) {
      expect(await w.gate.load(p.subject, mode)).toMatchObject({ ok: false });
      expect(await w.gate.recheck(p.subject, mode)).toMatchObject({ eligible: false });
    }
    expect(artifactFiles.read).not.toHaveBeenCalled();
  });

  it('withdrawal during the object read stops dispatch before any provider receives the body', async () => {
    const w = world();
    await w.live();
    const p = await page();
    await w.enqueue(p.subject);
    jest.mocked(artifactFiles.read).mockImplementationOnce(async (key) => {
      await setOnDiscover(p.ref, { on: false }, owner);
      return files.get(key)!;
    });
    expect(await w.engine.runNext(discover)).toMatchObject({ kind: 'stale' });
    expect(w.routes.seen.filter(({ input }) => input.subjectRef === p.subject)).toHaveLength(0);
  });

  it.each(['held', 'off', 'unpublished', 'narrowed', 'expired', 'removed', 'banned'])('%s after the route answers prevents handover and further access to the body', async (change) => {
    const w = world();
    await w.live();
    const p = await page();
    const message = await w.settle(p.subject);
    const reads = jest.mocked(artifactFiles.read);
    reads.mockClear();
    if (change === 'held') await holdListing(p.row.id, 'policy', owner);
    if (change === 'off') await prisma.discoverItem.update({ where: { id: p.row.itemId }, data: { onDiscover: false } });
    if (change === 'unpublished') await prisma.artifact.update({ where: { id: p.ref.id }, data: { publishedVersion: null, publishedTitle: null, publishedAt: null } });
    if (change === 'narrowed') await prisma.artifact.update({ where: { id: p.ref.id }, data: { openScope: 'me' } });
    if (change === 'expired') await prisma.artifact.update({ where: { id: p.ref.id }, data: { expiresAt: new Date(0) } });
    if (change === 'removed') await prisma.artifact.delete({ where: { id: p.ref.id } });
    const ban = change === 'banned' ? await prisma.ban.create({ data: { userId: owner, worldId: null, universeId: null, isActive: true, reason: 'fixture' } }) : null;
    try {
      for (const mode of ['live', 'shadow'] as const) {
        expect(await w.gate.load(p.subject, mode)).toMatchObject({ ok: false });
        expect(await w.gate.recheck(p.subject, mode)).toMatchObject({ eligible: false, held: change === 'held' });
      }
      await expect(w.gate.commit(message)).rejects.toThrow();
      // After the rejected commit, so a read made while committing is seen too
      expect(reads).not.toHaveBeenCalled();
      expect(await receipt(message.jobId)).toBeNull();
      if (change !== 'removed') expect((await p.read()).state).not.toBe('on_discover');
    } finally {
      if (ban) await prisma.ban.delete({ where: { id: ban.id } });
    }
  });

  it('a shared template checks its published snapshot and refuses the same job after the Brick is removed', async () => {
    const w = world();
    await w.live();
    const bot = await createBrick({ ownerId: owner, name: 'Reef helper', description: 'Coral', characterTextureId: 'brick-red', chatInstructions: 'Tell a reef story.', hello: 'Hi' });
    const choices = { audience: 'everyone' as const, leaveOutLook: false, optionalNeeds: [], examples: {}, routines: [] };
    const looked = await lookAtTemplate(bot.id, owner, choices);
    if (!looked.ok) throw new Error(looked.error);
    const shared = await shareTemplate(bot.id, owner, { ...choices, token: looked.look.token });
    if (!shared.ok) throw new Error(shared.error);
    await setTemplateDiscover(bot.id, owner, { on: true });
    const template = await prisma.brickTemplate.findUniqueOrThrow({ where: { botId: bot.id } });
    const row = await prisma.discoverListing.findFirstOrThrow({ where: { item: { brickTemplateId: template.id } } });
    sources.add(template.id);
    sources.add(bot.id);
    items.add(row.itemId);
    await prisma.bot.update({ where: { id: bot.id }, data: { chatInstructions: 'PRIVATE_NEW_DRAFT' } });
    const subject = 'l:' + row.id;
    const message = await w.settle(subject);
    const loaded = await w.gate.load(subject, 'live');
    if (!loaded.ok) throw new Error('expected published template');
    expect(loaded.subject.text).toContain('Tell a reef story.');
    expect(loaded.subject.text).not.toContain('PRIVATE_NEW_DRAFT');
    await prisma.bot.update({ where: { id: bot.id }, data: { deletedAt: new Date(), goneAt: new Date(), enabled: false } });
    await expect(w.gate.commit(message)).rejects.toThrow();
    expect(await w.gate.load(subject, 'live')).toMatchObject({ ok: false });
    expect(await receipt(message.jobId)).toBeNull();
  });
});
