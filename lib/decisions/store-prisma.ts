import { Prisma } from '@prisma/client';
import { prisma } from '@/lib/db';
import { STAND_IN_PROVIDER, isDecisionSlot, isProtocol } from '@/lib/decisions/types';
import type { DecisionSlotId, FallbackConfig, JobRecord, JobStatus, RevisionRecord, RevisionState, SlotRecord, ValidationReport, Verdict, FirstAnswer } from '@/lib/decisions/types';
import type { ChangeEvent, DecisionStore } from '@/lib/decisions/store';
import { isCompanyId } from './companies';
import { countMonth, readMonth, settleMonth } from './month-spend';
import { companyLabel } from './wire';

type Db = Prisma.TransactionClient | typeof prisma;

const toRevision = (row: { id: string; slot: string; number: number; state: string; providerId: string; protocol: string; model: string; policyVersion: string; fallback: Prisma.JsonValue; calibration: Prisma.JsonValue; capabilities: Prisma.JsonValue; validation: Prisma.JsonValue; createdById: string | null; createdAt: Date; validatedAt: Date | null; validatingSince: Date | null }): RevisionRecord => {
  const fallback = row.fallback as FallbackConfig | null;
  return {
    id: row.id,
    slot: row.slot as DecisionSlotId,
    number: row.number,
    state: row.state as RevisionState,
    providerId: row.providerId,
    protocol: isProtocol(row.protocol) ? row.protocol : 'decision',
    model: row.model,
    policyVersion: row.policyVersion,
    fallback: fallback && typeof fallback === 'object' ? fallback : null,
    calibration: row.calibration as RevisionRecord['calibration'],
    capabilities: (row.capabilities as RevisionRecord['capabilities']) ?? null,
    validation: (row.validation as ValidationReport | null) ?? null,
    createdById: row.createdById,
    createdAt: row.createdAt,
    validatedAt: row.validatedAt,
    validatingSince: row.validatingSince,
  };
};

const toJob = (row: { id: string; slot: string; mode: string; subjectRef: string; fingerprint: string; dedupeKey: string; revisionId: string | null; status: string; attempts: number; claim: number; verdict: Prisma.JsonValue; firstAnswer?: Prisma.JsonValue; runAfter: Date; createdAt: Date; updatedAt: Date }): JobRecord => ({
  id: row.id,
  slot: row.slot as DecisionSlotId,
  mode: row.mode === 'shadow' ? 'shadow' : 'live',
  subjectRef: row.subjectRef,
  fingerprint: row.fingerprint,
  dedupeKey: row.dedupeKey,
  revisionId: row.revisionId,
  status: row.status as JobStatus,
  attempts: row.attempts,
  claim: row.claim,
  verdict: row.verdict && typeof row.verdict === 'object' ? (row.verdict as unknown as Verdict) : null,
  firstAnswer: row.firstAnswer && typeof row.firstAnswer === 'object' ? (row.firstAnswer as unknown as FirstAnswer) : null,
  runAfter: row.runAfter,
  createdAt: row.createdAt,
  updatedAt: row.updatedAt,
});

const json = (value: unknown): Prisma.InputJsonValue | typeof Prisma.JsonNull => (value === null || value === undefined ? Prisma.JsonNull : (value as Prisma.InputJsonValue));

function build(db: Db): DecisionStore {
  const store: DecisionStore = {
    async transaction(work) {
      if (db !== prisma) return work(store);
      return prisma.$transaction(async (tx) => work(build(tx)));
    },
    async getSlot(slot) {
      // The row is made on first read with ON CONFLICT DO NOTHING: two first reads at once must not fail either of them
      let row = await db.decisionSlot.findUnique({ where: { slot } });
      if (!row) {
        await db.decisionSlot.createMany({ data: [{ slot }], skipDuplicates: true });
        row = await db.decisionSlot.findUniqueOrThrow({ where: { slot } });
      }
      return { slot, liveRevisionId: row.liveRevisionId, candidateRevisionId: row.candidateRevisionId, previousLiveRevisionId: row.previousLiveRevisionId, watchRevisionId: row.watchRevisionId, generation: row.generation } satisfies SlotRecord;
    },
    async setSlot(slot, patch, expected) {
      await db.decisionSlot.createMany({ data: [{ slot }], skipDuplicates: true });
      const where: Prisma.DecisionSlotWhereInput = { slot };
      if (expected) {
        if ('liveRevisionId' in expected) where.liveRevisionId = expected.liveRevisionId ?? null;
        if ('candidateRevisionId' in expected) where.candidateRevisionId = expected.candidateRevisionId ?? null;
        if ('previousLiveRevisionId' in expected) where.previousLiveRevisionId = expected.previousLiveRevisionId ?? null;
        if ('watchRevisionId' in expected) where.watchRevisionId = expected.watchRevisionId ?? null;
      }
      const result = await db.decisionSlot.updateMany({ where, data: { ...patch, generation: { increment: 1 } } });
      return result.count === 1;
    },
    async getRevision(id) {
      const row = await db.decisionRevision.findUnique({ where: { id } });
      return row && isDecisionSlot(row.slot) ? toRevision(row) : null;
    },
    async listRevisions(slot) {
      const rows = await db.decisionRevision.findMany({ where: { slot }, orderBy: { number: 'desc' } });
      return rows.map(toRevision);
    },
    async createRevision(revision) {
      // The number is one more than the highest; the unique (slot, number) refuses two at once, and the caller can retry
      const last = await db.decisionRevision.findFirst({ where: { slot: revision.slot }, orderBy: { number: 'desc' }, select: { number: true } });
      const row = await db.decisionRevision.create({
        data: {
          slot: revision.slot,
          number: (last?.number ?? 0) + 1,
          state: 'saved',
          providerId: revision.providerId,
          protocol: revision.protocol,
          model: revision.model,
          policyVersion: revision.policyVersion,
          fallback: json(revision.fallback),
          ...(revision.calibration && { calibration: revision.calibration as unknown as Prisma.InputJsonValue }),
          createdById: revision.createdById,
        },
      });
      return toRevision(row);
    },
    async updateRevision(id, patch, from, validatingSince) {
      const data: Prisma.DecisionRevisionUpdateManyMutationInput = {};
      if (patch.state !== undefined) data.state = patch.state;
      if (patch.capabilities !== undefined) data.capabilities = json(patch.capabilities);
      if (patch.validation !== undefined) data.validation = json(patch.validation);
      if (patch.validatedAt !== undefined) data.validatedAt = patch.validatedAt;
      if (patch.validatingSince !== undefined) data.validatingSince = patch.validatingSince;
      if (patch.calibration !== undefined) data.calibration = json(patch.calibration);
      const result = await db.decisionRevision.updateMany({ where: { id, ...(from ? { state: from } : {}), ...(validatingSince !== undefined ? { validatingSince } : {}) }, data });
      return result.count === 1;
    },
    async addEvent(event) {
      await db.decisionEvent.create({ data: { slot: event.slot, revisionId: event.revisionId, action: event.action, actorId: event.actorId, evidence: json(event.evidence) } });
    },
    async isOvercharged(connectionId) {
      return !!(await db.decisionConnection.findFirst({ where: { id: connectionId, overchargedAt: { not: null } }, select: { id: true } }));
    },

    async markOvercharged(connectionId) {
      await db.decisionConnection.updateMany({ where: { id: connectionId }, data: { overchargedAt: new Date() } });
    },

    async listEvents(slot, limit) {
      // The daily test and a stand-in are told on the screen itself; here they would push what a person did off the list
      const rows = await db.decisionEvent.findMany({ where: { slot, action: { notIn: ['selftest', 'stood_in'] } }, orderBy: { createdAt: 'desc' }, take: limit });
      return rows.map((row) => ({ id: row.id, slot: row.slot as DecisionSlotId, revisionId: row.revisionId, action: row.action, actorId: row.actorId, evidence: row.evidence, createdAt: row.createdAt }) satisfies ChangeEvent & { id: string; createdAt: Date });
    },
    async getConnection(connectionId) {
      const row = await db.decisionConnection.findUnique({ where: { id: connectionId }, select: { id: true, company: true } });
      return row && isCompanyId(row.company) ? { id: row.id, name: companyLabel(row.company) } : null;
    },
    async findJobByKey(dedupeKey) {
      const row = await db.decisionJob.findUnique({ where: { dedupeKey } });
      return row ? toJob(row) : null;
    },
    async createJob(job) {
      return toJob(await db.decisionJob.create({ data: { ...job, attempts: 0 } }));
    },
    async getJob(id) {
      const row = await db.decisionJob.findUnique({ where: { id } });
      return row ? toJob(row) : null;
    },
    async updateJob(id, patch, from, claim, expectedRevisionId) {
      const result = await db.decisionJob.updateMany({
        where: { id, status: { in: from }, ...(claim !== undefined ? { claim } : {}), ...(expectedRevisionId !== undefined ? { revisionId: expectedRevisionId } : {}) },
        data: {
          ...(patch.status ? { status: patch.status } : {}),
          ...(patch.revisionId !== undefined ? { revisionId: patch.revisionId } : {}),
          ...(patch.runAfter ? { runAfter: patch.runAfter } : {}),
          ...(patch.resetAttempts ? { attempts: 0 } : patch.undoAttempt ? { attempts: { decrement: 1 } } : {}),
          ...(patch.verdict !== undefined ? { verdict: json(patch.verdict) } : {}),
          ...(patch.firstAnswer !== undefined ? { firstAnswer: json(patch.firstAnswer) } : {}),
          // Moved by anyone but the worker holding it: that worker is fenced out from now on
          ...(claim === undefined ? { claim: { increment: 1 } } : {}),
        },
      });
      return result.count === 1;
    },
    async lockSlotJobs(slot) {
      // Only meaningful inside a transaction (the lock lasts until it ends)
      await db.$queryRaw`SELECT pg_advisory_xact_lock(hashtext(${`decision-jobs:${slot}`}))::text`;
    },
    async countOpenJobs(slot) {
      return db.decisionJob.count({ where: { slot, status: { in: ['queued', 'running', 'waiting'] } } });
    },
    async claimNext(slot, mode, now, leaseMs) {
      const stale = new Date(now.getTime() - leaseMs);
      const candidates = await db.decisionJob.findMany({
        where: { slot, ...(mode ? { mode } : {}), OR: [{ status: 'queued', runAfter: { lte: now } }, { status: 'running', updatedAt: { lt: stale } }] },
        orderBy: { createdAt: 'asc' },
        take: 5,
      });
      for (const candidate of candidates) {
        // The row this worker's own update produced, in the same statement: a later claim by someone else can never be read as ours
        const won = await db.decisionJob.updateManyAndReturn({
          where: { id: candidate.id, status: candidate.status, updatedAt: candidate.updatedAt },
          data: { status: 'running', attempts: { increment: 1 }, claim: { increment: 1 } },
        });
        if (won.length === 1) return toJob(won[0]);
      }
      return null;
    },
    async confirmOwner(jobId, claim, revisionId) {
      // The job is still running under this claim, pinned to this route, AND that route is still the slot's live one (a Candidate's for a watching job):
      // a promote or a roll back that already committed makes this false before any repin ran. FOR SHARE on the job row and the slot row: inside a
      // transaction a repin, a re-claim, a promote or a roll back cannot commit until that transaction ends.
      const rows = await db.$queryRaw<Array<{ id: string }>>`
        SELECT j."id" FROM "decision_jobs" j JOIN "decision_slots" s ON s."slot" = j."slot"
        WHERE j."id" = ${jobId} AND j."claim" = ${claim} AND j."revision_id" = ${revisionId} AND j."status" = 'running'
          AND CASE j."mode" WHEN 'live' THEN s."live_revision_id" ELSE s."candidate_revision_id" END = j."revision_id"
        FOR SHARE OF j, s`;
      return rows.length === 1;
    },
    async listWaiting(slot, mode) {
      return (await db.decisionJob.findMany({ where: { slot, mode, status: 'waiting' }, orderBy: { createdAt: 'asc' } })).map(toJob);
    },
    async listPinned(slot, revisionId, statuses) {
      return (await db.decisionJob.findMany({ where: { slot, revisionId, status: { in: statuses } } })).map(toJob);
    },
    async addLog(entry) {
      await db.decisionLog.create({
        data: {
          jobId: entry.jobId,
          slot: entry.slot,
          revisionId: entry.revisionId,
          mode: entry.mode,
          subjectRef: entry.subjectRef,
          verdict: entry.verdict,
          reasonCode: entry.reasonCode,
          provider: entry.provider,
          model: entry.model,
          usage: json(entry.usage),
          latencyMs: entry.latencyMs,
          errorCode: entry.errorCode,
          usedFallback: entry.usedFallback,
        },
      });
    },
    async lastSelfTest(slot, revisionId) {
      // Each is read on its own: however many runs could not finish since, what the last finished one said stands
      const last = (evidence?: Prisma.DecisionEventWhereInput) => db.decisionEvent.findFirst({
        where: { slot, revisionId, action: 'selftest', ...evidence },
        orderBy: { createdAt: 'desc' }, select: { evidence: true, createdAt: true },
      });
      const latest = await last();
      if (!latest) return null;
      const [verdict, doubt] = await Promise.all([
        last({ OR: [{ evidence: { path: ['passed'], equals: true } }, { evidence: { path: ['passed'], equals: false } }] }),
        last({ evidence: { path: ['doubt'], equals: true } }),
      ]);
      const passedIn = (row: { evidence: unknown } | null) => (row?.evidence as { passed?: unknown } | null)?.passed;
      return {
        passed: (passedIn(verdict) as boolean | undefined) ?? null,
        finished: typeof passedIn(latest) === 'boolean',
        doubt: !!doubt && (!verdict || doubt.createdAt > verdict.createdAt),
        at: latest.createdAt,
      };
    },
    async getSpend(slot) {
      const [row] = await db.$queryRaw<Array<{ committed: bigint; retries: number | null }>>`
        SELECT "committed_micros" AS committed, "paid_reject_retries" AS retries FROM "decision_spend" WHERE "slot" = ${slot}`;
      return { committedMicros: row ? Number(row.committed) : 0, paidRejectRetries: row?.retries ?? null };
    },
    async reserveSpend(slot, micros) {
      const counted = await countMonth(db, micros);
      await db.$executeRaw`
        INSERT INTO "decision_spend" ("slot", "committed_micros") VALUES (${slot}, ${micros}::bigint)
        ON CONFLICT ("slot") DO UPDATE SET "committed_micros" = "decision_spend"."committed_micros" + ${micros}::bigint, "updated_at" = CURRENT_TIMESTAMP`;
      return counted;
    },
    async settleSpend(slot, period, reserved, actual) {
      if (actual === null) return; // unknown: the reserved maximum stays counted
      await settleMonth(db, period, reserved, actual);
      await db.$executeRaw`
        UPDATE "decision_spend" SET "committed_micros" = GREATEST(0, "committed_micros" - ${reserved}::bigint + ${actual}::bigint), "updated_at" = CURRENT_TIMESTAMP
        WHERE "slot" = ${slot}`;
    },
    async setSpend(slot, patch) {
      await db.$executeRaw`
        INSERT INTO "decision_spend" ("slot", "paid_reject_retries") VALUES (${slot}, ${patch.paidRejectRetries}::integer)
        ON CONFLICT ("slot") DO UPDATE SET "paid_reject_retries" = ${patch.paidRejectRetries}::integer, "updated_at" = CURRENT_TIMESTAMP`;
    },
    async getMonth() {
      return readMonth(db);
    },
    async countStandInCalls(slot, subjectRef, since) {
      // A page it settled starts again: its next version is not held up by the calls that answered this one
      const settled = await db.decisionLog.findFirst({
        where: { slot, subjectRef, provider: STAND_IN_PROVIDER, verdict: { not: 'wait' }, createdAt: { gte: since } },
        orderBy: { createdAt: 'desc' }, select: { createdAt: true },
      });
      return db.decisionLog.count({ where: { slot, subjectRef, reasonCode: 'stand_in_call', createdAt: settled ? { gt: settled.createdAt } : { gte: since } } });
    },
    async countPaidRejects(slot, subjectRef) {
      const [row] = await db.$queryRaw<Array<{ count: bigint }>>`
        SELECT count(*) AS count FROM "decision_logs"
        WHERE "slot" = ${slot} AND "subject_ref" = ${subjectRef} AND "provider" IS DISTINCT FROM ${STAND_IN_PROVIDER}
          AND ("error_code" IN ('bad_schema', 'route_mismatch') OR left("error_code", 14) = 'provider_http_')`;
      return Number(row?.count ?? 0);
    },
  };
  return store;
}

/** The Prisma-backed store. A transaction here runs the work on one connection, so a promote or a roll back moves its pointers and states together. */
export const prismaDecisionStore: DecisionStore = build(prisma);

/**
 * The store working inside a Prisma transaction the CALLER owns. The listing side writes its verdict in its own transaction (`prisma.$transaction(async (tx) => ...)`);
 * `engine.verifyHandOver(committed, decisionStoreFor(tx))` inside that same transaction takes the share locks that keep a promote, a roll back,
 * a repin or a re-claim from committing until the verdict is written. Only for the fence: see docs/decisions/README.md for what not to do in that transaction.
 */
export const decisionStoreFor = (tx: Prisma.TransactionClient): DecisionStore => build(tx);
