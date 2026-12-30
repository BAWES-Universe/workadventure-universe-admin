import { NextRequest } from 'next/server';
import { prisma } from '@/lib/db';
import { validateAdminToken } from '@/lib/auth';
import { getSessionUser } from '@/lib/auth-session';
import { NOT_THEIRS, type ChatTask } from '@/lib/account/chat';
import { reapplyErasures } from '@/lib/account/reapply';
import { sharedThings, type Paused } from '@/lib/account/leaving';
import { fromOrbit, readBody, reply } from '@/lib/account/route';
import { BrickPeopleError, leaveAsHolder } from '@/lib/brick-members';
import { deleteBrick } from '@/lib/brick-delete';

export const runtime = 'nodejs';

async function allowed(request: NextRequest): Promise<boolean> {
  if (validateAdminToken(request)) return true;
  return fromOrbit(request) && (await getSessionUser(request))?.isSuperAdmin === true;
}

/**
 * GET - erasures that are stuck, held or overdue, and what is still failing outside. Ids and reasons only, no names.
 *
 * A held one lists what others use (`inTheWay`). The person can keep the account and hand it on, unless it is `reapply` (erased
 * before a backup was restored): then only an admin can end it, after which the account is erased within a day. A universe is
 * handed over or deleted with PUT or DELETE /api/admin/universes/:id; a Brick with PATCH here.
 *
 * A chat account the game could not check as theirs comes with the sign-in and the chat ID it was looked for by (`lookedFor`):
 * nobody could look at it otherwise. It is ended with DELETE, below, or by tying the sign-in to the account at the chat server.
 */
export async function GET(request: NextRequest) {
  if (!(await allowed(request))) return reply({ error: 'Unauthorized' }, 401);
  const [rows, cleanups] = await Promise.all([
    prisma.accountDeletion.findMany({ where: { OR: [{ lastError: { not: null } }, { dueAt: { lte: new Date() } }] }, select: { userId: true, dueAt: true, status: true, attempts: true, lastError: true, paused: true }, orderBy: { dueAt: 'asc' }, take: 200 }),
    prisma.accountCleanup.findMany({ where: { doneAt: null, attempts: { gt: 0 } }, select: { id: true, kind: true, attempts: true, nextTryAt: true, lastError: true, createdAt: true, payload: true }, orderBy: { createdAt: 'asc' }, take: 200 }),
  ]);
  const deletions = [];
  for (const { paused, ...row } of rows) {
    const inTheWay = row.lastError?.startsWith('shared:') ? (await sharedThings(row.userId)).map(({ kind, id, people }) => ({ kind, id, people })) : [];
    deletions.push({ ...row, reapply: (paused as unknown as Paused | null)?.reapply === true, inTheWay });
  }
  return reply({
    deletions,
    cleanups: cleanups.map(({ payload, ...row }) => {
      if (row.kind !== 'chat-account' || row.lastError !== NOT_THEIRS) return row;
      const { subject, chatId } = payload as unknown as ChatTask;
      return { ...row, lookedFor: { signIn: subject, chatId } };
    }),
  });
}

/**
 * DELETE ?cleanup=<id> - somebody looked at the chat account that could not be checked as theirs, and it is not: nothing is left
 * to do, and what the row holds of the person goes. Only such a row, and not while the game is at it.
 */
export async function DELETE(request: NextRequest) {
  if (!(await allowed(request))) return reply({ error: 'Unauthorized' }, 401);
  const id = request.nextUrl.searchParams.get('cleanup');
  if (!id) return reply({ error: 'Say which one' }, 400);
  const ended = await prisma.accountCleanup.deleteMany({ where: { id, kind: 'chat-account', lastError: NOT_THEIRS, doneAt: null } });
  return ended.count === 1 ? reply({ ended: true }) : reply({ error: 'No refused chat account with that id' }, 404);
}

/** POST - after a backup was restored: erase again every account that had been erased. */
export async function POST(request: NextRequest) {
  if (!(await allowed(request))) return reply({ error: 'Unauthorized' }, 401);
  return reply(await reapplyErasures());
}

/**
 * PATCH {userId, brickId, handTo | delete: true} - for a held `reapply` account only, whose holder can no longer act: hand one
 * of its shared Bricks to a joined person (`handTo`, their sign-in id), or delete it. Someone who only uses the Brick is asked
 * first, as always, and the account stays held until they say yes. A Brick with a computer cannot be handed on: delete it.
 */
export async function PATCH(request: NextRequest) {
  if (!(await allowed(request))) return reply({ error: 'Unauthorized' }, 401);
  const { userId, brickId, handTo, delete: remove } = await readBody(request);
  if (typeof userId !== 'string' || typeof brickId !== 'string' || (remove === true) === (typeof handTo === 'string' && handTo !== '')) {
    return reply({ error: 'userId, brickId and one of handTo or delete are needed' }, 400);
  }
  const deletion = await prisma.accountDeletion.findUnique({ where: { userId }, select: { paused: true } });
  if ((deletion?.paused as unknown as Paused | undefined)?.reapply !== true) return reply({ error: 'Not an account that was erased before' }, 404);
  if (!(await sharedThings(userId)).some((thing) => thing.kind === 'brick' && thing.id === brickId)) return reply({ error: 'Not one of the Bricks in the way' }, 404);
  if (remove === true) {
    await deleteBrick(brickId, userId);
    return reply({ deleted: true });
  }
  try {
    const { asked } = await leaveAsHolder(brickId, userId, handTo as string);
    return reply({ handedOn: asked === null, asked });
  } catch (error) {
    if (!(error instanceof BrickPeopleError)) throw error;
    return reply({ error: error.code === 'has_computer' ? 'A Brick with a computer cannot be handed on: delete it' : error.message, code: error.code }, error.status);
  }
}
