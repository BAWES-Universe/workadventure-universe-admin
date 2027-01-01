/**
 * One test group per CodeRabbit finding on #1097 (the first pass), so each is shown fixed by a test that fails on the code before.
 */
import { denyAllGate } from '@/lib/decisions/subject-gate';
import { BACKOFF_BASE_MS, LEASE_MS, dedupeKeyFor } from '@/lib/decisions/engine';
import { decideVerdict } from '@/lib/decisions/outcome';
import type { NormalizedResult } from '@/lib/decisions/types';
import { makeWorld, subjectOf, type World } from '../../helpers/decisions-world';

const TEXT = 'A word search game about animals.';
const SEVERE = '[[stand-in:severe]] a synthetic placeholder for a serious case.';

async function live(options?: Parameters<typeof makeWorld>[0]): Promise<World> {
  const world = makeWorld(options);
  world.gate.put(subjectOf('v1', TEXT));
  await world.goLive('discover-check', 'prov-a', 'model-a');
  return world;
}
const later = (world: World, ms: number) => void (world.clock.now = new Date(world.clock.now.getTime() + ms));
const second = (world: World) => world.config.save('discover-check', { providerId: 'prov-b', protocol: 'structured-chat', model: 'model-b', policyVersion: 'p2' }, 'a');

describe('CR: the settings view is one picture', () => {
  it('a promote that lands between reading the pointers and the states does not show Live as Replaced', async () => {
    const world = await live();
    const next = await second(world);
    await world.config.validate('discover-check', next.id, 'a');
    const original = world.store.listRevisions.bind(world.store);
    let once = true;
    world.store.listRevisions = async (slot) => {
      if (once) {
        once = false;
        await world.config.promote('discover-check', 'evidence', 'a'); // lands after the pointers were read, before the states
      }
      return original(slot);
    };
    const view = await world.config.view('discover-check');
    expect(view.live?.id).toBe(next.id);
    expect(view.live?.label).toBe('Live');
    expect(view.candidate).toBeNull();
  });
});

describe('CR: the settings view gives up rather than mix two pictures', () => {
  it('when the settings keep moving during every read, it says so (a 409) instead of returning a mix', async () => {
    const world = await live();
    const original = world.store.listRevisions.bind(world.store);
    let flip = 0;
    world.store.listRevisions = async (slot) => {
      const rows = await original(slot);
      // Each read of the states is followed by a move of the pointers
      flip += 1;
      await world.store.setSlot(slot, { candidateRevisionId: flip % 2 ? 'moving-a' : 'moving-b' });
      return rows;
    };
    await expect(world.config.view('discover-check')).rejects.toMatchObject({ code: 'view_unsteady', status: 409 });
    expect(flip).toBe(3);
  });
});

describe('CR: a live job is not lost across the repin gap', () => {
  it('a worker that finds its route replaced puts the job back in line, and it is checked under the new route', async () => {
    const world = await live();
    const next = await second(world);
    await world.config.validate('discover-check', next.id, 'a');
    await world.engine.enqueue('discover-check', 'v1', 'fp-v1-1');
    world.engine.repinAfterChange = async () => undefined; // the repin after the promote has not run yet when the worker gets here
    world.gate.beforeRecheck = async () => {
      world.gate.beforeRecheck = null;
      await world.config.promote('discover-check', 'evidence', 'a');
    };
    expect(await world.engine.runNext('discover-check')).toMatchObject({ kind: 'stale', reasonCode: 'revision_replaced' });
    expect(await world.store.getJob('job-1')).toMatchObject({ status: 'waiting', verdict: null });
    expect((await world.engine.runDue('discover-check')).map((outcome) => outcome.kind)).toEqual(['committed']);
    expect(world.gate.commits).toHaveLength(1);
  });
});

describe('CR: job identity has no delimiter collisions', () => {
  it('two different versions whose references share a joined form are two jobs; the same one is still deduplicated', async () => {
    const world = await live();
    const first = await world.engine.enqueue('discover-check', 'a:b', 'c');
    const other = await world.engine.enqueue('discover-check', 'a', 'b:c');
    expect(first.status).toBe('queued');
    expect(other.status).toBe('queued');
    expect(dedupeKeyFor('discover-check', 'live', 'a:b', 'c')).not.toBe(dedupeKeyFor('discover-check', 'live', 'a', 'b:c'));
    expect((await world.engine.enqueue('discover-check', 'a:b', 'c')).status).toBe('deduplicated');
    expect(dedupeKeyFor('discover-check', 'live', 'x'.repeat(120), 'y'.repeat(120)).length).toBeLessThan(400);
  });
});

describe('CR: a watching job belongs to its Candidate', () => {
  it('a replacement Candidate checks the same version again; the same Candidate is still deduplicated', async () => {
    const world = await live();
    const first = await second(world);
    await world.config.validate('discover-check', first.id, 'a');
    await world.config.watch('discover-check', first.id, 'a');
    expect((await world.engine.enqueue('discover-check', 'v1', 'fp-v1-1', 'shadow')).status).toBe('queued');
    expect(await world.engine.runNext('discover-check', 'shadow')).toMatchObject({ kind: 'shadow' });
    expect((await world.engine.enqueue('discover-check', 'v1', 'fp-v1-1', 'shadow')).status).toBe('deduplicated');
    const replacement = await world.config.save('discover-check', { providerId: 'prov-a', protocol: 'structured-chat', model: 'model-c', policyVersion: 'p3' }, 'a');
    world.routes.set('fake-a', 'model-c', {});
    await world.config.validate('discover-check', replacement.id, 'a');
    await world.config.watch('discover-check', replacement.id, 'a');
    expect((await world.engine.enqueue('discover-check', 'v1', 'fp-v1-1', 'shadow')).status).toBe('queued');
  });

  it('with no Candidate, a watching job is refused before anything is looked up or revived (a stale one is not turned into a lost job)', async () => {
    const world = await live();
    const next = await second(world);
    await world.config.validate('discover-check', next.id, 'a');
    await world.config.watch('discover-check', next.id, 'a');
    await world.engine.enqueue('discover-check', 'v1', 'fp-v1-1', 'shadow');
    await world.config.promote('discover-check', 'evidence', 'a'); // no Candidate left; the watching job ends
    expect((await world.store.getJob('job-1'))?.status).toBe('stale');
    expect(await world.engine.enqueue('discover-check', 'v1', 'fp-v1-1', 'shadow')).toEqual({ status: 'refused', reason: 'no_candidate' });
    expect((await world.store.getJob('job-1'))?.status).toBe('stale');
  });
});

describe('CR: a settled verdict survives a hand-over that gave up', () => {
  it('asked for again on the same route, it is handed over again and the route is not asked a second time', async () => {
    const world = await live({ maxAttempts: 2 });
    world.gate.commitError = true;
    await world.engine.enqueue('discover-check', 'v1', 'fp-v1-1');
    await world.engine.runNext('discover-check');
    later(world, BACKOFF_BASE_MS * 4);
    expect(await world.engine.runNext('discover-check')).toMatchObject({ kind: 'failed' });
    expect(await world.store.getJob('job-1')).toMatchObject({ status: 'failed', verdict: { kind: 'eligible' } });
    const calls = world.routes.callsTo('fake-a', 'model-a');
    world.gate.commitError = false;
    expect((await world.engine.enqueue('discover-check', 'v1', 'fp-v1-1')).status).toBe('queued');
    expect(await world.store.getJob('job-1')).toMatchObject({ attempts: 0, verdict: { kind: 'eligible' } });
    expect(await world.engine.runNext('discover-check')).toMatchObject({ kind: 'committed', verdict: { kind: 'eligible' } });
    expect(world.routes.callsTo('fake-a', 'model-a')).toBe(calls);
  });

  it('a check that failed with no verdict still starts over', async () => {
    const world = await live({ maxAttempts: 1 });
    world.routes.set('fake-a', 'model-a', { mode: 'fail', failCode: 'provider_down', retryable: true });
    await world.engine.enqueue('discover-check', 'v1', 'fp-v1-1');
    await world.engine.runNext('discover-check');
    expect((await world.store.getJob('job-1'))?.status).toBe('failed');
    await world.engine.enqueue('discover-check', 'v1', 'fp-v1-1');
    expect(await world.store.getJob('job-1')).toMatchObject({ status: 'queued', verdict: null, attempts: 0 });
  });
});

describe('CR: a finding is not cleared by a released hold', () => {
  async function severeUnderHold() {
    const world = makeWorld();
    world.gate.put(subjectOf('v1', SEVERE));
    await world.goLive('discover-check', 'prov-a', 'model-a');
    world.gate.commitError = true;
    world.gate.current.set('v1', { eligible: true, fingerprint: 'fp-v1-1', held: true }); // a hold appeared while the check was running
    await world.engine.enqueue('discover-check', 'v1', 'fp-v1-1');
    await world.engine.runNext('discover-check');
    expect(await world.store.getJob('job-1')).toMatchObject({ verdict: { reasonCode: 'held', severity: 'severe' } });
    return world;
  }

  it('the settled severe finding is handed over as it was, and the route is not asked again', async () => {
    const world = await severeUnderHold();
    const calls = world.routes.callsTo('fake-a', 'model-a');
    world.gate.commitError = false;
    world.gate.current.set('v1', { eligible: true, fingerprint: 'fp-v1-1', held: false }); // the hold was released
    world.gate.subjects.set('v1', subjectOf('v1', TEXT)); // and the text now reads clean: it must not matter
    later(world, BACKOFF_BASE_MS);
    expect(await world.engine.runNext('discover-check')).toMatchObject({ kind: 'committed', verdict: { kind: 'not_listed', severity: 'severe' } });
    expect(world.routes.callsTo('fake-a', 'model-a')).toBe(calls);
    expect(world.gate.commits[0].verdict).toMatchObject({ kind: 'not_listed', severity: 'severe' });
  });
});

describe('CR: a severe second-model finding is kept when a hold appears', () => {
  const result = (status: NormalizedResult['status'], policy: NormalizedResult['policy']): NormalizedResult => ({
    status,
    policy,
    shelf: { choice: null, confidence: null },
    coverage: { text: 'full' },
    uncertainty: null,
    reasonCode: status,
    provider: 'p',
    model: 'm',
    usage: { inputTokens: 1, outputTokens: 1, images: 0, costMicros: 1 },
    latencyMs: 1,
    error: null,
  });
  it('unsure first model, severe second model, then a hold: not listed and still severe', () => {
    expect(decideVerdict({ held: true, primary: result('unsure', 'unknown'), fallback: result('rejected', 'severe') })).toMatchObject({ kind: 'not_listed', reasonCode: 'held', severity: 'severe' });
  });
  it('a hold with no finding at all carries none', () => {
    expect(decideVerdict({ held: true, primary: result('answered', 'pass'), fallback: null })).toMatchObject({ reasonCode: 'held', severity: null });
  });
});

describe('CR: a verdict is settled on the job before it is handed over', () => {
  it('the job already holds the verdict while the hand-over runs', async () => {
    const world = await live();
    let seen: unknown;
    const original = world.gate.commit.bind(world.gate);
    world.gate.commit = async (committed) => {
      seen = (await world.store.getJob(committed.jobId))?.verdict;
      await original(committed);
    };
    await world.engine.enqueue('discover-check', 'v1', 'fp-v1-1');
    await world.engine.runNext('discover-check');
    expect(seen).toMatchObject({ kind: 'eligible' });
  });

  it('when the verdict cannot be written, nothing is handed over', async () => {
    const world = await live();
    const original = world.store.updateJob.bind(world.store);
    world.store.updateJob = async (id, patch, from, claim) => (patch.verdict && !patch.status ? false : original(id, patch, from, claim));
    await world.engine.enqueue('discover-check', 'v1', 'fp-v1-1');
    expect(await world.engine.runNext('discover-check')).toMatchObject({ kind: 'dropped' });
    expect(world.gate.commits).toHaveLength(0);
  });
});

describe('CR: what is handed over is what the job holds, also when a hold changed it', () => {
  it('a kept eligible verdict that a hold turns into a refusal is written to the job before it is handed over', async () => {
    const world = await live();
    world.gate.commitError = true;
    await world.engine.enqueue('discover-check', 'v1', 'fp-v1-1');
    await world.engine.runNext('discover-check');
    expect(await world.store.getJob('job-1')).toMatchObject({ verdict: { kind: 'eligible' } });
    world.gate.commitError = false;
    world.gate.current.set('v1', { eligible: true, fingerprint: 'fp-v1-1', held: true }); // a hold appeared
    // The hand-over works but the job cannot be marked done afterwards
    const original = world.store.updateJob.bind(world.store);
    world.store.updateJob = async (id, patch, from, claim) => (patch.status === 'done' ? false : original(id, patch, from, claim));
    later(world, BACKOFF_BASE_MS);
    expect(await world.engine.runNext('discover-check')).toMatchObject({ kind: 'dropped' });
    expect(world.gate.commits).toHaveLength(1);
    expect(world.gate.commits[0].verdict).toMatchObject({ kind: 'not_listed', reasonCode: 'held' });
    // The job holds what was handed over, not the eligible verdict it held before
    expect(await world.store.getJob('job-1')).toMatchObject({ verdict: { kind: 'not_listed', reasonCode: 'held' } });
  });
});

describe('CR: a hand-over is fenced against a route that was replaced', () => {
  it('the claim counts up when anyone but the worker moves the job', async () => {
    const world = await live();
    await world.engine.enqueue('discover-check', 'v1', 'fp-v1-1');
    const job = await world.store.claimNext('discover-check', null, world.clock.now, LEASE_MS);
    await world.store.updateJob('job-1', { status: 'waiting', revisionId: null }, ['running']); // a repin
    expect((await world.store.getJob('job-1'))?.claim).toBe((job?.claim as number) + 1);
    expect(await world.store.updateJob('job-1', { status: 'done' }, ['waiting', 'running'], job?.claim)).toBe(false);
  });

  it('a gate that checks the hand-over where it writes refuses a verdict whose route was replaced meanwhile', async () => {
    const world = await live();
    const next = await second(world);
    await world.config.validate('discover-check', next.id, 'a');
    const checked: boolean[] = [];
    const original = world.gate.commit.bind(world.gate);
    world.gate.commit = async (committed) => {
      // The promote lands after the engine's own checks and before the listing side writes
      if (checked.length === 0) await world.config.promote('discover-check', 'evidence', 'a');
      const ok = await world.engine.verifyHandOver(committed, world.store);
      checked.push(ok);
      if (!ok) throw new Error('not the owner any more');
      await original(committed);
    };
    await world.engine.enqueue('discover-check', 'v1', 'fp-v1-1');
    expect(await world.engine.runNext('discover-check')).toMatchObject({ kind: 'dropped' });
    expect(checked).toEqual([false]);
    expect(world.gate.commits).toHaveLength(0);
    // The job was put behind the new route and is checked there
    expect((await world.engine.runDue('discover-check')).map((outcome) => outcome.kind)).toEqual(['committed']);
    expect(checked).toEqual([false, true]);
    expect(world.gate.commits).toHaveLength(1);
  });

  it('the hand-over carries the route it came from', async () => {
    const world = await live();
    await world.engine.enqueue('discover-check', 'v1', 'fp-v1-1');
    await world.engine.runNext('discover-check');
    expect(world.gate.commits[0].revisionId).toBe((await world.store.getSlot('discover-check')).liveRevisionId);
  });
});

describe('Opus: a promote right after a delivered hand-over (which verdict wins)', () => {
  it('the job is decided again under the new route; the later claim is the verdict that counts, and it is the one the job ends with', async () => {
    const world = await live();
    const next = await second(world);
    await world.config.validate('discover-check', next.id, 'a');
    // The listing side's rule: per job, the verdict with the highest claim wins
    const applied = new Map<string, { claim: number; kind: string; revisionId: string }>();
    const original = world.gate.commit.bind(world.gate);
    let promoted = false;
    world.gate.commit = async (committed) => {
      await original(committed);
      const held = applied.get(committed.jobId);
      if (!held || committed.claim > held.claim) applied.set(committed.jobId, { claim: committed.claim, kind: committed.verdict.kind, revisionId: committed.revisionId });
      if (!promoted) {
        promoted = true;
        await world.config.promote('discover-check', 'evidence', 'a'); // lands after the hand-over was delivered, before the job was marked done
      }
    };
    await world.engine.enqueue('discover-check', 'v1', 'fp-v1-1');
    expect(await world.engine.runNext('discover-check')).toMatchObject({ kind: 'dropped' });
    expect((await world.engine.runDue('discover-check')).map((outcome) => outcome.kind)).toEqual(['committed']);
    expect(world.gate.commits).toHaveLength(2);
    expect(world.gate.commits[1].claim).toBeGreaterThan(world.gate.commits[0].claim);
    expect(world.gate.commits[1].revisionId).toBe(next.id);
    // What the listing side holds is what the engine's own record holds: the later claim, under the new route
    const job = await world.store.getJob('job-1');
    expect(applied.get('job-1')).toMatchObject({ claim: world.gate.commits[1].claim, revisionId: next.id });
    expect(job?.verdict?.kind).toBe(applied.get('job-1')?.kind);
    expect(job?.claim).toBe(world.gate.commits[1].claim);
  });
});

describe('Opus: a replaced route\'s finding stays on the log', () => {
  it('the log row for a job sent back keeps the kind and severity the replaced route found', async () => {
    const world = makeWorld();
    world.gate.put(subjectOf('v1', SEVERE));
    await world.goLive('discover-check', 'prov-a', 'model-a');
    const next = await second(world);
    await world.config.validate('discover-check', next.id, 'a');
    await world.engine.enqueue('discover-check', 'v1', 'fp-v1-1');
    world.engine.repinAfterChange = async () => undefined; // the repin has not run yet when the worker gets here
    world.gate.beforeRecheck = async () => {
      world.gate.beforeRecheck = null;
      await world.config.promote('discover-check', 'evidence', 'a');
    };
    await world.engine.runNext('discover-check');
    expect(world.store.logs.at(-1)).toMatchObject({ verdict: 'stale', reasonCode: 'revision_replaced.not_listed.severe' });
  });
});

describe('CR: a gate must be able to take a verdict', () => {
  it('the deny-all gate has a hand-over that refuses, and reads nothing', async () => {
    await expect(denyAllGate.commit({ jobId: 'j', claim: 1, revisionId: 'r', slot: 'discover-check', subjectRef: 's', fingerprint: 'f', verdict: { kind: 'eligible', reasonCode: 'clean', severity: null, shelf: null, retry: false } })).rejects.toThrow('deny_all_gate');
    expect(await denyAllGate.load('x', 'live')).toEqual({ ok: false, reason: 'not_on_discover' });
  });
});
