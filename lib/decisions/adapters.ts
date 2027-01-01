import { z } from 'zod';
import { cleanTags } from '@/lib/discover-tags';
import type {
  Calibration,
  Coverage,
  DecisionAdapter,
  DecisionInput,
  FallbackConfig,
  Modality,
  NormalizedResult,
  PolicyAnswer,
  ProviderRef,
  Protocol,
  RawAnswer,
  Usage,
  ValidationReport,
} from '@/lib/decisions/types';

/**
 * The adapter side of Universe AI "Decisions". Four things are kept apart on purpose (contract 4c.2): the provider's
 * credentials (a Universe AI provider, read by an adapter, never here), the protocol adapter (this file's registry),
 * the route's capabilities (declared by the adapter, proven by validation) and the versioned policy (a field of the
 * setting). Swapping a route is then a change of settings, unless it needs a new protocol, authentication or modality.
 */

/** A route that failed to answer. The code is all that is kept: a provider's own message may echo what it was given. */
export class AdapterError extends Error {
  public readonly code: string;
  constructor(
    code: string,
    public readonly retryable: boolean,
    public readonly observed?: Pick<RawAnswer, 'provider' | 'model' | 'usage'>,
  ) {
    // A code is a short word (the log columns are 60 characters, and a provider's own message could echo what it was given): anything else is a plain adapter_error
    const safe = safeReason(code, 'adapter_error');
    super(safe);
    this.code = safe;
    this.name = 'AdapterError';
  }
}

export interface AdapterContext {
  provider: ProviderRef;
  model: string;
  protocol: Protocol;
  /** A live or watching job carries its saved validation. Only the validation service calls with undefined. */
  validation?: ValidationReport | null;
  fallback?: boolean;
  /** The live or watching setting's thresholds. Absent while a model is being tried: its raw answers set them. */
  calibration?: Calibration | null;
}

export type AdapterFactory = (context: AdapterContext) => DecisionAdapter;

/** Production registers its two factories at the server composition root. Tests can install fixtures instead. */
const registry = new Map<Protocol, AdapterFactory>();

export function registerAdapter(protocol: Protocol, factory: AdapterFactory): void {
  registry.set(protocol, factory);
}

export function unregisterAdapter(protocol: Protocol): void {
  registry.delete(protocol);
}

export function clearAdapters(): void {
  registry.clear();
}

export function hasAdapter(protocol: Protocol): boolean {
  return registry.has(protocol);
}

export function buildAdapter(context: AdapterContext): DecisionAdapter | null {
  const factory = registry.get(context.protocol);
  return factory ? factory(context) : null;
}

export function describeFallbackContext(fallback: FallbackConfig, provider: ProviderRef): AdapterContext {
  return { provider, model: fallback.model, protocol: fallback.protocol };
}

const REASON = /^[a-z0-9_.-]{1,60}$/;
/** The widths of the log columns for the route that answered. */
export const PROVIDER_MAX = 100;
export const MODEL_MAX = 200;
/** A reason from a route is kept only when it is a short code: a free-text reason could carry what the route read. */
export function safeReason(value: unknown, fallback = 'unspecified'): string {
  return typeof value === 'string' && REASON.test(value) ? value : fallback;
}

const unit = (value: unknown): number | null => (typeof value === 'number' && Number.isFinite(value) && value >= 0 && value <= 1 ? value : null);
const count = (value: unknown): number | null => (typeof value === 'number' && Number.isFinite(value) && value >= 0 ? Math.floor(value) : null);

export function normalizeUsage(usage: Partial<Usage> | undefined): Usage {
  return {
    inputTokens: count(usage?.inputTokens),
    outputTokens: count(usage?.outputTokens),
    images: count(usage?.images),
    costMicros: count(usage?.costMicros),
  };
}

const COVERAGE = z.enum(['full', 'partial', 'none']);
const coverageMap = z.object({ text: COVERAGE.optional(), image: COVERAGE.optional(), audio: COVERAGE.optional(), video: COVERAGE.optional() }).strict();

/** The shape structured chat must answer in. Anything else is a failed route, never a guess. */
export const STRUCTURED_ANSWER = z
  .object({
    policy: z.enum(['pass', 'flag', 'severe', 'unknown']),
    reason: z.string().max(80).optional(),
    uncertainty: z.number().min(0).max(1).optional(),
    shelf: z.object({ id: z.string().max(80), confidence: z.number().min(0).max(1) }).nullable().optional(),
    // Already held to their thresholds by the question that asked (lib/decisions/ask.ts)
    second: z.string().max(80).optional(),
    tags: z.array(z.string().max(40)).max(5).optional(),
    coverage: coverageMap.optional(),
  })
  .strict();

/** What a native decision endpoint answers (a choice, optionally how sure, optionally which shelf and what it read). */
export const NATIVE_ANSWER = z
  .object({
    decision: z.enum(['pass', 'flag', 'severe', 'unsure']),
    score: z.number().min(0).max(1).optional(),
    reason: z.string().max(80).optional(),
    shelf: z.string().max(80).nullable().optional(),
    shelfScore: z.number().min(0).max(1).optional(),
    second: z.string().max(80).optional(),
    tags: z.array(z.string().max(40)).max(5).optional(),
    covered: coverageMap.optional(),
  })
  .strict();

interface Parsed {
  policy: PolicyAnswer;
  reason: unknown;
  uncertainty: number | null;
  shelf: { id: string | null; confidence: number | null };
  second?: string;
  tags?: string[];
  stated: Partial<Record<Modality, Coverage>>;
}

function parseBody(protocol: Protocol, body: unknown): Parsed | null {
  if (protocol === 'decision') {
    const parsed = NATIVE_ANSWER.safeParse(body);
    if (!parsed.success) return null;
    const answer = parsed.data;
    return {
      policy: answer.decision === 'unsure' ? 'unknown' : answer.decision,
      reason: answer.reason,
      uncertainty: unit(answer.score),
      shelf: { id: answer.shelf ?? null, confidence: unit(answer.shelfScore) },
      second: answer.second,
      tags: answer.tags,
      stated: answer.covered ?? {},
    };
  }
  const parsed = STRUCTURED_ANSWER.safeParse(body);
  if (!parsed.success) return null;
  const answer = parsed.data;
  return {
    policy: answer.policy,
    reason: answer.reason,
    uncertainty: unit(answer.uncertainty),
    shelf: { id: answer.shelf?.id ?? null, confidence: unit(answer.shelf?.confidence) },
    second: answer.second,
    tags: answer.tags,
    stated: answer.coverage ?? {},
  };
}

/**
 * Below this a main category is not taken; a placeholder until a held-out test measures how the chosen route's numbers behave. With
 * twenty categories to choose from, a third of the model's certainty on one is already a clear lead.
 */
export const SHELF_MIN_CONFIDENCE = 0.35;

/**
 * What a route read, per modality: only what the route is proven to read (its capabilities), never more than it says it
 * read, and text cut short counts as partial. A route that says nothing about a modality it was never proven to read has
 * covered nothing of it.
 */
export function deriveCoverage(
  capabilities: DecisionAdapter['capabilities'],
  input: Pick<DecisionInput, 'required' | 'textTruncated' | 'media' | 'mediaTruncated'>,
  stated: Partial<Record<Modality, Coverage>>,
): Partial<Record<Modality, Coverage>> {
  const modalities = new Set<Modality>(['text', ...input.required, ...input.media.map((item) => item.kind)]);
  const given = new Set<Modality>(input.media.map((item) => item.kind));
  const rank: Record<Coverage, number> = { none: 0, partial: 1, full: 2 };
  const out: Partial<Record<Modality, Coverage>> = {};
  for (const modality of modalities) {
    let coverage: Coverage = capabilities[modality] ? 'full' : 'none';
    if (modality === 'text' && input.textTruncated && coverage === 'full') coverage = 'partial';
    // A picture, sound or video that was never handed over was not read, whatever the route can read
    if (modality !== 'text' && !given.has(modality)) coverage = 'none';
    else if (modality !== 'text' && input.mediaTruncated && coverage === 'full') coverage = 'partial';
    const said = stated[modality];
    if (said && rank[said] < rank[coverage]) coverage = said;
    out[modality] = coverage;
  }
  return out;
}

export function failureResult(error: unknown, route: { provider: string; model: string }, latencyMs: number): NormalizedResult {
  const known = error instanceof AdapterError ? error : null;
  const answer = known?.observed ?? route;
  const cut = { provider: answer.provider.slice(0, PROVIDER_MAX), model: answer.model.slice(0, MODEL_MAX) };
  const aborted = error instanceof Error && error.name === 'AbortError';
  const code = known ? known.code : aborted ? 'timeout' : 'adapter_error';
  const retryable = known ? known.retryable : true;
  return {
    status: 'failed',
    policy: 'unknown',
    shelf: { choice: null, confidence: null },
    coverage: {},
    uncertainty: null,
    reasonCode: code,
    provider: cut.provider,
    model: cut.model,
    usage: normalizeUsage(known?.observed?.usage),
    latencyMs,
    error: { code, retryable },
  };
}

/**
 * One answer into the common shape. A malformed answer is a failed route (bad_schema), not a guess. An answer that found
 * something is "rejected"; one that found nothing but could not read everything it had to, or did not know, is "unsure".
 * Only a clean pass over everything required is "answered".
 */
export function normalizeAnswer(adapter: DecisionAdapter, input: DecisionInput, raw: RawAnswer, latencyMs: number): NormalizedResult {
  const route = { provider: typeof raw.provider === 'string' ? raw.provider.slice(0, PROVIDER_MAX) : 'unknown', model: typeof raw.model === 'string' ? raw.model.slice(0, MODEL_MAX) : 'unknown' };
  const parsed = parseBody(adapter.protocol, raw.body);
  if (!parsed) return { ...failureResult(new AdapterError('bad_schema', false), route, latencyMs), usage: normalizeUsage(raw.usage) };
  const coverage = deriveCoverage(adapter.capabilities, input, parsed.stated);
  const covered = input.required.every((modality) => coverage[modality] === 'full');
  const shelfKnown = parsed.shelf.id !== null && input.shelves.includes(parsed.shelf.id);
  const shelfSure = shelfKnown && parsed.shelf.confidence !== null && parsed.shelf.confidence >= SHELF_MIN_CONFIDENCE;
  const second = shelfSure && parsed.second && parsed.second !== parsed.shelf.id && input.shelves.includes(parsed.second) ? parsed.second : null;
  const tags = cleanTags(parsed.tags ?? []);
  let status: NormalizedResult['status'];
  let reasonCode = safeReason(parsed.reason, parsed.policy === 'pass' ? 'clean' : 'unspecified');
  if (parsed.policy === 'flag' || parsed.policy === 'severe') {
    status = 'rejected';
  } else if (parsed.policy === 'unknown') {
    status = 'unsure';
    if (reasonCode === 'unspecified') reasonCode = 'route_unsure';
  } else if (!covered) {
    status = 'unsure';
    reasonCode = 'coverage_incomplete';
  } else {
    status = 'answered';
  }
  return {
    status,
    policy: parsed.policy,
    shelf: shelfSure ? { choice: parsed.shelf.id, confidence: parsed.shelf.confidence } : { choice: null, confidence: null },
    ...(second && { second }),
    ...(tags.length && { tags }),
    coverage,
    uncertainty: parsed.uncertainty,
    reasonCode,
    provider: route.provider,
    model: route.model,
    usage: normalizeUsage(raw.usage),
    latencyMs,
    error: null,
  };
}

export const CHECK_TIMEOUT_MS = 20_000;

/** Calls an adapter with a deadline. Every failure, a timeout included, comes back as a failed result with a code only. */
export async function runAdapter(adapter: DecisionAdapter, input: DecisionInput, route: { provider: string; model: string }, timeoutMs = CHECK_TIMEOUT_MS, maxCostMicros?: number): Promise<NormalizedResult> {
  const started = Date.now();
  const controller = new AbortController();
  let timer: ReturnType<typeof setTimeout> | undefined;
  const deadline = new Promise<never>((_, reject) => {
    timer = setTimeout(() => {
      controller.abort();
      reject(new AdapterError('timeout', true));
    }, timeoutMs);
  });
  try {
    const options = { signal: controller.signal, maxCostMicros };
    const raw = await Promise.race([adapter.decide(input, options), deadline]);
    return normalizeAnswer(adapter, input, raw, Date.now() - started);
  } catch (error) {
    return failureResult(error, route, Date.now() - started);
  } finally {
    if (timer) clearTimeout(timer);
  }
}
