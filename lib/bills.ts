import { prisma } from '@/lib/db';
import { priceText } from '@/lib/bill-price';

/**
 * Extra usage and credit a person is billed for, while it runs (item 6, Khalid's yes, 27 Dec 2026). The person is told the price the
 * admin typed: once in their own chat by their own Brick, and on their Usage page for as long as it runs. Nothing waits for the money,
 * and nothing here ever says "not paid".
 */

/** How long one Brick holds the right to say a bill before another may try: long enough to send one message. */
const CLAIM_FOR = 2 * 60_000;

export interface Bill {
  /** `extra:<id>` for extra usage, `lot:<id>` for credit: which bill this is, to the server. */
  billKey: string;
  /** Extra usage only: the key the admin screens and the assistance ask know it by. */
  grantKey?: string;
  /** Credit only. */
  lotId?: string;
  until: string;
  /** "$20", or null for a bill saved before prices. */
  price: string | null;
  priceCents: number | null;
}

/** The bills running for a person now, the one that ends first leading. */
export async function runningBills(personId: string, now: Date = new Date()): Promise<Bill[]> {
  const [extras, lots] = await Promise.all([
    prisma.meterGrant.findMany({
      where: { personId, settlement: 'to_bill', cancelledAt: null, startsAt: { lte: now }, endsAt: { gt: now } },
      select: { id: true, grantKey: true, endsAt: true, priceCents: true },
    }),
    // Credit carries a price only when it was billed to one person: a group's bill is never shown to anyone, since we can't tell who pays
    prisma.creditLot.findMany({
      where: { personId, settlement: 'to_bill', priceCents: { not: null }, startsAt: { lte: now }, expiresAt: { gt: now } },
      select: { id: true, expiresAt: true, priceCents: true },
    }),
  ]);
  const bills: Bill[] = [
    ...extras.map((row) => ({ billKey: `extra:${row.id}`, grantKey: row.grantKey, until: row.endsAt.toISOString(), priceCents: row.priceCents, price: row.priceCents === null ? null : priceText(row.priceCents) })),
    ...lots.map((row) => ({ billKey: `lot:${row.id}`, lotId: row.id, until: row.expiresAt!.toISOString(), priceCents: row.priceCents, price: priceText(row.priceCents!) })),
  ];
  return bills.sort((a, b) => a.until.localeCompare(b.until) || a.billKey.localeCompare(b.billKey));
}

export interface BillToSay {
  billKey: string;
  until: string;
  price: string;
  priceCents: number;
}

/**
 * The next bill this person has not been told, taken for this caller alone so two Bricks or two devices never say it twice. It counts
 * as said only after `billSaid`: a message that never went is offered again. A price the admin corrected is a new thing to say.
 */
export async function takeBillToSay(personId: string, now: Date = new Date()): Promise<BillToSay | null> {
  for (const bill of await runningBills(personId, now)) {
    // A bill saved before prices is not announced: the line names a price
    if (bill.priceCents === null || bill.price === null) continue;
    const id = { personId, billKey: bill.billKey, priceCents: bill.priceCents };
    const { count: first } = await prisma.billNotice.createMany({ data: [{ ...id, claimedAt: now }], skipDuplicates: true });
    const again = first > 0 ? 0 : (await prisma.billNotice.updateMany({ where: { ...id, toldAt: null, claimedAt: { lt: new Date(now.getTime() - CLAIM_FOR) } }, data: { claimedAt: now } })).count;
    if (first > 0 || again > 0) return { billKey: bill.billKey, until: bill.until, price: bill.price, priceCents: bill.priceCents };
  }
  return null;
}

/** The line reached the chat. */
export async function billSaid(personId: string, billKey: string, priceCents: number, now: Date = new Date()): Promise<void> {
  await prisma.billNotice.updateMany({ where: { personId, billKey, priceCents, toldAt: null }, data: { toldAt: now } });
}
