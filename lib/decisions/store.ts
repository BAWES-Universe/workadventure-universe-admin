import type {
  DecisionLogEntry,
  DecisionSlotId,
  FallbackConfig,
  JobMode,
  JobRecord,
  JobStatus,
  Modality,
  ProviderRef,
  RevisionRecord,
  RevisionState,
  SlotRecord,
  SpendRecord,
  ValidationReport,
  Verdict, FirstAnswer } from '@/lib/decisions/types';

export interface NewRevision {
  slot: DecisionSlotId;
  providerId: string;
  protocol: RevisionRecord['protocol'];
  model: string;
  policyVersion: string;
  fallback: FallbackConfig | null;
  calibration?: RevisionRecord['calibration'];
  createdById: string | null;
}

export interface RevisionPatch {
  state?: RevisionState;
  capabilities?: Partial<Record<Modality, boolean>> | null;
  validation?: ValidationReport | null;
  validatedAt?: Date | null;
  validatingSince?: Date | null;
  calibration?: RevisionRecord['calibration'];
}

export interface SlotPatch {
  liveRevisionId?: string | null;
  candidateRevisionId?: string | null;
  previousLiveRevisionId?: string | null;
  watchRevisionId?: string | null;
}

export interface NewJob {
  slot: DecisionSlotId;
  mode: JobMode;
  subjectRef: string;
  fingerprint: string;
  dedupeKey: string;
  revisionId: string | null;
  status: JobStatus;
  runAfter: Date;
}

export interface JobPatch {
  status?: JobStatus;
  revisionId?: string | null;
  runAfter?: Date;
  resetAttempts?: boolean;
  /** Gives back the attempt that claiming took (a claimed job always has at least one). Not a reset: earlier attempts stay counted. */
  undoAttempt?: boolean;
  verdict?: Verdict | null;
  firstAnswer?: FirstAnswer | null;
}

export interface ChangeEvent {
  slot: DecisionSlotId;
  revisionId: string | null;
  action: string;
  actorId: string | null;
  evidence?: unknown;
}

/**
 * Everything the engine and the settings service read and write, so both are tested without a database and run on Prisma
 * (store-prisma.ts). Every method that changes a job or a slot is a single compare-and-set, so two workers or two super
 * admins at once can never both win.
 */
export interface DecisionStore {
  transaction<T>(work: (store: DecisionStore) => Promise<T>): Promise<T>;
  getSlot(slot: DecisionSlotId): Promise<SlotRecord>;
  /** Moves the slot's pointers only if `expected` still holds (each named pointer equals what the caller saw); false when someone else changed it. */
  setSlot(slot: DecisionSlotId, patch: SlotPatch, expected?: SlotPatch): Promise<boolean>;
  getRevision(id: string): Promise<RevisionRecord | null>;
  listRevisions(slot: DecisionSlotId): Promise<RevisionRecord[]>;
  createRevision(revision: NewRevision): Promise<RevisionRecord>;
  /**
   * Only when the revision is still in `from` (when given): the one that validates cannot be validated twice. `validatingSince` (when given)
   * must also still be what the caller saw, so two admins taking over the same stuck setting cannot both win.
   */
  updateRevision(id: string, patch: RevisionPatch, from?: RevisionState, validatingSince?: Date | null): Promise<boolean>;
  addEvent(event: ChangeEvent): Promise<void>;
  /** A connected model that once charged more than its price allows. It is the model and its price, so it covers every setting that uses them. */
  isOvercharged(connectionId: string): Promise<boolean>;
  markOvercharged(connectionId: string): Promise<void>;
  listEvents(slot: DecisionSlotId, limit: number): Promise<Array<ChangeEvent & { id: string; createdAt: Date }>>;
  /** A connected decision model (its id and company), or null. Nothing else can be a route: never a Brick's or a person's key. */
  getConnection(connectionId: string): Promise<ProviderRef | null>;

  findJobByKey(dedupeKey: string): Promise<JobRecord | null>;
  createJob(job: NewJob): Promise<JobRecord>;
  getJob(id: string): Promise<JobRecord | null>;
  /**
   * Changes a job only while it is in `from`, and, when `claim` is given, only while it is still the claim that worker took (the job's claim
   * counter, which only goes up): a worker whose job was put back in line and taken by another can no longer change it. False otherwise.
   * A change made WITHOUT a claim (a repin, a requeue, a revival: anyone but the worker holding the job) counts the claim up too, so the
   * worker that was running the job is fenced out the moment its job is moved, not only when another worker takes it.
   * `expectedRevisionId` (when given, null included) must also still be the route the job is pinned to: a repin that listed the job under one
   * route cannot overwrite it after a worker has pinned it to another and settled a verdict there.
   */
  updateJob(id: string, patch: JobPatch, from: JobStatus[], claim?: number, expectedRevisionId?: string | null): Promise<boolean>;
  /** Holds the slot's job list for the rest of the transaction, so counting the open jobs and adding one cannot race. */
  lockSlotJobs(slot: DecisionSlotId): Promise<void>;
  /**
   * True when the job is still running under this claim, pinned to this route, and that route is still the slot's live one (a Candidate's, for a
   * watching job). In a transaction (the Prisma store) it also takes a share lock on the job row and the slot row, so a repin, a re-claim, a
   * promote or a roll back cannot commit until that transaction ends: a listing side that calls this inside the transaction that writes the
   * verdict cannot take in a verdict from a worker that lost the job or from a route that was replaced.
   */
  confirmOwner(jobId: string, claim: number, revisionId: string): Promise<boolean>;
  /** Jobs that hold room in the queue: queued, running or waiting. */
  countOpenJobs(slot: DecisionSlotId): Promise<number>;
  /** Takes the oldest due queued job (or a running one whose worker went away) and marks it running, counting the attempt. */
  claimNext(slot: DecisionSlotId, mode: JobMode | null, now: Date, leaseMs: number): Promise<JobRecord | null>;
  /** Waiting jobs of a slot, for putting back in line when a route goes live. */
  listWaiting(slot: DecisionSlotId, mode: JobMode): Promise<JobRecord[]>;
  /** Jobs of a slot still pinned to a revision that just stopped being the one they should run on. */
  listPinned(slot: DecisionSlotId, revisionId: string, statuses: JobStatus[]): Promise<JobRecord[]>;
  addLog(entry: DecisionLogEntry): Promise<void>;
  /**
   * The daily test of a setting on the made-up set (null: never run). `passed` is what the last finished run said (null: none finished),
   * `finished` is whether the latest one did, `at` is when the latest one was tried, and `doubt` is true when a run since the last finished
   * one found a problem that a second run has not confirmed yet.
   */
  lastSelfTest(slot: DecisionSlotId, revisionId: string): Promise<{ passed: boolean | null; finished: boolean; doubt: boolean; at: Date } | null>;

  /** What a slot has spent, and how often a rejected paid answer is asked for again (null: nothing typed, the standard number). */
  getSpend(slot: DecisionSlotId): Promise<SpendRecord>;
  /** Counts `micros` for this month and for the slot BEFORE a paid call is sent. It is a count, never a stop. The answer names its month, for settling. */
  reserveSpend(slot: DecisionSlotId, micros: number): Promise<{ period: string }>;
  /** Corrects a count to what the call cost (null: not known, so the maximum stays). */
  settleSpend(slot: DecisionSlotId, period: string, reserved: number, actual: number | null): Promise<void>;
  setSpend(slot: DecisionSlotId, patch: { paidRejectRetries: number | null }): Promise<void>;
  /** What this month's checks have cost. */
  getMonth(): Promise<{ spentMicros: number }>;
  /** Answers of this slot for this thing (any version, any route) that were paid for and then rejected: a bad answer, a route that was not the one asked for, an HTTP error. */
  countPaidRejects(slot: DecisionSlotId, subjectRef: string): Promise<number>;
  /** How many answers about this subject could not be read in the last 30 days, on this slot, under this setting of the model. */
  countBadAnswers(slot: DecisionSlotId, subjectRef: string, revisionId: string): Promise<number>;
}

/** Turned down with nothing to pay for: the key, the balance or a busy service. It passes, so it never counts against a subject. */
export const UNCHARGED_REFUSALS = ['provider_http_401', 'provider_http_402', 'provider_http_403', 'provider_http_429'];
/** Only the last day counts against a subject: a page is never left unchecked for good over what went wrong before that. */
export const PAID_WINDOW_MS = 24 * 60 * 60_000;

/** An answer came and could not be used. */
export const BAD_ANSWERS = ['bad_schema', 'route_mismatch'];
/**
 * A subject that gets these again and again is not asked about by itself past this many in 30 days (a choice, not from a source), so
 * that it does not cost a few calls every day with no end. A new version still gets its first try, and a changed model starts the count
 * again, so a broken one does not leave good pages waiting after it is replaced.
 */
export const BAD_ANSWER_LIMIT = 10;
export const BAD_ANSWER_WINDOW_MS = 30 * PAID_WINDOW_MS;

/** The error codes of an answer that the provider may have charged for and that gave no usable verdict. */
export const isPaidReject = (code: string | null | undefined): boolean => code === 'bad_schema' || code === 'route_mismatch'
  || (!!code?.startsWith('provider_http_') && !UNCHARGED_REFUSALS.includes(code));
