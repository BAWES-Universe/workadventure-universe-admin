import { prisma } from '@/lib/db';
import { ACTIVITY_LISTED } from '@/lib/task-receipts';

export interface ConnectedAppReceipt {
  at: string;
  payer: 'you' | 'connection' | 'universe' | 'unknown';
  basis: 'measured' | 'estimated' | 'paid_by_other' | 'unknown';
  amountMicros?: number;
}

/** Standalone connected App events. Instant Apps and computer jobs already have their own accounting. */
export async function connectedAppReceipts(personId: string, now: Date): Promise<ConnectedAppReceipt[]> {
  const events = await prisma.meterEvent.findMany({
    where: {
      personId, personKey: `person:${personId}`, pool: 'chat', kind: 'app_use',
      route: { in: ['app', 'key-app', 'github'] }, jobId: null, sourceRef: null, occurredAt: { lte: now },
    },
    select: { occurredAt: true, payerKind: true, payerPersonId: true, basis: true, costMicros: true },
    orderBy: [{ occurredAt: 'desc' }, { id: 'desc' }],
    take: ACTIVITY_LISTED,
  });
  return events.map(({ occurredAt, payerKind, payerPersonId, basis, costMicros }): ConnectedAppReceipt => {
    const at = occurredAt.toISOString();
    if (payerKind === 'person' && payerPersonId) {
      return { at, payer: payerPersonId === personId ? 'you' : 'connection', basis: basis === 'paid_by_other' ? basis : 'unknown' };
    }
    if (payerKind !== 'universe' || payerPersonId) return { at, payer: 'unknown', basis: 'unknown' };
    if ((basis === 'estimated' || basis === 'measured') && costMicros !== null && costMicros >= BigInt(0) && costMicros <= BigInt(Number.MAX_SAFE_INTEGER)) {
      return { at, payer: 'universe', basis, amountMicros: Number(costMicros) };
    }
    return { at, payer: 'universe', basis: 'unknown' };
  });
}
