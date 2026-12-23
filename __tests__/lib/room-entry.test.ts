/**
 * @jest-environment node
 */

jest.mock('@/lib/db', () => ({
  prisma: {
    worldMember: { findMany: jest.fn() },
    role: { findMany: jest.fn() },
  },
}));

import { prisma } from '@/lib/db';
import { nextEnterRoleIds, roomsOpenByRole, type EntryRole } from '@/lib/room-entry';
import { flag } from '@/lib/permissions';
import { canSeeRoom } from '@/lib/room-visibility';

const db = prisma as unknown as { worldMember: { findMany: jest.Mock }; role: { findMany: jest.Mock } };

const world = { id: 'w', isPublic: false, universe: { isPublic: false, ownerId: 'owner' } };
const finance = { id: 'finance', isPublic: false, enterRoleIds: ['r-accountant'], world };

const role = (id: string, key: string, permissions = BigInt(0)) => ({ id, universeId: 'u', key, permissions });
const ROLES = [role('r-accountant', 'accountant'), role('r-moderator', 'moderator'), role('r-boss', 'boss', flag('ADMINISTRATOR'))];
const tagged = (...tags: string[]) => [{ userId: 'ali', worldId: 'w', tags, world: { universeId: 'u' } }];

const opens = async (tags: string[], room = finance) => {
  db.worldMember.findMany.mockResolvedValue(tagged(...tags));
  return (await roomsOpenByRole('ali', [room])).has(room.id);
};

beforeEach(() => {
  jest.clearAllMocks();
  db.role.findMany.mockResolvedValue(ROLES);
});

describe('who a chosen role lets in', () => {
  it('opens to a listed role and to no other member', async () => {
    expect(await opens(['accountant', 'member'])).toBe(true);
    expect(await opens(['moderator', 'member'])).toBe(false);
    expect(await opens(['member'])).toBe(false);
  });

  it('always opens to Admin and to a role with Administrator', async () => {
    expect(await opens(['admin', 'member'])).toBe(true);
    expect(await opens(['boss', 'member'])).toBe(true);
  });

  it('opens to nobody through a deleted role, even when a new role takes its key', async () => {
    db.role.findMany.mockResolvedValue([role('r-new', 'accountant')]);
    expect(await opens(['accountant', 'member'])).toBe(false);
  });

  it('asks the database nothing when no room is restricted', async () => {
    await roomsOpenByRole('ali', [{ ...finance, enterRoleIds: [] }, { ...finance, id: 'lobby', isPublic: true }]);
    expect(db.worldMember.findMany).not.toHaveBeenCalled();
    expect(db.role.findMany).not.toHaveBeenCalled();
  });
});

describe('canSeeRoom with "Who can enter"', () => {
  const none = new Set<string>();
  const member = new Set(['w']);
  const ali = { id: 'ali', isSuperAdmin: false };

  it('asks for a chosen role instead of membership', () => {
    expect(canSeeRoom(finance, ali, member, none)).toBe(false);
    expect(canSeeRoom(finance, ali, member, new Set(['finance']))).toBe(true);
  });

  it('always lets the owner and super admins in', () => {
    expect(canSeeRoom(finance, { id: 'owner', isSuperAdmin: false }, none, none)).toBe(true);
    expect(canSeeRoom(finance, { id: 'root', isSuperAdmin: true }, none, none)).toBe(true);
  });

  it('leaves a public room open to everyone, whatever is saved on it', () => {
    const open = { ...finance, isPublic: true, world: { ...world, isPublic: true, universe: { isPublic: true, ownerId: 'owner' } } };
    expect(canSeeRoom(open, null, none, none)).toBe(true);
  });

  it('keeps a private room with no chosen roles for every member, as before', () => {
    expect(canSeeRoom({ ...finance, enterRoleIds: [] }, ali, member, none)).toBe(true);
  });
});

describe('saving the choice', () => {
  const entry = (id: string, key: string): EntryRole => ({ id, key, name: key, color: '#000' });
  const offered = { roles: [entry('a', 'accountant'), entry('m', 'member'), entry('e', 'editor')], hidden: new Set(['secret']) };

  it('saves Member, or nothing, as every member', () => {
    expect(nextEnterRoleIds(['m'], ['a'], offered)).toEqual([]);
    expect(nextEnterRoleIds([], ['a'], offered)).toEqual([]);
    expect(nextEnterRoleIds(['a', 'm'], [], offered)).toEqual([]);
  });

  it('keeps the roles this person cannot see', () => {
    expect(nextEnterRoleIds(['a'], ['secret', 'e'], offered)).toEqual(['a', 'secret']);
  });

  it('refuses a role that is not offered to them', () => {
    expect(nextEnterRoleIds(['secret'], [], offered)).toBeNull();
    expect(nextEnterRoleIds(['elsewhere'], [], offered)).toBeNull();
  });
});
