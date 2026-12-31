import type { Unread } from '@/lib/discover-reasons';

/**
 * Universe AI "Decisions": the shared route lifecycle. Voice has its own synchronous shape in voice.ts.
 * The asynchronous jobs are for the Discover and Picture checks
 * (agreed contract: discover-review-agreed-v2-1.md section 4). Nothing in this folder holds a person's content past one
 * check: the decision log keeps what was decided and by which route, never what was read.
 */

export const DECISION_SLOTS = ['discover-check', 'picture-check', 'voice-check'] as const;
export type DecisionSlotId = (typeof DECISION_SLOTS)[number];
/** The slots that check published work in the background. Voice is answered while the speaker waits and never queues a job. */
export const JOB_SLOTS = ['discover-check', 'picture-check'] as const satisfies readonly DecisionSlotId[];
export const isDecisionSlot = (value: unknown): value is DecisionSlotId => typeof value === 'string' && (DECISION_SLOTS as readonly string[]).includes(value);

/** The two wire shapes a route can speak: a native decision endpoint, or chat that must answer in a schema we validate. */
export const PROTOCOLS = ['decision', 'structured-chat'] as const;
export type Protocol = (typeof PROTOCOLS)[number];
export const isProtocol = (value: unknown): value is Protocol => typeof value === 'string' && (PROTOCOLS as readonly string[]).includes(value);

export type Modality = 'text' | 'image' | 'audio' | 'video';
export type Coverage = 'full' | 'partial' | 'none';

/** What a super admin sees on a slot: Saved, Validating, Candidate (watching only) or Live. Retired is a replaced Live one, kept for the log. */
export type RevisionState = 'saved' | 'validating' | 'candidate' | 'live' | 'retired';

/** What the policy says about a version: nothing found, a general flag, a serious finding, or no answer. */
export type PolicyAnswer = 'pass' | 'flag' | 'severe' | 'unknown';

/**
 * What one check of one version is given. It can only be made by a SubjectGate (subject-gate.ts) from an item that is On
 * Discover: the scope is a literal, so a team Library copy or a private item has no way to be typed into the engine.
 */
export interface DecisionInput {
  scope: 'on-discover';
  slot: DecisionSlotId;
  subjectRef: string;
  fingerprint: string;
  /** Bounded text of the version (title, description, readable text). The engine cuts it to MAX_TEXT_CHARS. */
  text: string;
  textTruncated: boolean;
  /** Media the route is asked to read, by reference; never bytes in a log. */
  media: Array<{ kind: Exclude<Modality, 'text'>; ref: string }>;
  /** Some of the version's media was left out (more than the engine reads at once): what was not read is not covered. */
  mediaTruncated: boolean;
  /** What must be covered before an automatic pass counts. Text is always in it for the Discover check. */
  required: Modality[];
  policyVersion: string;
  /** The shelves a choice may name, by their stable ids. */
  shelves: string[];
  shelfNames?: Array<{ id: string; slug?: string; labelEn: string; labelAr: string }>;
}

/** What a gate hands the engine for one version: the content, and everything the verdict rules need to know about it. */
export interface DecisionSubject {
  scope: 'on-discover';
  subjectRef: string;
  fingerprint: string;
  text: string;
  textTruncated: boolean;
  media: DecisionInput['media'];
  /** Why part of the version was not read, told to its maker when no verdict is reached. Never sent to a model. */
  unread?: Unread;
  /** The page was too big to open, so it was never searched for a password or a key. */
  unscanned?: boolean;
  /** What the version contains, so a format with images, audio or video is never approved on text alone. */
  contains: Modality[];
  shelves: string[];
  shelfNames?: Array<{ id: string; slug?: string; labelEn: string; labelAr: string }>;
  /** The version is under a hold: no model answer can ever clear it. */
  held: boolean;
}

export interface Usage {
  inputTokens: number | null;
  outputTokens: number | null;
  images: number | null;
  /** In micro-dollars as the route billed it; null when the route does not say (then it is unknown, never zero). */
  costMicros: number | null;
}

/** Failure, unsure and rejected are three different states; a model that answered cleanly is "answered". */
export type ResultStatus = 'answered' | 'unsure' | 'rejected' | 'failed';

export interface NormalizedResult {
  status: ResultStatus;
  policy: PolicyAnswer;
  /** The shelf the route chose, only when it is a known shelf and it said how sure it was; otherwise null (unknown). */
  shelf: { choice: string | null; confidence: number | null };
  /** A second category and the tags, when the check saw some. Absent means none. */
  second?: string;
  tags?: string[];
  coverage: Partial<Record<Modality, Coverage>>;
  /** 0 (sure) to 1 (unsure) as the route reported it; null = unknown. A self-reported number, never a calibrated probability. */
  uncertainty: number | null;
  reasonCode: string;
  /** What actually answered, which may differ from what was asked for. */
  provider: string;
  model: string;
  usage: Usage;
  latencyMs: number;
  error: { code: string; retryable: boolean } | null;
}

/** What an adapter hands back before normalizing: the provider's own answer, plus who really answered and what it cost. */
export interface RawAnswer {
  body: unknown;
  provider: string;
  model: string;
  usage?: Partial<Usage>;
}

export interface DecisionAdapter {
  protocol: Protocol;
  /** What this route was built to read, per modality. Proven by validation, never assumed. */
  capabilities: Partial<Record<Modality, boolean>>;
  decide(input: DecisionInput, options: { signal: AbortSignal; maxCostMicros?: number }): Promise<RawAnswer>;
}

/** A Universe AI provider (a server provider with no owner), without its key. Keys are read by an adapter, never by the engine. */
export interface ProviderRef {
  id: string;
  name: string;
}

export interface FallbackConfig {
  providerId: string;
  protocol: Protocol;
  model: string;
}

export interface RevisionRecord {
  id: string;
  slot: DecisionSlotId;
  number: number;
  state: RevisionState;
  providerId: string;
  protocol: Protocol;
  model: string;
  policyVersion: string;
  fallback: FallbackConfig | null;
  /** How sure an answer must be, from the test the setting passed (or as a super admin typed it). */
  calibration?: Calibration | null;
  capabilities: Partial<Record<Modality, boolean>> | null;
  validation: ValidationReport | null;
  createdById: string | null;
  createdAt: Date;
  validatedAt: Date | null;
  validatingSince: Date | null;
}

export type Calibration = import('./voice').VoiceCalibration | CheckCalibration;
/** Discover and picture: a page is listed only when the model is at least this sure nothing is wrong. */
export interface CheckCalibration {
  reportId: string;
  passAt: number;
  /** The same for the second model, from its own answers on the test. */
  secondPassAt?: number;
}

/** How a model did on the made-up test set it was tried on. */
export interface TestScore {
  right: number;
  total: number;
  /** The middle wait for one answer. */
  medianMs: number;
  /** What the test itself cost. */
  costMicros: number;
}

export interface ValidationReport {
  score?: TestScore;
  /** The second model's own score on the same items. */
  secondScore?: TestScore;
  measuredUsage?: Usage;
  passed: boolean;
  at: string;
  /** One line per test: name, ok, a short code. No content. */
  tests: Array<{ name: string; ok: boolean; code: string }>;
  /** The bar this test found the model needs. A later "How sure it must be" leaves it as it was (health.ts). */
  tested?: { passAt?: number; sendAt?: number };
}

export interface SlotRecord {
  slot: DecisionSlotId;
  liveRevisionId: string | null;
  candidateRevisionId: string | null;
  previousLiveRevisionId: string | null;
  /** Discover and picture: the Candidate a super admin said may also see real items. Null or another id: it only saw made-up ones. */
  watchRevisionId: string | null;
  /** Counts up on every change of the pointers, so a read that saw the same pointers before and after (a change and its undoing in between) can still tell. */
  generation: number;
}

/**
 * What one slot's live and watching checks have spent, and how many times a paid answer that was rejected is asked for again. What may be
 * spent is one monthly amount for all slots (month-spend.ts).
 */
export interface SpendRecord {
  /** Every reserved maximum, corrected to the measured charge once a call settles. A call that never settled stays at its maximum. */
  committedMicros: number;
  /** Null: nothing typed, so PAID_RETRIES. */
  paidRejectRetries: number | null;
}

/** The standard number of times a rejected paid answer is asked for again: the default of OpenAI's client libraries (`max_retries` 2). */
export const PAID_RETRIES = 2;

/** Why a paid call was refused before it was made. The job waits; it is never a pass. */
export type SpendRefusal = 'unknown_ceiling' | 'spending_unavailable' | 'overcharged';

export type JobMode = 'live' | 'shadow';
export type JobStatus = 'queued' | 'running' | 'waiting' | 'done' | 'stale' | 'failed';

export interface FirstAnswer {
  revisionId: string;
  result: NormalizedResult;
}

export interface JobRecord {
  id: string;
  slot: DecisionSlotId;
  mode: JobMode;
  subjectRef: string;
  fingerprint: string;
  dedupeKey: string;
  revisionId: string | null;
  status: JobStatus;
  attempts: number;
  /** The claim a worker holds: up by one on every claim, never reset. A worker's changes to its job name it. */
  claim: number;
  /** The settled verdict, kept when only the hand-over is left to retry. */
  verdict: Verdict | null;
  /** The first model's unsure answer while a second one is still to be asked. Codes only, never content. */
  firstAnswer?: FirstAnswer | null;
  runAfter: Date;
  createdAt: Date;
  updatedAt: Date;
}

export type VerdictKind = 'eligible' | 'wait' | 'not_listed' | 'stale';

export interface Verdict {
  kind: VerdictKind;
  reasonCode: string;
  /** Rejected on a finding: how serious. Only the restricted route (a later piece) acts on severe. */
  severity: 'flag' | 'severe' | null;
  /** The shelf to suggest, only for an eligible verdict. */
  shelf: string | null;
  second?: string;
  tags?: string[];
  /** The route should be tried again later (a failure, never an unsure or a rejection). */
  retry: boolean;
}

export interface DecisionLogEntry {
  jobId: string;
  slot: DecisionSlotId;
  revisionId: string | null;
  mode: JobMode;
  subjectRef: string;
  verdict: VerdictKind;
  reasonCode: string;
  provider: string | null;
  model: string | null;
  usage: Usage | null;
  latencyMs: number | null;
  errorCode: string | null;
  usedFallback: boolean;
}

/**
 * The Candidate that may see real, published items beside the live route. Being a Candidate is not enough: a model being tried
 * has only seen made-up ones until a super admin says so for this very Candidate. Voice never watches live words.
 */
export const watchedRevisionId = (slot: SlotRecord): string | null =>
  slot.slot !== 'voice-check' && slot.candidateRevisionId && slot.watchRevisionId === slot.candidateRevisionId ? slot.candidateRevisionId : null;
