import type { Prisma } from '@prisma/client';
import { getAdapter } from '@/lib/app-adapter';
import { prisma } from '@/lib/db';
import { pauseTeamPosts } from '@/lib/brick-team-post-state';

/** The team keeps the slot. No personal connection or grant is copied to, or removed from, it. */
export async function endTeamSignIn(tx: Prisma.TransactionClient, slot: { id: string; botId: string }) {
  await tx.brickTeamSignIn.deleteMany({ where: { appId: slot.id } });
  await tx.brickTeamApp.update({ where: { id: slot.id }, data: {
    signerId: null, account: '', generation: { increment: 1 },
  } });
  await pauseTeamPosts(tx, slot.botId, { appId: slot.id });
}

/** A deleted binding is already unusable. Drop the provider account after the deletion commits, including cascaded deletes. */
export async function retireTeamSignIns() {
  const adapter = getAdapter();
  if (!adapter?.dropConnectedAccount) return;
  const rows = await prisma.brickTeamRetirement.findMany({ orderBy: { endedAt: 'asc' }, take: 10 });
  for (const row of rows) {
    await adapter.dropConnectedAccount(row.providerAccountId);
    await prisma.brickTeamRetirement.deleteMany({ where: { providerAccountId: row.providerAccountId } });
  }
}
