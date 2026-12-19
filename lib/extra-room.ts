import { createHash } from 'node:crypto';
import type { Prisma } from '@prisma/client';
import { monthKey } from './credit-values';

type Product = 'apps' | 'goals';

// These are allowances, not money. One dated lot for each approval, local to
// the same UTC month and person as its meter. Instant uses the credit ledger.
export function extraLotPrefix(personId: string, product: Product, now: Date) {
  const subject = createHash('sha256').update(JSON.stringify([personId, product, monthKey(now)])).digest('base64url');
  return 'extra.lot.' + subject + '.';
}

export async function extraRoom(db: Pick<Prisma.TransactionClient, 'appSetting'>, personId: string, product: Product, now: Date) {
  const lots = await db.appSetting.findMany({
    where: { key: { startsWith: extraLotPrefix(personId, product, now) } }, select: { value: true },
  });
  let total = 0;
  for (const { value } of lots) {
    const lot = value as { at: string; expiresAt: string; amount: number };
    if (Date.parse(lot.at) <= now.getTime() && now.getTime() < Date.parse(lot.expiresAt)) {
      if (!Number.isSafeInteger(lot.amount) || lot.amount <= 0 || !Number.isSafeInteger(total + lot.amount)) throw new Error('Invalid allowance lot');
      total += lot.amount;
    }
  }
  return total;
}
