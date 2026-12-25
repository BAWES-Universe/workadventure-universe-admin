import type { Prisma } from '@prisma/client';
import { prisma } from '@/lib/db';

/** Runs `work` as one write: inside the caller's transaction when it has one, in a transaction of its own otherwise. */
export function inOneWrite<T>(db: Prisma.TransactionClient | typeof prisma, work: (tx: Prisma.TransactionClient) => Promise<T>): Promise<T> {
  return '$transaction' in db && typeof db.$transaction === 'function' ? db.$transaction(work) : work(db as Prisma.TransactionClient);
}
