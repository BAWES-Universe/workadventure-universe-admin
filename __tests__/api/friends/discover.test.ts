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
import { addUser, db } from '../../helpers/friends-db';

jest.mock('@/lib/db', () => ({ prisma: jest.requireActual('../../helpers/friends-db').fakePrisma }));
jest.mock('@/lib/push-messages', () => ({ notifyFriendRequest: jest.fn(), notifyFriendAccepted: jest.fn() }));
jest.mock('@/lib/woka-avatar', () => ({ wokaTexturesForMany: jest.fn() }));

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

  it('a block deletes the meeting and stops new ones, either way', async () => {
    await meet('a', ['b']);
    await action('b', 'a', 'block');
    expect(db.met).toHaveLength(0);
    expect((await meet('a', ['b'])).body).toEqual({ kept: 0 });
    expect((await meet('b', ['a'])).body).toEqual({ kept: 0 });
    expect((await addScreen('a')).people).toEqual([]);
  });

  it('blocking again, from either side, deletes a meeting that was left behind', async () => {
    await action('b', 'a', 'block');
    for (const [from, to] of [['b', 'a'], ['a', 'b']]) {
      db.met.push({ user1Id: 'a', user2Id: 'b', playUri: HALL, metAt: new Date() });
      await action(from, to, 'block');
      expect(db.met).toHaveLength(0);
    }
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

  it('the everyday Block deletes the meeting and stops new ones, until it is lifted', async () => {
    await meet('a', ['b']);
    await everyday('b', 'a', 'block_requests');
    expect(db.met).toHaveLength(0);
    expect((await meet('a', ['b'])).body).toEqual({ kept: 0 });
    expect((await meet('b', ['a'])).body).toEqual({ kept: 0 });
    await everyday('b', 'a', 'unblock_requests');
    expect((await meet('a', ['b'])).body).toEqual({ kept: 1 });
  });

  it('never lists someone across a Block whose meeting is still there', async () => {
    // As an Orbit from before meetings were kept would leave it during a deploy
    for (const kind of ['requests', 'person']) {
      db.playerBlocks.length = 0;
      db.met.length = 0;
      db.playerBlocks.push({ blockerId: 'b', blockedId: 'a', kind, createdAt: new Date() } as (typeof db.playerBlocks)[number]);
      db.met.push({ user1Id: 'a', user2Id: 'b', playUri: HALL, metAt: new Date() });
      expect((await addScreen('a')).people).toEqual([]);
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

  it('a friend link reads as missing across a block', async () => {
    const code = (await addScreen('a')).linkCode;
    await action('a', 'b', 'block');
    expect((await get(openLink, '/link', { code, userUuid: 'uuid-b' })).body).toEqual(expect.objectContaining({ found: false, name: null }));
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
