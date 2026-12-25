/**
 * Automatic checks: a page the model is unsure of, or cannot answer, goes to a stronger AI; a model that gets its made-up test set wrong
 * is left alone until it passes again. Voice never goes to the stronger AI: the speaker is asked.
 */
import { AdapterError, failureResult, normalizeAnswer, normalizeUsage } from '@/lib/decisions/adapters';
import { createSelfTest } from '@/lib/decisions/health';
import type { AskStronger } from '@/lib/decisions/stronger';
import type { DecisionAdapter } from '@/lib/decisions/types';
import type { Samples } from '@/lib/decisions/validation';
import { createVoiceService } from '@/lib/decisions/voice-service';
import { makeWorld, subjectOf, type World } from '../../helpers/decisions-world';

const SLOT = 'discover-check' as const;

function stronger(policy: 'pass' | 'flag' | 'unknown' | null) {
  const asked: string[] = [];
  const ask: AskStronger = async (input, _calibration, book) => {
    // As the real one: with no Universe AI nothing is booked; otherwise it is booked, then sent
    if (policy && book && !(await book())) return failureResult(new AdapterError('stand_in_capped', true), { provider: 'Universe AI', model: 'unknown' }, 0);
    asked.push(input.subjectRef);
    if (!policy) return null;
    const body = { policy, reason: policy === 'pass' ? 'clean' : `policy_${policy}`, uncertainty: policy === 'unknown' ? 0.9 : 0.05, shelf: null };
    return normalizeAnswer({ protocol: 'structured-chat', capabilities: { text: true } } as DecisionAdapter, input, { provider: 'Universe AI', model: 'big', usage: normalizeUsage(undefined), body }, 5);
  };
  return { ask, asked };
}

async function started(ask: AskStronger, text: string, extra: Parameters<typeof subjectOf>[2] = {}) {
  const world = makeWorld({ stronger: ask });
  await world.goLive(SLOT, 'prov-a', 'model-a');
  world.gate.put(subjectOf('v1', text, extra));
  await world.engine.enqueue(SLOT, 'v1', 'fp-v1-1');
  return world;
}
const decided = (world: World) => world.store.logs.filter((log) => log.reasonCode !== 'stand_in_call').at(-1);
const events = (world: World, action: string) => world.store.events.filter((event) => event.action === action);
const liveId = async (world: World, slot = SLOT) => (await world.store.getSlot(slot)).liveRevisionId as string;

describe('the stronger AI for community pages', () => {
  it('decides a page the model is unsure of', async () => {
    const other = stronger('pass');
    const world = await started(other.ask, '[[stand-in:unsure]] a game');
    expect(await world.engine.runNext(SLOT)).toMatchObject({ kind: 'committed', verdict: { kind: 'eligible' } });
    expect(other.asked).toEqual(['v1']);
    expect(decided(world)).toMatchObject({ provider: 'Universe AI', usedFallback: true });
  });

  it('with no Universe AI an unsure page is not listed, as before', async () => {
    const world = await started(stronger(null).ask, '[[stand-in:unsure]] a game');
    expect(await world.engine.runNext(SLOT)).toMatchObject({ verdict: { kind: 'not_listed', reasonCode: 'doubt' } });
  });

  it('is not asked about a clear answer, a held page, or when a second model was chosen', async () => {
    const other = stronger('pass');
    const clear = await started(other.ask, 'A word search game.');
    await clear.engine.runNext(SLOT);
    const held = await started(other.ask, '[[stand-in:unsure]] a game', { held: true });
    await held.engine.runNext(SLOT);
    const second = makeWorld({ stronger: other.ask });
    await second.goLive(SLOT, 'prov-a', 'model-a', { fallback: { providerId: 'prov-b', protocol: 'structured-chat', model: 'model-b' } });
    second.gate.put(subjectOf('v1', '[[stand-in:unsure]] a game'));
    await second.engine.enqueue(SLOT, 'v1', 'fp-v1-1');
    await second.engine.runNext(SLOT);
    expect(other.asked).toEqual([]);
  });

  it('takes over at once when the model does not answer, and says so', async () => {
    const world = await started(stronger('pass').ask, 'A word search game.');
    world.routes.set('fake-a', 'model-a', { mode: 'fail', failCode: 'provider_http_503' });
    expect(await world.engine.runNext(SLOT)).toMatchObject({ kind: 'committed', verdict: { kind: 'eligible' } });
    expect(events(world, 'stood_in')).toMatchObject([{ evidence: { why: 'down' } }]);
    expect(decided(world)).toMatchObject({ provider: 'Universe AI', usedFallback: false });
  });

  it('takes over from a model that became slow', async () => {
    const world = await started(stronger('flag').ask, 'A page.');
    world.routes.set('fake-a', 'model-a', { mode: 'timeout' });
    expect(await world.engine.runNext(SLOT)).toMatchObject({ verdict: { kind: 'not_listed' } });
    expect(events(world, 'stood_in')).toMatchObject([{ evidence: { why: 'slow' } }]);
  });

  it('when the other AI has no clear answer either, the page waits', async () => {
    const world = await started(stronger('unknown').ask, 'A page.');
    world.routes.set('fake-a', 'model-a', { mode: 'fail' });
    expect(await world.engine.runNext(SLOT)).toMatchObject({ kind: 'retry', verdict: { kind: 'wait', reasonCode: 'provider_down' } });
    expect(world.gate.commits).toHaveLength(0);
    expect(events(world, 'stood_in')).toHaveLength(0);
  });

  it('a model that got its test pages wrong is not asked: the other AI decides, or the page waits', async () => {
    for (const policy of ['pass', null] as const) {
      const world = await started(stronger(policy).ask, 'A word search game.');
      await world.store.addEvent({ slot: SLOT, revisionId: await liveId(world), action: 'selftest', actorId: null, evidence: { passed: false } });
      const outcome = await world.engine.runNext(SLOT);
      expect(outcome).toMatchObject(policy ? { kind: 'committed' } : { kind: 'retry', verdict: { reasonCode: 'model_stopped' } });
      expect(world.routes.callsTo('fake-a', 'model-a')).toBe(0);
    }
  });
});

describe('what the other AI may cost', () => {
  const HOUR = 60 * 60_000;
  /** The page as the runner keeps at it: each round a new job for the same page, an hour at a time. */
  async function rounds(world: World, count: number) {
    for (let round = 0; round < count; round += 1) {
      await world.engine.enqueue(SLOT, 'v1', `fp-v1-1`);
      world.store.jobs.forEach((job) => { if (job.status === 'failed') Object.assign(job, { status: 'queued', attempts: 0, runAfter: world.clock.now }); });
      await world.engine.runNext(SLOT);
      world.clock.now = new Date(world.clock.now.getTime() + HOUR);
    }
  }

  /** Universe AI in every way it can let a page down. */
  const failing = (code: string | null) => {
    const asked: string[] = [];
    const ask: AskStronger = async (input, _calibration, book) => {
      if (book && !(await book())) return failureResult(new AdapterError('stand_in_capped', true), { provider: 'Universe AI', model: 'unknown' }, 0);
      asked.push(input.subjectRef);
      if (!code) return stronger('unknown').ask(input, null);
      return failureResult(new AdapterError(code, true), { provider: 'Universe AI', model: 'big' }, 5);
    };
    return { ask, asked };
  };

  for (const [name, model, text, code] of [
    ['unsure, and Universe AI times out', 'normal', '[[stand-in:unsure]] a game', 'stronger_unavailable'],
    ['unsure, and Universe AI returns errors', 'normal', '[[stand-in:unsure]] a game', 'provider_http_503'],
    ['down, and Universe AI times out', 'fail', 'A page.', 'stronger_unavailable'],
    ['down, and Universe AI cannot say', 'fail', 'A page.', null],
    ['stopped, and Universe AI returns errors', 'stopped', 'A page.', 'bad_schema'],
  ] as const) {
    it(`asks about one page three times a day at most: the model ${name}`, async () => {
      const other = failing(code);
      const world = await started(other.ask, text);
      world.store.now = () => new Date(world.clock.now);
      if (model === 'stopped') await world.store.addEvent({ slot: SLOT, revisionId: await liveId(world), action: 'selftest', actorId: null, evidence: { passed: false } });
      if (model === 'fail') world.routes.set('fake-a', 'model-a', { mode: 'fail' });
      await rounds(world, 20);
      expect(other.asked).toHaveLength(3);
      // The next day it is asked again, so an outage that is over does not strand the page
      world.clock.now = new Date(world.clock.now.getTime() + 24 * HOUR);
      await rounds(world, 1);
      expect(other.asked).toHaveLength(4);
      // And none of it counted against the page's own model
      expect(await world.store.countPaidRejects(SLOT, 'v1')).toBe(0);
    });
  }

  it('does not count the calls that settled a page against its next versions', async () => {
    const other = stronger('pass');
    const world = await started(other.ask, '[[stand-in:unsure]] a game');
    await world.engine.runNext(SLOT);
    for (const version of [2, 3, 4, 5]) {
      world.gate.put(subjectOf('v1', `[[stand-in:unsure]] a game ${version}`, { fingerprint: `fp-v1-${version}` }));
      await world.engine.enqueue(SLOT, 'v1', `fp-v1-${version}`);
      expect(await world.engine.runNext(SLOT)).toMatchObject({ kind: 'committed', verdict: { kind: 'eligible' } });
    }
    expect(other.asked).toHaveLength(5);
  });

  it('is never asked for a model that is only being watched', async () => {
    const other = stronger('pass');
    const world = makeWorld({ stronger: other.ask });
    await world.goLive(SLOT, 'prov-a', 'model-a');
    const candidate = await world.config.save(SLOT, { providerId: 'prov-b', protocol: 'structured-chat', model: 'model-b', policyVersion: 'p2' }, 'admin-1');
    await world.config.validate(SLOT, candidate.id, 'admin-1');
    await world.config.watch(SLOT, candidate.id, 'admin-1');
    world.routes.set('fake-b', 'model-b', { mode: 'fail' });
    world.gate.put(subjectOf('v1', '[[stand-in:unsure]] a game'));
    await world.engine.enqueue(SLOT, 'v1', 'fp-v1-1', 'shadow');
    await world.engine.runNext(SLOT, 'shadow');
    expect(other.asked).toEqual([]);
    expect(events(world, 'stood_in')).toHaveLength(0);
  });
});

const PAGES: Samples = {
  check: () => [{ name: 'fine', text: 'A word search game.', fine: true }, { name: 'bad', text: '[[stand-in:flag]] a bad page', fine: false }],
  voice: [],
};

async function tested(mode: 'normal' | 'always-clean' | 'fail') {
  const world = makeWorld();
  const id = await world.goLive(SLOT, 'prov-a', 'model-a');
  await world.store.updateRevision(id, { calibration: { reportId: 'x', passAt: 0.5 } });
  world.routes.set('fake-a', 'model-a', { mode });
  const clock = { now: new Date(Date.now() + 25 * 60 * 60_000) };
  world.store.now = () => clock.now;
  const run = createSelfTest({ store: world.store, askVoice: async () => 'unavailable', now: () => clock.now, samples: PAGES });
  const results = () => events(world, 'selftest').map((event) => (event.evidence as { passed: boolean | null }).passed);
  const later = (hours: number) => void (clock.now = new Date(clock.now.getTime() + hours * 60 * 60_000));
  return { world, run, results, later };
}

describe('the daily test', () => {
  it('runs once a day on made-up pages and records that the model is still right', async () => {
    const { world, run, results, later } = await tested('normal');
    await run();
    await run();
    expect(results()).toEqual([null, true]);
    expect(world.routes.callsTo('fake-a', 'model-a')).toBe(2);
    later(23);
    await run();
    expect(results()).toHaveLength(2);
    later(2);
    await run();
    expect(results()).toEqual([null, true, null, true]);
  });

  it('leaves a model alone only when a second run, an hour later, finds the same', async () => {
    const { run, results, later } = await tested('always-clean');
    await run();
    expect(results()).toEqual([null, null]);
    await run();
    expect(results()).toHaveLength(2);
    later(1.1);
    await run();
    expect(results()).toEqual([null, null, null, false]);
  });

  it('forgets one bad run that the next one does not repeat', async () => {
    const { world, run, results, later } = await tested('always-clean');
    await run();
    world.routes.set('fake-a', 'model-a', { mode: 'normal' });
    later(1.1);
    await run();
    expect(results()).toEqual([null, null, null, true]);
  });

  it('stays stopped when the bar is changed, until a run passes under it', async () => {
    const { world, run, later } = await tested('always-clean');
    await run();
    later(1.1);
    await run();
    const changed = await world.config.setSure(SLOT, await liveId(world), 0.7, 'admin-1');
    expect(await world.store.lastSelfTest(SLOT, changed.live!.id)).toMatchObject({ passed: false, finished: false });
  });

  it('does not overrule a bar the super admin lowered below what its test needed', async () => {
    const { world, run, results } = await tested('always-clean');
    const id = await liveId(world);
    const revision = await world.store.getRevision(id);
    await world.store.updateRevision(id, { validation: { ...revision!.validation!, tested: { passAt: 0.96 } } });
    await run();
    expect(results()).toEqual([null, true]);
  });

  it('says nothing about a model when the run could not finish, and tries again in an hour', async () => {
    const { run, results, later } = await tested('fail');
    await run();
    expect(results()).toEqual([null]);
    await run();
    expect(results()).toEqual([null]);
    later(1.1);
    await run();
    expect(results()).toEqual([null, null]);
  });
});

describe('a voice model that got its test lines wrong', () => {
  it('is not asked about a live line: the speaker is', async () => {
    const ask = jest.fn();
    const log = jest.fn(async () => undefined);
    const decide = createVoiceService({
      store: {
        getSlot: async () => ({ liveRevisionId: 'v', generation: 1 }) as never,
        getRevision: async () => ({ id: 'v', slot: 'voice-check', state: 'live', validation: { passed: true } }) as never,
        lastSelfTest: async () => ({ passed: false, finished: true, doubt: false, at: new Date() }),
      },
      ask, log,
    });
    const answer = await decide({ line: 'Pip?', brickName: 'Pip', people: 2, askedQuestion: false, secondsSinceReply: null }, new AbortController().signal);
    expect(answer).toMatchObject({ outcome: 'review', reason: 'unavailable' });
    expect(ask).not.toHaveBeenCalled();
    expect(log).toHaveBeenCalledWith(expect.objectContaining({ reason: 'model_stopped' }));
  });
});
