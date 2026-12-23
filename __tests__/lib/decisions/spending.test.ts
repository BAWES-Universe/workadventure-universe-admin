import { registerAdapter } from '@/lib/decisions/adapters';
import { VALIDATION_LEASE_MS } from '@/lib/decisions/config';
import { parseLimit, ValidationSpend } from '@/lib/decisions/spending';
import type { Coverage, DecisionInput, Protocol, RawAnswer } from '@/lib/decisions/types';
import { makeWorld } from '../../helpers/decisions-world';

jest.mock('@/lib/db', () => ({ prisma: {} }));

// In-memory provider doubles, no endpoint or credential. Synthetic charges test the
// exact boundary in the same unit the decision log uses.
const slot = 'discover-check';
const primary = { providerId: 'prov-a', protocol: 'decision' as const, model: 'A' };
const fallback = { providerId: 'prov-b', protocol: 'structured-chat' as const, model: 'B' };
const dollars = (micros: number) => (micros / 1_000_000).toFixed(6);
async function metered(second = false) {
  const world = makeWorld();
  const seen: Array<{ model: string; maxCostMicros?: number }> = [];
  const settings = { charge: 5 as number | null, maximum: 7 as number | null, secondaryMaximum: 7 as number | null,
    fingerprint: 'first', other: 'second', coverage: 'full' as Coverage, unavailable: false, mismatch: false, onCall: async () => {} };
  for (const protocol of ['decision', 'structured-chat'] as Protocol[]) {
    registerAdapter(protocol, ({ model }) => ({
      protocol,
      capabilities: { text: true, image: true },
      async prepare() {
        if (settings.unavailable) throw new Error('provider is unavailable');
        return { provider: 'internal', model, maxCostMicros: () => (model === 'A' ? settings.maximum : settings.secondaryMaximum),
          fingerprint: model === 'A' ? settings.fingerprint : settings.other };
      },
      async decide(input: DecisionInput, options: { signal: AbortSignal; maxCostMicros?: number }): Promise<RawAnswer> {
        if (input.subjectRef !== 'probe') throw new Error('expected synthetic input');
        seen.push({ model, maxCostMicros: options.maxCostMicros });
        await settings.onCall();
        return {
          model: settings.mismatch ? 'other' : model, provider: 'internal',
          usage: { costMicros: settings.charge, inputTokens: 3, outputTokens: 1, images: 0 },
          body: protocol === 'decision' ? { decision: 'pass', covered: { text: settings.coverage } } : { policy: 'pass', coverage: { text: settings.coverage } },
        };
      },
    }));
  }
  const { id } = await world.config.save(slot, { ...primary, policyVersion: 'v1', fallback: second ? fallback : null }, 'admin-a');
  const check = (micros?: number) => world.config.validate(slot, id, 'admin-a', micros === undefined ? undefined : dollars(micros));
  return { ...world, id, settings, seen, check };
}

describe('one explicit spending limit for one validation', () => {
  it('accepts exact micro-dollar decimals and rejects unrepresentable or coerced amounts', () => {
    expect(parseLimit('0.000001')).toBe(1);
    expect(parseLimit('10.1')).toBe(10100000);
    expect(parseLimit('9007199254.740991')).toBe(Number.MAX_SAFE_INTEGER);
    for (const value of [null, 0, '', 1, '0', '1e-6', '0.0000001', '9007199254.740992', ' ', '0.000000', '-1', '1.', '+1', ' 2', '1\n']) {
      expect(parseLimit(value)).toBeNull();
    }
  });

  it('rejects a missing limit before taking the lease and never reuses a previous authorization', async () => {
    const w = await metered();
    const claim = jest.spyOn(w.store, 'updateRevision');
    await expect(w.check()).rejects.toMatchObject({ code: 'spending_limit_required', status: 400 });
    expect(claim).not.toHaveBeenCalled();
    expect(w.seen).toEqual([]);
    expect((await w.check(7)).state).toBe('saved');
    await expect(w.check()).rejects.toMatchObject({ code: 'spending_limit_required' });
    expect(w.seen).toHaveLength(1);
  });

  it('blocks the request before a probe whose upper bound exceeds the available balance', async () => {
    const w = await metered();
    const result = await w.check(6);
    expect(result.state).toBe('saved');
    expect(result.validation?.tests).toContainEqual(expect.objectContaining({ code: 'spending_limit_reached', ok: false }));
    expect(result.validation?.measuredUsage).toBeUndefined();
    expect(w.seen).toHaveLength(0);
  });

  it('keeps one balance across fallback and sends nothing once it reaches the limit', async () => {
    const w = await metered(true);
    w.settings.charge = 7;
    const result = await w.check(21);
    expect(w.seen).toEqual([{ model: 'A', maxCostMicros: 7 }, { model: 'A', maxCostMicros: 7 }, { model: 'B', maxCostMicros: 7 }]);
    expect(result.validation?.tests).toContainEqual({ name: 'fallback_reserve_minimal', ok: false, code: 'spending_limit_reached' });
    expect(result.validation?.measuredUsage?.costMicros).toBe(21);
    expect(result.state).toBe('saved');
    expect((await w.config.view(slot)).candidate).toBeNull();
  });

  it('releases only the unused part and shows measured totals separately from the route upper bound', async () => {
    const w = await metered(true);
    const before = await w.config.view(slot);
    expect(before.revisions[0]).toMatchObject({ measuredUsage: null, retryValidation: false });
    expect((await w.check(22)).state).toBe('candidate');
    expect(w.seen).toHaveLength(4);
    const after = await w.config.view(slot);
    expect(after.candidate).toMatchObject({ measuredUsage: { inputTokens: 12, outputTokens: 4, images: 0, costMicros: 20 } });
    expect(after.candidate?.validation?.tests).toContainEqual({ name: 'fallback_route_identity', ok: true, code: 'second' });
    expect(after.candidate?.validation?.tests).toContainEqual({ name: 'route_identity', ok: true, code: 'first' });
    expect(after.candidate?.capabilities).toEqual({ text: true });
  });

  it('does not authorize any call on an unknown or untrusted fallback ceiling', async () => {
    const w = await metered(true);
    for (const bound of [null, 0, -1, 0.5, Infinity, Number.MAX_SAFE_INTEGER + 1]) {
      w.settings.secondaryMaximum = bound;
      const result = await w.check(50);
      expect(result.validation?.tests).toContainEqual({ name: 'fallback_price', ok: false, code: 'unknown_ceiling' });
    }
    expect(w.seen).toHaveLength(0);
  });

  it.each([[null, 'unknown_charge'], [8, 'charge_outside_ceiling']] as const)('stops on a charge of %p before retry or fallback', async (charge, code) => {
    const w = await metered(true);
    w.settings.charge = charge;
    const result = await w.check(50);
    expect(result.validation?.tests).toContainEqual(expect.objectContaining({ ok: false, code }));
    expect(result.validation?.measuredUsage?.costMicros).toBe(charge);
    expect(w.seen).toHaveLength(1);
    expect(result.state).toBe('saved');
  });

  it('a model that overcharges in a test is stopped, and is not paid for another test', async () => {
    const w = await metered(true);
    w.settings.charge = 8;
    await w.check(50);
    const connectionId = w.store.revisions.at(-1)!.providerId;
    expect(await w.store.isOvercharged(connectionId)).toBe(true);
    w.settings.charge = 5;
    const again = await w.check(50);
    expect(again.validation?.tests).toContainEqual(expect.objectContaining({ ok: false, code: 'overcharged' }));
    expect(w.seen).toHaveLength(1);
  });

  it('partial coverage and an unexpected effective model cannot validate', async () => {
    const w = await metered();
    w.settings.coverage = 'partial';
    const result = await w.check(30);
    expect(result.validation?.tests).toContainEqual(expect.objectContaining({ code: 'coverage_incomplete', ok: false }));
    expect(result.capabilities).toBeNull();
    w.settings.coverage = 'full';
    w.settings.mismatch = true;
    expect((await w.check(30)).validation?.tests).toContainEqual(expect.objectContaining({ code: 'route_mismatch', ok: false }));
    expect(w.seen).toHaveLength(2);
  });

  it('never funds an expired lease and never allows a stale call to replace a takeover', async () => {
    const w = await metered();
    w.settings.onCall = async () => {
      await w.store.updateRevision(w.id, { validatingSince: new Date(Date.now() - VALIDATION_LEASE_MS - 1000) });
    };
    await expect(w.check(50)).rejects.toMatchObject({ code: 'changed' });
    expect(w.seen).toHaveLength(1);
    expect((await w.config.view(slot)).revisions[0].retryValidation).toBe(true);
    await expect(w.check()).rejects.toMatchObject({ code: 'spending_limit_required' });
    expect(w.seen).toHaveLength(1);
  });

  it('only one concurrent validation takes the lease', async () => {
    const w = await metered();
    const results = await Promise.allSettled([w.check(14), w.check(14)]);
    expect(results.filter((entry) => entry.status === 'fulfilled')).toHaveLength(1);
    expect(w.seen).toHaveLength(2);
  });

  it('rejects an unpriced adapter without an explicit fixture identity, while fixtures run locally', async () => {
    const w = makeWorld();
    const { id } = await w.config.save(slot, { ...primary, policyVersion: 'p1' }, 'a');
    const decide = jest.fn();
    registerAdapter('decision', () => ({ protocol: 'decision', capabilities: { text: true }, decide }));
    await expect(w.config.validate(slot, id, 'a')).rejects.toMatchObject({ code: 'spending_limit_required' });
    expect((await w.config.validate(slot, id, 'a', dollars(20))).state).toBe('saved');
    expect(decide).not.toHaveBeenCalled();
    w.routes.register();
    expect((await w.config.validate(slot, id, 'a')).state).toBe('candidate');
    expect(w.routes.seen).toHaveLength(2);
  });

  it('reserves before dispatch and refuses unsettled, fractional, negative or unbounded spend', () => {
    const ledger = new ValidationSpend(8);
    expect(new ValidationSpend(null).reserve(1)).toBe('spending_limit_required');
    expect(ledger.reserve(null)).toBe('unknown_ceiling');
    expect(ledger.reserve(7)).toBeNull();
    expect(ledger.reserve(1)).toBe('spending_limit_reached');
    for (const costMicros of [-1, 0.5]) {
      expect(ledger.settle({ costMicros, inputTokens: null, outputTokens: null, images: null })).toBe('unknown_charge');
      expect(ledger.reserve(1)).toBe('spending_limit_reached');
    }
  });
});

describe('route identity and operator intent', () => {
  it('requires evidence, the reviewed setting and the same fallback before promotion', async () => {
    const w = await metered(true);
    expect((await w.check(30)).state).toBe('candidate');
    await expect(w.config.promote(slot, '  ', 'admin-b', w.id)).rejects.toMatchObject({ code: 'evidence_required' });
    await expect(w.config.promote(slot, 'reviewed', 'admin-b', 'old')).rejects.toMatchObject({ code: 'candidate_changed' });
    w.settings.other = 'changed';
    await expect(w.config.promote(slot, 'reviewed', 'admin-b', w.id)).rejects.toMatchObject({ code: 'route_changed' });
    expect((await w.config.view(slot)).live).toBeNull();
    expect(w.seen).toHaveLength(4);
  });

  it('promotes and rolls back the exact reviewed versions with actor, time and evidence, never funding another call', async () => {
    const w = await metered();
    await w.check(14);
    await w.config.promote(slot, 'reviewed', 'admin-b', w.id);
    const next = await w.config.save(slot, { ...fallback, policyVersion: 'p2' }, 'admin-b');
    await w.config.validate(slot, next.id, 'admin-c', dollars(14));
    await w.config.promote(slot, 'next evidence', 'admin-d', next.id);
    await expect(w.config.rollback(slot, null, 'admin-e', 'other')).rejects.toMatchObject({ code: 'rollback_changed' });
    w.settings.fingerprint = 'changed';
    await expect(w.config.rollback(slot, null, 'admin-e', w.id)).rejects.toMatchObject({ code: 'route_changed' });
    w.settings.fingerprint = 'first';
    await w.config.rollback(slot, null, 'admin-e', w.id);
    expect((await w.config.view(slot)).events).toContainEqual(expect.objectContaining({ action: 'promote', actorId: 'admin-d', createdAt: expect.stringMatching(/Z$/), evidence: expect.objectContaining({ note: 'next evidence' }) }));
    expect((await w.config.view(slot)).events).toContainEqual(expect.objectContaining({ action: 'rollback', actorId: 'admin-e', revisionId: w.id, createdAt: expect.stringMatching(/Z$/) }));
    expect(w.seen).toHaveLength(4);
  });
});
