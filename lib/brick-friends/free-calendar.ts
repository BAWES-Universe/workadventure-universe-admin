import type { Prisma } from '@prisma/client';

/**
 * An App name, a calendar-looking tool, even a ready-made grant does not establish
 * that free/busy is readable without a paid call. Until a verified reader can make
 * that determination the connection can ask its owner, never promise automatic use.
 */
export function hasFreeCalendar(tx: Prisma.TransactionClient, brickId: string): Promise<boolean> {
  void tx;
  void brickId;
  return Promise.resolve(false);
}
