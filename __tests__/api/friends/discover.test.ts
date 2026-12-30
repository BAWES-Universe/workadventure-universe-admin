import { NextRequest } from 'next/server';
import { GET as list } from '@/app/api/friends/route';
import { POST as act } from '@/app/api/friends/action/route';
import { PUT as putSettings } from '@/app/api/friends/settings/route';
import { GET as metList, POST as recordMet } from '@/app/api/friends/met/route';
import { GET as openLink } from '@/app/api/friends/link/route';
import { POST as messageFirst } from '@/app/api/friends/message-first/route';
import { MET_KEEP_DAYS } from '@/lib/people-met';
import { startPeopleMetSweep, stopPeopleMetSweep } from '@/lib/people-met-sweep';
import { newFriendCode } from '@/lib/friends-discover';
import { wokaTexturesForMany } from '@/lib/woka-avatar';
import { findAccount } from '@/lib/friends';
import { lookUpPeople } from '@/lib/brick-people';
import { addUser, db } from '../../helpers/friends-db';

jest.mock('@/lib/db', () => ({ prisma: jest.requireActual('../../helpers/friends-db').fakePrisma }));
jest.mock('@/lib/push-messages', () => ({ notifyFriendRequest: jest.fn(), notifyFriendAccepted: jest.fn() }));
jest.mock('@/lib/woka-avatar', () => ({ wokaTexturesForMany: jest.fn() }));
// What a passport shows is its own rule: here it shows nothing
jest.mock('@/lib/passport', () => ({ visibleStamps: jest.fn(async () => []) }));

const BASE = 'http://localhost:3333/api/friends';
const TOKEN = 'test-admin-token';
const auth = { Authorization: `Bearer ${TOKEN}` };
const HALL = 'https://play.example/@/bawes/hub/hall';
const LIBRARY = 'https://play.example/@/bawes/hub/library';

async function get(handler: (r: NextRequest) => Promise<Response>, path: string, query: Record<string, string>, headers = auth) {
  const res = await handler(new NextRequest(`${BASE}${path}?${new URLSearchParams(query)}`, { headers }));
  return { status: res.status, body: await res.json() };
}

async function post(handler: (r: NextRequest) => Promise<Response>, path: string, body: unknown, headers = auth, method = 'POST') {
  const res = await handler(new NextRequest(`${BASE}${path}`, {
    method,
    headers: { 'Content-Type': 'application/json', ...headers },
    body: JSON.stringify(body),
  }));
  return { status: res.status, body: await res.json() };
}

const meet = (who: string, others: string[], playUri = HALL) =>
  post(recordMet, '/met', { userUuid: `uuid-${who}`, otherUuids: others.map((id) => `uuid-${id}`), playUri });
const action = (from: string, to: string, kind: string) =>
  post(act, '/action', { userUuid: `uuid-${from}`, targetUuid: `uuid-${to}`, action: kind });
/** The everyday Block and its lifting, as one browser says them: each with its count, so the lift is taken. */
let choices = 0;
const everyday = (from: string, to: string, kind: 'block_requests' | 'unblock_requests') =>
  post(act, '/action', { userUuid: `uuid-${from}`, targetUuid: `uuid-${to}`, action: kind, device: 'tab', seq: ++choices });
const addScreen = async (id: string) => (await get(metList, '/met', { userUuid: `uuid-${id}` })).body;
const write = (from: string, to: string) =>
  post(messageFirst, '/message-first', { userUuid: `uuid-${from}`, targetUuid: `uuid-${to}` });

describe('/api/friends met, link and message-first', () => {
  const env = process.env.ADMIN_API_TOKEN;
  beforeAll(() => { process.env.ADMIN_API_TOKEN = TOKEN; });
  afterAll(() => { process.env.ADMIN_API_TOKEN = env; });

  beforeEach(() => {
    db.reset();
    jest.clearAllMocks();
    jest.mocked(wokaTexturesForMany).mockResolvedValue(new Map());
    addUser('a', 'Alice');
    addUser('b', 'Bilal');
    addUser('c', 'Carla');
    addUser('g', 'Guest', { isGuest: true });
    db.rooms.push({ universe: 'bawes', universeName: 'Bawes', world: 'hub', worldName: 'Hub', slug: 'hall', name: 'Main Hall' });
    db.rooms.push({ universe: 'bawes', universeName: 'Bawes', world: 'hub', worldName: 'Hub', slug: 'library', name: 'Library' });
  });

  it('refuses every new route without the service token', async () => {
    const none = {} as typeof auth;
    expect((await get(metList, '/met', { userUuid: 'uuid-a' }, none)).status).toBe(401);
    expect((await post(recordMet, '/met', { userUuid: 'uuid-a', otherUuids: ['uuid-b'], playUri: HALL }, none)).status).toBe(401);
    expect((await get(openLink, '/link', { code: 'alice-abcdefgh' }, none)).status).toBe(401);
    expect((await post(messageFirst, '/message-first', { userUuid: 'uuid-a', targetUuid: 'uuid-b' }, none)).status).toBe(401);
    expect(db.met).toHaveLength(0);
  });

  it('keeps one row per pair with the latest room, without the link query, and never a guest', async () => {
    expect((await meet('a', ['b', 'g'], `${HALL}?token=secret#x`)).body).toEqual({ kept: 1 });
    expect(db.met).toEqual([expect.objectContaining({ user1Id: 'a', user2Id: 'b', playUri: HALL })]);
    await meet('b', ['a'], LIBRARY);
    expect(db.met).toEqual([expect.objectContaining({ user1Id: 'a', user2Id: 'b', playUri: LIBRARY })]);
    expect((await meet('g', ['a'])).body).toEqual({ kept: 0 });
    expect(db.met).toHaveLength(1);
    expect((await meet('a', ['b'], 'javascript:alert(1)')).status).toBe(400);
    expect((await post(recordMet, '/met', { userUuid: 'uuid-a', otherUuids: Array(51).fill('uuid-b'), playUri: HALL })).status).toBe(400);
  });

  it('lists the people you have met, newest first, to you only and without friends', async () => {
    await meet('a', ['b']);
    db.met[0].metAt = new Date(Date.now() - 24 * 60 * 60 * 1000);
    await meet('a', ['c'], LIBRARY);
    const screen = await addScreen('a');
    expect(screen.people).toEqual([
      { uuid: 'uuid-c', name: 'Carla', characterTextures: [], room: 'Library', metAt: expect.any(String), relationship: 'none' },
      { uuid: 'uuid-b', name: 'Bilal', characterTextures: [], room: 'Main Hall', metAt: expect.any(String), relationship: 'none' },
    ]);
    expect(JSON.stringify(screen)).not.toContain(':chat');
    expect((await addScreen('b')).people.map((p: { name: string }) => p.name)).toEqual(['Alice']);

    await action('a', 'b', 'request');
    expect((await addScreen('a')).people.find((p: { uuid: string }) => p.uuid === 'uuid-b').relationship).toBe('request_sent');
    await action('b', 'a', 'accept');
    expect((await addScreen('a')).people.map((p: { uuid: string }) => p.uuid)).toEqual(['uuid-c']);
    expect((await get(metList, '/met', { userUuid: 'uuid-g' })).status).toBe(403);
  });

  it('still finds someone behind more newer friends than one read holds', async () => {
    await meet('a', ['b']);
    db.met[0].metAt = new Date(Date.now() - 60 * 60 * 1000);
    for (let i = 0; i < 205; i++) {
      addUser(`friend-${i}`, `Friend ${i}`);
      db.friendships.push({ id: `old-${i}`, user1Id: 'a', user2Id: `friend-${i}`, status: 'accepted', requestedById: 'a', createdAt: new Date(), acceptedAt: new Date() });
      db.met.push({ user1Id: 'a', user2Id: `friend-${i}`, playUri: LIBRARY, metAt: new Date() });
    }
    expect((await addScreen('a')).people.map((person: { uuid: string }) => person.uuid)).toEqual(['uuid-b']);
  });

  it(`forgets a meeting after ${MET_KEEP_DAYS} days`, async () => {
    await meet('a', ['b']);
    db.met[0].metAt = new Date(Date.now() - (MET_KEEP_DAYS + 1) * 24 * 60 * 60 * 1000);
    expect((await addScreen('a')).people).toEqual([]);
  });

  it('deletes old meetings by the timer, with nobody joining a bubble', async () => {
    await meet('a', ['b']);
    await meet('a', ['c']);
    db.met[0].metAt = new Date(Date.now() - (MET_KEEP_DAYS + 1) * 24 * 60 * 60 * 1000);
    jest.useFakeTimers();
    try {
      startPeopleMetSweep(undefined, 1000);
      await jest.advanceTimersByTimeAsync(1000);
    } finally {
      stopPeopleMetSweep();
      jest.useRealTimers();
    }
    expect(db.met).toEqual([expect.objectContaining({ user1Id: 'a', user2Id: 'c' })]);
  });

  it('a People list Block deletes no meeting, and lists neither to the other', async () => {
    await meet('a', ['b']);
    await action('b', 'a', 'block');
    expect(db.met).toHaveLength(1);
    expect((await meet('a', ['b'], LIBRARY)).body).toEqual({ kept: 1 });
    expect(db.met).toEqual([expect.objectContaining({ playUri: LIBRARY })]);
    expect((await addScreen('a')).people).toEqual([]);
    expect((await addScreen('b')).people).toEqual([]);
    await action('b', 'a', 'unblock');
    expect((await addScreen('a')).people).toHaveLength(1);
    expect((await addScreen('b')).people).toHaveLength(1);
  });

  it('having met counts for "People I\'ve met or share a world with", and shows on the request', async () => {
    await post(putSettings, '/settings', { userUuid: 'uuid-b', settings: { friendRequestsFrom: 'shared_world' } }, auth, 'PUT');
    expect((await action('a', 'b', 'request')).body).toEqual({ error: 'no_shared_world' });
    await meet('a', ['b']);
    expect((await action('a', 'b', 'request')).body).toEqual({ relationship: 'request_sent' });
    const incoming = (await get(list, '', { userUuid: 'uuid-b' })).body.incoming;
    expect(incoming).toEqual([expect.objectContaining({ uuid: 'uuid-a', met: { room: 'Main Hall', at: expect.any(String) } })]);
    expect(JSON.stringify(incoming)).not.toContain(':chat');
  });

  it('the everyday Block keeps recording the meeting, and leaves it off the list of whoever made it only', async () => {
    await meet('a', ['b']);
    await everyday('b', 'a', 'block_requests');
    expect(db.met).toHaveLength(1);
    expect((await meet('b', ['a'], LIBRARY)).body).toEqual({ kept: 1 });
    expect((await addScreen('a')).people).toEqual([expect.objectContaining({ uuid: 'uuid-b', room: 'Library' })]);
    expect((await addScreen('b')).people).toEqual([]);
    await everyday('b', 'a', 'unblock_requests');
    expect((await addScreen('b')).people).toEqual([expect.objectContaining({ uuid: 'uuid-a', room: 'Library' })]);
  });

  /**
   * Everything Alice is shown about Bilal, who takes requests from people he has met or shares a world with: before and
   * after she asks him, with Bilal's Block of her or with none. Times are left out, they differ from run to run.
   */
  async function aliceSees(block: 'block_requests' | 'block' | null, metFirst: boolean) {
    db.reset();
    addUser('a', 'Alice');
    addUser('b', 'Bilal');
    db.rooms.push({ universe: 'bawes', universeName: 'Bawes', world: 'hub', worldName: 'Hub', slug: 'hall', name: 'Main Hall' });
    db.rooms.push({ universe: 'bawes', universeName: 'Bawes', world: 'hub', worldName: 'Hub', slug: 'library', name: 'Library' });
    await post(putSettings, '/settings', { userUuid: 'uuid-b', settings: { friendRequestsFrom: 'shared_world' } }, auth, 'PUT');
    const code = (await addScreen('b')).linkCode;
    if (metFirst) await meet('a', ['b']);
    if (block === 'block') await action('b', 'a', 'block');
    if (block === 'block_requests') await everyday('b', 'a', 'block_requests');
    const bubble = (await meet('a', ['b'], LIBRARY)).body;

    const screens = async () => {
      const { readAt, ...friends } = (await get(list, '', { userUuid: 'uuid-a' })).body;
      expect(readAt).toEqual(expect.any(Number));
      const card = (await get(openLink, '/link', { code, userUuid: 'uuid-a' })).body;
      const met = (await addScreen('a')).people;
      const brick = await lookUpPeople((await findAccount('uuid-a'))!, 'Bilal');
      return JSON.parse(JSON.stringify({ friends, card, met, brick }).replace(/\d{4}-\d\d-\d\dT[\d:.]+Z/g, 'time'));
    };
    const before = await screens();
    const asked = await action('a', 'b', 'request');
    const after = await screens();
    return { bubble, before, asked, after };
  }

  it.each([true, false])('shows someone under an everyday Block just what they would see without it (met before: %s)', async (metFirst) => {
    const without = await aliceSees(null, metFirst);
    // Without the Block all of it is there, so the comparison below compares something
    expect(without.before.met).toEqual([expect.objectContaining({ uuid: 'uuid-b', room: 'Library', relationship: 'none' })]);
    expect(without.before.brick.people).toEqual([expect.objectContaining({ canAsk: true })]);
    expect(without.asked).toEqual({ status: 200, body: { relationship: 'request_sent' } });
    expect(await aliceSees('block_requests', metFirst)).toEqual(without);
  });

  it.each([true, false])('answers someone under a People list Block as without it, and lists neither to the other (met before: %s)', async (metFirst) => {
    const without = await aliceSees(null, metFirst);
    const blocked = await aliceSees('block', metFirst);
    expect(blocked.bubble).toEqual(without.bubble);
    expect(blocked.asked).toEqual(without.asked);
    for (const when of ['before', 'after'] as const) {
      expect(blocked[when].card).toEqual(without[when].card);
      expect(blocked[when].friends).toEqual(without[when].friends);
      // As search leaves such a pair out, so do the people met and a Brick
      expect(blocked[when].met).toEqual([]);
      expect(blocked[when].brick.people).toEqual([]);
    }
  });

  it('leaves off a list what each Block hides there', async () => {
    // Stored as they are, without the steps a Block takes
    for (const [kind, seenByBlocked] of [['requests', 1], ['person', 0]] as const) {
      db.playerBlocks.length = 0;
      db.met.length = 0;
      db.playerBlocks.push({ blockerId: 'b', blockedId: 'a', kind, createdAt: new Date() } as (typeof db.playerBlocks)[number]);
      db.met.push({ user1Id: 'a', user2Id: 'b', playUri: HALL, metAt: new Date() });
      expect((await addScreen('a')).people).toHaveLength(seenByBlocked);
      expect((await addScreen('b')).people).toEqual([]);
    }
  });

  it('a request held by an everyday Block reads as sent on the friend link and the people met', async () => {
    const code = (await addScreen('b')).linkCode;
    await everyday('b', 'a', 'block_requests');
    expect((await action('a', 'b', 'request')).body).toEqual({ relationship: 'request_sent' });
    expect((await get(openLink, '/link', { code, userUuid: 'uuid-a' })).body).toEqual(expect.objectContaining({ found: true, relationship: 'request_sent' }));
    // Lifted, and met again: still sent, as search says
    await everyday('b', 'a', 'unblock_requests');
    await meet('a', ['b']);
    expect((await addScreen('a')).people).toEqual([expect.objectContaining({ uuid: 'uuid-b', relationship: 'request_sent' })]);
  });

  it('gives no chat ID of someone under your everyday Block', async () => {
    await action('a', 'b', 'request');
    // The row an older Orbit could still write under a Block that stands
    db.playerBlocks.push({ blockerId: 'b', blockedId: 'a', kind: 'requests', createdAt: new Date() } as (typeof db.playerBlocks)[number]);
    expect((await write('b', 'a')).body).toEqual({ error: 'no_request' });
  });

  it('gives each player one friend link code that holds no id or email', async () => {
    db.users[0].uuid = 'alice@example.com';
    const first = (await get(metList, '/met', { userUuid: 'alice@example.com' })).body.linkCode;
    expect(first).toMatch(/^alice-[a-z2-9]{8}$/);
    expect((await get(metList, '/met', { userUuid: 'alice@example.com' })).body.linkCode).toBe(first);
    expect(newFriendCode('José  Núñez!')).toMatch(/^jose-nunez-[a-z2-9]{8}$/);
    expect(newFriendCode('خالد')).toMatch(/^[a-z2-9]{8}$/);
    expect(newFriendCode(null)).toMatch(/^[a-z2-9]{8}$/);
  });

  it('opens a friend link as a card without email or chat ID, to players and guests', async () => {
    const code = (await addScreen('a')).linkCode;
    const guest = (await get(openLink, '/link', { code })).body;
    expect(guest).toEqual({ found: true, uuid: 'uuid-a', name: 'Alice', characterTextures: [], visitCardUrl: '', relationship: 'none' });
    expect((await get(openLink, '/link', { code, userUuid: 'uuid-a' })).body.relationship).toBe('self');
    await action('b', 'a', 'request');
    expect((await get(openLink, '/link', { code, userUuid: 'uuid-b' })).body.relationship).toBe('request_sent');
    expect((await get(openLink, '/link', { code: 'nobody-abcdefgh' })).body.found).toBe(false);
    expect((await get(openLink, '/link', { code: '../x' })).body.found).toBe(false);
  });

  it('a friend link reads as missing to whoever made a People list Block, and as before to the other', async () => {
    const code = (await addScreen('a')).linkCode;
    const theirs = (await addScreen('b')).linkCode;
    await action('a', 'b', 'block');
    expect((await get(openLink, '/link', { code, userUuid: 'uuid-b' })).body).toEqual(
      expect.objectContaining({ found: true, name: 'Alice', relationship: 'none' }),
    );
    expect((await get(openLink, '/link', { code: theirs, userUuid: 'uuid-a' })).body).toEqual(expect.objectContaining({ found: false, name: null }));
    // Also when the other blocks back
    await action('b', 'a', 'block');
    expect((await get(openLink, '/link', { code: theirs, userUuid: 'uuid-a' })).body.found).toBe(false);
  });

  it('gives a chat ID for "Message first" only to the person asked, while the request waits', async () => {
    expect((await write('b', 'a')).body).toEqual({ error: 'no_request' });
    await action('a', 'b', 'request');
    expect((await write('a', 'b')).body).toEqual({ error: 'no_request' });
    expect((await write('c', 'a')).body).toEqual({ error: 'no_request' });
    expect((await write('g', 'a')).status).toBe(403);
    expect(await write('b', 'a')).toEqual({ status: 200, body: { chatId: '@a:chat' } });
    await action('b', 'a', 'ignore');
    expect((await write('b', 'a')).status).toBe(200);
    await action('b', 'a', 'block');
    expect((await write('b', 'a')).body).toEqual({ error: 'no_request' });
  });
});
