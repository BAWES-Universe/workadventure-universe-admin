import { NextRequest } from 'next/server';
import { GET } from '@/app/api/bots/[id]/people/route';
import { POST } from '@/app/api/bots/[id]/people/ask/route';
import { addUser, db, fakePrisma } from '../helpers/friends-db';
import { wokaTexturesForMany } from '@/lib/woka-avatar';
import { visibleStamps } from '@/lib/passport';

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

const TOKEN = 'test-service-token';

async function lookUp(q: string, userId = 'uuid-a', botId = 'brick-1', token = TOKEN) {
  const url = `http://localhost:3333/api/bots/${botId}/people?${new URLSearchParams({ userId, q })}`;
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
  const env = process.env.BOT_SERVICE_TOKEN;
  beforeAll(() => { process.env.BOT_SERVICE_TOKEN = TOKEN; });
  afterAll(() => { process.env.BOT_SERVICE_TOKEN = env; });

  beforeEach(() => {
    db.reset();
    jest.clearAllMocks();
    jest.mocked(wokaTexturesForMany).mockResolvedValue(new Map());
    jest.mocked(visibleStamps).mockResolvedValue([]);
    addUser('a', 'Adam');
    addUser('l', 'Lina');
    addUser('g', 'Guest', { isGuest: true });
  });

  it('is for the bot server and signed-in askers only', async () => {
    expect((await lookUp('Lina', 'uuid-a', 'brick-1', 'wrong')).status).toBe(401);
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
          places: ['Harbour Hall'],
          relationship: 'none',
          canAsk: true,
        },
      ],
    });
    expect(JSON.stringify(body)).not.toContain('@l:chat');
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
  const env = process.env.BOT_SERVICE_TOKEN;
  beforeAll(() => { process.env.BOT_SERVICE_TOKEN = TOKEN; });
  afterAll(() => { process.env.BOT_SERVICE_TOKEN = env; });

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
  });

  it('never tells a block apart from anyone who cannot be asked', async () => {
    row('a', 'l', 'blocked', 'l');
    expect(await ask(hello)).toEqual({ status: 403, body: { error: 'cannot_ask' } });
    db.friendships.length = 0;
    expect(await ask({ ...hello, targetUuid: 'uuid-g' })).toEqual({ status: 403, body: { error: 'cannot_ask' } });
  });

  it('needs the service token, a signed-in sender and words', async () => {
    expect((await ask(hello, 'wrong')).status).toBe(401);
    expect((await ask({ ...hello, userId: 'uuid-g' })).body).toEqual({ error: 'sign_in_required' });
    expect((await ask({ ...hello, reason: '  ' })).body).toEqual({ error: 'invalid_reason' });
    expect(db.friendships).toHaveLength(0);
  });
});
