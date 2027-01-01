/**
 * @jest-environment node
 */

jest.mock('@/lib/db', () => ({
  prisma: {
    ban: { findMany: jest.fn(async () => []) }, worldMember: { findMany: jest.fn() },
    role: { findMany: jest.fn() },
    room: { findMany: jest.fn() },
    user: { findUnique: jest.fn() },
  },
}));

import { prisma } from '@/lib/db';
import { isLockedOut, lockedRoomCounts, lockedRooms, nextEnterRoleIds, roomsOpenByRole, type EntryRole } from '@/lib/room-entry';
import { keyForName } from '@/lib/universe-route';
import { flag } from '@/lib/permissions';
import { canSeeRoom } from '@/lib/room-visibility';

const db = prisma as unknown as {
  worldMember: { findMany: jest.Mock };
  role: { findMany: jest.Mock };
  room: { findMany: jest.Mock };
  user: { findUnique: jest.Mock };
};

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

  it('keeps a hidden role when the last visible one is unticked, and only Member opens the room to everyone', () => {
    expect(nextEnterRoleIds([], ['a', 'secret'], offered)).toEqual(['secret']);
    expect(nextEnterRoleIds(['m'], ['a', 'secret'], offered)).toEqual([]);
  });

  it('refuses a role that is not offered to them', () => {
    expect(nextEnterRoleIds(['secret'], [], offered)).toBeNull();
    expect(nextEnterRoleIds(['elsewhere'], [], offered)).toBeNull();
  });
});

describe('rooms kept out of lists and lookups', () => {
  /** Ali's tags in the world: the first query asks for roles, the second whether they edit its rooms. */
  const ali = (...tags: string[]) =>
    db.worldMember.findMany.mockImplementation(async ({ where }: { where: { tags?: { hasSome: string[] } } }) =>
      where.tags ? (where.tags.hasSome.some((tag) => tags.includes(tag)) ? [{ worldId: 'w' }] : []) : tagged(...tags),
    );
  const lockedFor = async (viewer: Parameters<typeof lockedRooms>[0]) => [...(await lockedRooms(viewer, { id: 'finance' }))];

  beforeEach(() => db.room.findMany.mockResolvedValue([finance]));

  it('keeps a restricted room from members without a listed role and from nobody signed in', async () => {
    ali('member');
    expect(await lockedFor({ id: 'ali' })).toEqual(['finance']);
    expect(await lockedFor(null)).toEqual(['finance']);
  });

  it('shows it to a listed role, the world’s editors, the owner and super admins', async () => {
    ali('accountant', 'member');
    expect(await lockedFor({ id: 'ali' })).toEqual([]);
    ali('editor', 'member');
    expect(await lockedFor({ id: 'ali' })).toEqual([]);
    expect(await lockedFor({ id: 'owner' })).toEqual([]);
    expect(await lockedFor({ id: 'root', isSuperAdmin: true })).toEqual([]);
  });

  it('refuses an editor without a listed role what the door refuses, though the lists still name the room to them', async () => {
    ali('editor', 'member');
    expect(await lockedFor({ id: 'ali' })).toEqual([]);
    expect(await isLockedOut('ali', 'finance')).toBe(true);
    ali('accountant', 'editor');
    expect(await isLockedOut('ali', 'finance')).toBe(false);
  });

  it('counts what each world keeps from them, so a room count tells of no room they are not shown', async () => {
    ali('member');
    expect(await lockedRoomCounts({ id: 'ali' }, { worlds: ['w'] })).toEqual(new Map([['w', 1]]));
    ali('accountant', 'member');
    expect(await lockedRoomCounts({ id: 'ali' }, { worlds: ['w'] })).toEqual(new Map());
    expect(await lockedRoomCounts({ id: 'root', isSuperAdmin: true }, { worlds: ['w'] })).toEqual(new Map());
  });

  it('only ever looks at rooms open to chosen roles, so other rooms stay as they were', async () => {
    db.room.findMany.mockResolvedValue([]);
    expect(await isLockedOut('ali', 'lobby')).toBe(false);
    expect(db.room.findMany.mock.calls[0][0].where).toEqual({ AND: [{ id: 'lobby' }, { isPublic: false, enterRoleIds: { isEmpty: false } }] });
    expect(db.worldMember.findMany).not.toHaveBeenCalled();
  });
});

describe('role keys', () => {
  it('never gives a custom role the key the game knows a Brick by', () => {
    expect(keyForName('Bot', new Set())).toBe('bot-2');
    expect(keyForName('Voice Bot', new Set())).toBe('voice-bot-2');
  });
});
