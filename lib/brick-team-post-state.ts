import type { Prisma } from '@prisma/client';

export const anotherYes = { approverId: null, approvedAt: null, automatic: false, revision: { increment: 1 } } as const;

/** Called with the Brick held, in the transaction that changes its holder, people, sign-in or policy. */
export async function pauseTeamPosts(tx: Prisma.TransactionClient, botId: string, scope: { appId?: string; people?: string[] } = {}) {
  await tx.brickTeamPost.updateMany({
    where: {
      botId, status: { in: ['approved', 'pending'] },
      ...(scope.appId && { appId: scope.appId }),
      ...(scope.people && { OR: [{ plannerId: { in: scope.people } }, { approverId: { in: scope.people } }] }),
    },
    data: { ...anotherYes, status: 'paused' },
  });
}

/** Preserve the draft, but never carry a former runner's sign-in, approval or scheduled work forward. */
export async function releaseTeamMember(tx: Prisma.TransactionClient, botId: string, userId: string | string[]) {
  const people = Array.isArray(userId) ? userId : [userId];
  if (people.length === 0) return;
  // End unfinished sign-ins too. A removed runner's later return cannot bind the account.
  await tx.brickTeamSignIn.deleteMany({ where: { app: { botId }, startedById: { in: people } } });
  const apps = await tx.brickTeamApp.findMany({ where: { botId, signerId: { in: people } }, select: { id: true } });
  if (apps.length) {
    await tx.brickTeamApp.updateMany({
      where: { botId, signerId: { in: people } },
      data: { signerId: null, account: '', generation: { increment: 1 } },
    });
    for (const { id } of apps) await pauseTeamPosts(tx, botId, { appId: id });
  }
  await pauseTeamPosts(tx, botId, { people });
}
