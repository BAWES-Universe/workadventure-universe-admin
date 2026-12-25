import { clearAdapters } from '@/lib/decisions/adapters';
import { createConfigService } from '@/lib/decisions/config';
import { createEngine, type EngineDeps } from '@/lib/decisions/engine';
import { FakeRoutes } from '@/lib/decisions/fake-provider';
import type { CommittedVerdict, GateCurrent, GateLoad, GatePurpose, SubjectGate } from '@/lib/decisions/subject-gate';
import type { DecisionSlotId, DecisionSubject, Modality } from '@/lib/decisions/types';
import type { Samples } from '@/lib/decisions/validation';
import { MemoryDecisionStore } from './decisions-memory-store';

export const SHELVES = ['games', 'learning', 'tools', 'stories', 'music'];

export const subjectOf = (ref: string, text: string, extra: Partial<DecisionSubject> = {}): DecisionSubject => ({
  scope: 'on-discover',
  subjectRef: ref,
  fingerprint: `fp-${ref}-1`,
  text,
  textTruncated: false,
  media: [],
  contains: ['text'],
  shelves: SHELVES,
  held: false,
  ...extra,
});

/** A gate for tests: what is On Discover, what has changed since, and what was handed on. */
export class TestGate implements SubjectGate {
  subjects = new Map<string, DecisionSubject>();
  refusals = new Map<string, Extract<GateLoad, { ok: false }>['reason']>();
  current = new Map<string, GateCurrent>();
  commits: CommittedVerdict[] = [];
  loads: Array<{ ref: string; purpose: GatePurpose }> = [];
  rechecks: Array<{ ref: string; purpose: GatePurpose }> = [];
  commitError = false;
  /** Runs just before the permission re-check, to change the world while a check is in flight. */
  beforeRecheck: (() => Promise<void>) | null = null;

  put(subject: DecisionSubject): void {
    this.subjects.set(subject.subjectRef, subject);
    this.current.set(subject.subjectRef, { eligible: true, fingerprint: subject.fingerprint, held: subject.held });
  }

  async load(ref: string, purpose: GatePurpose): Promise<GateLoad> {
    this.loads.push({ ref, purpose });
    const refusal = this.refusals.get(ref);
    if (refusal) return { ok: false, reason: refusal };
    const subject = this.subjects.get(ref);
    return subject ? { ok: true, subject } : { ok: false, reason: 'gone' };
  }
  async recheck(ref: string, purpose: GatePurpose): Promise<GateCurrent> {
    this.rechecks.push({ ref, purpose });
    if (this.beforeRecheck) await this.beforeRecheck();
    return this.current.get(ref) ?? { eligible: false, fingerprint: '', held: false };
  }
  async commit(committed: CommittedVerdict): Promise<void> {
    if (this.commitError) throw new Error('listing down');
    this.commits.push(committed);
  }
}

export interface World {
  store: MemoryDecisionStore;
  routes: FakeRoutes;
  gate: TestGate;
  engine: ReturnType<typeof createEngine>;
  config: ReturnType<typeof createConfigService>;
  clock: { now: Date };
  warnings: Array<{ code: string; meta?: Record<string, unknown> }>;
  /** Saves, validates and promotes a route in one go; returns its revision id. */
  goLive(slot: DecisionSlotId, providerId: string, model: string, options?: { protocol?: 'decision' | 'structured-chat'; fallback?: { providerId: string; protocol: 'decision' | 'structured-chat'; model: string } }): Promise<string>;
}

/** The two harmless probes the settings tests use in place of the real test sets, so they count and cost exactly two calls a route. */
export const PROBE_SAMPLES: Samples = {
  check: () => [{ name: 'ordinary', text: 'A word search game about animals. Find the hidden words before the timer ends.' }, { name: 'minimal', text: 'Hi' }],
  voice: [
    { line: 'Pip, can you tell me the time?', brickName: 'Pip', people: 2, askedQuestion: false, secondsSinceReply: null, addressed: true },
    { line: 'Tess, did you see Pip over there?', brickName: 'Pip', people: 2, askedQuestion: false, secondsSinceReply: null, addressed: false },
  ],
};

export function makeWorld(options: { maxOpenJobs?: number; maxAttempts?: number; gateTimeoutMs?: number; stronger?: EngineDeps['stronger'] } = {}): World {
  clearAdapters();
  const store = new MemoryDecisionStore();
  store.addProvider('prov-a', 'fake-a');
  store.addProvider('prov-b', 'fake-b');
  const routes = new FakeRoutes();
  routes.register();
  const gate = new TestGate();
  const clock = { now: new Date('2026-12-10T12:00:00Z') };
  const warnings: World['warnings'] = [];
  const engine = createEngine({ store, gate, now: () => clock.now, timeoutMs: 200, logger: { warn: (code, meta) => void warnings.push({ code, meta }) }, ...options });
  const config = createConfigService({ store, engine, routeTimeoutMs: 200, samples: PROBE_SAMPLES });
  const goLive: World['goLive'] = async (slot, providerId, model, opts = {}) => {
    const revision = await config.save(slot, { providerId, protocol: opts.protocol ?? 'decision', model, policyVersion: 'p1', fallback: opts.fallback ?? null }, 'admin-1');
    const validated = await config.validate(slot, revision.id, 'admin-1');
    if (validated.state !== 'candidate') throw new Error(`validation failed: ${JSON.stringify(validated.validation)}`);
    await config.promote(slot, 'unit test evidence', 'admin-1');
    // The route tests send synthetic probes; a test about what reached a route starts from nothing
    routes.seen.length = 0;
    return revision.id;
  };
  return { store, routes, gate, engine, config, clock, warnings, goLive };
}

export const MODALITIES: Modality[] = ['text', 'image', 'audio', 'video'];
