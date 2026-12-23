import { PAID_RETRIES } from '@/lib/decisions/types';
/**
 * H1 of the Opus read of #1145: a real route is never called without a typed budget, and a paid answer that was rejected is asked for again
 * only as often as was typed (nothing typed: never). Plus the CodeRabbit finding that content must not go to a route (the first or the fallback)
 * after the version was withdrawn or changed. Synthetic adapters stay unmetered: only a plain adapter, like the ones the server registers, is metered.
 */
import { AdapterError, registerAdapter } from '@/lib/decisions/adapters';
import { BACKOFF_BASE_MS } from '@/lib/decisions/engine';
import type { AdapterContext } from '@/lib/decisions/adapters';
import type { DecisionAdapter, RawAnswer } from '@/lib/decisions/types';
import { makeWorld, subjectOf, type World } from '../../helpers/decisions-world';

const TEXT = 'A word search game about animals.';
const SLOT = 'discover-check' as const;

interface Metered {
  calls: Array<{ model: string; maxCostMicros: number | undefined }>;
  max: number | null;
  cost: number | null;
  body: 'pass' | 'unsure' | 'bad-schema' | 'http-503';
}

/** A plain adapter (never marked as a fixture) that states its largest charge, like a provider adapter does. */
function install(meter: Metered): void {
  const build = (context: AdapterContext): DecisionAdapter => {
    const adapter = {
      protocol: context.protocol,
      capabilities: { text: true },
      prepare: async () => ({ provider: context.provider.name, model: context.model, maxCostMicros: () => meter.max, fingerprint: 'fp' }),
      async decide(_input: unknown, options: { signal: AbortSignal; maxCostMicros?: number }): Promise<RawAnswer> {
        meter.calls.push({ model: context.model, maxCostMicros: options.maxCostMicros });
        const usage = { inputTokens: 5, outputTokens: 5, images: 0, costMicros: meter.cost };
        const base = { provider: context.provider.name, model: context.model, usage };
        if (meter.body === 'http-503') throw new AdapterError('provider_http_503', true);
        if (meter.body === 'bad-schema') return { ...base, body: { nonsense: true } };
        return { ...base, body: { decision: meter.body === 'unsure' ? 'unsure' : 'pass', score: 0.1, reason: 'clean', shelf: null, shelfScore: 0 } };
      },
    } as DecisionAdapter;
    return adapter;
  };
  registerAdapter('decision', build);
  registerAdapter('structured-chat', build);
}

async function live(meter: Metered, options?: Parameters<typeof makeWorld>[0]): Promise<World> {
  const world = makeWorld(options);
  world.gate.put(subjectOf('v1', TEXT));
  world.gate.put(subjectOf('v2', TEXT + ' two'));
  await world.goLive(SLOT, 'prov-a', 'model-a'); // approved and made live with the synthetic route, which needs no budget
  install(meter); // from here on, the route that answers is a plain one
  return world;
}
const later = (world: World, ms: number) => void (world.clock.now = new Date(world.clock.now.getTime() + ms));
const budget = async (world: World, micros: number | null, retries: number | null = null) => {
  await world.store.setMonthLimit(micros);
  await world.store.setSpend(SLOT, { paidRejectRetries: retries });
};
const ask = (world: World, ref = 'v1') => world.engine.enqueue(SLOT, ref, `fp-${ref}-1`);
const meter = (patch: Partial<Metered> = {}): Metered => ({ calls: [], max: 10, cost: 7, body: 'pass', ...patch });

describe('H1: no real call without a typed budget', () => {
  it('nothing typed: the route is not called, and the job only waits (no attempt used, no log, no verdict, no commit)', async () => {
    const m = meter();
    const world = await live(m);
    await ask(world);
    const outcome = await world.engine.runNext(SLOT);
    expect(outcome).toMatchObject({ kind: 'retry', verdict: { reasonCode: 'spending_limit_required' } });
    expect(m.calls).toHaveLength(0);
    expect(await world.store.getJob('job-1')).toMatchObject({ status: 'queued', attempts: 0, verdict: null });
    expect(world.store.logs).toHaveLength(0);
    expect(world.gate.commits).toHaveLength(0);
    // The version is not even read while there is nothing to spend: no load, whatever the wait
    expect(world.gate.loads).toHaveLength(0);
  });

  it('a wait for budget gives back only the attempt that claiming took: earlier paid attempts stay counted', async () => {
    const m = meter();
    const world = await live(m);
    await ask(world);
    world.store.jobs[0].attempts = 3; // three attempts were already made (and paid for)
    expect(await world.engine.runNext(SLOT)).toMatchObject({ verdict: { reasonCode: 'spending_limit_required' } });
    expect(await world.store.getJob('job-1')).toMatchObject({ status: 'queued', attempts: 3 });
    later(world, BACKOFF_BASE_MS);
    await world.engine.runNext(SLOT);
    expect(await world.store.getJob('job-1')).toMatchObject({ attempts: 3 });
  });

  it('with the budget used up the version is not read either, and with room it is', async () => {
    const m = meter({ max: 10 });
    const world = await live(m);
    await budget(world, 20);
    await world.store.reserveSpend(SLOT, 20);
    await ask(world);
    await world.engine.runNext(SLOT);
    expect(world.gate.loads).toHaveLength(0);
    await budget(world, 100);
    later(world, BACKOFF_BASE_MS);
    await world.engine.runNext(SLOT);
    expect(world.gate.loads).toHaveLength(1);
    expect(m.calls).toHaveLength(1);
  });

  it('a budget that cannot be read does not read the version either', async () => {
    const m = meter();
    const world = await live(m);
    world.store.spendBroken = true;
    await ask(world);
    await world.engine.runNext(SLOT);
    expect(world.gate.loads).toHaveLength(0);
  });

  it('a budget that would be passed refuses the call before it is made', async () => {
    const m = meter({ max: 10 });
    const world = await live(m);
    await budget(world, 9);
    await ask(world);
    expect(await world.engine.runNext(SLOT)).toMatchObject({ verdict: { reasonCode: 'spending_limit_reached' } });
    expect(m.calls).toHaveLength(0);
  });

  it('each call is counted at the route\'s own maximum first and at the measured charge after: three calls fit where three maxima would not', async () => {
    const m = meter({ max: 10, cost: 7 });
    const world = await live(m);
    await budget(world, 25);
    for (const ref of ['v1', 'v2']) {
      await ask(world, ref);
      expect(await world.engine.runNext(SLOT)).toMatchObject({ kind: 'committed' });
    }
    expect(await world.store.getSpend(SLOT)).toMatchObject({ committedMicros: 14 });
    world.gate.put(subjectOf('v3', TEXT + ' three'));
    await ask(world, 'v3'); // 14 + 10 = 24 <= 25 passes only because the first two were settled at what they cost
    expect(await world.engine.runNext(SLOT)).toMatchObject({ kind: 'committed' });
    expect(m.calls).toHaveLength(3);
    world.gate.put(subjectOf('v4', TEXT + ' four'));
    await ask(world, 'v4'); // 21 + 10 > 25
    expect(await world.engine.runNext(SLOT)).toMatchObject({ verdict: { reasonCode: 'spending_limit_reached' } });
    expect(m.calls).toHaveLength(3);
  });

  it('the route\'s maximum is passed to the call, so a charge above it is refused by the adapter', async () => {
    const m = meter({ max: 10 });
    const world = await live(m);
    await budget(world, 100);
    await ask(world);
    await world.engine.runNext(SLOT);
    expect(m.calls).toEqual([{ model: 'model-a', maxCostMicros: 10 }]);
  });

  it('a charge that is not reported stays counted at the maximum', async () => {
    const m = meter({ max: 10, cost: null });
    const world = await live(m);
    await budget(world, 100);
    await ask(world);
    await world.engine.runNext(SLOT);
    expect(await world.store.getSpend(SLOT)).toMatchObject({ committedMicros: 10 });
  });

  it('a route that states no maximum is never called', async () => {
    const m = meter({ max: null });
    const world = await live(m);
    await budget(world, 1_000_000);
    await ask(world);
    expect(await world.engine.runNext(SLOT)).toMatchObject({ verdict: { reasonCode: 'unknown_ceiling' } });
    expect(m.calls).toHaveLength(0);
  });

  it('a budget that cannot be read fails closed', async () => {
    const m = meter();
    const world = await live(m);
    await budget(world, 1_000_000);
    world.store.spendBroken = true;
    await ask(world);
    expect(await world.engine.runNext(SLOT)).toMatchObject({ verdict: { reasonCode: 'spending_unavailable' } });
    expect(m.calls).toHaveLength(0);
    expect(await world.store.getJob('job-1')).toMatchObject({ status: 'queued', attempts: 0 });
  });

  it('a waiting job is asked again once a budget is typed, and says so once, not once per job', async () => {
    const m = meter();
    const world = await live(m);
    await ask(world, 'v1');
    await ask(world, 'v2');
    await world.engine.runNext(SLOT);
    await world.engine.runNext(SLOT);
    expect(world.warnings.filter((w) => w.code === 'spend_blocked')).toHaveLength(1);
    expect(m.calls).toHaveLength(0);
    await budget(world, 100);
    later(world, BACKOFF_BASE_MS);
    expect(await world.engine.runNext(SLOT)).toMatchObject({ kind: 'committed' });
  });

  it('with a second model and room for one call only, neither is made: the first is never paid again and again', async () => {
    const m = meter({ max: 10, body: 'unsure' });
    const world = makeWorld();
    world.gate.put(subjectOf('v1', TEXT));
    await world.goLive(SLOT, 'prov-a', 'model-a', { fallback: { providerId: 'prov-b', protocol: 'decision', model: 'model-b' } });
    install(m);
    await budget(world, 15);
    await ask(world);
    expect(await world.engine.runNext(SLOT)).toMatchObject({ verdict: { reasonCode: 'spending_limit_reached' } });
    expect(m.calls).toEqual([]);
    later(world, 60 * 60_000);
    await world.engine.runNext(SLOT);
    expect(m.calls).toEqual([]);
    await budget(world, 100);
    later(world, 60 * 60_000);
    await world.engine.runNext(SLOT);
    expect(m.calls.map((call) => call.model)).toEqual(['model-a', 'model-b']);
  });

  it('a second model that is down does not make the first be paid for again', async () => {
    const m = meter({ max: 10, cost: 7 });
    const down = { second: true };
    const world = makeWorld();
    world.gate.put(subjectOf('v1', TEXT));
    await world.goLive(SLOT, 'prov-a', 'model-a', { fallback: { providerId: 'prov-b', protocol: 'decision', model: 'model-b' } });
    install(m);
    // model-a is unsure; model-b is down until it is not
    const build = (context: AdapterContext): DecisionAdapter => ({
      protocol: context.protocol,
      capabilities: { text: true },
      prepare: async () => ({ provider: context.provider.name, model: context.model, maxCostMicros: () => 10, fingerprint: 'fp' }),
      async decide(): Promise<RawAnswer> {
        m.calls.push({ model: context.model, maxCostMicros: 10 });
        if (context.model === 'model-b' && down.second) throw new AdapterError('provider_http_503', true);
        const unsure = context.model === 'model-a';
        return { provider: context.provider.name, model: context.model, usage: { inputTokens: 5, outputTokens: 5, images: 0, costMicros: 7 }, body: { decision: unsure ? 'unsure' : 'pass', score: 0.1, reason: 'clean', shelf: null, shelfScore: 0 } };
      },
    }) as DecisionAdapter;
    registerAdapter('decision', build);
    await budget(world, 1_000);
    await ask(world);
    await world.engine.runNext(SLOT);
    later(world, 24 * 60 * 60_000);
    await world.engine.runNext(SLOT);
    expect(m.calls.filter((call) => call.model === 'model-a')).toHaveLength(1);
    down.second = false;
    later(world, 24 * 60 * 60_000);
    expect(await world.engine.runNext(SLOT)).toMatchObject({ kind: 'committed' });
    expect(m.calls.filter((call) => call.model === 'model-a')).toHaveLength(1);
    expect(m.calls.at(-1)?.model).toBe('model-b');
  });

  it('a second model that may not be asked: the first is paid once, its cost is on record, and taking the second out does not pay it again', async () => {
    const m = meter({ max: 10, cost: 7, body: 'unsure' });
    const world = makeWorld();
    world.gate.put(subjectOf('v1', TEXT));
    await world.goLive(SLOT, 'prov-a', 'model-a', { fallback: { providerId: 'prov-b', protocol: 'decision', model: 'model-b' } });
    install(m);
    await world.store.markOvercharged('prov-b');
    await budget(world, 1_000);
    await ask(world);
    await world.engine.runNext(SLOT);
    later(world, 24 * 60 * 60_000);
    await world.engine.runNext(SLOT);
    expect(m.calls.map((call) => call.model)).toEqual(['model-a']);
    expect(world.store.logs.filter((log) => log.usage?.costMicros === 7)).toHaveLength(1);
    // Removing a second model only nulls it on the setting
    const revision = await world.store.getRevision((await world.store.getSlot(SLOT)).liveRevisionId!);
    world.store.revisions.find((item) => item.id === revision!.id)!.fallback = null;
    later(world, 24 * 60 * 60_000);
    await world.engine.runNext(SLOT);
    expect(m.calls.map((call) => call.model)).toEqual(['model-a']);
  });

  it('a model that charged more than its price allows is not asked again, under any setting that uses it', async () => {
    const m = meter({ max: 10, cost: 25 });
    const world = await live(m);
    await budget(world, 1_000);
    await ask(world);
    await world.engine.runNext(SLOT);
    expect(await world.store.isOvercharged('prov-a')).toBe(true);
    const asked = m.calls.length;
    // A setting saved after it (a rollback, a changed threshold) uses the same model and price
    world.routes.register();
    await world.goLive(SLOT, 'prov-a', 'model-a');
    install(m);
    await ask(world, 'v2');
    later(world, 24 * 60 * 60_000);
    await world.engine.runNext(SLOT);
    expect(m.calls).toHaveLength(asked);
  });

  it('a synthetic adapter is not metered', async () => {
    const world = makeWorld();
    world.gate.put(subjectOf('v1', TEXT));
    await world.goLive(SLOT, 'prov-a', 'model-a');
    await ask(world);
    expect(await world.engine.runNext(SLOT)).toMatchObject({ kind: 'committed' });
    expect(await world.store.getSpend(SLOT)).toMatchObject({ committedMicros: 0 });
  });
});

describe('H1: an answer that was paid for and rejected is asked for again only as often as typed', () => {
  async function rejected(retries: number | null, body: Metered['body'] = 'http-503') {
    const m = meter({ body });
    const world = await live(m);
    await budget(world, 1_000_000, retries);
    await ask(world);
    const outcomes = [];
    for (let i = 0; i < 8; i += 1) {
      const outcome = await world.engine.runNext(SLOT);
      if (!outcome) { later(world, 30 * 60_000); continue; }
      outcomes.push(outcome);
      later(world, 30 * 60_000);
    }
    return { m, world, outcomes };
  }

  it('nothing typed: the standard two retries, then the job is given up', async () => {
    const { m, world } = await rejected(null);
    expect(m.calls).toHaveLength(1 + PAID_RETRIES);
    expect(await world.store.getJob('job-1')).toMatchObject({ status: 'failed' });
  });

  it('typed zero: one call, then the job is given up', async () => {
    const { m, world } = await rejected(0);
    expect(m.calls).toHaveLength(1);
    expect(await world.store.getJob('job-1')).toMatchObject({ status: 'failed' });
  });

  it('an answer that does not fit the schema was paid for too, and is never asked for again', async () => {
    const { m } = await rejected(5, 'bad-schema');
    expect(m.calls).toHaveLength(1);
  });

  it('a log that cannot be read counts as used up', async () => {
    const m = meter({ body: 'http-503' });
    const world = await live(m);
    await budget(world, 1_000_000, 5);
    world.store.countPaidRejects = async () => { throw new Error('log down'); };
    await ask(world);
    await world.engine.runNext(SLOT);
    expect(m.calls).toHaveLength(1);
    expect(await world.store.getJob('job-1')).toMatchObject({ status: 'failed' });
  });

  it('zero typed is the same', async () => {
    const { m } = await rejected(0);
    expect(m.calls).toHaveLength(1);
  });

  it('two typed: the first call and two retries, never more', async () => {
    const { m, world } = await rejected(2);
    expect(m.calls).toHaveLength(3);
    expect(await world.store.getJob('job-1')).toMatchObject({ status: 'failed' });
  });
});

describe('CR: content goes to a route only while the version is still On Discover and unchanged', () => {
  it('a version withdrawn after it was loaded never reaches the first route', async () => {
    const world = makeWorld();
    world.gate.put(subjectOf('v1', TEXT));
    await world.goLive(SLOT, 'prov-a', 'model-a');
    await ask(world);
    world.gate.current.set('v1', { eligible: false, fingerprint: 'fp-v1-1', held: false });
    expect(await world.engine.runNext(SLOT)).toMatchObject({ kind: 'stale', reasonCode: 'no_longer_on_discover' });
    expect(world.routes.seen).toHaveLength(0);
  });

  it('a version that changed after it was loaded never reaches the first route', async () => {
    const world = makeWorld();
    world.gate.put(subjectOf('v1', TEXT));
    await world.goLive(SLOT, 'prov-a', 'model-a');
    await ask(world);
    world.gate.current.set('v1', { eligible: true, fingerprint: 'fp-v1-2', held: false });
    expect(await world.engine.runNext(SLOT)).toMatchObject({ kind: 'stale', reasonCode: 'subject_changed' });
    expect(world.routes.seen).toHaveLength(0);
  });

  it('a version withdrawn while the first route was thinking never reaches the fallback', async () => {
    const world = makeWorld();
    world.gate.put(subjectOf('v1', TEXT + ' [[stand-in:unsure]]'));
    await world.goLive(SLOT, 'prov-a', 'model-a', { fallback: { providerId: 'prov-b', protocol: 'decision', model: 'model-b' } });
    await ask(world);
    let calls = 0;
    const original = world.gate.recheck.bind(world.gate);
    world.gate.recheck = async (ref, purpose) => {
      calls += 1;
      if (calls === 2) world.gate.current.set('v1', { eligible: false, fingerprint: 'fp-v1-1', held: false }); // asked right after the first route answered
      return original(ref, purpose);
    };
    expect(await world.engine.runNext(SLOT)).toMatchObject({ kind: 'stale', reasonCode: 'no_longer_on_discover' });
    expect(world.routes.callsTo('fake-a', 'model-a')).toBe(1);
    expect(world.routes.callsTo('fake-b', 'model-b')).toBe(0);
    expect(world.gate.commits).toHaveLength(0);
  });

  it('a hold that appeared while the first route was thinking keeps the content from the fallback', async () => {
    const world = makeWorld();
    world.gate.put(subjectOf('v1', TEXT + ' [[stand-in:unsure]]'));
    await world.goLive(SLOT, 'prov-a', 'model-a', { fallback: { providerId: 'prov-b', protocol: 'decision', model: 'model-b' } });
    await ask(world);
    let calls = 0;
    const original = world.gate.recheck.bind(world.gate);
    world.gate.recheck = async (ref, purpose) => {
      calls += 1;
      if (calls === 2) world.gate.current.set('v1', { eligible: true, fingerprint: 'fp-v1-1', held: true });
      return original(ref, purpose);
    };
    await world.engine.runNext(SLOT);
    expect(world.routes.callsTo('fake-b', 'model-b')).toBe(0);
  });
});
