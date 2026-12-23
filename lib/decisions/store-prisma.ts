import { Prisma } from '@prisma/client';
import { prisma } from '@/lib/db';
import { isDecisionSlot, isProtocol } from '@/lib/decisions/types';
import type { DecisionSlotId, FallbackConfig, JobRecord, JobStatus, RevisionRecord, RevisionState, SlotRecord, ValidationReport, Verdict } from '@/lib/decisions/types';
import type { ChangeEvent, DecisionStore } from '@/lib/decisions/store';

type Db = Prisma.TransactionClient | typeof prisma;

const toRevision = (row: { id: string; slot: string; number: number; state: string; providerId: string; protocol: string; model: string; policyVersion: string; fallback: Prisma.JsonValue; voiceCalibration: Prisma.JsonValue; capabilities: Prisma.JsonValue; validation: Prisma.JsonValue; createdById: string | null; createdAt: Date; validatedAt: Date | null; validatingSince: Date | null }): RevisionRecord => {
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
    voiceCalibration: row.voiceCalibration as RevisionRecord['voiceCalibration'],
    capabilities: (row.capabilities as RevisionRecord['capabilities']) ?? null,
    validation: (row.validation as ValidationReport | null) ?? null,
    createdById: row.createdById,
    createdAt: row.createdAt,
    validatedAt: row.validatedAt,
    validatingSince: row.validatingSince,
  };
};

const toJob = (row: { id: string; slot: string; mode: string; subjectRef: string; fingerprint: string; dedupeKey: string; revisionId: string | null; status: string; attempts: number; claim: number; verdict: Prisma.JsonValue; runAfter: Date; createdAt: Date; updatedAt: Date }): JobRecord => ({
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
      const row = await db.decisionSlot.upsert({ where: { slot }, create: { slot }, update: {} });
      return { slot, liveRevisionId: row.liveRevisionId, candidateRevisionId: row.candidateRevisionId, previousLiveRevisionId: row.previousLiveRevisionId, generation: row.generation } satisfies SlotRecord;
    },
    async setSlot(slot, patch, expected) {
      await db.decisionSlot.upsert({ where: { slot }, create: { slot }, update: {} });
      const where: Prisma.DecisionSlotWhereInput = { slot };
      if (expected) {
        if ('liveRevisionId' in expected) where.liveRevisionId = expected.liveRevisionId ?? null;
        if ('candidateRevisionId' in expected) where.candidateRevisionId = expected.candidateRevisionId ?? null;
        if ('previousLiveRevisionId' in expected) where.previousLiveRevisionId = expected.previousLiveRevisionId ?? null;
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
          ...(revision.voiceCalibration && { voiceCalibration: revision.voiceCalibration }),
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
      const result = await db.decisionRevision.updateMany({ where: { id, ...(from ? { state: from } : {}), ...(validatingSince !== undefined ? { validatingSince } : {}) }, data });
      return result.count === 1;
    },
    async addEvent(event) {
      await db.decisionEvent.create({ data: { slot: event.slot, revisionId: event.revisionId, action: event.action, actorId: event.actorId, evidence: json(event.evidence) } });
    },
    async listEvents(slot, limit) {
      const rows = await db.decisionEvent.findMany({ where: { slot }, orderBy: { createdAt: 'desc' }, take: limit });
      return rows.map((row) => ({ id: row.id, slot: row.slot as DecisionSlotId, revisionId: row.revisionId, action: row.action, actorId: row.actorId, evidence: row.evidence, createdAt: row.createdAt }) satisfies ChangeEvent & { id: string; createdAt: Date });
    },
    async getUniverseAiProvider(providerId) {
      // Server providers only (no owner): a Brick's or a person's key is never a route
      const row = await db.botsAiProvider.findFirst({ where: { providerId, ownerId: null, enabled: true }, select: { providerId: true, name: true } });
      return row ? { id: row.providerId, name: row.name } : null;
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
    async getSpend(slot) {
      const [row] = await db.$queryRaw<Array<{ limit: bigint | null; committed: bigint; retries: number | null }>>`
        SELECT "limit_micros" AS "limit", "committed_micros" AS committed, "paid_reject_retries" AS retries FROM "decision_spend" WHERE "slot" = ${slot}`;
      return { limitMicros: row?.limit == null ? null : Number(row.limit), committedMicros: row ? Number(row.committed) : 0, paidRejectRetries: row?.retries ?? null };
    },
    async reserveSpend(slot, micros) {
      // One conditional statement: two workers can never both take the last of the budget
      const taken = await db.$queryRaw<Array<{ slot: string }>>`
        UPDATE "decision_spend" SET "committed_micros" = "committed_micros" + ${micros}::bigint, "updated_at" = CURRENT_TIMESTAMP
        WHERE "slot" = ${slot} AND "limit_micros" IS NOT NULL AND "committed_micros" + ${micros}::bigint <= "limit_micros"
        RETURNING "slot"`;
      if (taken.length) return null;
      const { limitMicros } = await store.getSpend(slot);
      return limitMicros === null ? 'spending_limit_required' : 'spending_limit_reached';
    },
    async settleSpend(slot, reserved, actual) {
      if (actual === null) return; // unknown: the reserved maximum stays counted
      await db.$executeRaw`
        UPDATE "decision_spend" SET "committed_micros" = GREATEST(0, "committed_micros" - ${reserved}::bigint + ${actual}::bigint), "updated_at" = CURRENT_TIMESTAMP
        WHERE "slot" = ${slot}`;
    },
    async setSpend(slot, patch) {
      const limit = patch.limitMicros === undefined ? null : patch.limitMicros;
      const retries = patch.paidRejectRetries === undefined ? null : patch.paidRejectRetries;
      await db.$executeRaw`
        INSERT INTO "decision_spend" ("slot", "limit_micros", "paid_reject_retries") VALUES (${slot}, ${limit}::bigint, ${retries}::integer)
        ON CONFLICT ("slot") DO UPDATE SET
          "limit_micros" = CASE WHEN ${patch.limitMicros !== undefined}::boolean THEN ${limit}::bigint ELSE "decision_spend"."limit_micros" END,
          "paid_reject_retries" = CASE WHEN ${patch.paidRejectRetries !== undefined}::boolean THEN ${retries}::integer ELSE "decision_spend"."paid_reject_retries" END,
          "updated_at" = CURRENT_TIMESTAMP`;
    },
    async countPaidRejects(slot, subjectRef) {
      const [row] = await db.$queryRaw<Array<{ count: bigint }>>`
        SELECT count(*) AS count FROM "decision_logs"
        WHERE "slot" = ${slot} AND "subject_ref" = ${subjectRef}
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
