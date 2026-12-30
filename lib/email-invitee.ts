/**
 * An opened email invitation as the invitee's screens already read invitations, so the lists, the invitation page and
 * its Accept and Decline work for both kinds.
 */
import { NextResponse } from 'next/server';
import { prisma } from '@/lib/db';
import { acceptEmailInvitation, isExpired, openedBy, shownWorldId, waitingFor } from '@/lib/email-invitations';

/** The ones openedInvitationRows would show, for a count: one whose every world is gone has nothing left to answer. */
export async function openedInvitationIds(userId: string): Promise<string[]> {
  const rows = await prisma.emailInvitation.findMany({
    where: waitingFor(userId),
    select: { id: true, universeId: true, allWorlds: true, worldIds: true },
  });
  const worlds = await Promise.all(rows.map((row) => shownWorldId(prisma, row)));
  return rows.filter((_, index) => worlds[index] !== null).map((row) => row.id);
}

/** The rows of GET /api/memberships/invitations for invitations opened from an email. */
export async function openedInvitationRows(userId: string) {
  const rows = await prisma.emailInvitation.findMany({
    where: waitingFor(userId),
    include: { invitedBy: { select: { id: true, name: true } } },
    orderBy: { sentAt: 'desc' },
  });
  const shown = await Promise.all(
    rows.map(async (row) => {
      const worldId = await shownWorldId(prisma, row);
      const world = worldId
        ? await prisma.world.findUnique({
            where: { id: worldId },
            select: { id: true, name: true, slug: true, universe: { select: { id: true, name: true, slug: true } } },
          })
        : null;
      // Every world it named is gone: nothing left to join, so nothing to show
      if (!world) return null;
      return {
        id: row.id,
        worldId: world.id,
        invitedUserId: userId,
        invitedByUserId: row.invitedByUserId,
        status: row.status,
        tags: [] as string[],
        universeId: row.universeId,
        roleIds: row.roleIds,
        allWorlds: row.allWorlds,
        worldIds: row.worldIds,
        message: row.message,
        invitedAt: row.sentAt,
        respondedAt: row.respondedAt,
        world,
        invitedBy: row.invitedBy,
      };
    }),
  );
  return shown.filter((row) => row !== null);
}

/** For GET /api/memberships/invitations/[id]: the invitation, with the world it is shown with. */
export async function openedInvitation(id: string, userId: string) {
  const row = await openedBy(id, userId);
  if (!row) return null;
  const [worldId, invitedBy] = await Promise.all([
    shownWorldId(prisma, row),
    prisma.user.findUniqueOrThrow({ where: { id: row.invitedByUserId }, select: { id: true, name: true } }),
  ]);
  if (!worldId) return null;
  return {
    id: row.id,
    invitedUserId: userId,
    status: row.status === 'pending' && isExpired(row) ? 'expired' : row.status,
    tags: [] as string[],
    message: row.message,
    invitedAt: row.sentAt,
    respondedAt: row.respondedAt,
    invitedBy,
    worldId,
  };
}

const REFUSALS = {
  answered: [400, 'Invitation is no longer pending'],
  expired: [410, 'This invitation has expired. Ask for a new one.'],
  invalid: [410, 'This invitation is no longer valid. Ask for a new one.'],
  other_address: [403, 'Sign in with the address this invitation was sent to.'],
  unverified: [403, 'Universe hasn’t confirmed this address is yours yet. Press View invitation in your email again to confirm it.'],
} as const;

/** Accept, when the id is an email invitation this person opened. Null when it isn't one. */
export async function acceptOpened(id: string, userId: string): Promise<NextResponse | null> {
  const row = await openedBy(id, userId);
  if (!row) return null;
  const answer = await acceptEmailInvitation(row, userId);
  if (answer.ok) return NextResponse.json({ member: null, rolesNotGiven: answer.notGiven });
  const [status, error] = REFUSALS[answer.why];
  return NextResponse.json({ error }, { status });
}

/** Decline, when the id is an email invitation this person opened. Null when it isn't one. */
export async function declineOpened(id: string, userId: string): Promise<NextResponse | null> {
  const row = await openedBy(id, userId);
  if (!row) return null;
  const changed = await prisma.emailInvitation.updateMany({
    where: { id: row.id, status: 'pending' },
    data: { status: 'rejected', respondedAt: new Date() },
  });
  if (changed.count !== 1) return NextResponse.json({ error: 'Invitation is no longer pending' }, { status: 400 });
  return NextResponse.json({ success: true });
}
