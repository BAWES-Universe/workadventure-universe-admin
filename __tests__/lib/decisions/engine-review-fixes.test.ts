/**
 * One test group per finding of the Opus read of #1097 (M = medium, L = low, I = info), so each is shown fixed by a failing-before test.
 */
import { AdapterError, normalizeAnswer, unregisterAdapter } from '@/lib/decisions/adapters';
import { BACKOFF_BASE_MS, GATE_TIMEOUT_MS, LEASE_MS, MAX_MEDIA_ITEMS, MAX_REF_CHARS, MAX_TEXT_CHARS } from '@/lib/decisions/engine';
import { CHECK_TIMEOUT_MS } from '@/lib/decisions/adapters';
import { VALIDATION_LEASE_MS } from '@/lib/decisions/config';
import type { DecisionAdapter } from '@/lib/decisions/types';
import { makeWorld, subjectOf, type World } from '../../helpers/decisions-world';

const TEXT = 'A word search game about animals.';

async function live(options?: Parameters<typeof makeWorld>[0]): Promise<World> {
  const world = makeWorld(options);
  world.gate.put(subjectOf('v1', TEXT));
  await world.goLive('discover-check', 'prov-a', 'model-a');
  return world;
}
const later = (world: World, ms: number) => void (world.clock.now = new Date(world.clock.now.getTime() + ms));

describe('M1: a decision is never skipped', () => {
  it('the job is not done until the verdict was logged and handed on', async () => {
    const world = await live();
    let seen: string | undefined;
    const original = world.gate.commit.bind(world.gate);
    world.gate.commit = async (committed) => {
      seen = (await world.store.getJob(committed.jobId))?.status;
      await original(committed);
    };
    await world.engine.enqueue('discover-check', 'v1', 'fp-v1-1');
    expect(await world.engine.runNext('discover-check')).toMatchObject({ kind: 'committed' });
    expect(seen).toBe('running');
    expect((await world.store.getJob('job-1'))?.status).toBe('done');
  });

  it('a log row that cannot be written is logged by code and never stops the decision', async () => {
    const world = await live();
    world.store.addLog = async () => {
      throw new Error('value too long for type character varying(60)');
    };
    await world.engine.enqueue('discover-check', 'v1', 'fp-v1-1');
    expect(await world.engine.runNext('discover-check')).toMatchObject({ kind: 'committed' });
    expect(world.gate.commits).toHaveLength(1);
    expect(world.warnings.map((warning) => warning.code)).toContain('log_failed');
  });

  it('an error code from a route is cut to a short word, so it can never overflow a log column', async () => {
    expect(new AdapterError('x'.repeat(70), false).code).toBe('adapter_error');
    expect(new AdapterError('Bearer sk-secret leaked in a message', true).code).toBe('adapter_error');
    expect(new AdapterError('rate_limited', true).code).toBe('rate_limited');
    const world = await live();
    world.routes.set('fake-a', 'model-a', { mode: 'fail', failCode: 'y'.repeat(70), retryable: false });
    await world.engine.enqueue('discover-check', 'v1', 'fp-v1-1');
    expect(await world.engine.runNext('discover-check')).toMatchObject({ kind: 'failed' });
    expect(world.store.logs[0].errorCode).toBe('adapter_error');
    expect(world.store.logs[0].reasonCode.length).toBeLessThanOrEqual(60);
  });

  it('a hand-over that fails keeps the verdict and the version stays Checking: it is taken again, never skipped', async () => {
    const world = await live();
    world.gate.commitError = true;
    await world.engine.enqueue('discover-check', 'v1', 'fp-v1-1');
    expect(await world.engine.runNext('discover-check')).toMatchObject({ kind: 'retry' });
    expect(await world.store.getJob('job-1')).toMatchObject({ status: 'queued', verdict: { kind: 'eligible' } });
  });
});

describe('M2: a worker that lost its job can no longer change it', () => {
  it('the claim is the attempt the worker took: an older claim changes nothing', async () => {
    const world = await live();
    await world.engine.enqueue('discover-check', 'v1', 'fp-v1-1');
    const job = await world.store.claimNext('discover-check', null, world.clock.now, LEASE_MS);
    expect(job).toMatchObject({ attempts: 1, claim: 1 });
    expect(await world.store.updateJob('job-1', { status: 'done' }, ['running'], 99)).toBe(false);
    expect(await world.store.updateJob('job-1', { status: 'done' }, ['running'], 1)).toBe(true);
  });

  it('a job put back in line and taken by another worker is not committed by the first one, even when the route is the same again', async () => {
    const world = await live();
    await world.engine.enqueue('discover-check', 'v1', 'fp-v1-1');
    world.gate.beforeRecheck = async () => {
      world.gate.beforeRecheck = null;
      // Another worker takes the job while the first is still waiting on the listing side (as after a lease ran out)
      await world.store.updateJob('job-1', { status: 'queued' }, ['running']);
      await world.store.claimNext('discover-check', null, world.clock.now, LEASE_MS);
    };
    expect(await world.engine.runNext('discover-check')).toMatchObject({ kind: 'dropped' });
    expect(world.gate.commits).toHaveLength(0);
    expect(world.store.logs).toHaveLength(0);
    const taken = await world.store.getJob('job-1');
    expect(taken).toMatchObject({ status: 'running', attempts: 2 });
    expect(taken?.claim).toBeGreaterThan(1);
  });

  it('a promoted-then-rolled-back route does not let the old worker commit: the job is taken again by a newer claim on the very same route', async () => {
    const world = await live();
    const next = await world.config.save('discover-check', { providerId: 'prov-b', protocol: 'structured-chat', model: 'model-b', policyVersion: 'p2' }, 'admin-1');
    await world.config.validate('discover-check', next.id, 'admin-1');
    await world.engine.enqueue('discover-check', 'v1', 'fp-v1-1');
    const firstRevision = (await world.store.getSlot('discover-check')).liveRevisionId;
    let reclaimed: number | undefined;
    world.gate.beforeRecheck = async () => {
      world.gate.beforeRecheck = null;
      await world.config.promote('discover-check', 'evidence', 'admin-1');
      await world.config.rollback('discover-check', null, 'admin-1');
      // Back on the first route: the job was put in line again and a second worker took it
      reclaimed = (await world.store.claimNext('discover-check', null, world.clock.now, LEASE_MS))?.claim;
    };
    expect(await world.engine.runNext('discover-check')).toMatchObject({ kind: 'dropped' });
    expect(reclaimed).toBeGreaterThan(1);
    expect((await world.store.getSlot('discover-check')).liveRevisionId).toBe(firstRevision);
    expect(world.gate.commits).toHaveLength(0);
  });
});

describe('L3: a hand-over that keeps failing never asks the paid route again, and gives up', () => {
  it('retries only the hand-over, a few times, with one log row', async () => {
    const world = await live({ maxAttempts: 3 });
    world.gate.commitError = true;
    await world.engine.enqueue('discover-check', 'v1', 'fp-v1-1');
    const outcomes = [];
    for (let i = 0; i < 6; i += 1) {
      outcomes.push((await world.engine.runNext('discover-check'))?.kind ?? 'none');
      later(world, BACKOFF_BASE_MS * 8);
    }
    expect(outcomes).toEqual(['retry', 'retry', 'failed', 'none', 'none', 'none']);
    expect(world.routes.callsTo('fake-a', 'model-a')).toBe(1);
    expect(world.store.logs).toHaveLength(1);
    expect(world.warnings.map((warning) => warning.code)).toContain('commit_gave_up');
  });

  it('a hand-over that works on a later pass is the settled verdict, not a new answer', async () => {
    const world = await live();
    world.gate.commitError = true;
    await world.engine.enqueue('discover-check', 'v1', 'fp-v1-1');
    await world.engine.runNext('discover-check');
    world.gate.commitError = false;
    later(world, BACKOFF_BASE_MS);
    expect(await world.engine.runNext('discover-check')).toMatchObject({ kind: 'committed', verdict: { kind: 'eligible' } });
    expect(world.routes.callsTo('fake-a', 'model-a')).toBe(1);
    expect(world.store.logs).toHaveLength(1);
    expect(world.gate.commits).toHaveLength(1);
  });

  it('a hold that appeared since wins over a settled eligible verdict', async () => {
    const world = await live();
    world.gate.commitError = true;
    await world.engine.enqueue('discover-check', 'v1', 'fp-v1-1');
    await world.engine.runNext('discover-check');
    world.gate.commitError = false;
    world.gate.current.set('v1', { eligible: true, fingerprint: 'fp-v1-1', held: true });
    later(world, BACKOFF_BASE_MS);
    expect(await world.engine.runNext('discover-check')).toMatchObject({ kind: 'committed', verdict: { kind: 'not_listed', reasonCode: 'held' } });
  });
});

describe('L4: a setting is never left in Validating', () => {
  it('goes back to Saved when the validation breaks, and can be validated again', async () => {
    const world = makeWorld();
    const revision = await world.config.save('discover-check', { providerId: 'prov-a', protocol: 'decision', model: 'model-a', policyVersion: 'p1' }, 'admin-1');
    const original = world.store.setSlot.bind(world.store);
    world.store.setSlot = async () => {
      throw new Error('database went away');
    };
    await expect(world.config.validate('discover-check', revision.id, 'admin-1')).rejects.toThrow('database went away');
    expect((await world.store.getRevision(revision.id))?.state).toBe('saved');
    world.store.setSlot = original;
    expect((await world.config.validate('discover-check', revision.id, 'admin-1')).state).toBe('candidate');
  });

  it('a validation that loses the race for the Candidate is left Saved, not Validating (the real race is in the database suite)', async () => {
    const world = makeWorld();
    const revision = await world.config.save('discover-check', { providerId: 'prov-a', protocol: 'decision', model: 'model-a', policyVersion: 'p1' }, 'a');
    const original = world.store.setSlot.bind(world.store);
    world.store.setSlot = async (slot, patch, expected) => {
      await original(slot, { candidateRevisionId: 'someone-elses' });
      return original(slot, patch, expected);
    };
    await expect(world.config.validate('discover-check', revision.id, 'a')).rejects.toMatchObject({ code: 'changed', status: 409 });
    expect((await world.store.getRevision(revision.id))?.state).toBe('saved');
  });

  it('a setting stuck in Validating (a request that died) is taken again after the lease, and not before', async () => {
    const world = makeWorld();
    const revision = await world.config.save('discover-check', { providerId: 'prov-a', protocol: 'decision', model: 'model-a', policyVersion: 'p1' }, 'a');
    await world.store.updateRevision(revision.id, { state: 'validating', validatingSince: new Date() });
    await expect(world.config.validate('discover-check', revision.id, 'a')).rejects.toMatchObject({ code: 'not_saved' });
    await world.store.updateRevision(revision.id, { validatingSince: new Date(Date.now() - VALIDATION_LEASE_MS - 1000) });
    expect((await world.config.validate('discover-check', revision.id, 'a')).state).toBe('candidate');
  });
});

describe('L5: what was not handed to a route was not read', () => {
  it('a Picture check on a version whose pictures were not handed over is not a pass', async () => {
    const world = makeWorld();
    await world.goLive('picture-check', 'prov-a', 'model-vision');
    world.gate.put(subjectOf('v1', TEXT, { contains: ['text', 'image'], media: [] }));
    await world.engine.enqueue('picture-check', 'v1', 'fp-v1-1');
    expect(await world.engine.runNext('picture-check')).toMatchObject({ verdict: { kind: 'not_listed', reasonCode: 'doubt' } });
  });

  it('audio or video the version has, with none handed over, is not covered either', async () => {
    const world = makeWorld();
    // A route that can hear audio, so the only thing missing is the audio itself: nothing was handed over
    world.routes.set('fake-a', 'model-a', { capabilities: { text: true, audio: true } });
    await world.goLive('discover-check', 'prov-a', 'model-a');
    world.gate.put(subjectOf('v2', TEXT, { contains: ['text', 'audio'], media: [] }));
    await world.engine.enqueue('discover-check', 'v2', 'fp-v2-1');
    expect(await world.engine.runNext('discover-check')).toMatchObject({ verdict: { kind: 'not_listed', reasonCode: 'doubt' } });
  });

  it('media past what is read at once counts as partly read', () => {
    const route: DecisionAdapter = { protocol: 'decision', capabilities: { text: true, image: true }, decide: async () => ({ body: {}, provider: 'p', model: 'm' }) };
    const input = { scope: 'on-discover' as const, slot: 'picture-check' as const, subjectRef: 's', fingerprint: 'f', text: '', textTruncated: false, media: [{ kind: 'image' as const, ref: 'a' }], mediaTruncated: true, required: ['image' as const], policyVersion: 'p', shelves: [] };
    expect(normalizeAnswer(route, input, { body: { decision: 'pass' }, provider: 'p', model: 'm' }, 1)).toMatchObject({ status: 'unsure', coverage: { image: 'partial' } });
  });
});

describe('L7: a long provider or model name does not break validation or the log', () => {
  it('a 150-character provider name validates, and a failing route logs it cut to the column', async () => {
    const world = makeWorld();
    const name = 'p'.repeat(150);
    world.store.addProvider('prov-long', name);
    world.routes.set(name, 'model-a', {});
    const revision = await world.config.save('discover-check', { providerId: 'prov-long', protocol: 'decision', model: 'model-a', policyVersion: 'p1' }, 'a');
    expect((await world.config.validate('discover-check', revision.id, 'a')).state).toBe('candidate');
    await world.config.promote('discover-check', 'e', 'a');
    world.gate.put(subjectOf('v1', TEXT));
    world.routes.set(name, 'model-a', { mode: 'fail', failCode: 'provider_down', retryable: true });
    await world.engine.enqueue('discover-check', 'v1', 'fp-v1-1');
    await world.engine.runNext('discover-check');
    expect(world.store.logs[0].provider).toHaveLength(100);
  });
});

describe('L8: the listing side gets a deadline, shorter than the lease', () => {
  it('a gate that hangs is a retried failure, not a stuck job', async () => {
    const world = await live({ gateTimeoutMs: 30 });
    world.gate.load = () => new Promise(() => undefined);
    await world.engine.enqueue('discover-check', 'v1', 'fp-v1-1');
    expect(await world.engine.runNext('discover-check')).toMatchObject({ kind: 'retry', verdict: { reasonCode: 'gate_timeout' } });
    expect(world.routes.seen).toHaveLength(0);
  });

  it('a re-check that hangs keeps the paid answer for the next pass', async () => {
    const world = await live({ gateTimeoutMs: 30 });
    // The check before the call answers; the one after it (the permission check before anything is committed) hangs
    const first = world.gate.recheck.bind(world.gate);
    let asked = 0;
    world.gate.recheck = (ref, purpose) => (++asked === 1 ? first(ref, purpose) : new Promise(() => undefined));
    await world.engine.enqueue('discover-check', 'v1', 'fp-v1-1');
    expect(await world.engine.runNext('discover-check')).toMatchObject({ kind: 'retry', verdict: { reasonCode: 'gate_timeout' } });
    expect(await world.store.getJob('job-1')).toMatchObject({ status: 'queued', verdict: { kind: 'eligible' } });
  });

  it('the gate and route timeout budgets of one pass add up to less than the lease', () => {
    expect(3 * GATE_TIMEOUT_MS + 2 * CHECK_TIMEOUT_MS).toBeLessThan(LEASE_MS);
  });
});

describe('L9: waiting jobs are never left behind a live route', () => {
  it('a worker pass puts them behind the live route even if the repin after a promote never ran', async () => {
    const world = makeWorld();
    world.gate.put(subjectOf('v1', TEXT));
    await world.engine.enqueue('discover-check', 'v1', 'fp-v1-1');
    const revision = await world.config.save('discover-check', { providerId: 'prov-a', protocol: 'decision', model: 'model-a', policyVersion: 'p1' }, 'a');
    await world.config.validate('discover-check', revision.id, 'a');
    // The route goes live in the store, with no repin (as when the process died right after the change)
    await world.store.setSlot('discover-check', { liveRevisionId: revision.id, candidateRevisionId: null });
    await world.store.updateRevision(revision.id, { state: 'live' });
    expect((await world.engine.runDue('discover-check')).map((outcome) => outcome.kind)).toEqual(['committed']);
  });

  it('a change that is saved is not turned into an error when the repin fails', async () => {
    const world = makeWorld();
    const revision = await world.config.save('discover-check', { providerId: 'prov-a', protocol: 'decision', model: 'model-a', policyVersion: 'p1' }, 'a');
    await world.config.validate('discover-check', revision.id, 'a');
    const spy = jest.spyOn(console, 'warn').mockImplementation();
    world.engine.repinAfterChange = async () => {
      throw new Error('boom');
    };
    const view = await world.config.promote('discover-check', 'e', 'a');
    expect(view.live?.id).toBe(revision.id);
    spy.mockRestore();
  });
});

describe('I1: the queue bound holds for a revived job too', () => {
  it('a failed job is not brought back when the queue is full', async () => {
    const world = await live({ maxOpenJobs: 1, maxAttempts: 1 });
    world.routes.set('fake-a', 'model-a', { mode: 'fail', failCode: 'provider_down', retryable: true });
    await world.engine.enqueue('discover-check', 'v1', 'fp-v1-1');
    await world.engine.runNext('discover-check'); // failed (one attempt only)
    world.gate.put(subjectOf('v2', TEXT));
    expect((await world.engine.enqueue('discover-check', 'v2', 'fp-v2-1')).status).toBe('queued');
    expect(await world.engine.enqueue('discover-check', 'v1', 'fp-v1-1')).toEqual({ status: 'refused', reason: 'queue_full' });
  });
});

describe('I2: what is read of a version is bounded', () => {
  it('text past the bound is cut and counts as partly read, and so does media', async () => {
    const world = await live();
    world.gate.put(subjectOf('big', 'x'.repeat(MAX_TEXT_CHARS + 500)));
    await world.engine.enqueue('discover-check', 'big', 'fp-big-1');
    expect(await world.engine.runNext('discover-check')).toMatchObject({ verdict: { kind: 'not_listed', reasonCode: 'doubt' } });
    expect(world.routes.seen[0].input.text).toHaveLength(MAX_TEXT_CHARS);
    expect(world.routes.seen[0].input.textTruncated).toBe(true);
    const many = Array.from({ length: MAX_MEDIA_ITEMS + 3 }, (_, i) => ({ kind: 'image' as const, ref: `m${i}` }));
    const picture = makeWorld();
    await picture.goLive('picture-check', 'prov-a', 'model-vision');
    picture.gate.put(subjectOf('pics', TEXT, { contains: ['text', 'image'], media: many }));
    await picture.engine.enqueue('picture-check', 'pics', 'fp-pics-1');
    await picture.engine.runNext('picture-check');
    expect(picture.routes.seen[0].input.media).toHaveLength(MAX_MEDIA_ITEMS);
    expect(picture.routes.seen[0].input.mediaTruncated).toBe(true);
  });
});

describe('I3 and I4: a setting that cannot run is not promoted, and a roll back moves states with pointers', () => {
  it('promote and roll back look at the second model\'s protocol too', async () => {
    const world = makeWorld();
    const revision = await world.config.save('discover-check', { providerId: 'prov-a', protocol: 'decision', model: 'model-a', policyVersion: 'p1', fallback: { providerId: 'prov-b', protocol: 'structured-chat', model: 'model-b' } }, 'a');
    await world.config.validate('discover-check', revision.id, 'a');
    unregisterAdapter('structured-chat');
    await expect(world.config.promote('discover-check', 'e', 'a')).rejects.toMatchObject({ code: 'no_adapter' });
  });

  it('a roll back to a setting that is not Replaced is refused and nothing moves', async () => {
    const world = makeWorld();
    const first = await world.goLive('discover-check', 'prov-a', 'model-a');
    const second = await world.goLive('discover-check', 'prov-b', 'model-b', { protocol: 'structured-chat' });
    await world.store.updateRevision(first, { state: 'saved' });
    await expect(world.config.rollback('discover-check', null, 'a')).rejects.toMatchObject({ code: 'not_restorable' });
    expect((await world.store.getSlot('discover-check')).liveRevisionId).toBe(second);
    expect((await world.store.getRevision(second))?.state).toBe('live');
  });

  it('a change that cannot move its states is undone as a whole', async () => {
    const world = makeWorld();
    const first = await world.goLive('discover-check', 'prov-a', 'model-a');
    const second = await world.goLive('discover-check', 'prov-b', 'model-b', { protocol: 'structured-chat' });
    const original = world.store.updateRevision.bind(world.store);
    world.store.updateRevision = async (id, patch, from) => (id === first && patch.state === 'live' ? false : original(id, patch, from));
    await expect(world.config.rollback('discover-check', null, 'a')).rejects.toMatchObject({ code: 'changed' });
    expect((await world.store.getSlot('discover-check')).liveRevisionId).toBe(second);
    expect((await world.store.getRevision(second))?.state).toBe('live');
  });
});

describe('I5: a reference that is too long is refused, not a database error', () => {
  it('refuses an empty or over-long subject or fingerprint', async () => {
    const world = await live();
    expect(await world.engine.enqueue('discover-check', 'x'.repeat(MAX_REF_CHARS + 1), 'f')).toEqual({ status: 'refused', reason: 'bad_subject' });
    expect(await world.engine.enqueue('discover-check', 'v1', 'f'.repeat(MAX_REF_CHARS + 1))).toEqual({ status: 'refused', reason: 'bad_subject' });
    expect(await world.engine.enqueue('discover-check', '', 'f')).toEqual({ status: 'refused', reason: 'bad_subject' });
  });
});


describe('N1: a settled verdict never outlives the route that gave it', () => {
  async function settledUnderFirstRoute() {
    const world = await live();
    world.gate.commitError = true;
    await world.engine.enqueue('discover-check', 'v1', 'fp-v1-1');
    expect(await world.engine.runNext('discover-check')).toMatchObject({ kind: 'retry' });
    expect(await world.store.getJob('job-1')).toMatchObject({ verdict: { kind: 'eligible' } });
    world.gate.commitError = false;
    later(world, BACKOFF_BASE_MS);
    return world;
  }

  it('after a promote the new route is asked, and the old verdict is not carried over', async () => {
    const world = await settledUnderFirstRoute();
    const next = await world.config.save('discover-check', { providerId: 'prov-b', protocol: 'structured-chat', model: 'model-b', policyVersion: 'p2' }, 'a');
    await world.config.validate('discover-check', next.id, 'a');
    await world.config.promote('discover-check', 'evidence', 'a');
    expect((await world.store.getJob('job-1'))?.verdict).toBeNull();
    const before = world.routes.callsTo('fake-b', 'model-b'); // the route tests already ran against it
    expect(await world.engine.runNext('discover-check')).toMatchObject({ kind: 'committed' });
    expect(world.routes.callsTo('fake-b', 'model-b')).toBe(before + 1);
  });

  it('after a roll back the same holds', async () => {
    const world = await settledUnderFirstRoute();
    await world.goLive('discover-check', 'prov-b', 'model-b', { protocol: 'structured-chat' });
    await world.config.rollback('discover-check', null, 'a');
    expect((await world.store.getJob('job-1'))?.verdict).toBeNull();
    const before = world.routes.callsTo('fake-a', 'model-a');
    expect(await world.engine.runNext('discover-check')).toMatchObject({ kind: 'committed' });
    expect(world.routes.callsTo('fake-a', 'model-a')).toBe(before + 1);
  });

  it('a route that changed with no repin at all (the process died right after) still drops the verdict when the job is taken', async () => {
    const world = await settledUnderFirstRoute();
    const next = await world.config.save('discover-check', { providerId: 'prov-b', protocol: 'structured-chat', model: 'model-b', policyVersion: 'p2' }, 'a');
    await world.config.validate('discover-check', next.id, 'a');
    const slot = await world.store.getSlot('discover-check');
    await world.store.setSlot('discover-check', { liveRevisionId: next.id, candidateRevisionId: null });
    await world.store.updateRevision(next.id, { state: 'live' });
    expect(slot.liveRevisionId).not.toBe(next.id);
    const before = world.routes.callsTo('fake-b', 'model-b');
    expect(await world.engine.runNext('discover-check')).toMatchObject({ kind: 'committed' });
    expect(world.routes.callsTo('fake-b', 'model-b')).toBe(before + 1);
    expect(world.gate.commits).toHaveLength(1);
  });
});

describe('N2: a paid answer is on the log even when the permission check could not be made', () => {
  it('logs the answer (with its usage) when the check-in times out, and does not log it twice on the next pass', async () => {
    const world = await live({ gateTimeoutMs: 30 });
    const original = world.gate.recheck.bind(world.gate);
    let asked = 0;
    world.gate.recheck = (ref, purpose) => (++asked === 1 ? original(ref, purpose) : new Promise(() => undefined));
    await world.engine.enqueue('discover-check', 'v1', 'fp-v1-1');
    expect(await world.engine.runNext('discover-check')).toMatchObject({ kind: 'retry', verdict: { reasonCode: 'gate_timeout' } });
    expect(world.store.logs).toHaveLength(1);
    expect(world.store.logs[0]).toMatchObject({ verdict: 'eligible', provider: 'fake-a' });
    expect(world.store.logs[0].usage).not.toBeNull();
    world.gate.recheck = original;
    later(world, BACKOFF_BASE_MS);
    expect(await world.engine.runNext('discover-check')).toMatchObject({ kind: 'committed' });
    expect(world.store.logs).toHaveLength(1);
    expect(world.routes.callsTo('fake-a', 'model-a')).toBe(1);
  });
});

describe('N3: a claim is never reused, so a revived job cannot be committed by the worker it was taken from', () => {
  it('the claim keeps counting when the attempts start over', async () => {
    const world = await live();
    await world.engine.enqueue('discover-check', 'v1', 'fp-v1-1');
    const first = await world.store.claimNext('discover-check', null, world.clock.now, LEASE_MS);
    expect(first).toMatchObject({ attempts: 1, claim: 1 });
    await world.store.updateJob('job-1', { status: 'failed' }, ['running'], 1);
    await world.engine.enqueue('discover-check', 'v1', 'fp-v1-1'); // revived: attempts start over
    const second = await world.store.claimNext('discover-check', null, world.clock.now, LEASE_MS);
    expect(second?.attempts).toBe(1);
    expect(second?.claim).toBeGreaterThan(first?.claim as number);
    expect(await world.store.updateJob('job-1', { status: 'done' }, ['running'], first?.claim)).toBe(false);
    expect(await world.store.updateJob('job-1', { status: 'done' }, ['running'], second?.claim)).toBe(true);
  });

  it('a worker whose job was failed, revived and taken by another worker drops its answer', async () => {
    const world = await live();
    await world.engine.enqueue('discover-check', 'v1', 'fp-v1-1');
    world.gate.beforeRecheck = async () => {
      world.gate.beforeRecheck = null;
      await world.store.updateJob('job-1', { status: 'failed' }, ['running']);
      await world.engine.enqueue('discover-check', 'v1', 'fp-v1-1');
      await world.store.claimNext('discover-check', null, world.clock.now, LEASE_MS);
    };
    expect(await world.engine.runNext('discover-check')).toMatchObject({ kind: 'dropped' });
    expect(world.gate.commits).toHaveLength(0);
    const taken = await world.store.getJob('job-1');
    expect(taken).toMatchObject({ status: 'running', attempts: 1 });
    expect(taken?.claim).toBeGreaterThan(1);
  });

  it('a revived Candidate job, taken a second time, is finished by the engine under the new claim (the engine must pass the claim, not the attempts)', async () => {
    const world = await live();
    const next = await world.config.save('discover-check', { providerId: 'prov-b', protocol: 'structured-chat', model: 'model-b', policyVersion: 'p2' }, 'a');
    await world.config.validate('discover-check', next.id, 'a');
    await world.config.watch('discover-check', next.id, 'a');
    await world.engine.enqueue('discover-check', 'v1', 'fp-v1-1', 'shadow');
    // First worker took it (claim 1), it ended without a verdict, and it was asked for again (attempts start over)
    await world.store.claimNext('discover-check', 'shadow', world.clock.now, LEASE_MS);
    await world.store.updateJob('job-1', { status: 'failed' }, ['running']);
    await world.engine.enqueue('discover-check', 'v1', 'fp-v1-1', 'shadow');
    const updates: Array<number | undefined> = [];
    const original = world.store.updateJob.bind(world.store);
    world.store.updateJob = async (id, patch, from, claim) => {
      updates.push(claim);
      return original(id, patch, from, claim);
    };
    // attempts is 1 and claim is 2 now: an engine that passed the attempts would be refused and drop its own answer
    expect(await world.engine.runNext('discover-check', 'shadow')).toMatchObject({ kind: 'shadow' });
    expect(updates.length).toBeGreaterThan(0);
    const finished = await world.store.getJob('job-1');
    expect(finished).toMatchObject({ status: 'done', attempts: 1 });
    expect(finished?.claim).not.toBe(finished?.attempts);
    expect(updates.every((claim) => claim === finished?.claim)).toBe(true);
    expect(world.store.logs).toHaveLength(1);
  });
});

describe('I-c: two admins cannot both take over a setting stuck in Validating', () => {
  it('only one takeover wins, and the loser changes nothing', async () => {
    const world = makeWorld();
    const revision = await world.config.save('discover-check', { providerId: 'prov-a', protocol: 'decision', model: 'model-a', policyVersion: 'p1' }, 'a');
    await world.store.updateRevision(revision.id, { state: 'validating', validatingSince: new Date(Date.now() - VALIDATION_LEASE_MS - 1000) });
    const results = await Promise.allSettled([world.config.validate('discover-check', revision.id, 'a'), world.config.validate('discover-check', revision.id, 'b')]);
    expect(results.filter((result) => result.status === 'fulfilled')).toHaveLength(1);
    expect(results.filter((result) => result.status === 'rejected')).toHaveLength(1);
    expect((await world.store.getRevision(revision.id))?.state).toBe('candidate');
  });

  it('a validation that was taken over meanwhile does not write its result over the newer one', async () => {
    const world = makeWorld();
    const revision = await world.config.save('discover-check', { providerId: 'prov-a', protocol: 'decision', model: 'model-a', policyVersion: 'p1' }, 'a');
    const original = world.store.updateRevision.bind(world.store);
    let swapped = false;
    world.store.updateRevision = async (id, patch, from, since) => {
      // Just before the first run writes its result, someone takes the setting over
      if (!swapped && patch.state === 'candidate') {
        swapped = true;
        await original(id, { validatingSince: new Date(Date.now() + 5000) });
      }
      return original(id, patch, from, since);
    };
    await expect(world.config.validate('discover-check', revision.id, 'a')).rejects.toMatchObject({ code: 'changed', status: 409 });
    expect((await world.store.getSlot('discover-check')).candidateRevisionId).toBeNull();
  });
});

describe('I-d: a kept verdict is checked against the hold again, in both directions', () => {
  it('a kept refusal for a hold is made again from scratch when the hold was released', async () => {
    const world = await live();
    world.gate.put(subjectOf('v1', TEXT, { held: true }));
    world.gate.commitError = true;
    await world.engine.enqueue('discover-check', 'v1', 'fp-v1-1');
    await world.engine.runNext('discover-check');
    expect(await world.store.getJob('job-1')).toMatchObject({ verdict: { reasonCode: 'held' } });
    world.gate.commitError = false;
    world.gate.current.set('v1', { eligible: true, fingerprint: 'fp-v1-1', held: false });
    world.gate.subjects.set('v1', subjectOf('v1', TEXT));
    later(world, BACKOFF_BASE_MS);
    expect((await world.store.getJob('job-1'))?.attempts).toBe(1); // the first pass used one
    expect(await world.engine.runNext('discover-check')).toMatchObject({ kind: 'retry', verdict: { reasonCode: 'hold_released' } });
    // The fresh check starts with all its tries, not with the ones the hand-over retries already used
    expect(await world.store.getJob('job-1')).toMatchObject({ verdict: null, attempts: 0 });
    expect(await world.engine.runNext('discover-check')).toMatchObject({ kind: 'committed', verdict: { kind: 'eligible' } });
  });

  it('a kept eligible verdict becomes a refusal when a hold appeared since', async () => {
    const world = await live();
    world.gate.commitError = true;
    await world.engine.enqueue('discover-check', 'v1', 'fp-v1-1');
    await world.engine.runNext('discover-check');
    world.gate.commitError = false;
    world.gate.current.set('v1', { eligible: true, fingerprint: 'fp-v1-1', held: true });
    later(world, BACKOFF_BASE_MS);
    expect(await world.engine.runNext('discover-check')).toMatchObject({ kind: 'committed', verdict: { kind: 'not_listed', reasonCode: 'held' } });
  });
});
