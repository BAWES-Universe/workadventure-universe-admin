import type { Prisma } from '@prisma/client';
import { prisma } from '@/lib/db';

/** A user as the game names them: their WorkAdventure uuid, or their email for signed-in players. */
export function findUserByIdentifier(identifier: string, db: Prisma.TransactionClient = prisma) {
  return db.user.findFirst({ where: { OR: [{ uuid: identifier }, { email: identifier }] } });
}
