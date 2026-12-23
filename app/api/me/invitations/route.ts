import { NextRequest } from 'next/server';
import { getSessionUser } from '@/lib/auth-session';
import { prisma } from '@/lib/db';
import { meOriginAllowed, meRespond } from '@/lib/me-route';

export const runtime = 'nodejs';

const respond = (request: NextRequest, body: unknown, status = 200) => meRespond(request, body, status, 'GET, OPTIONS');

export async function OPTIONS(request: NextRequest) {
  return respond(request, {}, request.headers.get('origin') && meOriginAllowed(request) ? 204 : 403);
}

/**
 * GET /api/me/invitations - the invitations waiting for your answer, newest first, for the game's Space and You tabs:
 * the universe, the world when only that one was offered, the highest role that comes with it, and who invited you, by
 * name. Answer one with POST /api/me/invitations/[id].
 */
export async function GET(request: NextRequest) {
  if (!meOriginAllowed(request)) return respond(request, { error: 'Origin not allowed' }, 403);
  try {
    const user = await getSessionUser(request);
    if (!user) return respond(request, { error: 'Unauthorized' }, 401);
    const waiting = await prisma.membershipInvitation.findMany({
      where: { invitedUserId: user.id, status: 'pending' },
      select: {
        id: true,
        universeId: true,
        allWorlds: true,
        roleIds: true,
        message: true,
        invitedBy: { select: { name: true } },
        world: { select: { name: true, universe: { select: { id: true, name: true } } } },
      },
      orderBy: { invitedAt: 'desc' },
    });
    const roleIds = [...new Set(waiting.flatMap((invitation) => invitation.roleIds))];
    const roles = roleIds.length
      ? await prisma.role.findMany({ where: { id: { in: roleIds } }, select: { id: true, name: true }, orderBy: { position: 'desc' } })
      : [];
    return respond(request, {
      invitations: waiting.map((invitation) => ({
        id: invitation.id,
        universe: invitation.world.universe,
        world: invitation.universeId && invitation.allWorlds ? null : invitation.world.name,
        role: roles.find((role) => invitation.roleIds.includes(role.id))?.name ?? null,
        invitedBy: invitation.invitedBy.name,
        message: invitation.message,
      })),
    });
  } catch (error) {
    console.error('[Invitations] Could not list the invitations:', error);
    return respond(request, { error: 'Internal server error' }, 500);
  }
}
