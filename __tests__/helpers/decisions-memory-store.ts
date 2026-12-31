import { AsyncLocalStorage } from 'node:async_hooks';
import type { ChangeEvent, DecisionStore, JobPatch, NewJob, NewRevision, RevisionPatch, SlotPatch } from '@/lib/decisions/store';
import { BAD_ANSWERS, BAD_ANSWER_WINDOW_MS, PAID_WINDOW_MS, isPaidReject } from '@/lib/decisions/store';
import type { DecisionLogEntry, DecisionSlotId, JobMode, JobRecord, JobStatus, ProviderRef, RevisionRecord, RevisionState, SlotRecord, SpendRecord } from '@/lib/decisions/types';

/** The same contract as the Prisma store, in memory, for the engine and settings tests (no database needed). */
export class MemoryDecisionStore implements DecisionStore {
  slots = new Map<DecisionSlotId, SlotRecord>();
  revisions: RevisionRecord[] = [];
  events: Array<ChangeEvent & { id: string; createdAt: Date }> = [];
  jobs: JobRecord[] = [];
  logs: DecisionLogEntry[] = [];
  providers = new Map<string, ProviderRef>();
  private tick = 0;
  now = () => new Date(1_800_000_000_000 + this.tick++);

  addProvider(id: string, name: string): void {
    this.providers.set(id, { id, name });
  }

  private insideTransaction = new AsyncLocalStorage<boolean>();
  private queue: Promise<unknown> = Promise.resolve();

  /**
   * As a SQL transaction does: when the work throws, everything it changed is put back, and two transactions never overlap (a rollback of one
   * can then never undo what another committed). A transaction asked for inside a transaction is part of it, as in the Prisma store.
   */
  async transaction<T>(work: (store: DecisionStore) => Promise<T>): Promise<T> {
    if (this.insideTransaction.getStore()) return this.runTransaction(work);
    const turn = this.queue.then(() => this.insideTransaction.run(true, () => this.runTransaction(work)));
    this.queue = turn.catch(() => undefined);
    return turn;
  }
  private async runTransaction<T>(work: (store: DecisionStore) => Promise<T>): Promise<T> {
    const snapshot = structuredClone({ slots: this.slots, revisions: this.revisions, events: this.events, jobs: this.jobs, logs: this.logs, month: this.month, spend: this.spend });
    try {
      return await work(this);
    } catch (error) {
      this.slots = snapshot.slots;
      this.revisions = snapshot.revisions;
      this.events = snapshot.events;
      this.jobs = snapshot.jobs;
      this.logs = snapshot.logs;
      this.month = snapshot.month;
      this.spend = snapshot.spend;
      throw error;
    }
  }
  async lockSlotJobs(): Promise<void> {
    // Nothing runs between an await and the next in these tests unless a test makes it
  }
  async getSlot(slot: DecisionSlotId): Promise<SlotRecord> {
    if (!this.slots.has(slot)) this.slots.set(slot, { slot, liveRevisionId: null, candidateRevisionId: null, previousLiveRevisionId: null, watchRevisionId: null, generation: 0 });
    return { ...(this.slots.get(slot) as SlotRecord) };
  }
  async setSlot(slot: DecisionSlotId, patch: SlotPatch, expected?: SlotPatch): Promise<boolean> {
    // Compare and write with no await in between, as one SQL update would
    if (!this.slots.has(slot)) this.slots.set(slot, { slot, liveRevisionId: null, candidateRevisionId: null, previousLiveRevisionId: null, watchRevisionId: null, generation: 0 });
    const current = this.slots.get(slot) as SlotRecord;
    if (expected) {
      for (const key of Object.keys(expected) as Array<keyof SlotPatch>) if ((expected[key] ?? null) !== current[key]) return false;
    }
    this.slots.set(slot, { ...current, ...patch, generation: current.generation + 1 });
    return true;
  }
  async getRevision(id: string) {
    const found = this.revisions.find((revision) => revision.id === id);
    return found ? { ...found } : null;
  }
  async listRevisions(slot: DecisionSlotId) {
    return this.revisions.filter((revision) => revision.slot === slot).sort((a, b) => b.number - a.number).map((revision) => ({ ...revision }));
  }
  async createRevision(revision: NewRevision) {
    const number = this.revisions.filter((existing) => existing.slot === revision.slot).length + 1;
    const created: RevisionRecord = { ...revision, id: `rev-${this.revisions.length + 1}`, number, state: 'saved', capabilities: null, validation: null, createdAt: this.now(), validatedAt: null, validatingSince: null };
    this.revisions.push(created);
    return { ...created };
  }
  async updateRevision(id: string, patch: RevisionPatch, from?: RevisionState, validatingSince?: Date | null) {
    const found = this.revisions.find((revision) => revision.id === id);
    if (!found || (from && found.state !== from)) return false;
    if (validatingSince !== undefined && (found.validatingSince?.getTime() ?? null) !== (validatingSince?.getTime() ?? null)) return false;
    Object.assign(found, patch);
    return true;
  }
  async addEvent(event: ChangeEvent) {
    this.events.push({ ...event, id: `ev-${this.events.length + 1}`, createdAt: this.now() });
  }
  overcharged = new Set<string>();
  async isOvercharged(connectionId: string) {
    return this.overcharged.has(connectionId);
  }
  async markOvercharged(connectionId: string) {
    this.overcharged.add(connectionId);
  }

  async listEvents(slot: DecisionSlotId, limit: number) {
    return this.events.filter((event) => event.slot === slot && event.action !== 'selftest').slice(-limit).reverse();
  }
  async getConnection(providerId: string) {
    return this.providers.get(providerId) ?? null;
  }
  async findJobByKey(dedupeKey: string) {
    const found = this.jobs.find((job) => job.dedupeKey === dedupeKey);
    return found ? { ...found } : null;
  }
  async createJob(job: NewJob) {
    if (this.jobs.some((existing) => existing.dedupeKey === job.dedupeKey)) throw new Error('unique');
    const created: JobRecord = { ...job, id: `job-${this.jobs.length + 1}`, attempts: 0, claim: 0, verdict: null, createdAt: this.now(), updatedAt: this.now() };
    this.jobs.push(created);
    return { ...created };
  }
  async getJob(id: string) {
    const found = this.jobs.find((job) => job.id === id);
    return found ? { ...found } : null;
  }
  async updateJob(id: string, patch: JobPatch, from: JobStatus[], claim?: number, expectedRevisionId?: string | null) {
    const found = this.jobs.find((job) => job.id === id);
    if (!found || !from.includes(found.status) || (claim !== undefined && found.claim !== claim) || (expectedRevisionId !== undefined && found.revisionId !== expectedRevisionId)) return false;
    if (patch.verdict !== undefined) found.verdict = patch.verdict;
    if (patch.firstAnswer !== undefined) found.firstAnswer = patch.firstAnswer;
    if (patch.status) found.status = patch.status;
    if (patch.revisionId !== undefined) found.revisionId = patch.revisionId;
    if (patch.runAfter) found.runAfter = patch.runAfter;
    if (patch.resetAttempts) found.attempts = 0;
    else if (patch.undoAttempt) found.attempts = Math.max(0, found.attempts - 1);
    if (claim === undefined) found.claim += 1;
    found.updatedAt = this.now();
    return true;
  }
  async confirmOwner(jobId: string, claim: number, revisionId: string) {
    const found = this.jobs.find((job) => job.id === jobId);
    if (!found || found.status !== 'running' || found.claim !== claim || found.revisionId !== revisionId) return false;
    const slot = await this.getSlot(found.slot);
    return (found.mode === 'live' ? slot.liveRevisionId : slot.candidateRevisionId) === revisionId;
  }
  async countOpenJobs(slot: DecisionSlotId) {
    return this.jobs.filter((job) => job.slot === slot && ['queued', 'running', 'waiting'].includes(job.status)).length;
  }
  async claimNext(slot: DecisionSlotId, mode: JobMode | null, now: Date, leaseMs: number) {
    const due = this.jobs
      .filter((job) => job.slot === slot && (!mode || job.mode === mode) && ((job.status === 'queued' && job.runAfter <= now) || (job.status === 'running' && job.updatedAt.getTime() < now.getTime() - leaseMs)))
      .sort((a, b) => a.createdAt.getTime() - b.createdAt.getTime())[0];
    if (!due) return null;
    due.status = 'running';
    due.attempts += 1;
    due.claim += 1;
    due.updatedAt = this.now();
    return { ...due };
  }
  async listWaiting(slot: DecisionSlotId, mode: JobMode) {
    return this.jobs.filter((job) => job.slot === slot && job.mode === mode && job.status === 'waiting').map((job) => ({ ...job }));
  }
  async listPinned(slot: DecisionSlotId, revisionId: string, statuses: JobStatus[]) {
    return this.jobs.filter((job) => job.slot === slot && job.revisionId === revisionId && statuses.includes(job.status)).map((job) => ({ ...job }));
  }
  async addLog(entry: DecisionLogEntry) {
    this.logs.push(entry);
    this.logTimes.set(entry, this.now());
  }
  private logTimes = new WeakMap<DecisionLogEntry, Date>();
  spend = new Map<DecisionSlotId, SpendRecord>();
  /** Test seam: make the budget unreadable. */
  spendBroken = false;
  async lastSelfTest(slot: DecisionSlotId, revisionId: string) {
    const rows = this.events.filter((event) => event.slot === slot && event.revisionId === revisionId && event.action === 'selftest').reverse();
    if (!rows.length) return null;
    const evidence = rows.map((row) => row.evidence as { passed?: unknown; doubt?: boolean; again?: boolean } | null);
    const verdict = evidence.findIndex((found) => typeof found?.passed === 'boolean');
    const doubt = evidence.findIndex((found) => found?.doubt === true);
    return { passed: verdict < 0 ? null : (evidence[verdict]?.passed as boolean), finished: typeof evidence[0]?.passed === 'boolean' && !evidence[0]?.again, doubt: doubt >= 0 && (verdict < 0 || doubt < verdict), at: rows[0].createdAt };
  }
  async getSpend(slot: DecisionSlotId): Promise<SpendRecord> {
    if (this.spendBroken) throw new Error('ledger down');
    return { ...(this.spend.get(slot) ?? { committedMicros: 0, paidRejectRetries: null }) };
  }
  month = { spentMicros: 0 };
  async getMonth() {
    if (this.spendBroken) throw new Error('ledger down');
    return { ...this.month };
  }
  async reserveSpend(slot: DecisionSlotId, micros: number): Promise<{ period: string }> {
    const row = await this.getSpend(slot);
    this.month.spentMicros += micros;
    this.spend.set(slot, { ...row, committedMicros: row.committedMicros + micros });
    return { period: '2026-12' };
  }
  async settleSpend(slot: DecisionSlotId, _period: string, reserved: number, actual: number | null) {
    if (actual === null) return;
    const row = await this.getSpend(slot);
    this.month.spentMicros = Math.max(0, this.month.spentMicros - reserved + actual);
    this.spend.set(slot, { ...row, committedMicros: Math.max(0, row.committedMicros - reserved + actual) });
  }
  async setSpend(slot: DecisionSlotId, patch: { paidRejectRetries: number | null }) {
    const row = await this.getSpend(slot);
    this.spend.set(slot, { ...row, paidRejectRetries: patch.paidRejectRetries });
  }
  async countBadAnswers(slot: DecisionSlotId, subjectRef: string, revisionId: string) {
    const since = this.now().getTime() - BAD_ANSWER_WINDOW_MS;
    return this.logs.filter((log) => log.slot === slot && log.subjectRef === subjectRef && log.revisionId === revisionId && BAD_ANSWERS.includes(log.errorCode ?? '') && (this.logTimes.get(log)?.getTime() ?? Infinity) >= since).length;
  }
  async countPaidRejects(slot: DecisionSlotId, subjectRef: string) {
    const since = this.now().getTime() - PAID_WINDOW_MS;
    // A row a test put straight into the list has no time of its own: it is new
    return this.logs.filter((log) => log.slot === slot && log.subjectRef === subjectRef && isPaidReject(log.errorCode) && (this.logTimes.get(log)?.getTime() ?? Infinity) >= since).length;
  }
}
