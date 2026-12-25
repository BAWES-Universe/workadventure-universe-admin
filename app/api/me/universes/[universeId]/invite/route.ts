import { NextRequest } from 'next/server';
import { z } from 'zod';
import { GET as candidates } from '@/app/api/admin/universes/[id]/invite-candidates/route';
import { POST as invite } from '@/app/api/admin/universes/[id]/invitations/route';
import { prisma } from '@/lib/db';
import { meOriginAllowed, meRespond } from '@/lib/me-route';
import { allows, isAdministratorRole, ranksAbove, worldsAllowing } from '@/lib/role-access';
import { EVERYONE_KEY, MEMBER_KEY } from '@/lib/roles';
import { universeContext } from '@/lib/universe-route';

export const runtime = 'nodejs';

type Context = { params: Promise<{ universeId: string }> };
/** Faces fit in one row to swipe; anyone else is found by name. */
const SHOWN = 24;

const respond = (request: NextRequest, body: unknown, status = 200) => meRespond(request, body, status, 'GET, POST, OPTIONS');

interface Person {
  userId: string;
  name: string;
  friend?: boolean;
  woka?: string[];
}

export async function OPTIONS(request: NextRequest) {
  return respond(request, {}, request.headers.get('origin') && meOriginAllowed(request) ? 204 : 403);
}

/** Where someone invited from the game may go: everywhere you may invite to, or, with a role, everywhere you may give it. */
function reachFor(access: Parameters<typeof worldsAllowing>[0], withRole: boolean) {
  const lists = [worldsAllowing(access, 'INVITE_AND_REMOVE'), ...(withRole ? [worldsAllowing(access, 'GIVE_ROLES')] : [])];
  if (lists.every((list) => list === 'all')) return { allWorlds: true, worldIds: [] as string[] };
  const worldIds = access.worldIds.filter((id) => lists.every((list) => list === 'all' || list.includes(id)));
  return { allWorlds: false, worldIds };
}

/**
 * GET /api/me/universes/<id>/invite?q= - the game's invitation to a universe: who can be asked (your friends, then people
 * who visited this week, or people by name) and the roles you may give on top of Member.
 */
export async function GET(request: NextRequest, { params }: Context) {
  if (!meOriginAllowed(request)) return respond(request, { error: 'Origin not allowed' }, 403);
  try {
    const id = (await params).universeId;
    const answer = await candidates(request, { params: Promise.resolve({ id }) });
    const body = await answer.json();
    if (!answer.ok) return respond(request, { error: body.error }, answer.status);
    const context = await universeContext(request, id);
    if (!context.ok) return respond(request, { error: 'Universe not found' }, context.response.status);
    const { access } = context;

    const typed = !!request.nextUrl.searchParams.get('q')?.trim();
    const listed: Person[] = typed ? body.results : [...body.friends.map((person: Person) => ({ ...person, friend: true })), ...body.visitors];
    const reach = reachFor(access, true);
    const mayGive = reach.allWorlds || reach.worldIds.length > 0;
    const roles = mayGive ? await prisma.role.findMany({ where: { universeId: id, key: { notIn: [MEMBER_KEY, EVERYONE_KEY] } }, orderBy: { position: 'asc' } }) : [];
    return respond(request, {
      people: listed.slice(0, SHOWN).map(({ userId, name, friend, woka }) => ({ userId, name, friend: !!friend, woka: woka ?? [] })),
      roles: roles
        // An administrator works in every world, so only someone who may invite and give roles everywhere can make one
        .filter((role) => ranksAbove(access, role) && (!isAdministratorRole(role) || reach.allWorlds))
        .map((role) => ({ id: role.id, key: role.key, name: role.name, color: role.color })),
    });
  } catch (error) {
    console.error('[Invite] Could not list who to invite:', error);
    return respond(request, { error: 'Internal server error' }, 500);
  }
}

const body = z.object({ userId: z.string().uuid(), roleId: z.string().uuid().nullish() });

/** POST /api/me/universes/<id>/invite - sends the invitation, by Orbit's own rules: `{ userId, roleId? }`. */
export async function POST(request: NextRequest, { params }: Context) {
  if (!meOriginAllowed(request)) return respond(request, { error: 'Origin not allowed' }, 403);
  const parsed = body.safeParse(await request.json().catch(() => null));
  if (!parsed.success) return respond(request, { error: 'Invalid request' }, 400);
  try {
    const id = (await params).universeId;
    const context = await universeContext(request, id);
    if (!context.ok) return respond(request, { error: 'Universe not found' }, context.response.status);
    const { userId, roleId } = parsed.data;
    const worlds = reachFor(context.access, !!roleId);
    if (!worlds.allWorlds && (worlds.worldIds.length === 0 || !allows(context.access, 'INVITE_AND_REMOVE', worlds))) {
      return respond(request, { error: 'Needs Invite and remove people' }, 403);
    }
    const answer = await invite(
      new NextRequest(request.url, { method: 'POST', headers: request.headers, body: JSON.stringify({ userId, roleIds: roleId ? [roleId] : [], worlds }) }),
      { params: Promise.resolve({ id }) },
    );
    const sent = await answer.json();
    return answer.ok ? respond(request, { sent: true }, 201) : respond(request, { error: sent.error }, answer.status);
  } catch (error) {
    console.error('[Invite] Could not send an invitation:', error);
    return respond(request, { error: 'Internal server error' }, 500);
  }
}
