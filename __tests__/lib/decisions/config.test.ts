import { clearAdapters } from '@/lib/decisions/adapters';
import { DecisionConfigError } from '@/lib/decisions/config';
import { makeWorld, subjectOf } from '../../helpers/decisions-world';

const save = (world: ReturnType<typeof makeWorld>, providerId = 'prov-a', model = 'model-a', protocol: 'decision' | 'structured-chat' = 'decision', slot: 'discover-check' | 'picture-check' = 'discover-check') =>
  world.config.save(slot, { providerId, protocol, model, policyVersion: 'p1' }, 'admin-1');

describe('the slots at the start', () => {
  it('no route is set: "Choose provider", nothing live, nothing to roll back to', async () => {
    const world = makeWorld();
    const views = await world.config.views();
    expect(views.map((view) => view.slot)).toEqual(['discover-check', 'picture-check', 'voice-check']);
    for (const view of views) expect(view).toMatchObject({ chooseProvider: true, live: null, candidate: null, rollbackTo: null, revisions: [] });
  });
});

describe('saving a setting', () => {
  it('only a Universe AI provider can be a route: never a Brick key, a person key or an unknown id, for the route or its second model', async () => {
    const world = makeWorld();
    await expect(save(world, 'someones-key')).rejects.toMatchObject({ code: 'provider_not_allowed', status: 400 });
    await expect(world.config.save('discover-check', { providerId: 'prov-a', protocol: 'decision', model: 'm', policyVersion: 'p1', fallback: { providerId: 'a-brick-key', protocol: 'decision', model: 'm' } }, 'a')).rejects.toBeInstanceOf(DecisionConfigError);
    expect(world.store.revisions).toHaveLength(0);
  });

  it('a saved setting is only Saved: it reads nothing, changes nothing live and is logged with who', async () => {
    const world = makeWorld();
    const revision = await save(world);
    expect(revision).toMatchObject({ state: 'saved', number: 1 });
    expect((await world.config.view('discover-check')).chooseProvider).toBe(true);
    expect(world.store.events[0]).toMatchObject({ action: 'save', actorId: 'admin-1', revisionId: revision.id });
    expect(world.routes.seen).toHaveLength(0);
  });
});

describe('validating a setting (the route tests)', () => {
  it('a route that passes becomes the Candidate and watches; the live setting is not touched', async () => {
    const world = makeWorld();
    const live = await world.goLive('discover-check', 'prov-a', 'model-a');
    const revision = await save(world, 'prov-b', 'model-b', 'structured-chat');
    const validated = await world.config.validate('discover-check', revision.id, 'admin-1');
    expect(validated).toMatchObject({ state: 'candidate', capabilities: { text: true }, validation: { passed: true } });
    const view = await world.config.view('discover-check');
    expect(view.live?.id).toBe(live);
    expect(view.candidate).toMatchObject({ id: revision.id, label: 'Candidate · Watching only' });
    expect(view.live?.label).toBe('Live');
  });

  it('a newer Candidate replaces the older one on the watch only, and the older one goes back to Saved', async () => {
    const world = makeWorld();
    const first = await save(world, 'prov-a', 'model-a');
    await world.config.validate('discover-check', first.id, 'admin-1');
    const second = await save(world, 'prov-b', 'model-b', 'structured-chat');
    await world.config.validate('discover-check', second.id, 'admin-1');
    expect((await world.store.getRevision(first.id))?.state).toBe('saved');
    expect((await world.config.view('discover-check')).candidate?.id).toBe(second.id);
  });

  it.each([
    ['no adapter for the protocol', async () => void clearAdapters(), 'no_adapter'],
    ['an answer outside the schema', async (world: ReturnType<typeof makeWorld>) => world.routes.set('fake-a', 'model-a', { mode: 'bad-schema' }), 'bad_schema'],
    ['a route that fails', async (world: ReturnType<typeof makeWorld>) => world.routes.set('fake-a', 'model-a', { mode: 'fail', failCode: 'auth', retryable: false }), 'auth'],
    ['a route that times out', async (world: ReturnType<typeof makeWorld>) => world.routes.set('fake-a', 'model-a', { mode: 'timeout' }), 'timeout'],
    ['a different provider or model than asked for (silent gateway routing)', async (world: ReturnType<typeof makeWorld>) => world.routes.set('fake-a', 'model-a', { mode: 'wrong-route' }), 'route_mismatch'],
  ])('%s fails the tests: the setting stays Saved with the report, and never becomes a Candidate', async (_name, arrange, code) => {
    const world = makeWorld();
    await arrange(world);
    const revision = await save(world);
    const result = await world.config.validate('discover-check', revision.id, 'admin-1');
    expect(result.state).toBe('saved');
    expect(result.validation?.passed).toBe(false);
    expect(JSON.stringify(result.validation)).toContain(code);
    expect((await world.config.view('discover-check')).candidate).toBeNull();
    expect(world.store.events.map((event) => event.action)).toContain('validate_failed');
  });

  it('the Picture check needs a route that reads images: support is checked per route, never assumed', async () => {
    const world = makeWorld();
    const blind = await save(world, 'prov-a', 'model-text-only', 'decision', 'picture-check');
    expect(JSON.stringify((await world.config.validate('picture-check', blind.id, 'admin-1')).validation)).toContain('no_image_support');
    const sighted = await save(world, 'prov-a', 'model-vision', 'decision', 'picture-check');
    expect((await world.config.validate('picture-check', sighted.id, 'admin-1')).state).toBe('candidate');
  });

  it('a setting cannot be validated twice, or into another slot', async () => {
    const world = makeWorld();
    const revision = await save(world);
    await world.config.validate('discover-check', revision.id, 'admin-1');
    await expect(world.config.validate('discover-check', revision.id, 'admin-1')).rejects.toMatchObject({ code: 'not_saved' });
    await expect(world.config.validate('picture-check', revision.id, 'admin-1')).rejects.toMatchObject({ code: 'not_found' });
  });

  it('the route tests send only synthetic probes, never a person\'s content', async () => {
    const world = makeWorld();
    world.gate.put(subjectOf('v1', 'REAL-PERSON-WORK'));
    const revision = await save(world);
    await world.config.validate('discover-check', revision.id, 'admin-1');
    expect(world.routes.seen.length).toBeGreaterThan(0);
    for (const entry of world.routes.seen) expect(entry.input).toMatchObject({ subjectRef: 'probe', fingerprint: 'probe' });
    expect(JSON.stringify(world.routes.seen)).not.toContain('REAL-PERSON-WORK');
  });
});

describe('promote and roll back', () => {
  it('only a validated Candidate can go Live, with a line of evidence; the old Live is kept as Replaced for Roll back', async () => {
    const world = makeWorld();
    await expect(world.config.promote('discover-check', 'evidence', 'admin-1')).rejects.toMatchObject({ code: 'no_candidate' });
    const first = await world.goLive('discover-check', 'prov-a', 'model-a');
    const second = await save(world, 'prov-b', 'model-b', 'structured-chat');
    // A setting that was only saved cannot be promoted
    await expect(world.config.promote('discover-check', 'evidence', 'admin-1')).rejects.toMatchObject({ code: 'no_candidate' });
    await world.config.validate('discover-check', second.id, 'admin-1');
    const view = await world.config.promote('discover-check', 'held-out run 11 Dec: report 7', 'admin-2');
    expect(view.live).toMatchObject({ id: second.id, label: 'Live' });
    expect(view.candidate).toBeNull();
    expect(view.rollbackTo).toMatchObject({ id: first, label: 'Replaced' });
    expect(view.chooseProvider).toBe(false);
    const event = world.store.events.filter((entry) => entry.action === 'promote').pop();
    expect(event).toMatchObject({ actorId: 'admin-2', revisionId: second.id, evidence: { note: 'held-out run 11 Dec: report 7', replaced: first } });
  });

  it('Roll back returns to the last validated setting, is logged, and cannot be done twice in a row', async () => {
    const world = makeWorld();
    const first = await world.goLive('discover-check', 'prov-a', 'model-a');
    const second = await world.goLive('discover-check', 'prov-b', 'model-b', { protocol: 'structured-chat' });
    const view = await world.config.rollback('discover-check', 'second route misses the bar', 'admin-3');
    expect(view.live?.id).toBe(first);
    expect(view.rollbackTo).toBeNull();
    expect((await world.store.getRevision(second))?.state).toBe('retired');
    expect(world.store.events.find((event) => event.action === 'rollback')).toMatchObject({ actorId: 'admin-3', revisionId: first, evidence: { note: 'second route misses the bar', from: second } });
    await expect(world.config.rollback('discover-check', null, 'admin-3')).rejects.toMatchObject({ code: 'nothing_to_roll_back_to', status: 409 });
  });

  it('with only one route ever live there is nothing to roll back to', async () => {
    const world = makeWorld();
    await world.goLive('discover-check', 'prov-a', 'model-a');
    await expect(world.config.rollback('discover-check', null, 'admin-1')).rejects.toMatchObject({ code: 'nothing_to_roll_back_to' });
  });

  it('two promotions of the same Candidate cannot both win', async () => {
    const world = makeWorld();
    await world.goLive('discover-check', 'prov-a', 'model-a');
    const next = await save(world, 'prov-b', 'model-b', 'structured-chat');
    await world.config.validate('discover-check', next.id, 'admin-1');
    const results = await Promise.allSettled([world.config.promote('discover-check', 'e', 'a1'), world.config.promote('discover-check', 'e', 'a2')]);
    expect(results.filter((result) => result.status === 'fulfilled')).toHaveLength(1);
    expect(world.store.events.filter((event) => event.action === 'promote')).toHaveLength(2); // the first goLive and this one
  });

  it('there are no switches: the slot has no pause, stop or off state at all', async () => {
    const world = makeWorld();
    await world.goLive('discover-check', 'prov-a', 'model-a');
    const view = await world.config.view('discover-check');
    expect(Object.keys(view).sort()).toEqual(['candidate', 'chooseProvider', 'events', 'live', 'overcharged', 'revisions', 'rollbackTo', 'slot', 'spend', 'watching']);
    expect(view.revisions.map((revision) => revision.state).every((state) => ['saved', 'validating', 'candidate', 'live', 'retired'].includes(state))).toBe(true);
  });
});

describe('typing the spending for real checks', () => {
  it('the monthly amount starts empty, is one for every job, and typing it is logged with who and what', async () => {
    const world = makeWorld();
    expect(await world.store.getMonth()).toEqual({ limitMicros: null, spentMicros: 0 });
    expect((await world.config.view('discover-check')).spend).toEqual({ spentMicros: 0, paidRejectRetries: null });
    await world.config.setMonth('0.25', 'admin-1');
    expect(await world.store.getMonth()).toMatchObject({ limitMicros: 250_000 });
    expect(world.store.events.filter((event) => event.action === 'month').map((event) => event.slot)).toEqual(['discover-check', 'picture-check', 'voice-check']);
    expect(world.store.events.at(-1)).toMatchObject({ actorId: 'admin-1', evidence: { limitMicros: 250_000 } });
    await world.config.setMonth(null, 'admin-1');
    expect(await world.store.getMonth()).toMatchObject({ limitMicros: null });
    await expect(world.config.setMonth('0.0000001', 'admin-1')).rejects.toMatchObject({ code: 'invalid_limit', status: 400 });
  });

  it('retries are a number that can be typed and put back to the standard one', async () => {
    const world = makeWorld();
    const view = await world.config.setLimits('discover-check', { paidRejectRetries: 3 }, 'admin-1');
    expect(view.spend).toEqual({ spentMicros: 0, paidRejectRetries: 3 });
    expect(world.store.events.at(-1)).toMatchObject({ slot: 'discover-check', action: 'limits', actorId: 'admin-1', evidence: { paidRejectRetries: 3 } });
    expect((await world.config.setLimits('discover-check', { paidRejectRetries: null }, 'admin-1')).spend.paidRejectRetries).toBeNull();
  });
});

describe('a model being tried and real items', () => {
  async function tried() {
    const world = makeWorld();
    world.gate.put(subjectOf('v1', 'A word search game.'));
    await world.goLive('discover-check', 'prov-a', 'model-a');
    const next = await save(world, 'prov-b', 'model-b', 'structured-chat');
    await world.config.validate('discover-check', next.id, 'admin-1');
    return { world, next };
  }

  it('sees no published item until a super admin says so for that very model, and not after Stop trying', async () => {
    const { world, next } = await tried();
    expect((await world.config.view('discover-check')).watching).toBe(false);
    expect(await world.engine.enqueue('discover-check', 'v1', 'fp-v1-1', 'shadow')).toEqual({ status: 'refused', reason: 'no_candidate' });
    expect(world.routes.seen.filter((call) => call.input.subjectRef !== 'probe')).toEqual([]);
    expect((await world.config.watch('discover-check', next.id, 'admin-1')).watching).toBe(true);
    expect((await world.engine.enqueue('discover-check', 'v1', 'fp-v1-1', 'shadow')).status).toBe('queued');
    const stopped = await world.config.stop('discover-check', next.id, 'admin-1');
    expect(stopped).toMatchObject({ candidate: null, watching: false, live: expect.anything() });
    expect(world.store.jobs.filter((job) => job.mode === 'shadow' && job.status !== 'stale')).toEqual([]);
    expect(world.store.events.map((event) => event.action).slice(-2)).toEqual(['watch', 'stop']);
  });

  it('never gives the voice check live words, and refuses a watch or a stop for a model that is no longer the one', async () => {
    const { world, next } = await tried();
    await expect(world.config.watch('voice-check', next.id, 'admin-1')).rejects.toMatchObject({ code: 'voice_never_watches' });
    await expect(world.config.watch('discover-check', 'other', 'admin-1')).rejects.toMatchObject({ code: 'candidate_changed' });
    await expect(world.config.stop('discover-check', 'other', 'admin-1')).rejects.toMatchObject({ code: 'candidate_changed' });
  });

  it('keeps how sure the model in use must be as its own setting, so Go back returns to the value before', async () => {
    const { world } = await tried();
    const live = (await world.config.view('discover-check')).live!;
    await world.store.updateRevision(live.id, { calibration: { reportId: 'test', passAt: 0.6 } });
    const changed = await world.config.setSure('discover-check', live.id, 0.8, 'admin-1');
    expect(changed.live).toMatchObject({ model: live.model, calibration: { passAt: 0.8 } });
    expect(changed.live!.id).not.toBe(live.id);
    const back = await world.config.rollback('discover-check', null, 'admin-1');
    expect(back.live).toMatchObject({ id: live.id, calibration: { passAt: 0.6 } });
    await expect(world.config.setSure('discover-check', live.id, 0.3, 'admin-1')).rejects.toMatchObject({ code: 'invalid_sure' });
  });
});
