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
  SpendRefusal,
  ValidationReport,
  Verdict,
} from '@/lib/decisions/types';

export interface NewRevision {
  slot: DecisionSlotId;
  providerId: string;
  protocol: RevisionRecord['protocol'];
  model: string;
  policyVersion: string;
  fallback: FallbackConfig | null;
  voiceCalibration?: RevisionRecord['voiceCalibration'];
  createdById: string | null;
}

export interface RevisionPatch {
  state?: RevisionState;
  capabilities?: Partial<Record<Modality, boolean>> | null;
  validation?: ValidationReport | null;
  validatedAt?: Date | null;
  validatingSince?: Date | null;
}

export interface SlotPatch {
  liveRevisionId?: string | null;
  candidateRevisionId?: string | null;
  previousLiveRevisionId?: string | null;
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
  listEvents(slot: DecisionSlotId, limit: number): Promise<Array<ChangeEvent & { id: string; createdAt: Date }>>;
  /** A server provider of Universe AI (no owner, enabled): null for anything else, a Brick's or a person's key included. */
  getUniverseAiProvider(providerId: string): Promise<ProviderRef | null>;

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

  /** The typed budget and retries of a slot, and what is committed so far. A slot nobody typed anything for reads as all unset. */
  getSpend(slot: DecisionSlotId): Promise<SpendRecord>;
  /**
   * Reserves `micros` against the slot's budget in one conditional update. Refused (never thrown) when there is no budget, or this would go
   * past it: nothing is reserved then. An error from the store is not caught here: the caller treats it as a refusal too.
   */
  reserveSpend(slot: DecisionSlotId, micros: number): Promise<SpendRefusal | null>;
  /** Replaces a reservation by the measured charge (`null`: unknown, so the reserved maximum stays counted). A charge above the reservation is counted in full. */
  settleSpend(slot: DecisionSlotId, reserved: number, actual: number | null): Promise<void>;
  /** A super admin's typed values. `undefined` leaves a value as it is; `null` clears it. */
  setSpend(slot: DecisionSlotId, patch: { limitMicros?: number | null; paidRejectRetries?: number | null }): Promise<void>;
  /** Answers of this slot for this thing (any version, any route) that were paid for and then rejected: a bad answer, a route that was not the one asked for, an HTTP error. */
  countPaidRejects(slot: DecisionSlotId, subjectRef: string): Promise<number>;
}

/** The error codes of an answer that the provider may have charged for and that gave no usable verdict. */
export const isPaidReject = (code: string | null | undefined): boolean => code === 'bad_schema' || code === 'route_mismatch' || (code?.startsWith('provider_http_') ?? false);
