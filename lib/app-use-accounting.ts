import type { Prisma } from '@prisma/client';
import type { InstantAdapter } from '@/lib/app-adapter/types';
import { ownFees, personPayer } from '@/lib/app-fees';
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

export async function appendAppOutcome(tx: Tx, line: Observation, source: 'reply' | 'report' = 'reply') {
  const { eventId, provider, providerCallId } = line;
  const matches = providerCallId ? await receiptMatches(tx, provider, providerCallId) : [];
  const outcome = matches.some((other) => other.eventId !== eventId) ? 'unknown' : line.outcome;
  const inserted = await tx.appUseOutcome.createMany({ data: [{ ...line, outcome }], skipDuplicates: true });
  if (!inserted.count) {
    const prior = await tx.appUseOutcome.findUnique({ where: { eventId } });
    if (!prior || prior.provider !== provider || prior.appKey !== line.appKey || prior.providerCallId !== providerCallId) return false;
    if (prior.outcome !== 'unknown') return prior.outcome === outcome;
    // A delayed authenticated report can complete the original pending own use.
    // A repeated quick-connect observation is never an independent receipt.
    if (source !== 'report' || provider !== 'own') return outcome === 'unknown';
  }
  return resolve(tx, eventId, outcome, source);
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

export async function recordAppOutcome(line: Observation) {
  try {
    await prisma.$transaction((tx) => appendAppOutcome(tx, line));
  } catch {
    // An answer already received must not become a new attempt. Keep the
    // original meter hold even when the database is down.
    console.error('[Apps] Outcome unavailable. Reservation kept.');
  }
}

type OwnCall = { botId: string; serverId: string; callId: string };
type Grant = OwnCall & {
  connectionId: string | null;
  credentialOwnerId: string | null;
  payerPersonId: string | null;
  payerUniverseId: string | null;
  brick?: boolean;
  tool?: string;
};

export async function reserveOwnAppUse(input: Grant, db: Pick<Tx, 'meterEvent'> = prisma): Promise<boolean> {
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
    detail: { serverId, connectionId, tool: input.tool ?? null, provider: 'own', kind: 'mcp', ...ownFees(credential, payer) },
  }, db);
  return written.recorded;
}

export async function finishOwnAppUse({ botId, serverId, callId, outcome }: OwnCall & { outcome: Outcome }): Promise<boolean> {
  const eventId = `app:${botId}:${callId}`;
  return prisma.$transaction(async (tx) => {
    const event = await tx.meterEvent.findUnique({ where: { eventId }, select: { botId: true, route: true, kind: true, detail: true } });
    if (!event || event.botId !== botId || event.route !== 'own-app' || event.kind !== 'app_use') return false;
    const facts = event.detail as Record<string, unknown> | null;
    if (facts?.kind !== 'mcp' || facts.provider !== 'own' || facts.serverId !== serverId || facts.shared) return false;
    return appendAppOutcome(tx, { eventId, appKey: 'mcp', provider: 'own', providerCallId: null, outcome }, 'report');
  });
}
