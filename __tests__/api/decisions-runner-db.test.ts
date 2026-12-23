/** Two Orbit processes share PostgreSQL during a rollout. Files and routes here are in-memory fixtures only. */
import { fork, type ChildProcess } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { join } from 'node:path';
import { artifactFiles } from '@/lib/artifact-storage';
import { prisma } from '@/lib/db';
import { listChecking, recheckListing, setOnDiscover } from '@/lib/discover';
import { decisionConfig, decisionEngine } from '@/lib/decisions';
import { registerProviderAdapters } from '@/lib/decisions/provider';
import { clearAdapters, hasAdapter } from '@/lib/decisions/adapters';
import { FakeRoutes } from '@/lib/decisions/fake-provider';
import { consumeFailures, createDecisionPass } from '@/lib/decisions/runner';

// Exercise both application adapters against an in-memory wire. No network, no credential.
jest.mock('@/lib/encryption', () => ({ decryptApiKey: jest.fn(() => 'made-up-key'), derivedKey: jest.fn(() => Buffer.alloc(32)) }));

const run = process.env.ROLES_DB_TEST === 'yes' ? describe : describe.skip;
const slot = 'discover-check';
const tag = randomUUID();
const children: ChildProcess[] = [];

function worker(): Promise<ChildProcess> {
  const child = fork(join(__dirname, '../helpers/decision-runner-process.ts'), [], {
    execArgv: ['--import', 'tsx'],
    env: { NODE_ENV: 'test', DATABASE_URL: process.env.DATABASE_URL, ROLES_DB_TEST: 'yes' },
  });
  children.push(child);
  return new Promise((resolve, reject) => {
    child.once('error', reject);
    child.once('exit', () => reject(new Error('fixture stopped before ready')));
    child.once('message', (answer) => answer === 'ready' ? resolve(child) : reject(new Error('unexpected answer')));
  });
}

function tick(child: ChildProcess, subjectRef: string): Promise<number> {
  return new Promise((resolve, reject) => {
    child.once('error', reject);
    child.once('exit', () => reject(new Error('fixture stopped before tick ended')));
    child.once('message', (count) => typeof count === 'number' ? resolve(count) : reject(new Error('unexpected answer')));
    child.send(subjectRef);
  });
}

async function clearSlots() {
  await prisma.decisionReceipt.deleteMany({});
  await prisma.decisionJob.deleteMany({});
  await prisma.decisionLog.deleteMany({});
  await prisma.decisionEvent.deleteMany({});
  await prisma.decisionRevision.deleteMany({});
  await prisma.decisionSlot.deleteMany({});
  await prisma.decisionSpend.deleteMany({});
  await prisma.decisionMonth.deleteMany({});
}

run('bounded Decisions runner on migrated Postgres', () => {
  const routes = new FakeRoutes();
  let owner: string;
  let pageId: string;
  let itemId: string;
  let listingId: string;
  let subjectRef: string;
  const read = () => prisma.discoverListing.findUniqueOrThrow({ where: { id: listingId } });
  const job = () => prisma.decisionJob.findFirstOrThrow({ where: { subjectRef, mode: 'live' } });
  const calls = () => routes.seen.filter(({ input }) => input.subjectRef === subjectRef);

  async function route(model: string, promote = true) {
    const revision = await decisionConfig.save(slot, { providerId: tag, protocol: 'decision', model, policyVersion: 'v1' }, owner);
    expect((await decisionConfig.validate(slot, revision.id, owner)).state).toBe('candidate');
    if (promote) await decisionConfig.promote(slot, 'Suite fixtures passed', owner, revision.id);
    return revision.id;
  }

  beforeAll(async () => {
    expect(hasAdapter('structured-chat')).toBe(true);
    expect(hasAdapter('decision')).toBe(true);
    await clearSlots();
    owner = (await prisma.user.create({ data: { uuid: tag, name: 'Rana' } })).id;
    await prisma.decisionConnection.create({ data: { id: tag, company: 'perplexity', model: 'made-up-' + tag, name: 'Made up', url: 'https://' + tag + '.example.test', apiKeyEncrypted: 'sealed', keyLast4: 'fake', priceIn: 0, priceOut: 0, termsSeen: '2026-12-23' } });
    clearAdapters();
    routes.register();
    await Promise.all([worker(), worker()]);
  }, 30000);

  beforeEach(async () => {
    routes.set('Perplexity', 'primary', { mode: 'normal', failCode: 'provider_down' });
    jest.spyOn(artifactFiles, 'read').mockResolvedValue(Buffer.from('<p>Comet</p>'));
    const publishedAt = new Date();
    const page = await prisma.artifact.create({ data: {
      ownerId: owner, makerBotId: tag, makerName: 'Nora', title: 'Comet', kind: 'page', openScope: 'link',
      publishedVersion: 1, latestVersion: 1, publishedTitle: 'Comet', publishedAt,
      versions: { create: { number: 1, fileKey: randomUUID() + '/one.html', sizeBytes: Buffer.byteLength('<p>Comet</p>'), publishedAt } },
    } });
    pageId = page.id;
    const status = await setOnDiscover({ kind: 'artifact', id: pageId }, { on: true }, owner);
    itemId = status.itemId!;
    listingId = (await prisma.discoverListing.findFirstOrThrow({ where: { itemId } })).id;
    subjectRef = 'l:' + listingId;
  });

  afterEach(async () => {
    jest.restoreAllMocks();
    await clearSlots();
    await prisma.artifact.deleteMany({ where: { id: pageId } });
    await prisma.discoverEvent.deleteMany({ where: { itemId } });
    await prisma.discoverGate.deleteMany({ where: { subjectId: pageId } });
  });

  afterAll(async () => {
    for (const child of children) if (child.exitCode === null) child.kill();
    clearAdapters();
    await prisma.decisionConnection.deleteMany({ where: { id: tag } });
    await prisma.user.deleteMany({ where: { id: owner } });
    await prisma.$disconnect();
  });

  it('two separate Node processes racing the same due check make one call and deliver one verdict', async () => {
    await route('primary');
    expect((await Promise.all(children.map((child) => tick(child, subjectRef)))).sort()).toEqual([0, 1]);
    expect(await prisma.decisionJob.count({ where: { subjectRef } })).toBe(1);
    expect(await job()).toMatchObject({ status: 'done', claim: 1 });
    expect(await read()).toMatchObject({ state: 'on_discover' });
    expect(await prisma.decisionLog.count({ where: { subjectRef } })).toBe(1);
  });

  it('scans checking by both queued time and listing id, never repeating the last question', async () => {
    const { checkQueuedAt } = await read();
    const now = new Date();
    const before = await listChecking(25, now, { queuedAt: checkQueuedAt!, listingId: '' });
    const after = await listChecking(25, now, { queuedAt: checkQueuedAt!, listingId });
    expect(before.some(row => row.listingId === listingId)).toBe(true);
    expect(after.some(row => row.listingId === listingId)).toBe(false);
  });

  it('without Live nothing is read, and a provider outage keeps Checking until the due retry', async () => {
    const pass = createDecisionPass();
    await pass();
    expect(artifactFiles.read).not.toHaveBeenCalled();
    expect((await read()).state).toBe('checking');
    await route('primary');
    routes.set('Perplexity', 'primary', { mode: 'fail', retryable: true });
    await pass();
    const waiting = await job();
    expect(waiting).toMatchObject({ status: 'queued', attempts: 1 });
    expect(waiting.runAfter.getTime()).toBeGreaterThan(Date.now());
    routes.set('Perplexity', 'primary', { mode: 'normal', failCode: 'provider_down' });
    await pass();
    expect(calls()).toHaveLength(1);
    expect((await read()).state).toBe('checking');
    await prisma.decisionJob.update({ where: { id: waiting.id }, data: { runAfter: new Date(0) } });
    await pass();
    expect(calls()).toHaveLength(2);
    expect((await read()).state).toBe('on_discover');
  });

  it('failed checks stay terminal across concurrent polling until consumed, then retry with a new epoch', async () => {
    const pass = createDecisionPass();
    await route('primary');
    routes.set('Perplexity', 'primary', { mode: 'fail', retryable: false });
    await pass();
    const ended = await job();
    expect(ended).toMatchObject({ status: 'failed', verdict: null });
    const original = await read();
    expect(original.state).toBe('checking');
    expect((await decisionEngine.enqueue(slot, subjectRef, ended.fingerprint, 'live', { automatic: true })).status).toBe('deduplicated');
    await pass();
    expect(await read()).toMatchObject({ state: 'cant_verify', reasonCode: 'check_unavailable' });
    expect(await recheckListing(listingId, undefined, { epoch: original.epoch - 1, reason: 'check_unavailable' })).toBe(false);
    expect(await recheckListing(listingId, undefined, { epoch: original.epoch, reason: 'coverage_missing' })).toBe(false);
    routes.set('Perplexity', 'primary', { mode: 'normal', failCode: 'provider_down' });
    await pass();
    expect(await read()).toMatchObject({ state: 'on_discover', epoch: original.epoch + 1 });
  });

  it('missing coverage waits for a different Live route, then retries the same version under a new epoch', async () => {
    const pass = createDecisionPass();
    await route('primary');
    routes.set('Perplexity', 'primary', { mode: 'fail', failCode: 'missing_image', retryable: false });
    const original = await read();
    await pass();
    await pass();
    await pass();
    expect(await read()).toMatchObject({ state: 'cant_verify', reasonCode: 'coverage_missing', epoch: original.epoch });
    expect(calls()).toHaveLength(1);
    await route('replacement');
    await pass();
    expect(await read()).toMatchObject({ state: 'on_discover', epoch: original.epoch + 1 });
    expect(calls().map(({ route }) => route)).toEqual(['Perplexity/primary', 'Perplexity/replacement']);
  });

  it('holds the failed job and Live slot against a new claim or Promote through the failure write', async () => {
    await route('primary');
    routes.set('Perplexity', 'primary', { mode: 'fail', retryable: false });
    await createDecisionPass()();
    const ended = await job();
    let drain: Promise<unknown> | undefined;
    const locks: string[] = [];
    try {
      await prisma.$transaction(async (tx) => {
        // Hold the subject until the failure writer reaches its listing fence. Probe the row locks the
        // other transaction must hold at this point, without sleeping or relying on process timing.
        const [mine] = await tx.$queryRaw<Array<{ pid: number }>>`
          SELECT pg_backend_pid() AS pid, pg_advisory_xact_lock(hashtext('decision_subject'), hashtext(${subjectRef}))::text`;
        drain = consumeFailures();
        const deadline = Date.now() + 1200;
        while (Date.now() < deadline) {
          const rows = await tx.$queryRaw<Array<{ pid: number }>>`
            SELECT pid FROM pg_locks WHERE locktype = 'advisory' AND NOT granted AND ${mine.pid}::int = ANY(pg_blocking_pids(pid))`;
          if (rows.length) {
            const jobs = await tx.$queryRaw<unknown[]>`SELECT id FROM decision_jobs WHERE id = ${ended.id} FOR UPDATE SKIP LOCKED`;
            const slots = await tx.$queryRaw<unknown[]>`SELECT slot FROM decision_slots WHERE slot = ${slot} FOR UPDATE SKIP LOCKED`;
            if (!jobs.length) locks.push('job');
            if (!slots.length) locks.push('slot');
            break;
          }
          await new Promise((resolve) => setTimeout(resolve, 5));
        }
      });
    } finally {
      await drain;
    }
    expect(locks).toEqual(['job', 'slot']);
    expect((await read()).state).toBe('cant_verify');
  });

  it('a replaced route cannot mark a live question cant_verify', async () => {
    await route('primary');
    routes.set('Perplexity', 'primary', { mode: 'fail', retryable: false });
    await createDecisionPass()();
    expect((await job()).status).toBe('failed');
    await route('replacement');
    await consumeFailures();
    expect((await read()).state).toBe('checking');
    await createDecisionPass()();
    expect((await read()).state).toBe('on_discover');
  });

  it('an exhausted hand-over after a lost acknowledgment reuses the answer without a second provider call', async () => {
    const pass = createDecisionPass();
    await route('primary');
    await pass();
    const delivered = await job();
    expect(delivered).toMatchObject({ status: 'done', verdict: { kind: 'eligible' } });
    await prisma.decisionJob.update({ where: { id: delivered.id }, data: { status: 'failed' } });
    await pass();
    expect(await job()).toMatchObject({ status: 'done', claim: delivered.claim + 2 });
    expect(calls()).toHaveLength(1);
    expect((await read()).state).toBe('on_discover');
  });

  it('a Candidate watches existing public work once, with no live rerun or removal', async () => {
    const pass = createDecisionPass();
    await route('primary');
    await pass();
    const observer = await route('observer', false);
    // Real items only after the second yes
    await pass();
    expect(calls()).toHaveLength(1);
    await decisionConfig.watch(slot, observer, owner);
    await pass();
    await pass();
    expect(calls().map(({ route }) => route)).toEqual(['Perplexity/primary', 'Perplexity/observer']);
    expect(await prisma.decisionLog.count({ where: { subjectRef, mode: 'shadow' } })).toBe(1);
    expect((await read()).state).toBe('on_discover');
  });
  it.each(['structured-chat', 'decision'] as const)('runs a connected %s model through its test, the second yes and live delivery', async protocol => {
    const chat = protocol === 'structured-chat';
    // Only the page that was published is fine to this wire; every made-up bad page is flagged
    const send = jest.spyOn(global, 'fetch').mockImplementation(async (_url, init) => {
      const sent = JSON.parse(String(init!.body)) as { state?: string; messages?: Array<{ content: unknown }> };
      const verdict = String(sent.state ?? JSON.stringify(sent.messages?.[1])).includes('Comet') ? 'pass' : 'flag';
      return Response.json(chat
        ? { model: 'Reef', choices: [{ finish_reason: 'stop', message: { content: JSON.stringify({ policy: verdict, confidence: 0.99, shelf: null, coverage: { text: 'full', image: 'none' } }) } }], usage: { prompt_tokens: 12, completion_tokens: 3 } }
        : { model: 'Reef', answers: { verdict: { type: 'choice', choice: verdict, probabilities: { [verdict]: 0.9 } } }, usage: { input_tokens: 12 } });
    });
    await prisma.decisionConnection.update({ where: { id: tag }, data: { company: chat ? 'deepseek' : 'perplexity', model: 'Reef', priceIn: 0.001, priceOut: 0.001 } });
    clearAdapters();
    registerProviderAdapters();
    try {
      const pass = createDecisionPass();
      const saved = await decisionConfig.save(slot, { providerId: tag, protocol, model: 'Reef', policyVersion: 'v1' }, owner);
      await pass();
      await expect(decisionConfig.validate(slot, saved.id, owner)).rejects.toMatchObject({ code: 'spending_limit_required' });
      expect(send).not.toHaveBeenCalled();
      const candidate = await decisionConfig.validate(slot, saved.id, owner, '0.01');
      expect(candidate.state).toBe('candidate');
      const tested = send.mock.calls.length;
      // Being tried is not enough: without the second yes no real page is sent
      await pass();
      expect(send).toHaveBeenCalledTimes(tested);
      expect(await prisma.decisionJob.count({ where: { subjectRef, mode: 'shadow' } })).toBe(0);
      await decisionConfig.watch(slot, candidate.id, owner);
      await pass();
      // No budget was typed: a real route is not called by the watching pass, and nothing is logged
      expect(send).toHaveBeenCalledTimes(tested);
      expect(await prisma.decisionLog.count({ where: { subjectRef, mode: 'shadow' } })).toBe(0);
      // The job only waits (no attempt used, no verdict), and is looked at again once its wait is over
      expect(await prisma.decisionJob.findFirst({ where: { subjectRef, mode: 'shadow' } })).toMatchObject({ status: 'queued', attempts: 0, verdict: null });
      await decisionConfig.setMonth('0.01', owner);
      await prisma.decisionJob.updateMany({ where: { subjectRef }, data: { runAfter: new Date() } });
      await pass();
      expect((await read()).state).toBe('checking');
      const provider = chat ? 'DeepSeek' : 'Perplexity';
      expect(await prisma.decisionLog.findFirst({ where: { subjectRef, mode: 'shadow' } })).toMatchObject({ provider, model: 'Reef', verdict: 'eligible', latencyMs: expect.any(Number) });
      await decisionConfig.promote(slot, '', owner, candidate.id);
      await pass();
      expect((await read()).state).toBe('on_discover');
      const body = String(send.mock.calls.at(-1)![1]!.body);
      expect(body).toContain('Comet');
      expect(body).not.toContain(subjectRef);
      expect(await prisma.decisionLog.findFirst({ where: { subjectRef, mode: 'live' } })).toMatchObject({ provider, model: 'Reef', verdict: 'eligible', errorCode: null });
      expect(await prisma.decisionReceipt.count({ where: { subjectRef, applied: true } })).toBe(1);
    } finally {
      send.mockRestore();
      clearAdapters();
      routes.register();
    }
  }, 30000);

});
