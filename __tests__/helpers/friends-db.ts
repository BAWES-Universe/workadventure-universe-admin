import { Prisma } from '@prisma/client';

/** A small in-memory stand-in for the Prisma calls lib/friends.ts makes. */

export type FakeUser = { id: string; uuid: string; name: string | null; matrixChatId: string | null; isGuest: boolean };
export type FakeFriendship = {
  id: string;
  user1Id: string;
  user2Id: string;
  status: string;
  requestedById: string | null;
  reason?: string | null;
  createdAt: Date;
  acceptedAt: Date | null;
};

type BlockRow = { blockerId: string; blockedId: string; kind: string; createdAt: Date; device?: string | null; counts?: unknown; writtenAt?: Date };
type LiftRow = Omit<BlockRow, 'kind'>;
type HeldRow = { fromId: string; toId: string; createdAt: Date; reason?: string | null; ignored?: boolean };

export const db = {
  playerBlocks: [] as BlockRow[],
  held: [] as HeldRow[],
  lifts: [] as LiftRow[],
  users: [] as FakeUser[],
  friendships: [] as FakeFriendship[],
  preferences: [] as { userId: string; key: string; value: unknown }[],
  members: [] as {
    userId: string;
    worldId: string;
    worldName: string;
    universeName: string;
    /** Public unless a test says otherwise. */
    worldPublic?: boolean;
    universePublic?: boolean;
  }[],
  visits: [] as { userId: string; worldId: string; worldName: string; accessedAt: Date }[],
  rooms: [] as { universe: string; universeName: string; world: string; worldName: string; slug: string; name: string }[],
  met: [] as { user1Id: string; user2Id: string; playUri: string; metAt: Date }[],
  links: [] as { userId: string; code: string }[],
  visitCards: [] as { userId: string }[],
  reset() {
    this.playerBlocks.length = 0;
    this.held.length = 0;
    this.lifts.length = 0;
    this.rooms.length = 0;
    this.users.length = 0;
    this.friendships.length = 0;
    this.preferences.length = 0;
    this.members.length = 0;
    this.visits.length = 0;
    this.met.length = 0;
    this.links.length = 0;
    this.visitCards.length = 0;
  },
};

let nextId = 0;

type Where = Record<string, unknown>;

function matchValue(actual: unknown, expected: unknown): boolean {
  if (expected !== null && typeof expected === 'object' && !(expected instanceof Date)) {
    const e = expected as Record<string, unknown>;
    if ('in' in e) return (e.in as unknown[]).includes(actual);
    if ('not' in e) return actual !== e.not;
    if ('gte' in e) return (actual as Date) >= (e.gte as Date);
    if ('lt' in e) return (actual as Date) < (e.lt as Date);
    if ('lte' in e) return (actual as Date) <= (e.lte as Date);
  }
  return actual === expected;
}

function matches(row: Record<string, unknown>, where: Where): boolean {
  return Object.entries(where).every(([key, expected]) => {
    if (key === 'OR') return (expected as Where[]).some((w) => matches(row, w));
    return matchValue(row[key], expected);
  });
}

function pick<T extends Record<string, unknown>>(row: T, select?: Record<string, unknown>) {
  if (!select) return { ...row };
  const out: Record<string, unknown> = {};
  for (const key of Object.keys(select)) out[key] = row[key];
  return out;
}

export const fakePrisma = {
  user: {
    findFirst: jest.fn(async ({ where, select }: { where: Where; select?: Record<string, unknown> }) => {
      const user = db.users.find((u) => matches(u, where));
      return user ? pick(user, select) : null;
    }),
    findUnique: jest.fn(async ({ where, select }: { where: { uuid?: string; id?: string }; select?: Record<string, unknown> }) => {
      const user = db.users.find((u) => (where.uuid !== undefined ? u.uuid === where.uuid : u.id === where.id));
      return user ? pick(user, select) : null;
    }),
    findMany: jest.fn(async ({ where, take, select }: { where: Where; take?: number; select?: Record<string, { where?: unknown }> }) => {
      const { preferences, NOT, name, ...rest } = where as Where & {
        preferences?: { some: { key: string; value: { equals: unknown } } };
        NOT?: { preferences: { some: { key: string; value: { equals: unknown } } } };
        name?: { contains?: string; equals?: string; startsWith?: string };
      };
      let users = db.users.filter((u) => matches(u, rest));
      if (name?.contains !== undefined) users = users.filter((u) => (u.name ?? '').toLowerCase().includes(name.contains!.toLowerCase()));
      if (name?.equals !== undefined) users = users.filter((u) => (u.name ?? '').toLowerCase() === name.equals!.toLowerCase());
      if (name?.startsWith !== undefined) users = users.filter((u) => (u.name ?? '').toLowerCase().startsWith(name.startsWith!.toLowerCase()));
      if (preferences) {
        const { key, value } = preferences.some;
        users = users.filter((u) => db.preferences.some((p) => p.userId === u.id && p.key === key && p.value === value.equals));
      }
      if (NOT) {
        const { key, value } = NOT.preferences.some;
        users = users.filter((u) => !db.preferences.some((p) => p.userId === u.id && p.key === key && p.value === value.equals));
      }
      users = [...users].sort((a, b) => (a.name ?? '').localeCompare(b.name ?? ''));
      // Like the real query, only public worlds of public universes when the query asks for that
      const onlyPublic = !!select?.worldMemberships?.where;
      return users.slice(0, take ?? users.length).map((u) => ({
        ...u,
        worldMemberships: db.members
          .filter((m) => m.userId === u.id && (!onlyPublic || ((m.worldPublic ?? true) && (m.universePublic ?? true))))
          .map((m) => ({ world: { universe: { name: m.universeName } } })),
        preferences: db.preferences
          .filter((p) => p.userId === u.id && p.key.startsWith('people.'))
          .map((p) => ({ key: p.key, value: p.value })),
      }));
    }),
  },
  userPreference: {
    findMany: jest.fn(async ({ where }: { where: Where }) =>
      db.preferences.filter((p) => matches(p, where)).map((p) => ({ ...p }))),
    upsert: jest.fn(async ({ where, create, update }: {
      where: { userId_key: { userId: string; key: string } };
      create: { userId: string; key: string; value: unknown };
      update: { value: unknown };
    }) => {
      const existing = db.preferences.find((p) => p.userId === where.userId_key.userId && p.key === where.userId_key.key);
      if (existing) existing.value = update.value;
      else db.preferences.push({ ...create });
      return existing ?? create;
    }),
    updateMany: jest.fn(async ({ where, data }: { where: { userId: string; key: string; value: { equals: unknown } }; data: { value: unknown } }) => {
      const found = db.preferences.filter((p) => p.userId === where.userId && p.key === where.key && p.value === where.value.equals);
      for (const row of found) row.value = data.value;
      return { count: found.length };
    }),
    createMany: jest.fn(async ({ data }: { data: { userId: string; key: string; value: unknown }[] }) => {
      const fresh = data.filter((row) => !db.preferences.some((p) => p.userId === row.userId && p.key === row.key));
      db.preferences.push(...fresh.map((row) => ({ ...row })));
      return { count: fresh.length };
    }),
  },
  worldMember: {
    findMany: jest.fn(async ({ where }: { where: Where }) =>
      db.members.filter((m) => matches(m, where)).map((m) => ({ userId: m.userId, worldId: m.worldId, world: { name: m.worldName } }))),
  },
  room: {
    findMany: jest.fn(async ({ where }: { where: { OR: { slug: string; world: { slug: string; universe: { slug: string } } }[] } }) =>
      db.rooms
        .filter((r) => where.OR.some((w) => w.slug === r.slug && w.world.slug === r.world && w.world.universe.slug === r.universe))
        .map((r) => ({ slug: r.slug, name: r.name, world: { slug: r.world, name: r.worldName, universe: { slug: r.universe, name: r.universeName } } }))),
  },
  roomAccess: {
    groupBy: jest.fn(async ({ where }: { where: Where }) => {
      const latest = new Map<string, Date>();
      for (const v of db.visits.filter((visit) => matches(visit, where))) {
        const seen = latest.get(v.userId);
        if (!seen || v.accessedAt > seen) latest.set(v.userId, v.accessedAt);
      }
      return [...latest].map(([userId, accessedAt]) => ({ userId, _max: { accessedAt } }));
    }),
    findMany: jest.fn(async ({ where }: { where: Where }) =>
      db.visits.filter((v) => matches(v, where)).map((v) => ({ userId: v.userId, worldId: v.worldId, world: { name: v.worldName } }))),
  },
  friendship: {
    findUnique: jest.fn(async ({ where }: { where: { user1Id_user2Id: { user1Id: string; user2Id: string } } }) => {
      const row = db.friendships.find((f) => matches(f, where.user1Id_user2Id));
      return row ? { ...row } : null;
    }),
    findMany: jest.fn(async ({ where }: { where: Where }) => db.friendships.filter((f) => matches(f, where)).map((f) => ({ ...f }))),
    count: jest.fn(async ({ where }: { where: Where }) => db.friendships.filter((f) => matches(f, where)).length),
    create: jest.fn(async ({ data }: { data: Omit<FakeFriendship, 'id' | 'createdAt' | 'acceptedAt'> }) => {
      if (db.friendships.some((f) => f.user1Id === data.user1Id && f.user2Id === data.user2Id)) {
        throw new Prisma.PrismaClientKnownRequestError('Unique constraint failed', { code: 'P2002', clientVersion: 'test' });
      }
      const row = { id: `f${++nextId}`, createdAt: new Date(Date.now() + nextId), acceptedAt: null, reason: null, ...data };
      db.friendships.push(row);
      return { ...row };
    }),
    update: jest.fn(async ({ where, data }: { where: { id: string }; data: Partial<FakeFriendship> }) => {
      const row = db.friendships.find((f) => f.id === where.id)!;
      Object.assign(row, data);
      return { ...row };
    }),
    createMany: jest.fn(async ({ data }: { data: Omit<FakeFriendship, 'id' | 'createdAt'>[] }) => {
      const fresh = data.filter((one) => !db.friendships.some((f) => f.user1Id === one.user1Id && f.user2Id === one.user2Id));
      for (const one of fresh) db.friendships.push({ id: `f${++nextId}`, createdAt: new Date(Date.now() + nextId), ...one });
      return { count: fresh.length };
    }),
    updateMany: jest.fn(async ({ where, data }: { where: Where; data: Partial<FakeFriendship> }) => {
      const rows = db.friendships.filter((f) => matches(f, where));
      for (const row of rows) Object.assign(row, data);
      return { count: rows.length };
    }),
    deleteMany: jest.fn(async ({ where }: { where: Where }) => {
      const before = db.friendships.length;
      const keep = db.friendships.filter((f) => !matches(f, where));
      db.friendships.length = 0;
      db.friendships.push(...keep);
      return { count: before - keep.length };
    }),
  },
  personMet: {
    findMany: jest.fn(async ({ where, orderBy, skip = 0, take }: { where: Where; orderBy?: object; skip?: number; take?: number }) => {
      const rows = db.met.filter((m) => matches(m, where)).map((m) => ({ ...m }));
      if (orderBy) rows.sort((a, b) => b.metAt.getTime() - a.metAt.getTime());
      return rows.slice(skip, take === undefined ? undefined : skip + take);
    }),
    createMany: jest.fn(async ({ data }: { data: { user1Id: string; user2Id: string; playUri: string; metAt: Date }[] }) => {
      const fresh = data.filter((one) => !db.met.some((m) => m.user1Id === one.user1Id && m.user2Id === one.user2Id));
      db.met.push(...fresh.map((one) => ({ ...one })));
      return { count: fresh.length };
    }),
    updateMany: jest.fn(async ({ where, data }: { where: Where; data: { playUri: string; metAt: Date } }) => {
      const rows = db.met.filter((m) => matches(m, where));
      for (const row of rows) Object.assign(row, data);
      return { count: rows.length };
    }),
    deleteMany: jest.fn(async ({ where }: { where: Where }) => {
      const before = db.met.length;
      const keep = db.met.filter((m) => !matches(m, where));
      db.met.length = 0;
      db.met.push(...keep);
      return { count: before - keep.length };
    }),
  },
  friendLink: {
    findUnique: jest.fn(async ({ where }: { where: { userId?: string; code?: string } }) => {
      const row = db.links.find((l) => (where.userId !== undefined ? l.userId === where.userId : l.code === where.code));
      return row ? { ...row } : null;
    }),
    create: jest.fn(async ({ data }: { data: { userId: string; code: string } }) => {
      db.links.push({ ...data });
      return { ...data };
    }),
  },
  visitCard: {
    findMany: jest.fn(async ({ where }: { where: Where }) => db.visitCards.filter((card) => matches(card, where))),
    findUnique: jest.fn(async ({ where }: { where: { userId: string } }) =>
      db.visitCards.find((card) => card.userId === where.userId) ?? null),
  },
  playerBlock: {
    findFirst: jest.fn(async ({ where }: { where: Where }) => db.playerBlocks.find((b) => matches(b, where)) ?? null),
    findMany: jest.fn(async ({ where }: { where: Where }) => db.playerBlocks.filter((b) => matches(b, where))),
    upsert: jest.fn(async ({ where, create, update }: { where: { blockerId_blockedId_kind: Where }; create: Omit<BlockRow, 'createdAt'>; update?: Partial<BlockRow> }) => {
      const found = db.playerBlocks.find((b) => matches(b, where.blockerId_blockedId_kind));
      if (found) return Object.assign(found, update);
      const row = { createdAt: new Date(), device: null, counts: {}, writtenAt: new Date(), ...create };
      db.playerBlocks.push(row);
      return row;
    }),
    deleteMany: jest.fn(async ({ where }: { where: Where }) => remove(db.playerBlocks, where)),
  },
  playerBlockLift: {
    findMany: jest.fn(async ({ where }: { where: Where }) => db.lifts.filter((l) => matches(l, where))),
    upsert: jest.fn(async ({ where, create, update }: { where: { blockerId_blockedId: Where }; create: LiftRow; update: Partial<LiftRow> }) => {
      const found = db.lifts.find((l) => matches(l, where.blockerId_blockedId));
      if (found) return Object.assign(found, update);
      db.lifts.push({ ...create });
      return create;
    }),
    deleteMany: jest.fn(async ({ where }: { where: Where }) => remove(db.lifts, where)),
  },
  heldFriendRequest: {
    findUnique: jest.fn(async ({ where }: { where: { fromId_toId: Where } }) => db.held.find((h) => matches(h, where.fromId_toId)) ?? null),
    findMany: jest.fn(async ({ where }: { where: Where }) => db.held.filter((h) => matches(h, where)).map((h) => ({ ...h }))),
    count: jest.fn(async ({ where }: { where: Where }) => db.held.filter((h) => matches(h, where)).length),
    create: jest.fn(async ({ data }: { data: Omit<HeldRow, 'createdAt'> }) => {
      const row = { createdAt: new Date(), reason: null, ...data };
      db.held.push(row);
      return row;
    }),
    upsert: jest.fn(async ({ where, create }: { where: { fromId_toId: Where }; create: HeldRow }) => {
      const found = db.held.find((h) => matches(h, where.fromId_toId));
      if (found) return found;
      db.held.push({ ...create });
      return create;
    }),
    updateMany: jest.fn(async ({ where, data }: { where: Where; data: Partial<HeldRow> }) => {
      const rows = db.held.filter((h) => matches(h, where));
      for (const row of rows) Object.assign(row, data);
      return { count: rows.length };
    }),
    deleteMany: jest.fn(async ({ where }: { where: Where }) => remove(db.held, where)),
  },
  // Only the locks are sent raw: one fake database has nothing to take turns with.
  $executeRaw: jest.fn(async () => 0),
  $queryRaw: jest.fn(async (_sql: TemplateStringsArray, ids: { values: string[] }) =>
    db.users.filter((u) => ids.values.includes(u.id)).map((u) => ({ id: u.id }))),
  $transaction: jest.fn(async (writes: Promise<unknown>[] | ((db: unknown) => Promise<unknown>)): Promise<unknown> =>
    typeof writes === 'function' ? writes(fakePrisma) : Promise.all(writes)),
};

function remove<T extends object>(rows: T[], where: Where) {
  const keep = rows.filter((row) => !matches(row as Record<string, unknown>, where));
  const count = rows.length - keep.length;
  rows.length = 0;
  rows.push(...keep);
  return { count };
}

export function addUser(id: string, name: string, extra: Partial<FakeUser> = {}): FakeUser {
  const user = { id, uuid: `uuid-${id}`, name, matrixChatId: `@${id}:chat`, isGuest: false, ...extra };
  db.users.push(user);
  return user;
}
