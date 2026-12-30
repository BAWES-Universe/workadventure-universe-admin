/**
 * Who may offer what when inviting someone to a universe, the same for an invitation to an account and to an email
 * address, and asked again when an emailed one is accepted.
 */
import type { Prisma, PrismaClient } from '@prisma/client';
import { EVERYONE_KEY, MEMBER_KEY } from '@/lib/roles';
import { allows, isAdministratorRole, ranksAbove, reachOf, type Access } from '@/lib/role-access';
import { checkScope } from '@/lib/universe-route';

type Db = PrismaClient | Prisma.TransactionClient;

export type Refusal = { status: 400 | 403; error: string };

const needs = (what: string): Refusal => ({ status: 403, error: `Needs ${what}` });
const bad = (error: string): Refusal => ({ status: 400, error });

/** Null when `access` may invite to these worlds with these roles (on top of Member). */
export async function inviteRefusal(
  db: Db,
  universeId: string,
  access: Access,
  roleIds: string[],
  worlds: { allWorlds: boolean; worldIds: string[] },
): Promise<Refusal | null> {
  const invalid = checkScope(worlds, access.worldIds);
  if (invalid) return bad(invalid);
  if (access.worldIds.length === 0) return bad('This universe has no worlds yet');
  if (!allows(access, 'INVITE_AND_REMOVE', reachOf(worlds))) return needs('Invite and remove people in every world picked');

  const roles = await db.role.findMany({ where: { universeId, id: { in: roleIds } } });
  if (roles.length !== roleIds.length) return bad('A role is not in this universe');
  for (const role of roles) {
    if (role.key === MEMBER_KEY || role.key === EVERYONE_KEY) return bad('Everyone who joins is a Member');
    if (!ranksAbove(access, role)) return needs(`a role above ${role.name}`);
    if (isAdministratorRole(role) && !worlds.allWorlds) return bad('Administrator works in every world');
  }
  if (roles.length > 0 && !allows(access, 'GIVE_ROLES', reachOf(worlds))) return needs('Give roles in every world picked');
  return null;
}
