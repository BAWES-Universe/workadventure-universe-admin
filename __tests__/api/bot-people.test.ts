import { NextRequest } from 'next/server';
import { GET } from '@/app/api/bots/[id]/people/route';
import { POST } from '@/app/api/bots/[id]/people/ask/route';
import { addUser, db, fakePrisma } from '../helpers/friends-db';
import { wokaTexturesForMany } from '@/lib/woka-avatar';
import { visibleStamps } from '@/lib/passport';
import { notifyFriendRequest } from '@/lib/push-messages';
import { tellGameFriendsChanged } from '@/lib/friends-game';
import { applyFriendAction, cleanReason, findAccount, listFriends } from '@/lib/friends';

jest.mock('@/lib/db', () => {
  const { fakePrisma, db } = jest.requireActual('../helpers/friends-db');
  return {
    prisma: {
      ...fakePrisma,
      bot: { findUnique: jest.fn(async ({ where }: { where: { id: string } }) => (where.id === 'brick-1' ? { id: 'brick-1' } : null)) },
      user: {
        ...fakePrisma.user,
        findFirst: jest.fn(async ({ where }: { where: { OR: [{ uuid: string }, { email: string }] } }) =>
          db.users.find((u: { uuid: string }) => u.uuid === where.OR[0].uuid) ?? null),
        findMany: jest.fn(async (args: { where: { uuid?: { in: string[] } } }) => {
          const wanted = args.where.uuid?.in;
          if (!wanted) return fakePrisma.user.findMany(args);
          return db.users.filter((u: { uuid: string; isGuest: boolean }) => wanted.includes(u.uuid) && !u.isGuest);
        }),
      },
      visitCard: {
        findMany: jest.fn(async () => [
          {
            userId: 'l',
            bio: ' Lighting designer. ',
            links: [{ label: 'Site', url: 'https://lina.example' }, { label: 'Bad', url: 'javascript:alert(1)' }],
          },
        ]),
      },
    },
  };
});
jest.mock('@/lib/push-messages', () => ({ notifyFriendRequest: jest.fn(), notifyFriendAccepted: jest.fn() }));
jest.mock('@/lib/woka-avatar', () => ({ wokaTexturesForMany: jest.fn() }));
// Who may see a passport is its own rule, tested with it; here it says what this asker is shown.
jest.mock('@/lib/passport', () => ({ visibleStamps: jest.fn() }));
jest.mock('@/lib/friends-game', () => ({ tellGameFriendsChanged: jest.fn() }));

const TOKEN = 'test-admin-token';
// Held by other services too: it must not be able to read or send as a player
const BOT_TOKEN = 'test-service-token';

async function lookUp(q: string, userId = 'uuid-a', botId = 'brick-1', token = TOKEN, uuid?: string) {
  const url = `http://localhost:3333/api/bots/${botId}/people?${new URLSearchParams({ userId, q, ...(uuid ? { uuid } : {}) })}`;
  const res = await GET(new NextRequest(url, { headers: { Authorization: `Bearer ${token}` } }), {
    params: Promise.resolve({ id: botId }),
  });
  return { status: res.status, body: await res.json() };
}

function row(a: string, b: string, status: string, requestedById: string) {
  const [user1Id, user2Id] = a < b ? [a, b] : [b, a];
  db.friendships.push({ id: `${a}${b}`, user1Id, user2Id, status, requestedById, reason: null, createdAt: new Date(), acceptedAt: null });
}

describe('GET /api/bots/:id/people', () => {
  const env = { admin: process.env.ADMIN_API_TOKEN, bot: process.env.BOT_SERVICE_TOKEN };
  beforeAll(() => { process.env.ADMIN_API_TOKEN = TOKEN; process.env.BOT_SERVICE_TOKEN = BOT_TOKEN; });
  afterAll(() => { process.env.ADMIN_API_TOKEN = env.admin; process.env.BOT_SERVICE_TOKEN = env.bot; });

  beforeEach(() => {
    db.reset();
    jest.clearAllMocks();
    jest.mocked(wokaTexturesForMany).mockResolvedValue(new Map());
    jest.mocked(visibleStamps).mockResolvedValue([]);
    addUser('a', 'Adam');
    addUser('l', 'Lina');
    addUser('g', 'Guest', { isGuest: true });
  });

  it('takes the game credential and signed-in askers only', async () => {
    expect((await lookUp('Lina', 'uuid-a', 'brick-1', 'wrong')).status).toBe(401);
    expect((await lookUp('Lina', 'uuid-a', 'brick-1', BOT_TOKEN)).status).toBe(401);
    expect(await lookUp('Lina', 'uuid-g')).toEqual({ status: 403, body: { error: 'sign_in_required' } });
    expect((await lookUp('Lina', 'uuid-a', 'other')).status).toBe(404);
    expect(await lookUp('L')).toEqual({ status: 400, body: { error: 'query_length' } });
    expect(fakePrisma.friendship.findMany).not.toHaveBeenCalled();
  });

  it('gives what their profile shows the asker, and nothing that opens a chat', async () => {
    db.members.push({ userId: 'a', worldId: 'w1', worldName: 'Sunset Studio', universeName: 'U' });
    db.members.push({ userId: 'l', worldId: 'w1', worldName: 'Sunset Studio', universeName: 'U' });
    jest.mocked(visibleStamps).mockResolvedValue([
      { worldId: 'w2', world: 'Harbour Hall', universe: { id: 'u', name: 'U' }, visits: 3, since: '' },
      { worldId: 'w1', world: 'Sunset Studio', universe: { id: 'u', name: 'U' }, visits: 3, since: '' },
    ]);
    const { body } = await lookUp('lin');
    expect(visibleStamps).toHaveBeenCalledWith('a', 'l', expect.any(Number));
    expect(body).toEqual({
      more: false,
      people: [
        {
          uuid: 'uuid-l',
          name: 'Lina',
          look: [],
          sharedWorld: 'Sunset Studio',
          bio: 'Lighting designer.',
          links: [{ label: 'Site', url: 'https://lina.example' }],
          places: ['Harbour Hall', 'Sunset Studio'],
          relationship: 'none',
          canAsk: true,
          noteSent: false,
        },
      ],
    });
    expect(JSON.stringify(body)).not.toContain('@l:chat');
  });

  it('never names a shared world they do not show the asker, member of it or not', async () => {
    db.members.push({ userId: 'a', worldId: 'w1', worldName: 'Back Room', universeName: 'U' });
    db.members.push({ userId: 'l', worldId: 'w1', worldName: 'Back Room', universeName: 'U' });
    const { body } = await lookUp('Lina');
    expect(body.people[0]).toMatchObject({ sharedWorld: null, places: [] });
    expect(JSON.stringify(body)).not.toContain('Back Room');
  });

  it('narrows to the one already picked, under the same rules', async () => {
    addUser('2', 'Lina B');
    expect((await lookUp('Lina', 'uuid-a', 'brick-1', TOKEN, 'uuid-2')).body.people).toMatchObject([{ uuid: 'uuid-2' }]);
    row('a', '2', 'blocked', '2');
    expect((await lookUp('Lina', 'uuid-a', 'brick-1', TOKEN, 'uuid-2')).body).toEqual({ people: [], more: false });
  });

  it('finds the picked one by id alone, whatever their name reads as now', async () => {
    const { body } = await lookUp('Lina Before She Renamed Herself '.repeat(4), 'uuid-a', 'brick-1', TOKEN, 'uuid-l');
    expect(body.people).toMatchObject([{ uuid: 'uuid-l', name: 'Lina' }]);
  });

  it('reaches the exact name past a long list of names that only contain it', async () => {
    for (let at = 0; at < 30; at++) addUser(`x${at}`, `Aa Lina ${at}`);
    const { body } = await lookUp('Lina');
    expect(body.people[0]).toMatchObject({ uuid: 'uuid-l', name: 'Lina' });
  });

  it('reaches a name that starts with the words past a long list that only contains them', async () => {
    for (let at = 0; at < 30; at++) addUser(`x${at}`, `Aa Lina ${at}`);
    addUser('b', 'Lina Brown');
    const { body } = await lookUp('Lina');
    expect(body.people.slice(0, 2).map((person: { name: string }) => person.name)).toEqual(['Lina', 'Lina Brown']);
  });

  it('says when words are already waiting with them, after "Not now" too', async () => {
    row('a', 'l', 'pending', 'a');
    expect((await lookUp('Lina')).body.people[0]).toMatchObject({ relationship: 'request_sent', noteSent: false });
    db.friendships[0].reason = 'Hi';
    expect((await lookUp('Lina')).body.people[0].noteSent).toBe(true);
    db.friendships[0].status = 'ignored';
    expect((await lookUp('Lina')).body.people[0]).toMatchObject({ relationship: 'request_sent', noteSent: true });
  });

  it('reads a held request with words like any other waiting one, while the Block stands', async () => {
    const block = () => db.playerBlocks.push({ blockerId: 'l', blockedId: 'a', kind: 'requests', createdAt: new Date() });
    block();
    db.held.push({ fromId: 'a', toId: 'l', createdAt: new Date(), reason: null });
    expect((await lookUp('Lina')).body.people[0]).toMatchObject({ relationship: 'request_sent', noteSent: false, canAsk: false });
    db.held[0].reason = 'Hi';
    expect((await lookUp('Lina')).body.people[0].noteSent).toBe(true);
    // Lifted, the words have not gone: asking is on offer again
    db.playerBlocks.length = 0;
    expect((await lookUp('Lina')).body.people[0]).toMatchObject({ relationship: 'request_sent', noteSent: false });
  });

  it('finds whoever asked you, Find me by name off and after "Not now" too, unless one of you blocks', async () => {
    db.preferences.push({ userId: 'l', key: 'people.findableByName', value: false });
    for (const waiting of [
      () => row('a', 'l', 'ignored', 'l'),
      () => db.held.push({ fromId: 'l', toId: 'a', createdAt: new Date(), reason: 'Hi' }),
    ]) {
      db.friendships.length = 0;
      db.held.length = 0;
      db.playerBlocks.length = 0;
      waiting();
      expect((await lookUp('Lina')).body.people).toMatchObject([{ uuid: 'uuid-l', relationship: 'request_received', canAsk: false }]);
      expect((await lookUp('Lina', 'uuid-a', 'brick-1', TOKEN, 'uuid-l')).body.people).toHaveLength(1);
      db.playerBlocks.push({ blockerId: 'a', blockedId: 'l', kind: 'requests', createdAt: new Date() });
      expect((await lookUp('Lina')).body.people).toEqual([]);
      // The People list's Block is the pair's own row
      db.playerBlocks.length = 0;
      db.friendships.length = 0;
      row('a', 'l', 'blocked', 'a');
      expect((await lookUp('Lina')).body.people).toEqual([]);
    }
  });

  it('answers the same for blocked either way, not findable by name, and nobody', async () => {
    const nobody = { status: 200, body: { people: [], more: false } };
    expect(await lookUp('Nour')).toEqual(nobody);
    row('a', 'l', 'blocked', 'l');
    expect(await lookUp('Lina')).toEqual(nobody);
    db.friendships.length = 0;
    row('a', 'l', 'blocked', 'a');
    expect(await lookUp('Lina')).toEqual(nobody);
    db.friendships.length = 0;
    db.preferences.push({ userId: 'l', key: 'people.findableByName', value: false });
    expect(await lookUp('Lina')).toEqual(nobody);
  });

  it('still finds your own friend who turned Find me by name off', async () => {
    row('a', 'l', 'accepted', 'a');
    db.preferences.push({ userId: 'l', key: 'people.findableByName', value: false });
    const { body } = await lookUp('Lina');
    expect(body.people).toMatchObject([{ uuid: 'uuid-l', relationship: 'friends', canAsk: false }]);
  });

  it('does not offer to ask someone who takes no requests from you', async () => {
    db.preferences.push({ userId: 'l', key: 'people.friendRequestsFrom', value: 'nobody' });
    expect((await lookUp('Lina')).body.people[0].canAsk).toBe(false);
    db.preferences[0].value = 'shared_world';
    expect((await lookUp('Lina')).body.people[0].canAsk).toBe(false);
  });

  it('puts the exact name first and says when there are more', async () => {
    for (const [id, name] of [['1', 'Alina'], ['2', 'Lina B'], ['3', 'Selina'], ['4', 'Evelina'], ['5', 'Galina']]) addUser(id, name);
    const { body } = await lookUp('lina');
    expect(body.people.map((person: { name: string }) => person.name).slice(0, 2)).toEqual(['Lina', 'Lina B']);
    expect(body.people).toHaveLength(5);
    expect(body.more).toBe(true);
  });
});

describe('POST /api/bots/:id/people/ask', () => {
  const account = async (uuid: string) => (await findAccount(uuid))!;
  const env = { admin: process.env.ADMIN_API_TOKEN, bot: process.env.BOT_SERVICE_TOKEN };
  beforeAll(() => { process.env.ADMIN_API_TOKEN = TOKEN; process.env.BOT_SERVICE_TOKEN = BOT_TOKEN; });
  afterAll(() => { process.env.ADMIN_API_TOKEN = env.admin; process.env.BOT_SERVICE_TOKEN = env.bot; });

  beforeEach(() => {
    db.reset();
    jest.clearAllMocks();
    addUser('a', 'Adam');
    addUser('l', 'Lina');
    addUser('g', 'Guest', { isGuest: true });
  });

  async function ask(body: unknown, token = TOKEN) {
    const res = await POST(
      new NextRequest('http://localhost:3333/api/bots/brick-1/people/ask', {
        method: 'POST',
        headers: { Authorization: `Bearer ${token}`, 'Content-Type': 'application/json' },
        body: JSON.stringify(body),
      }),
      { params: Promise.resolve({ id: 'brick-1' }) },
    );
    return { status: res.status, body: await res.json() };
  }
  const hello = { userId: 'uuid-a', targetUuid: 'uuid-l', reason: 'Hi Lina' };

  it('sends the request with exactly these words', async () => {
    expect(await ask(hello)).toEqual({ status: 200, body: { relationship: 'request_sent' } });
    expect(db.friendships).toMatchObject([{ status: 'pending', requestedById: 'a', reason: 'Hi Lina' }]);
    expect(tellGameFriendsChanged).toHaveBeenCalledWith(['uuid-a', 'uuid-l']);
  });

  it('keeps words the same however often they are cleaned', () => {
    for (const words of ['مرحبا \u200f لينا', 'a \u2060 b', 'hi\nthere', 'x\u{e0041}\u{e0042} y', '🏴\u{e0067}\u{e0062}\u{e007f} flag']) {
      const once = cleanReason(words)!;
      expect(cleanReason(once)).toBe(once);
      expect(once).not.toContain('  ');
    }
    // Letters hidden behind a flag do not ride along, and a long run of them is cleared at once
    expect(cleanReason(`🏴${'\u{e0061}'.repeat(200)}`)).toBe('🏴');
    expect(cleanReason(`a${'\u{e0061}'.repeat(100_000)}`)).toBe('a');
    expect(cleanReason('a \u200f b')).toBe('a b');
    expect(cleanReason('x\u{e0041}\u2060y')).toBe('xy');
    expect(cleanReason('🏴\u{e0067}\u{e0062}\u{e007f}')).toBe('🏴\u{e0067}\u{e0062}\u{e007f}');
  });

  it('answers a sender they blocked as it answers anyone, and keeps the words with the held request', async () => {
    row('a', 'l', 'blocked', 'l');
    expect(await ask(hello)).toEqual({ status: 200, body: { relationship: 'request_sent' } });
    expect(db.held).toMatchObject([{ fromId: 'a', toId: 'l', reason: 'Hi Lina' }]);
    expect(db.friendships).toMatchObject([{ status: 'blocked', requestedById: 'l', reason: null }]);
    expect(await ask(hello)).toEqual({ status: 200, body: { relationship: 'request_sent' } });
    expect(await ask({ ...hello, reason: 'Other words' })).toEqual({ status: 409, body: { error: 'already_asked' } });
    db.friendships.length = 0;
    db.held.length = 0;
    expect(await ask({ ...hello, targetUuid: 'uuid-g' })).toEqual({ status: 403, body: { error: 'cannot_ask' } });
  });

  it('puts words on a held request that had none, once', async () => {
    row('a', 'l', 'blocked', 'l');
    db.held.push({ fromId: 'a', toId: 'l', createdAt: new Date(), reason: null });
    expect((await ask(hello)).status).toBe(200);
    expect(db.held).toMatchObject([{ reason: 'Hi Lina' }]);
  });

  it('keeps the request on the sender\'s list when the other person blocks them afterwards', async () => {
    await ask(hello);
    await applyFriendAction(await account('uuid-l'), await account('uuid-a'), 'block');
    expect((await listFriends(await account('uuid-a'))).outgoing.map((one) => one.uuid)).toEqual(['uuid-l']);
    expect(db.held).toMatchObject([{ fromId: 'a', toId: 'l', reason: 'Hi Lina' }]);
  });

  const fromLina = () => db.held.push({ fromId: 'l', toId: 'a', createdAt: new Date(), reason: 'Hello from Lina' });

  it('never says yes with words to a request held from someone you had blocked, and leaves theirs as it is', async () => {
    fromLina();
    expect(await ask(hello)).toEqual({ status: 409, body: { error: 'they_asked_first' } });
    expect(db.friendships).toEqual([]);
    expect(db.held).toMatchObject([{ fromId: 'l', reason: 'Hello from Lina' }]);
    // While you still block them, you cannot ask at all
    db.playerBlocks.push({ blockerId: 'a', blockedId: 'l', kind: 'requests', createdAt: new Date() });
    expect(await ask(hello)).toEqual({ status: 403, body: { error: 'cannot_ask' } });
  });

  it('takes your "Say yes" for a held request, or a request without words', async () => {
    for (const action of ['accept', 'request'] as const) {
      db.friendships.length = 0;
      db.held.length = 0;
      fromLina();
      expect(await applyFriendAction(await account('uuid-a'), await account('uuid-l'), action)).toBe('friends');
      expect(db.friendships).toMatchObject([{ status: 'accepted', requestedById: 'l', reason: 'Hello from Lina' }]);
      expect(db.held).toEqual([]);
    }
  });

  it('sends a held request once their block is lifted and the sender asks again', async () => {
    const lina = () => account('uuid-l');
    const adam = () => account('uuid-a');
    for (const [block, unblock] of [['block', 'unblock'], ['block_requests', 'unblock_requests']] as const) {
      db.friendships.length = 0;
      db.held.length = 0;
      await applyFriendAction(await lina(), await adam(), block);
      await ask(hello);
      expect(db.held).toHaveLength(1);
      db.held[0].createdAt = new Date('2026-01-02T03:04:05Z');
      await applyFriendAction(await lina(), await adam(), unblock, null, { seen: new Date(Date.now() + 1) });
      // The words sent now are the ones that go, dated when they first asked
      expect(await ask({ ...hello, reason: 'Other words' })).toEqual({ status: 200, body: { relationship: 'request_sent' } });
      expect(db.held).toEqual([]);
      expect(db.friendships).toMatchObject([
        { status: 'pending', requestedById: 'a', reason: 'Other words', createdAt: new Date('2026-01-02T03:04:05Z') },
      ]);
      expect((await listFriends(await lina())).incoming.map((one) => one.reason)).toEqual(['Other words']);
    }
  });

  it('stays quiet after "Not now", through a Block that was lifted', async () => {
    const lina = () => account('uuid-l');
    const adam = () => account('uuid-a');
    for (const [block, unblock] of [['block', 'unblock'], ['block_requests', 'unblock_requests']] as const) {
      db.friendships.length = 0;
      db.held.length = 0;
      await ask(hello);
      await applyFriendAction(await lina(), await adam(), 'ignore');
      await applyFriendAction(await lina(), await adam(), block);
      await applyFriendAction(await lina(), await adam(), unblock, null, { seen: new Date(Date.now() + 1) });
      (notifyFriendRequest as jest.Mock).mockClear();
      expect(await ask(hello)).toEqual({ status: 200, body: { relationship: 'request_sent' } });
      expect(db.friendships).toMatchObject([{ status: 'ignored', requestedById: 'a', reason: 'Hi Lina' }]);
      expect(notifyFriendRequest).not.toHaveBeenCalled();
    }
  });

  it('keeps a held request as it is while they take no requests', async () => {
    db.held.push({ fromId: 'a', toId: 'l', createdAt: new Date(), reason: null });
    db.preferences.push({ userId: 'l', key: 'people.friendRequestsFrom', value: 'nobody' });
    expect(await applyFriendAction(await account('uuid-a'), await account('uuid-l'), 'request')).toBe('request_sent');
    expect(db.friendships).toEqual([]);
  });

  it('never tells their choice of who may send requests apart either', async () => {
    db.preferences.push({ userId: 'l', key: 'people.friendRequestsFrom', value: 'nobody' });
    expect(await ask(hello)).toEqual({ status: 403, body: { error: 'cannot_ask' } });
    db.preferences[0].value = 'shared_world';
    expect(await ask(hello)).toEqual({ status: 403, body: { error: 'cannot_ask' } });
    expect(db.friendships).toEqual([]);
  });

  it('changes nothing when the words could not travel: friends already, or they asked first', async () => {
    row('a', 'l', 'accepted', 'l');
    expect(await ask(hello)).toEqual({ status: 409, body: { error: 'already_friends' } });
    for (const status of ['pending', 'ignored']) {
      db.friendships.length = 0;
      row('a', 'l', status, 'l');
      expect(await ask(hello)).toEqual({ status: 409, body: { error: 'they_asked_first' } });
      expect(db.friendships).toMatchObject([{ status, requestedById: 'l', reason: null }]);
    }
    expect(tellGameFriendsChanged).not.toHaveBeenCalled();
  });

  it('says they are friends when the yes arrived while the words were being added', async () => {
    row('a', 'l', 'pending', 'a');
    jest.mocked(fakePrisma.friendship.updateMany).mockImplementationOnce(async () => {
      db.friendships[0].status = 'accepted';
      return { count: 0 };
    });
    expect(await ask(hello)).toEqual({ status: 409, body: { error: 'already_friends' } });
  });

  it('needs the game credential, a signed-in sender and words', async () => {
    expect((await ask(hello, 'wrong')).status).toBe(401);
    expect((await ask(hello, BOT_TOKEN)).status).toBe(401);
    expect((await ask({ ...hello, userId: 'uuid-g' })).body).toEqual({ error: 'sign_in_required' });
    expect((await ask({ ...hello, reason: '  ' })).body).toEqual({ error: 'invalid_reason' });
    expect(db.friendships).toHaveLength(0);
  });
});
