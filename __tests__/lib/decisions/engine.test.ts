import { BACKOFF_BASE_MS, backoffMs, requiredFor } from '@/lib/decisions/engine';
import type { DecisionSubject } from '@/lib/decisions/types';
import { makeWorld, subjectOf, type World } from '../../helpers/decisions-world';

const GAME = 'A word search game about animals. Find the hidden words before the timer ends.';

async function started(options?: Parameters<typeof makeWorld>[0]): Promise<World> {
  const world = makeWorld(options);
  world.gate.put(subjectOf('v1', GAME));
  return world;
}

describe('no live route', () => {
  it('a version waits as Checking: nothing is read, nothing is approved, and it runs once a route is live', async () => {
    const world = await started();
    const queued = await world.engine.enqueue('discover-check', 'v1', 'fp-v1-1');
    expect(queued.status).toBe('waiting');
    expect(await world.engine.runNext('discover-check')).toBeNull();
    expect(world.routes.seen).toHaveLength(0);
    expect(world.gate.loads).toHaveLength(0);
    expect(world.gate.commits).toHaveLength(0);

    await world.goLive('discover-check', 'prov-a', 'model-a');
    const outcome = await world.engine.runNext('discover-check');
    expect(outcome).toMatchObject({ kind: 'committed', verdict: { kind: 'eligible' } });
    expect(world.gate.commits).toHaveLength(1);
  });

  it('a job that was already claimed when there is no route goes back to waiting and reads nothing', async () => {
    const world = await started();
    await world.goLive('discover-check', 'prov-a', 'model-a');
    await world.engine.enqueue('discover-check', 'v1', 'fp-v1-1');
    // The live setting is gone before the worker runs (a store edited by hand)
    await world.store.setSlot('discover-check', { liveRevisionId: null });
    expect(await world.engine.runNext('discover-check')).toMatchObject({ kind: 'waiting', reasonCode: 'no_live_route' });
    expect(world.routes.seen).toHaveLength(0);
    expect((await world.store.getJob('job-1'))?.status).toBe('waiting');
  });
});

describe('jobs', () => {
  it('pins the live setting to the job, deduplicates the same version, and treats a new version as a new job', async () => {
    const world = await started();
    const revisionId = await world.goLive('discover-check', 'prov-a', 'model-a');
    const first = await world.engine.enqueue('discover-check', 'v1', 'fp-v1-1');
    expect(first).toMatchObject({ status: 'queued', job: { revisionId, mode: 'live' } });
    expect((await world.engine.enqueue('discover-check', 'v1', 'fp-v1-1')).status).toBe('deduplicated');
    expect((await world.engine.enqueue('discover-check', 'v1', 'fp-v1-2')).status).toBe('queued');
    await world.engine.runNext('discover-check');
    expect((await world.engine.enqueue('discover-check', 'v1', 'fp-v1-1')).status).toBe('deduplicated');
    expect(world.store.jobs).toHaveLength(2);
  });

  it('the queue is bounded', async () => {
    const world = await started({ maxOpenJobs: 2 });
    await world.goLive('discover-check', 'prov-a', 'model-a');
    expect((await world.engine.enqueue('discover-check', 'a', '1')).status).toBe('queued');
    expect((await world.engine.enqueue('discover-check', 'b', '1')).status).toBe('queued');
    expect(await world.engine.enqueue('discover-check', 'c', '1')).toEqual({ status: 'refused', reason: 'queue_full' });
    // A repeat of one already in line is still the same job, not a refusal
    expect((await world.engine.enqueue('discover-check', 'a', '1')).status).toBe('deduplicated');
  });

  it('a failing route is retried with a growing wait, then given up on; the version stays Checking throughout and nothing is committed', async () => {
    const world = await started({ maxAttempts: 3 });
    await world.goLive('discover-check', 'prov-a', 'model-a');
    world.routes.set('fake-a', 'model-a', { mode: 'fail', failCode: 'provider_down', retryable: true });
    await world.engine.enqueue('discover-check', 'v1', 'fp-v1-1');

    expect(await world.engine.runNext('discover-check')).toMatchObject({ kind: 'retry', verdict: { kind: 'wait', reasonCode: 'provider_down' } });
    expect(await world.engine.runNext('discover-check')).toBeNull(); // not due yet
    world.clock.now = new Date(world.clock.now.getTime() + BACKOFF_BASE_MS);
    expect(await world.engine.runNext('discover-check')).toMatchObject({ kind: 'retry' });
    expect(await world.engine.runNext('discover-check')).toBeNull();
    world.clock.now = new Date(world.clock.now.getTime() + BACKOFF_BASE_MS * 2);
    expect(await world.engine.runNext('discover-check')).toMatchObject({ kind: 'failed' });
    expect(world.gate.commits).toHaveLength(0);
    expect(world.store.logs.map((entry) => entry.verdict)).toEqual(['wait', 'wait', 'wait']);
    expect(world.warnings.map((warning) => warning.code)).toContain('check_gave_up');
    expect(backoffMs(1)).toBe(BACKOFF_BASE_MS);
    expect(backoffMs(2)).toBe(BACKOFF_BASE_MS * 2);

    // Asked for again after the route recovers, the same version starts over
    world.routes.set('fake-a', 'model-a', { mode: 'normal' });
    expect((await world.engine.enqueue('discover-check', 'v1', 'fp-v1-1')).status).toBe('queued');
    expect(await world.engine.runNext('discover-check')).toMatchObject({ kind: 'committed' });
  });

  it('a route that answers outside its schema is a failure that is not retried', async () => {
    const world = await started();
    await world.goLive('discover-check', 'prov-a', 'model-a');
    world.routes.set('fake-a', 'model-a', { mode: 'bad-schema' });
    await world.engine.enqueue('discover-check', 'v1', 'fp-v1-1');
    expect(await world.engine.runNext('discover-check')).toMatchObject({ kind: 'failed', verdict: { reasonCode: 'bad_schema', retry: false } });
  });

  it('a timeout is a retryable failure', async () => {
    const world = await started();
    await world.goLive('discover-check', 'prov-a', 'model-a');
    world.routes.set('fake-a', 'model-a', { mode: 'timeout' });
    await world.engine.enqueue('discover-check', 'v1', 'fp-v1-1');
    expect(await world.engine.runNext('discover-check')).toMatchObject({ kind: 'retry', verdict: { reasonCode: 'timeout' } });
  });

  it('a worker that went away leaves a running job that is taken again after the lease', async () => {
    const world = await started();
    await world.goLive('discover-check', 'prov-a', 'model-a');
    await world.engine.enqueue('discover-check', 'v1', 'fp-v1-1');
    const job = await world.store.claimNext('discover-check', null, world.clock.now, 300_000);
    expect(job?.status).toBe('running');
    expect(await world.store.claimNext('discover-check', null, world.clock.now, 300_000)).toBeNull();
    const later = new Date(world.store.jobs[0].updatedAt.getTime() + 301_000);
    expect(await world.store.claimNext('discover-check', null, later, 300_000)).toMatchObject({ id: job?.id, attempts: 2 });
  });
});

describe('what may reach the engine', () => {
  it.each(['team_library', 'private', 'not_on_discover', 'not_authorized'] as const)('a version the gate refuses as %s never reaches a route', async (reason) => {
    const world = await started();
    await world.goLive('discover-check', 'prov-a', 'model-a');
    world.gate.refusals.set('v1', reason);
    await world.engine.enqueue('discover-check', 'v1', 'fp-v1-1');
    expect(await world.engine.runNext('discover-check')).toMatchObject({ kind: 'stale', reasonCode: `gate_${reason}` });
    expect(world.routes.seen).toHaveLength(0);
    expect(world.gate.commits).toHaveLength(0);
    expect(world.store.logs[0]).toMatchObject({ verdict: 'stale', provider: null, model: null });
  });

  it('a loose gate that hands over something that is not On Discover is refused by the engine itself', async () => {
    const world = await started();
    await world.goLive('discover-check', 'prov-a', 'model-a');
    world.gate.put({ ...subjectOf('lib1', 'Team roadmap, members only'), scope: 'team-library' } as unknown as DecisionSubject);
    await world.engine.enqueue('discover-check', 'lib1', 'fp-lib1-1');
    expect(await world.engine.runNext('discover-check')).toMatchObject({ kind: 'stale', reasonCode: 'gate_bad_scope' });
    expect(world.routes.seen).toHaveLength(0);
  });

  it('the default gate (until the listing core wires the real one) reads nothing', async () => {
    const { denyAllGate } = await import('@/lib/decisions/subject-gate');
    expect(await denyAllGate.load('anything', 'live')).toEqual({ ok: false, reason: 'not_on_discover' });
    expect((await denyAllGate.recheck('anything', 'live')).eligible).toBe(false);
  });

  it('the Picture check only runs on a version that has pictures', async () => {
    const world = await started();
    await world.goLive('picture-check', 'prov-a', 'model-vision');
    await world.engine.enqueue('picture-check', 'v1', 'fp-v1-1');
    expect(await world.engine.runNext('picture-check')).toMatchObject({ kind: 'stale', reasonCode: 'not_applicable' });
    expect(world.routes.seen).toHaveLength(0);
    expect(requiredFor('picture-check', ['text', 'image'])).toEqual(['image']);
    expect(requiredFor('discover-check', ['text', 'image', 'audio'])).toEqual(['text', 'audio']);
  });
});

describe('the permission and freshness check before anything is committed', () => {
  it('a version that is no longer On Discover when the answer arrives is dropped', async () => {
    const world = await started();
    await world.goLive('discover-check', 'prov-a', 'model-a');
    await world.engine.enqueue('discover-check', 'v1', 'fp-v1-1');
    world.gate.beforeRecheck = async () => void world.gate.current.set('v1', { eligible: false, fingerprint: 'fp-v1-1', held: false });
    expect(await world.engine.runNext('discover-check')).toMatchObject({ kind: 'stale', reasonCode: 'no_longer_on_discover' });
    expect(world.gate.commits).toHaveLength(0);
  });

  it('an answer about an older version is dropped once a newer one exists (stale results are rejected)', async () => {
    const world = await started();
    await world.goLive('discover-check', 'prov-a', 'model-a');
    await world.engine.enqueue('discover-check', 'v1', 'fp-v1-1');
    world.gate.beforeRecheck = async () => void world.gate.current.set('v1', { eligible: true, fingerprint: 'fp-v1-2', held: false });
    expect(await world.engine.runNext('discover-check')).toMatchObject({ kind: 'stale', reasonCode: 'subject_changed' });
    expect(world.gate.commits).toHaveLength(0);
    expect(world.store.logs[0]).toMatchObject({ verdict: 'stale' });
  });

  it('a version that changed before the check began is dropped without reading it to a route', async () => {
    const world = await started();
    await world.goLive('discover-check', 'prov-a', 'model-a');
    await world.engine.enqueue('discover-check', 'v1', 'fp-OLD');
    expect(await world.engine.runNext('discover-check')).toMatchObject({ kind: 'stale', reasonCode: 'subject_changed' });
    expect(world.routes.seen).toHaveLength(0);
  });

  it('a hold that appears while the check runs wins: never eligible, never cleared', async () => {
    const world = await started();
    await world.goLive('discover-check', 'prov-a', 'model-a');
    await world.engine.enqueue('discover-check', 'v1', 'fp-v1-1');
    world.gate.beforeRecheck = async () => void world.gate.current.set('v1', { eligible: true, fingerprint: 'fp-v1-1', held: true });
    expect(await world.engine.runNext('discover-check')).toMatchObject({ kind: 'committed', verdict: { kind: 'not_listed', reasonCode: 'held' } });
  });

  it('a version already held is never made eligible by a route, and the second model is not even asked', async () => {
    const world = await started();
    await world.goLive('discover-check', 'prov-a', 'model-a', { fallback: { providerId: 'prov-b', protocol: 'structured-chat', model: 'model-b' } });
    world.gate.put(subjectOf('v1', '[[stand-in:unsure]] cannot say', { held: true }));
    await world.engine.enqueue('discover-check', 'v1', 'fp-v1-1');
    expect(await world.engine.runNext('discover-check')).toMatchObject({ verdict: { kind: 'not_listed', reasonCode: 'held' } });
    expect(world.routes.callsTo('fake-b', 'model-b')).toBe(0);
  });

  it('when the route is replaced while a check is in flight, its answer is thrown away and the version is checked again under the new route', async () => {
    const world = await started();
    const first = await world.goLive('discover-check', 'prov-a', 'model-a');
    await world.engine.enqueue('discover-check', 'v1', 'fp-v1-1');
    // A second route is promoted (then rolled back) while the first one's check is running
    const second = await world.config.save('discover-check', { providerId: 'prov-b', protocol: 'structured-chat', model: 'model-b', policyVersion: 'p2' }, 'admin-1');
    await world.config.validate('discover-check', second.id, 'admin-1');
    world.routes.seen.length = 0;
    world.gate.beforeRecheck = async () => {
      world.gate.beforeRecheck = null;
      await world.config.promote('discover-check', 'evidence', 'admin-1');
    };
    const outcome = await world.engine.runNext('discover-check');
    // Moving the live route put the running job back in line behind the new one, so the old worker's answer finds the job changed and is thrown away
    expect(outcome).toMatchObject({ kind: 'dropped' });
    expect(world.gate.commits).toHaveLength(0);
    expect(await world.store.getJob('job-1')).toMatchObject({ status: 'queued', revisionId: second.id });
    expect((await world.store.getSlot('discover-check')).liveRevisionId).toBe(second.id);
    expect(first).not.toBe(second.id);
    expect(await world.engine.runNext('discover-check')).toMatchObject({ kind: 'committed' });
    expect(world.routes.callsTo('fake-b', 'model-b')).toBe(1);
    expect(world.gate.commits).toHaveLength(1);
  });
});

describe('the second model', () => {
  it('settles an unsure answer when it is clean, and the cost of both calls is counted together', async () => {
    const world = await started();
    await world.goLive('discover-check', 'prov-a', 'model-a', { fallback: { providerId: 'prov-b', protocol: 'structured-chat', model: 'model-b' } });
    world.routes.set('fake-b', 'model-b', { mode: 'always-clean' });
    world.gate.put(subjectOf('v1', '[[stand-in:unsure]] a game the first route cannot decide on'));
    await world.engine.enqueue('discover-check', 'v1', 'fp-v1-1');
    expect(await world.engine.runNext('discover-check')).toMatchObject({ kind: 'committed', verdict: { kind: 'eligible', reasonCode: 'fallback_clean' } });
    expect(world.store.logs[0]).toMatchObject({ usedFallback: true, model: 'model-b', usage: { costMicros: 20 } });
  });

  it('an unsure answer the second model cannot settle either is not listed, and a finding by the first is never put to it', async () => {
    const world = await started();
    await world.goLive('discover-check', 'prov-a', 'model-a', { fallback: { providerId: 'prov-b', protocol: 'structured-chat', model: 'model-b' } });
    world.gate.put(subjectOf('v1', '[[stand-in:unsure]] something neither route can decide'));
    world.gate.put(subjectOf('v2', '[[stand-in:flag]] something the first route refuses'));
    await world.engine.enqueue('discover-check', 'v1', 'fp-v1-1');
    await world.engine.enqueue('discover-check', 'v2', 'fp-v2-1');
    expect(await world.engine.runNext('discover-check')).toMatchObject({ verdict: { kind: 'not_listed', reasonCode: 'doubt' } });
    expect(await world.engine.runNext('discover-check')).toMatchObject({ verdict: { kind: 'not_listed', severity: 'flag' } });
    expect(world.routes.callsTo('fake-b', 'model-b')).toBe(1);
  });

  it('a second model that fails leaves the version waiting and is retried; the first answer alone never lists it', async () => {
    const world = await started();
    await world.goLive('discover-check', 'prov-a', 'model-a', { fallback: { providerId: 'prov-b', protocol: 'structured-chat', model: 'model-b' } });
    world.gate.put(subjectOf('v1', '[[stand-in:unsure]] something'));
    world.routes.set('fake-b', 'model-b', { mode: 'fail', failCode: 'provider_down', retryable: true });
    await world.engine.enqueue('discover-check', 'v1', 'fp-v1-1');
    expect(await world.engine.runNext('discover-check')).toMatchObject({ kind: 'retry', verdict: { kind: 'wait', reasonCode: 'fallback_failed' } });
    expect(world.gate.commits).toHaveLength(0);
  });
});

describe('a Candidate only watches', () => {
  it('runs on real versions like a live route but its verdict is logged and never handed on', async () => {
    const world = await started();
    await world.goLive('discover-check', 'prov-a', 'model-a');
    const candidate = await world.config.save('discover-check', { providerId: 'prov-b', protocol: 'structured-chat', model: 'model-b', policyVersion: 'p2' }, 'admin-1');
    await world.config.validate('discover-check', candidate.id, 'admin-1');
    await world.config.watch('discover-check', candidate.id, 'admin-1');
    expect((await world.engine.enqueue('discover-check', 'v1', 'fp-v1-1', 'shadow')).status).toBe('queued');
    expect(await world.engine.runNext('discover-check', 'shadow')).toMatchObject({ kind: 'shadow', verdict: { kind: 'eligible' } });
    expect(world.gate.commits).toHaveLength(0);
    expect(world.gate.loads).toEqual([{ ref: 'v1', purpose: 'shadow' }]);
    expect(world.store.logs[0]).toMatchObject({ mode: 'shadow', revisionId: candidate.id, model: 'model-b' });
    // The live route is untouched by the watching
    expect((await world.store.getSlot('discover-check')).liveRevisionId).not.toBe(candidate.id);
  });

  it('there is nothing to watch without a Candidate', async () => {
    const world = await started();
    await world.goLive('discover-check', 'prov-a', 'model-a');
    expect(await world.engine.enqueue('discover-check', 'v1', 'fp-v1-1', 'shadow')).toEqual({ status: 'refused', reason: 'no_candidate' });
  });
});

describe('the listing side cannot take a verdict', () => {
  it('the version stays Checking and the check is made again later', async () => {
    const world = await started();
    await world.goLive('discover-check', 'prov-a', 'model-a');
    world.gate.commitError = true;
    await world.engine.enqueue('discover-check', 'v1', 'fp-v1-1');
    expect(await world.engine.runNext('discover-check')).toMatchObject({ kind: 'retry', verdict: { reasonCode: 'commit_failed' } });
    expect((await world.store.getJob('job-1'))?.status).toBe('queued');
    world.gate.commitError = false;
    world.clock.now = new Date(world.clock.now.getTime() + BACKOFF_BASE_MS);
    expect(await world.engine.runNext('discover-check')).toMatchObject({ kind: 'committed' });
    expect(world.gate.commits).toHaveLength(1);
  });
});

describe('what is kept', () => {
  it('no content reaches the decision log, the change log or any general log, even when a route echoes it in an error', async () => {
    const secret = 'MY-PRIVATE-PLAN-TEXT-12345';
    const world = makeWorld();
    world.gate.put(subjectOf('v1', `${secret} A word search game.`));
    await world.goLive('discover-check', 'prov-a', 'model-a');
    const spies = [jest.spyOn(console, 'log').mockImplementation(), jest.spyOn(console, 'warn').mockImplementation(), jest.spyOn(console, 'error').mockImplementation()];
    world.routes.set('fake-a', 'model-a', { mode: 'echo-content-in-error' });
    await world.engine.enqueue('discover-check', 'v1', 'fp-v1-1');
    await world.engine.runNext('discover-check');
    world.routes.set('fake-a', 'model-a', { mode: 'normal' });
    world.clock.now = new Date(world.clock.now.getTime() + BACKOFF_BASE_MS);
    await world.engine.runNext('discover-check');
    const everything = JSON.stringify({ logs: world.store.logs, events: world.store.events, jobs: world.store.jobs, warnings: world.warnings, console: spies.map((spy) => spy.mock.calls), commits: world.gate.commits });
    expect(everything).not.toContain(secret);
    expect(world.store.logs.length).toBeGreaterThanOrEqual(2);
    expect(world.store.logs[0]).toMatchObject({ verdict: 'wait', errorCode: 'adapter_error' });
    spies.forEach((spy) => spy.mockRestore());
  });

  it('records which provider and model really answered, with usage and latency', async () => {
    const world = await started();
    await world.goLive('discover-check', 'prov-a', 'model-a');
    await world.engine.enqueue('discover-check', 'v1', 'fp-v1-1');
    await world.engine.runNext('discover-check');
    expect(world.store.logs[0]).toMatchObject({ provider: 'fake-a', model: 'model-a', verdict: 'eligible', usage: { costMicros: 10, outputTokens: 20 }, errorCode: null, usedFallback: false });
    expect(typeof world.store.logs[0].latencyMs).toBe('number');
  });
});
