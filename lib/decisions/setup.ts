import { z } from 'zod';
import { recordMeterEvent } from '@/lib/meter';
import { checkAsk } from './ask';
import { POLICY_VERSION, DecisionConfigError } from './config';
import { CONNECTION_BODY, ConnectionError, addConnection, routeFor, targetOf, testKey, type ConnectionBody, type KeyTest, type Target } from './connections';
import { decisionConfig } from './index';
import { JOBS, type JobId } from './jobs';
import { parseLimit } from './spending-limit';
import { prismaDecisionStore } from './store-prisma';
import { TEST_SETS } from './validation';
import type { DecisionSlotId, TestScore } from './types';
import { voiceAsk } from './voice-routes';
import { upperMicros, type WireRoute } from './wire';

/**
 * The steps a person takes, each made of the engine's own: add a model and try it on every job within one typed amount, try another
 * one, and Use what was tried. Nothing here decides for a real page or a real line; only Use does that.
 */

export interface SlotTest {
  job: JobId;
  slot: DecisionSlotId;
  revisionId: string | null;
  passed: boolean;
  score: TestScore | null;
  /** A fixed code for why it did not pass; nothing a company said. */
  problem: string | null;
}

export class TestTooDear extends ConnectionError {
  constructor(public readonly atMostMicros: number) {
    super('limit', 400);
  }
}

/** The most one test of one check can cost with a route, in millionths of a dollar. Null: it cannot do that check. */
export function ceilingOf(route: WireRoute & { image: boolean }, slot: DecisionSlotId): number | null {
  if (slot === 'picture-check' && !route.image) return null;
  let total = 0;
  if (slot === 'voice-check') {
    for (const { addressed: _addressed, ...input } of TEST_SETS.voice) total += upperMicros(route, voiceAsk(input));
    return total;
  }
  for (const sample of TEST_SETS.check(slot)) {
    total += upperMicros(route, checkAsk({
      scope: 'on-discover', slot, subjectRef: 'probe', fingerprint: 'probe', text: sample.text, textTruncated: false,
      media: sample.image ? [{ kind: 'image', ref: sample.image }] : [], mediaTruncated: false, required: [], policyVersion: POLICY_VERSION, shelves: [],
    }, route.image));
  }
  return total;
}

const ceilingFor = (routes: Array<WireRoute & { image: boolean }>, jobs: readonly JobId[]) =>
  jobs.flatMap((job) => JOBS[job]).reduce((total, slot) => {
    const each = routes.map((route) => ceilingOf(route, slot));
    return each.some((value) => value === null) ? total : total + each.reduce<number>((sum, value) => sum + (value ?? 0), 0);
  }, 0);

const amountOf = (text: string): number => {
  const amount = parseLimit(text);
  if (amount === null) throw new ConnectionError('spending_limit_required');
  return amount;
};
const dollars = (micros: number) => (micros / 1_000_000).toFixed(6);

/** Tries each check of the jobs in turn. They share the one amount: each gets what the ones before it did not spend. */
async function run(main: Target, second: Target | null, jobs: readonly JobId[], amount: number, actorId: string): Promise<SlotTest[]> {
  const out: SlotTest[] = [];
  let left = amount;
  for (const job of jobs) {
    for (const slot of JOBS[job]) {
      const failed = (problem: string): SlotTest => ({ job, slot, revisionId: null, passed: false, score: null, problem });
      if (slot === 'picture-check' && (!main.image || (second && !second.image))) {
        out.push(failed('no_image_support'));
        continue;
      }
      if (left <= 0) {
        out.push(failed('spending_limit_reached'));
        continue;
      }
      // Voice has no second model: an unsure line asks the speaker instead
      const fallback = second && slot !== 'voice-check' ? { providerId: second.id, protocol: second.protocol, model: second.model } : null;
      try {
        const saved = await decisionConfig.save(slot, { providerId: main.id, protocol: main.protocol, model: main.model, policyVersion: POLICY_VERSION, ...(fallback && { fallback }) }, actorId);
        const tried = await decisionConfig.validate(slot, saved.id, actorId, dollars(left));
        const spent = tried.validation?.measuredUsage;
        // A charge that is not known could have been all of what was left
        if (spent) left -= spent.costMicros ?? left;
        const passed = !!tried.validation?.passed;
        out.push({ job, slot, revisionId: tried.id, passed, score: tried.validation?.score ?? null, problem: passed ? null : tried.validation?.tests.find((test) => !test.ok)?.code ?? 'other' });
      } catch (error) {
        if (!(error instanceof DecisionConfigError)) throw error;
        out.push(failed(error.code));
      }
    }
  }
  return out;
}

export const TRY_BODY = z.object({
  connectionId: z.string().min(1).max(100),
  /** Community pages only: a second model asked when the first is unsure. */
  secondId: z.string().min(1).max(100).nullable().optional(),
  jobs: z.array(z.enum(['community', 'voice'])).min(1).max(2),
  spendingLimit: z.string().max(30),
}).strict();

export async function tryConnection(body: z.infer<typeof TRY_BODY>, actorId: string): Promise<SlotTest[]> {
  const amount = amountOf(body.spendingLimit);
  const main = await targetOf(body.connectionId);
  const second = body.secondId ? await targetOf(body.secondId) : null;
  if (!main || (body.secondId && !second)) throw new ConnectionError('provider_not_allowed');
  const jobs = [...new Set(body.jobs)];
  // Said before anything is sent: a test stopped half way has spent money and shows nothing
  const atMost = ceilingFor(second ? [main, second] : [main], jobs);
  if (atMost > amount) throw new TestTooDear(atMost);
  return run(main, second, jobs, amount, actorId);
}

/** `termsSeen`: the date of the terms the sheet showed. Terms read again since are shown again before anything is added. */
export const ADD_BODY = CONNECTION_BODY.extend({ spendingLimit: z.string().max(30), termsSeen: z.string().max(20) });

export type Added = { added: false; test: KeyTest } | { added: true; connectionId: string; tests: SlotTest[] };

/** "Add and test": two made-up lines to see the key and model work, then the model is saved and tried on both jobs, all within one amount. */
export async function addAndTry(body: ConnectionBody, spendingLimit: string, actorId: string, request: typeof fetch = fetch): Promise<Added> {
  const amount = amountOf(spendingLimit);
  const jobs: JobId[] = ['community', 'voice'];
  const route = await routeFor(body, request);
  const lines = route.lines;
  const atMost = lines + ceilingFor([route], jobs);
  if (atMost > amount) throw new TestTooDear(atMost);
  const test = await testKey(body, actorId, request);
  if (test.costMicros > 0) {
    await recordMeterEvent({
      eventId: `decision-test:key:${actorId}:${Date.now()}`,
      kind: 'model_call', pool: 'chat', occurredAt: new Date(),
      personKey: 'unknown', personId: null, botId: null, brick: null,
      payerKind: 'universe', payerPersonId: null,
      route: 'decision-model-add', jobId: null,
      quantity: test.total, unit: 'call', costMicros: test.costMicros, basis: 'estimated',
      sourceRef: null,
      detail: { source: 'test' },
    }).catch(() => console.warn('[Decisions] test_not_booked'));
  }
  if (!test.works) return { added: false, test };
  const connectionId = await addConnection(body, test.proof!, actorId, request);
  const target = await targetOf(connectionId);
  if (!target) throw new ConnectionError('provider_not_allowed');
  return { added: true, connectionId, tests: await run(target, null, jobs, amount - test.costMicros, actorId) };
}

export const USE_BODY = z.object({
  revisions: z.array(z.object({ slot: z.enum(['discover-check', 'picture-check', 'voice-check']), revisionId: z.string().min(1).max(100) }).strict()).min(1).max(3),
}).strict();

/** "Use": the models just tried become the ones that decide. Each is the exact one the screen showed. */
export async function promoteTried(body: z.infer<typeof USE_BODY>, actorId: string): Promise<void> {
  for (const { slot, revisionId } of body.revisions) {
    // Pressed again after the second of two checks failed: the first is already in use, which is what was asked
    if ((await prismaDecisionStore.getSlot(slot)).liveRevisionId === revisionId) continue;
    await decisionConfig.promote(slot, '', actorId, revisionId);
  }
}
