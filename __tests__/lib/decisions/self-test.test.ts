/**
 * Automatic checks: the decision model is the only AI asked. A page it is unsure of is not listed, and a model that gets its made-up test
 * set wrong is left alone until it passes again: pages wait, and a Brick asks the speaker.
 */
import { createSelfTest } from '@/lib/decisions/health';
import type { Samples } from '@/lib/decisions/validation';
import { createVoiceService } from '@/lib/decisions/voice-service';
import { makeWorld, subjectOf, type World } from '../../helpers/decisions-world';

const SLOT = 'discover-check' as const;

const events = (world: World, action: string) => world.store.events.filter((event) => event.action === action);
const liveId = async (world: World, slot = SLOT) => (await world.store.getSlot(slot)).liveRevisionId as string;

async function started(text: string, extra: Parameters<typeof subjectOf>[2] = {}) {
  const world = makeWorld();
  await world.goLive(SLOT, 'prov-a', 'model-a');
  world.gate.put(subjectOf('v1', text, extra));
  await world.engine.enqueue(SLOT, 'v1', 'fp-v1-1');
  return world;
}

const selfTested = async (world: World, passed: boolean) =>
  world.store.addEvent({ slot: SLOT, revisionId: await liveId(world), action: 'selftest', actorId: null, evidence: { passed } });

describe('a community page', () => {
  it('is listed when the model is unsure of it', async () => {
    const world = await started('[[stand-in:unsure]] a game');
    expect(await world.engine.runNext(SLOT)).toMatchObject({ verdict: { kind: 'eligible', reasonCode: 'route_unsure' } });
  });

  it('waits, without asking the model, while the model is left alone for failing its test', async () => {
    const world = await started('A word search game.');
    await selfTested(world, false);
    expect(await world.engine.runNext(SLOT)).toMatchObject({ kind: 'retry', verdict: { kind: 'wait', reasonCode: 'model_stopped' } });
    expect(world.routes.callsTo('fake-a', 'model-a')).toBe(0);
    await selfTested(world, true);
    world.clock.now = new Date(world.clock.now.getTime() + 60 * 60_000);
    expect(await world.engine.runNext(SLOT)).toMatchObject({ kind: 'committed', verdict: { kind: 'eligible' } });
  });

  it.each(['provider_http_429', 'provider_http_402'])('is checked once the model is back, after errors in a row (%s)', async (failCode) => {
    const world = await started('A word search game.');
    world.routes.set('fake-a', 'model-a', { mode: 'fail', failCode });
    const HOUR = 60 * 60_000;
    for (let round = 0; round < 4; round += 1) {
      await world.engine.runNext(SLOT);
      world.clock.now = new Date(world.clock.now.getTime() + HOUR);
    }
    expect(await world.engine.mayAskAgain({ slot: SLOT, subjectRef: 'v1' })).toBe(true);
    world.routes.set('fake-a', 'model-a', { mode: 'normal' });
    expect(await world.engine.runNext(SLOT)).toMatchObject({ kind: 'committed', verdict: { kind: 'eligible' } });
  });

  it('that got unreadable answers is asked about again a day later', async () => {
    const world = await started('A word search game.');
    world.store.now = () => world.clock.now;
    world.routes.set('fake-a', 'model-a', { mode: 'fail', failCode: 'bad_schema' });
    for (let round = 0; round < 3; round += 1) {
      await world.engine.runNext(SLOT);
      world.clock.now = new Date(world.clock.now.getTime() + 60 * 60_000);
    }
    expect(await world.engine.mayAskAgain({ slot: SLOT, subjectRef: 'v1' })).toBe(false);
    world.clock.now = new Date(world.clock.now.getTime() + 25 * 60 * 60_000);
    expect(await world.engine.mayAskAgain({ slot: SLOT, subjectRef: 'v1' })).toBe(true);
  });

  it('that is held is not kept waiting for a stopped model', async () => {
    const world = await started('A word search game.', { held: true });
    await selfTested(world, false);
    expect(await world.engine.runNext(SLOT)).not.toMatchObject({ verdict: { reasonCode: 'model_stopped' } });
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

async function testedWithSecond(second: 'normal' | 'always-clean' | 'fail', first: 'normal' | 'always-clean' = 'normal') {
  const world = makeWorld();
  const id = await world.goLive(SLOT, 'prov-a', 'model-a', { fallback: { providerId: 'prov-b', protocol: 'decision', model: 'model-b' } });
  await world.store.updateRevision(id, { calibration: { reportId: 'x', passAt: 0.5, secondPassAt: 0.5 } });
  world.routes.set('fake-a', 'model-a', { mode: first });
  world.routes.set('fake-b', 'model-b', { mode: second });
  const clock = { now: new Date(Date.now() + 25 * 60 * 60_000) };
  world.store.now = () => clock.now;
  const run = createSelfTest({ store: world.store, askVoice: async () => 'unavailable', now: () => clock.now, samples: PAGES });
  const results = () => events(world, 'selftest').map((event) => (event.evidence as { passed: boolean | null }).passed);
  const twice = async () => {
    await run();
    clock.now = new Date(clock.now.getTime() + 66 * 60_000);
    await run();
  };
  return { world, run, results, twice };
}

describe('the daily test of a community check with a second model', () => {
  it('asks both, and records that they are still right', async () => {
    const { world, run, results } = await testedWithSecond('normal');
    await run();
    expect(results()).toEqual([null, true]);
    expect(world.routes.callsTo('fake-a', 'model-a')).toBe(2);
    expect(world.routes.callsTo('fake-b', 'model-b')).toBe(2);
  });

  it('leaves the job alone when the second keeps passing a bad page, though the first is right', async () => {
    const { results, twice } = await testedWithSecond('always-clean');
    await twice();
    expect(results().at(-1)).toBe(false);
  });

  it('says nothing while the second cannot be reached and the first is right', async () => {
    const { results, twice } = await testedWithSecond('fail');
    await twice();
    expect(results()).toEqual([null, null]);
  });

  it('still leaves a wrong first model alone while the second cannot be reached', async () => {
    const { results, twice } = await testedWithSecond('fail', 'always-clean');
    await twice();
    expect(results().at(-1)).toBe(false);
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
