import type { Prisma } from '@prisma/client';
import type { InstantAdapter } from '@/lib/app-adapter/types';
import { ownFees, personPayer } from '@/lib/app-fees';
import { recordReceiptCollision } from '@/lib/app-use-collisions';
import { prisma } from '@/lib/db';
import { recordMeterEvent } from '@/lib/meter';
import { personKeyOf } from '@/lib/meter-values';

type Tx = Prisma.TransactionClient;
type Outcome = 'ok' | 'failed' | 'unknown';
type Provider = 'composio' | 'universe' | 'own';
export type AppEvidence = { outcome: Outcome; providerCallId: string | null };
export const pending: AppEvidence = { outcome: 'unknown', providerCallId: null };
type Observation = AppEvidence & { eventId: string; provider: Provider; appKey: string };

async function resolve(tx: Tx, eventId: string, outcome: Outcome, evidence: 'reply' | 'receipt' | 'report') {
  if (outcome === 'unknown') return true;
  const action = outcome === 'failed' ? 'release' : 'settle';
  const written = await tx.appUseResolution.createMany({ data: [{ eventId, action, evidence }], skipDuplicates: true });
  if (written.count) return true;
  return (await tx.appUseResolution.findUnique({ where: { eventId } }))?.action === action;
}

// Serialise new observations with reconciliation of the same receipt. A receipt
// can occur more than once, so a unique constraint would discard evidence.
async function receiptMatches(tx: Tx, provider: Provider, providerCallId: string) {
  const key = JSON.stringify([provider, providerCallId]);
  await tx.$executeRaw`SELECT pg_advisory_xact_lock(hashtextextended(${key}, 0))`;
  return tx.appUseOutcome.findMany({ where: { provider, providerCallId }, select: { eventId: true, outcome: true }, take: 2 });
}

async function storeObservation(tx: Tx, line: Observation, source: 'reply' | 'report'): Promise<Outcome | null> {
  const { eventId, provider, providerCallId } = line;
  const matches = providerCallId ? await receiptMatches(tx, provider, providerCallId) : [];
  const others = matches.filter((other) => other.eventId !== eventId).map((other) => other.eventId);
  const outcome = others.length > 0 ? 'unknown' : line.outcome;
  const inserted = await tx.appUseOutcome.createMany({ data: [{ ...line, outcome }], skipDuplicates: true });
  // A shared receipt is recorded once, with the observation that found it: the person whose release it takes back is shown a line, and admins are counted and alerted
  if (inserted.count) await recordReceiptCollision(tx, line, others);
  if (!inserted.count) {
    const prior = await tx.appUseOutcome.findUnique({ where: { eventId } });
    if (!prior || prior.provider !== provider || prior.appKey !== line.appKey || prior.providerCallId !== providerCallId) return null;
    if (prior.outcome !== 'unknown') return prior.outcome === outcome ? outcome : null;
    // A delayed authenticated report can complete the original pending own use.
    // A repeated quick-connect observation is never an independent receipt.
    if (source !== 'report' || provider !== 'own') return outcome === 'unknown' ? 'unknown' : null;
  }
  return outcome;
}

// Authenticated reports and their quota changes commit together.
export async function appendAppOutcome(tx: Tx, line: Observation, source: 'reply' | 'report' = 'reply') {
  const outcome = await storeObservation(tx, line, source);
  return outcome !== null && resolve(tx, line.eventId, outcome, source);
}

// A provider log read may run again. A tool execution never runs here.
// Account, tool and time cannot select a reservation. No transaction spans I/O.
export async function reconcileAppUse(providerCallId: string, reader: Pick<InstantAdapter, 'log'>): Promise<boolean> {
  if (!providerCallId.trim() || providerCallId.length > 255) return false;
  const entry = (await reader.log(providerCallId))?.log;
  if (!entry || entry.id !== providerCallId || (entry.status !== 'success' && entry.status !== 'failed')) return false;
  return prisma.$transaction(async (tx) => {
    const matches = await receiptMatches(tx, 'composio', providerCallId);
    if (matches.length !== 1 || matches[0].outcome !== 'unknown') return false;
    const { eventId } = matches[0];
    const hold = await tx.meterEvent.findUnique({ where: { eventId }, select: { detail: true, kind: true, route: true, personId: true } });
    if (!hold || hold.kind !== 'app_use' || hold.route !== 'app') return false;
    const facts = hold.detail as Record<string, unknown> | null;
    if (facts?.provider !== 'composio' || facts.kind !== 'execution') return false;
    if ((entry.tool && entry.tool !== facts.tool) || (entry.userId && entry.userId !== hold.personId)) return false;
    return resolve(tx, eventId, entry.status === 'success' ? 'ok' : 'failed', 'receipt');
  });
}

// Check outstanding receipts on the existing maintenance pass. In particular,
// a provider may publish the log only after the original request has returned.
// Sample across the entire backlog so missing logs cannot block newer calls.
export async function checkPendingAppReceipts(reader: Pick<InstantAdapter, 'log'>, batch: number) {
  const rows = await prisma.$queryRaw<{ receipt: string }[]>`
    SELECT o.provider_call_id AS receipt
    FROM app_use_outcomes o
    JOIN meter_events e ON e.event_id = o.event_id
    LEFT JOIN app_use_resolutions r ON r.event_id = o.event_id
    WHERE o.provider = 'composio' AND o.outcome = 'unknown' AND o.provider_call_id IS NOT NULL
      AND r.event_id IS NULL AND e.kind = 'app_use' AND e.route = 'app'
      AND e.detail->>'provider' = 'composio' AND e.detail->>'kind' = 'execution'
      AND NOT EXISTS (
        SELECT 1 FROM app_use_outcomes other WHERE other.provider = o.provider
          AND other.provider_call_id = o.provider_call_id AND other.event_id <> o.event_id)
    ORDER BY random() LIMIT ${batch}`;
  for (const row of rows) {
    try {
      await reconcileAppUse(row.receipt, reader);
    } catch {
      // Do not log the receipt, the provider response, or anyone's arguments.
      console.error('[Apps] Receipt unavailable. Reservation kept.');
    }
  }
}

// The observation was committed separately. A second call may have acquired
// this receipt since then. Check again under the lock held through resolution.
async function finishSavedReply(line: Omit<Observation, 'appKey'>): Promise<Outcome> {
  const { provider, eventId, providerCallId, outcome } = line;
  if (outcome === 'unknown') return outcome;
  if (!providerCallId) return await resolve(prisma, eventId, outcome, 'reply') ? outcome : 'unknown';
  return prisma.$transaction(async (tx) => {
    const matches = await receiptMatches(tx, provider, providerCallId);
    if (matches.length !== 1 || matches[0].eventId !== eventId || matches[0].outcome !== outcome) return 'unknown';
    return await resolve(tx, eventId, outcome, 'reply') ? outcome : 'unknown';
  });
}

// A crash between saving the exact reply and resolving the hold is recoverable.
// Only reservations with a new fee snapshot qualify. Older failures could mean
// timeouts. A non-unique provider receipt cannot be used for a repair.
export async function repairAppResolutions(batch: number) {
  const rows = await prisma.$queryRaw<Omit<Observation, 'appKey'>[]>`
    SELECT o.event_id AS "eventId", o.provider, o.provider_call_id AS "providerCallId", o.outcome
    FROM app_use_outcomes o
    JOIN meter_events e ON e.event_id = o.event_id
    LEFT JOIN app_use_resolutions r ON r.event_id = o.event_id
    WHERE r.event_id IS NULL AND o.outcome IN ('ok', 'failed')
      AND e.kind = 'app_use' AND jsonb_typeof(e.detail->'fees') = 'object'
      AND e.detail->>'provider' = o.provider
      AND (o.provider_call_id IS NULL OR NOT EXISTS (
        SELECT 1 FROM app_use_outcomes other WHERE other.provider = o.provider
          AND other.provider_call_id = o.provider_call_id AND other.event_id <> o.event_id))
    ORDER BY e.occurred_at, o.event_id LIMIT ${batch}`;
  for (const row of rows) {
    await finishSavedReply(row).catch(() => console.error('[Apps] Saved reply still pending.'));
  }
}

export async function recordAppOutcome(line: Observation): Promise<Outcome | null> {
  // Retry only the idempotent database write. The App has already been asked.
  // Commit evidence before resolving, so a failure of the second write cannot
  // lose a known receipt. The sweep can finish either kind of pending work.
  let saved: Outcome | null = null;
  for (const delay of [0, 100, 500]) {
    if (delay) await new Promise((done) => setTimeout(done, delay));
    try {
      saved = await prisma.$transaction((tx) => storeObservation(tx, line, 'reply'));
      break;
    } catch {
      // Do not include the receipt or any part of the provider reply in logs.
    }
  }
  if (!saved) {
    console.error('[Apps] Could not confirm the accounting write. Reservation kept.');
    return null;
  }
  try {
    return await finishSavedReply({ ...line, outcome: saved });
  } catch {
    // The answer is durable. Leave accounting pending for the sweep without
    // discarding a usable response that the caller cannot safely request again.
    console.error('[Apps] Saved reply awaits settlement.');
    return saved;
  }
}

type OwnCall = { botId: string; serverId: string; callId: string; attemptId?: string };
type Grant = OwnCall & {
  taskKey?: string;
  connectionId: string | null;
  credentialOwnerId: string | null;
  payerPersonId: string | null;
  payerUniverseId: string | null;
  brick?: boolean;
  tool?: string;
};

async function lockAttempt(tx: Tx, attemptId: string) {
  await tx.$executeRaw`SELECT pg_advisory_xact_lock(hashtextextended(${'app-attempt:' + attemptId}, 0))`;
}

export async function reserveOwnAppUse(input: Grant, db?: Tx): Promise<boolean> {
  // The withdrawal key is a UUID in Postgres. Keep the same spelling in the lock and JSON snapshot.
  const attemptId = input.attemptId?.toLowerCase();
  if (attemptId) {
    if (!db) return prisma.$transaction((tx) => reserveOwnAppUse(input, tx));
    await lockAttempt(db, attemptId);
    if (await db.appUseWithdrawal.findUnique({ where: { attemptId } })) return false;
  }
  const { botId, callId, serverId, connectionId, payerPersonId, payerUniverseId } = input;
  const payer = payerUniverseId ? { kind: 'universe' as const, universeId: payerUniverseId } : personPayer(payerPersonId);
  const credential = personPayer(input.credentialOwnerId);
  const written = await recordMeterEvent({
    eventId: `app:${botId}:${callId}`,
    kind: 'app_use',
    pool: 'chat',
    occurredAt: new Date(),
    personKey: personKeyOf({ personId: payerPersonId }),
    personId: payerPersonId,
    botId,
    brick: input.brick ?? true,
    payerKind: payer.kind === 'none' ? 'unknown' : payer.kind,
    payerPersonId,
    route: 'own-app',
    jobId: null,
    quantity: 1,
    unit: 'use',
    costMicros: 0,
    basis: 'measured',
    sourceRef: null,
    detail: { serverId, connectionId, tool: input.tool ?? null, provider: 'own', kind: 'mcp',
      ...(input.taskKey ? {taskKey: input.taskKey} : {}), ...(attemptId ? { attemptId } : {}), ...ownFees(credential, payer) },
  }, db ?? prisma);
  return written.recorded;
}

export async function finishOwnAppUse({ botId, serverId, callId, outcome, attemptId: reportedAttempt }: OwnCall & { outcome: Outcome }): Promise<boolean> {
  const eventId = `app:${botId}:${callId}`;
  const attemptId = reportedAttempt?.toLowerCase();
  return prisma.$transaction(async (tx) => {
    // A lost permission response is different from a lost tool result. In
    // this case the game proves it never dispatched this particular attempt.
    if (attemptId) {
      if (outcome !== 'failed') return false;
      await lockAttempt(tx, attemptId);
    }
    const event = await tx.meterEvent.findUnique({ where: { eventId }, select: { botId: true, route: true, kind: true, detail: true } });
    if (!event && attemptId) {
      // Withdrawal won the race with authorization. Refuse this request if
      // it arrives later without consuming any other attempt's call ID.
      await tx.appUseWithdrawal.createMany({ data: [{ attemptId }], skipDuplicates: true });
      return true;
    }
    if (!event || event.botId !== botId || event.route !== 'own-app' || event.kind !== 'app_use') return false;
    const facts = event.detail as Record<string, unknown> | null;
    if (facts?.kind !== 'mcp' || facts.provider !== 'own' || facts.serverId !== serverId || facts.shared) return false;
    // Existing snapshots can contain the original mixed-case UUID.
    if (attemptId && (typeof facts.attemptId !== 'string' || facts.attemptId.toLowerCase() !== attemptId)) return false;
    return appendAppOutcome(tx, { eventId, appKey: 'mcp', provider: 'own', providerCallId: null, outcome }, 'report');
  });
}
