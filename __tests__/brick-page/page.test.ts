import { prisma } from '@/lib/db';
import { forViewer } from '@/lib/brick-page/read';
import { change } from '@/lib/brick-page/write';
import { decide } from '@/lib/brick-thanks/service';

jest.mock('@/lib/db', () => ({ prisma: {
  bot: { findFirst: jest.fn(), findMany: jest.fn() }, user: { findUnique: jest.fn() },
  brickHelp: { findMany: jest.fn(), findFirst: jest.fn(), updateMany: jest.fn() },
  friendship: { findUnique: jest.fn(), findMany: jest.fn() }, playerBlock: { findFirst: jest.fn(), findMany: jest.fn() },
  ban: { findFirst: jest.fn() },
  libraryItem: { findMany: jest.fn() }, $queryRaw: jest.fn(), $transaction: jest.fn(),
} }));
jest.mock('@/lib/friends', () => ({ orderedPair: (a: string, b: string) => ({ user1Id: a, user2Id: b }) }));
jest.mock('@/lib/brick-met', () => ({ isTakenOff: async () => false, standingMeeting: async () => ({ place: null }) }));
jest.mock('@/lib/brick-visit', () => ({ whereIsBrick: async () => null }));
jest.mock('@/lib/moderation', () => ({}));
jest.mock('@/lib/roles', () => ({}));
jest.mock('@/lib/bot-room-access', () => ({}));
jest.mock('@/lib/bot-access', () => ({}));
jest.mock('@/lib/permissions', () => ({}));
jest.mock('@/lib/discover', () => ({ MAX_COPY_DEPTH: 100 }));
jest.mock('@/lib/artifact-service', () => ({ requireMayOpen: async () => ({ seesLatest: false }) }));
jest.mock('@/lib/library-service', () => ({ libraryAccess: async (_: string, viewer: string) => viewer === 'member' }));
jest.mock('@/lib/artifact-picture', () => ({ pictureKeyFor: (key: string) => 'card/' + key }));
jest.mock('@/lib/artifact-storage', () => ({ artifactFiles: { urlFor: (key: string) => '/public/' + key } }));
jest.mock('@/lib/artifacts', () => ({}));

const db = jest.mocked(prisma);
const stamp = new Date('2026-12-01T12:00:00Z');
const privateText = 'UNSEEN PRIVATE WORDS';
const card = (id: string, visibility = 'visible', ownerId = 'sky') => ({
  id, name: id, ownerId, owner: { name: ownerId, isGuest: false }, enabled: true, description: 'Public line',
  createdAt: stamp, brickPageSettings: { visibility, hiddenSkills: [] as string[] },
  chat: privateText, files: privateText, memory: privateText, goals: privateText, jobResult: privateText,
});
const help = (id: string, botId = 'scout') => ({
  id, botId, kind: 'page', giverId: 'river', giver: { name: 'River' }, hidden: false, thankedAt: stamp,
  revokedAt: null as Date | null, learnerId: null as string | null, topic: null as string | null, title: null as string | null,
});
let bricks: ReturnType<typeof card>[];
let rows: ReturnType<typeof help>[];
let work: { id: string; version: number; kind: string; title: string; fileKey: string }[];
const read = (id = 'scout', viewer = 'visitor') => forViewer(viewer).page(id);

// Prisma's delegates return PrismaPromise and project a different type for each select.
// Keep fixture casts local to the delegates so page data is checked at its real type.
beforeEach(() => {
  jest.resetAllMocks();
  bricks = [card('scout'), card('moss', 'onlyMe')];
  rows = [];
  work = [];
  db.bot.findFirst.mockImplementation((async ({ where }: { where: { id: string } }) =>
    bricks.find(b => b.id === where.id) ?? null) as never);
  db.bot.findMany.mockImplementation((async ({ where }: { where: { owner?: object } }) => where.owner ? bricks : []) as never);
  db.playerBlock.findMany.mockResolvedValue([]);
  db.friendship.findMany.mockResolvedValue([]);
  db.user.findUnique.mockResolvedValue({ uuid: 'viewer', isGuest: false } as never);
  db.brickHelp.findMany.mockImplementation((async ({ where }: { where: { OR: { botId: string }[] } }) =>
    rows.filter(r => r.botId === where.OR[0].botId || r.learnerId === where.OR[0].botId)) as never);
  db.$queryRaw.mockImplementation((async (sql: { text?: string }) => sql.text ? work :
    [{ id: 'team', teamId: 'team-only', title: 'Team copy', kind: 'page', version: 1 }]) as never);
  db.libraryItem.findMany.mockResolvedValue([{ universeId: 'team-only' }] as never);
  db.$transaction.mockImplementation((async (fn: (arg: unknown) => unknown) => fn(db)) as never);
});

test('missing, empty, Only me, blocked and non-friend viewers get the identical null', async () => {
  expect(await read('missing')).toBeNull();
  expect(await read()).toBeNull();
  expect((await read('scout', 'sky'))?.own).toBe(true);
  rows = [help('one'), help('two', 'moss')];
  expect(await read('moss')).toBeNull();
  db.playerBlock.findFirst.mockResolvedValue({ blockerId: 'sky' } as never);
  expect(await read()).toBeNull();
  db.playerBlock.findFirst.mockResolvedValue(null);
  bricks[0].brickPageSettings.visibility = 'friends';
  expect(await read()).toBeNull();
  db.friendship.findUnique.mockResolvedValue({ status: 'accepted' } as never);
  expect((await read())?.thanks).toBe(1);
});

test('a visitor receives only allowlisted fields and the current publication. Membership adds one copy', async () => {
  work = [{ id: 'work', version: 2, title: 'Shown', kind: 'app', fileKey: 'published' }];
  const page = await read();
  expect(page).toEqual({
    id: 'scout', name: 'scout', description: 'Public line', ownerName: 'sky', since: stamp.toISOString(),
    own: false, madeCount: 0, thanks: 0, people: 0, skills: [], helped: [],
    work: [{ id: 'work', version: 2, title: 'Shown', kind: 'app', picture: '/public/card/published' }],
  });
  expect(JSON.stringify(page)).not.toContain(privateText);
  expect((await read('scout', 'member'))?.work).toHaveLength(2);
  work = [];
  expect(await read()).toBeNull();
});

test('one hide on the Brick also hides on the person without changing totals, and an invisible Brick contributes nothing', async () => {
  rows = [help('one'), help('two', 'moss'), help('three')];
  db.brickHelp.updateMany.mockImplementation((async () => { rows[0].hidden = true; return { count: 1 }; }) as never);
  expect(await change('visitor', { id: 'scout', lineId: 'one', hidden: true })).toBe(false);
  expect(await change('sky', { id: 'scout', lineId: 'one', hidden: true })).toBe(true);
  expect((await read())?.helped.map(l => l.id)).toEqual(['three']);
  expect((await read('scout', 'sky'))?.helped[0].hidden).toBe(true);
  const record = await forViewer('visitor').person('sky-uuid');
  expect(record.bricks).toEqual([{ id: 'scout', name: 'scout', thanks: 2 }]);
  expect(record.helped.map(l => l.id)).toEqual(['three']);
  expect([record.thanks, record.people]).toEqual([2, 1]);
  rows[2].revokedAt = stamp;
  expect((await read())?.thanks).toBe(1);
});

test('only a lesson actually shared with another person contributes. Hide removes the skill row', async () => {
  bricks.push(card('echo', 'visible', 'river'));
  rows = [help('one')];
  expect((await read())?.skills).toEqual([]);
  rows.push({ ...help('lesson'), kind: 'skill', learnerId: 'echo', topic: 'price-menu' });
  expect((await read())?.skills).toEqual([{ id: 'taught:price-menu', topic: 'price-menu', taught: 1 }]);
  expect((await read('echo'))?.skills[0].from).toBe('scout');
  bricks[0].brickPageSettings.hiddenSkills.push('taught:price-menu');
  expect((await read())?.skills).toEqual([]);
  bricks[2].brickPageSettings.visibility = 'onlyMe';
  expect((await read())?.thanks).toBe(1);
});

test('only the recipient can thank once for the line previewed, never self, and withdrawal is final', async () => {
  const preview = { brick: 'Scout', owner: 'Sky', person: 'River' };
  const input = { id: 'one', action: 'thank' as const, preview };
  const row = { artifactId: 'made', bot: { name: 'Scout', ownerId: 'sky', owner: { name: 'Sky' } }, giver: { name: 'River' } };
  db.brickHelp.findFirst.mockResolvedValue(row as never);
  expect(await decide('sky', input)).toBe(false);
  expect(await decide('river', { ...input, preview: { ...preview, person: 'Old name' } })).toBe(false);
  db.brickHelp.updateMany.mockResolvedValueOnce({ count: 1 }).mockResolvedValueOnce({ count: 0 }).mockResolvedValueOnce({ count: 1 });
  expect(await decide('river', input)).toBe(true);
  expect(await decide('river', input)).toBe(false);
  expect(db.brickHelp.updateMany).toHaveBeenCalledWith(expect.objectContaining({
    where: expect.objectContaining({ giverId: 'river', thankedAt: null, revokedAt: null }),
  }));
  expect(await decide('river', { id: 'one', action: 'undo' })).toBe(true);
  expect(db.brickHelp.updateMany).toHaveBeenLastCalledWith({
    where: { id: 'one', giverId: 'river', revokedAt: null, thankedAt: { not: null } }, data: { revokedAt: expect.any(Date) },
  });
});

test('a long record is read in batches and shown one page at a time, with every line counted', async () => {
  const at = (n: number) => String(n).padStart(3, '0');
  rows = Array.from({ length: 130 }, (_, i) => ({ ...help(at(i)), thankedAt: new Date(+stamp + i * 1000) }));
  db.brickHelp.findMany.mockImplementation((async ({ where, take }: { where: { id?: { gt: string } }; take: number }) =>
    rows.filter(r => !where.id || r.id > where.id.gt).slice(0, take)) as never);
  const page = await read();
  expect([page?.thanks, page?.people, page?.helped.length]).toEqual([130, 1, 30]);
  expect(page?.helped[0].id).toBe('129');
  expect(db.brickHelp.findMany).toHaveBeenCalledTimes(2);
  expect(db.playerBlock.findMany).toHaveBeenCalledTimes(1);
});

test('someone blocked in either direction drops out of the lines and the totals', async () => {
  rows = [help('one'), { ...help('two'), giverId: 'lake', giver: { name: 'Lake' } }];
  db.playerBlock.findMany.mockResolvedValue([{ blockerId: 'lake', blockedId: 'visitor' }] as never);
  const page = await read();
  expect([page?.thanks, page?.helped.map(l => l.id)]).toEqual([1, ['one']]);
});

test('a taught skill carries its checked name', async () => {
  bricks.push(card('echo', 'visible', 'river'));
  rows = [{ ...help('lesson'), kind: 'skill', learnerId: 'echo', topic: 'custom', title: 'Fold a paper crane' }];
  expect((await read())?.skills).toEqual([{ id: 'taught:custom:Fold a paper crane', topic: 'custom', title: 'Fold a paper crane', taught: 1 }]);
  expect((await read('echo'))?.skills).toMatchObject([{ title: 'Fold a paper crane', from: 'scout' }]);
});
