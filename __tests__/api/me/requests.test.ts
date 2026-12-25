/**
 * One message to someone you may not write to yet: who may send it, what each of the two sees of it, and that it ends up in
 * the chat once.
 */
import { NextRequest } from 'next/server';
import { POST as answerRoute } from '@/app/api/me/requests/[id]/route';
import { GET, OPTIONS, POST } from '@/app/api/me/requests/route';
import { DELIVERY_LEASE_MS } from '@/lib/chat-requests';
import { reachableBy } from '@/lib/contact';
import { CONTACT_LIMITS_START } from '@/lib/contact-limit-values';
import { applyFriendAction, findAccount } from '@/lib/friends';
import { notifyChatRequest } from '@/lib/push-messages';
import { wokaTexturesForMany } from '@/lib/woka-avatar';
import { addUser, db } from '../../helpers/friends-db';

const mockUser = jest.fn();
jest.mock('@/lib/auth-session', () => ({ getSessionUser: () => mockUser() }));
jest.mock('@/lib/db', () => ({ prisma: jest.requireActual('../../helpers/friends-db').fakePrisma }));
jest.mock('@/lib/push-messages', () => ({ notifyFriendRequest: jest.fn(), notifyFriendAccepted: jest.fn(), notifyChatRequest: jest.fn() }));
jest.mock('@/lib/woka-avatar', () => ({ wokaTexturesForMany: jest.fn() }));

const URL = 'http://localhost/api/me/requests';
const as = (id: string | null) => mockUser.mockResolvedValue(id === null ? null : { id, uuid: `uuid-${id}` });

async function list(id: string) {
  as(id);
  return (await GET(new NextRequest(URL))).json();
}
async function ask(from: string, to: string, text = 'Hi, I saw your map') {
  as(from);
  const response = await POST(new NextRequest(URL, { method: 'POST', body: JSON.stringify({ to: `uuid-${to}`, text }) }));
  return { status: response.status, body: await response.json() };
}
async function answer(by: string, id: string, what: string) {
  as(by);
  const response = await answerRoute(new NextRequest(`${URL}/${id}`, { method: 'POST', body: JSON.stringify({ answer: what }) }), { params: Promise.resolve({ id }) });
  return { status: response.status, body: await response.json() };
}
const friends = async (a: string, b: string, action: 'request' | 'accept' | 'block' | 'unblock') =>
  applyFriendAction((await findAccount(`uuid-${a}`))!, (await findAccount(`uuid-${b}`))!, action);

beforeEach(() => {
  db.reset();
  jest.clearAllMocks();
  jest.useRealTimers();
  jest.mocked(wokaTexturesForMany).mockResolvedValue(new Map([['tariq', [{ id: 'layer', url: 'layer.png' }]]]));
  addUser('me', 'Alice');
  addUser('tariq', 'Tariq');
  addUser('omar', 'Omar');
});

it('sends one message, which waits for an answer and is not told where to write to', async () => {
  const sent = await ask('tariq', 'me', '  Hi, I saw your map  ');
  expect(sent.status).toBe(200);
  expect(notifyChatRequest).toHaveBeenCalledWith(expect.objectContaining({ id: 'me' }), expect.objectContaining({ id: 'tariq' }));
  const mine = await list('me');
  expect(mine).toEqual({
    incoming: [{ id: sent.body.id, uuid: 'uuid-tariq', name: 'Tariq', text: 'Hi, I saw your map', at: expect.any(String), woka: ['layer.png'], sharedWorld: null }],
    asked: [],
    accepted: [],
    longest: CONTACT_LIMITS_START.requestCharacters,
  });
  const theirs = await list('tariq');
  expect(theirs.asked).toEqual([expect.objectContaining({ id: sent.body.id, uuid: 'uuid-me', name: 'Alice', text: 'Hi, I saw your map' })]);
  expect(JSON.stringify([mine, theirs])).not.toContain(':chat');
  // The one message: a second waits for the answer to the first.
  expect(await ask('tariq', 'me', 'Hello?')).toEqual({ status: 409, body: { error: 'already_asked', code: 'already_asked' } });
});

it('is accepted: the two may write to each other, and the message goes out as the first of the chat, once', async () => {
  const { id } = (await ask('tariq', 'me')).body;
  expect(await reachableBy('me', ['tariq'])).toEqual(new Set());
  expect((await answer('me', id, 'accept')).body).toEqual({ chatId: '@tariq:chat' });
  expect(await reachableBy('me', ['tariq'])).toEqual(new Set(['tariq']));
  expect(await reachableBy('tariq', ['me'])).toEqual(new Set(['me']));
  expect((await list('me')).incoming).toEqual([]);
  expect(await list('tariq')).toMatchObject({ incoming: [], asked: [], accepted: [{ id, uuid: 'uuid-me', name: 'Alice', chatId: '@me:chat' }] });

  expect((await answer('tariq', id, 'deliver')).body).toEqual({ chatId: '@me:chat', text: 'Hi, I saw your map' });
  // Another of their devices, at the same moment.
  expect((await answer('tariq', id, 'deliver')).status).toBe(409);
  // It could not be sent: whoever tries next gets it.
  await answer('tariq', id, 'release');
  expect((await answer('tariq', id, 'deliver')).status).toBe(200);
  await answer('tariq', id, 'delivered');
  expect((await answer('tariq', id, 'deliver')).status).toBe(409);
  expect((await list('tariq')).accepted).toEqual([]);
  // In the chat now, and kept nowhere else.
  expect(db.chatRequests[0].text).toBe('');
  // Said yes twice, from two devices: the chat opens on both.
  expect((await answer('me', id, 'accept')).status).toBe(200);
  expect((await ask('tariq', 'me')).body.code).toBe('reachable');
});

it('is not lost with the device that took it', async () => {
  const { id } = (await ask('tariq', 'me')).body;
  await answer('me', id, 'accept');
  await answer('tariq', id, 'deliver');
  db.chatRequests[0].deliveringAt = new Date(Date.now() - DELIVERY_LEASE_MS - 1);
  expect((await answer('tariq', id, 'deliver')).status).toBe(200);
});

it('is ignored without the sender being told, and does not come up again', async () => {
  const { id } = (await ask('tariq', 'me')).body;
  expect((await answer('me', id, 'ignore')).status).toBe(200);
  expect((await list('me')).incoming).toEqual([]);
  expect((await list('tariq')).asked).toHaveLength(1);
  await answer('tariq', id, 'takeBack');
  expect((await list('tariq')).asked).toEqual([]);
  jest.mocked(notifyChatRequest).mockClear();
  expect((await ask('tariq', 'me', 'Hello again')).status).toBe(200);
  expect((await list('tariq')).asked).toEqual([expect.objectContaining({ text: 'Hello again' })]);
  expect((await list('me')).incoming).toEqual([]);
  expect(notifyChatRequest).not.toHaveBeenCalled();
});

it('can be taken back and written better, but not to ring the bell again and again', async () => {
  for (let i = 0; i < CONTACT_LIMITS_START.asksPerPerson; i++) {
    const { status, body } = await ask('tariq', 'me', `Try ${i}`);
    expect(status).toBe(200);
    expect((await list('me')).incoming).toEqual([expect.objectContaining({ text: `Try ${i}` })]);
    await answer('tariq', body.id, 'takeBack');
    expect((await list('me')).incoming).toEqual([]);
    // Taken back a moment before it was accepted.
    expect((await answer('me', body.id, 'accept')).status).toBe(409);
  }
  expect((await ask('tariq', 'me')).body.code).toBe('not_accepting_requests');
});

it('is for people you may not write to: not friends, nor people in a universe with you', async () => {
  await friends('me', 'omar', 'request');
  await friends('omar', 'me', 'accept');
  expect((await ask('me', 'omar')).body.code).toBe('reachable');
  db.universeMembers.push({ userId: 'me', universeId: 'club' }, { userId: 'tariq', universeId: 'club' });
  expect((await ask('me', 'tariq')).body.code).toBe('reachable');
});

it('is words only: a link is turned down and nothing is sent', async () => {
  expect((await ask('tariq', 'me', 'Look at https://example.com')).body.code).toBe('no_links');
  expect((await list('me')).incoming).toEqual([]);
});

it('follows the limits a super admin set', async () => {
  db.settings.set('contact-limits', { requestCharacters: 20, asksPerPerson: 1, requestsWaiting: 1, bigUniverse: 2 });
  expect((await ask('tariq', 'me', 'a'.repeat(21))).body.code).toBe('text_too_long');
  const { body } = await ask('tariq', 'me', 'Hi');
  expect((await list('me')).longest).toBe(20);
  expect((await ask('tariq', 'omar', 'Hi')).body.code).toBe('too_many_open_requests');
  await answer('tariq', body.id, 'takeBack');
  expect((await ask('tariq', 'me', 'Hi')).body.code).toBe('not_accepting_requests');
  // Three in a universe that may have two: its members ask first.
  for (const userId of ['me', 'tariq', 'omar']) db.universeMembers.push({ userId, universeId: 'club' });
  expect((await ask('me', 'omar', 'Hi')).status).toBe(200);
});

it('says so when they wrote first', async () => {
  await ask('tariq', 'me');
  expect((await ask('me', 'tariq')).body.code).toBe('asked_you');
});

it('follows who may send you requests, and does not tell someone who is blocked that they are', async () => {
  db.preferences.push({ userId: 'me', key: 'people.friendRequestsFrom', value: 'nobody' });
  expect(await ask('tariq', 'me')).toEqual({ status: 403, body: { error: 'not_accepting_requests', code: 'not_accepting_requests' } });
  db.preferences[0].value = 'shared_world';
  expect((await ask('tariq', 'me')).body.code).toBe('not_accepting_requests');
  for (const userId of ['me', 'tariq']) db.members.push({ userId, worldId: 'w1', worldName: 'Main Hall', universeName: 'Harbour' });
  expect((await ask('tariq', 'me')).status).toBe(200);
  expect((await list('me')).incoming[0].sharedWorld).toBe('Main Hall');

  await friends('me', 'omar', 'block');
  expect((await ask('omar', 'me')).body.code).toBe('not_accepting_requests');
  expect((await ask('me', 'omar')).body.code).toBe('blocked');
});

it('a block ends what was asked and what was agreed, and an unblock does not bring it back', async () => {
  const { id } = (await ask('tariq', 'me')).body;
  await answer('me', id, 'accept');
  await friends('me', 'tariq', 'block');
  expect(await reachableBy('tariq', ['me'])).toEqual(new Set());
  expect((await answer('tariq', id, 'deliver')).status).toBe(404);
  await friends('me', 'tariq', 'unblock');
  expect(await reachableBy('tariq', ['me'])).toEqual(new Set());
});

it('limits how many one person can have waiting, taken back ones of today included', async () => {
  for (let i = 0; i < CONTACT_LIMITS_START.requestsWaiting; i++) {
    addUser(`p${i}`, `Person ${i}`);
    const { body } = await ask('tariq', `p${i}`);
    if (i % 2 === 0) await answer('tariq', body.id, 'takeBack');
  }
  expect(await ask('tariq', 'me')).toEqual({ status: 429, body: { error: 'too_many_open_requests', code: 'too_many_open_requests' } });
});

it("is nobody else's: neither to read, nor to answer, nor to answer for the other side", async () => {
  const { id } = (await ask('tariq', 'me')).body;
  expect(await list('omar')).toMatchObject({ incoming: [], asked: [], accepted: [] });
  for (const what of ['accept', 'ignore', 'takeBack', 'deliver']) expect((await answer('omar', id, what)).status).toBe(404);
  expect((await answer('tariq', id, 'accept')).status).toBe(404);
  expect((await answer('me', id, 'takeBack')).status).toBe(404);
  // Not before it is accepted.
  expect((await answer('tariq', id, 'deliver')).status).toBe(409);
  expect((await answer('me', id, 'block')).status).toBe(400);
});

it('refuses an empty or endless message, a guest, someone signed out and a page of another site', async () => {
  expect((await ask('tariq', 'me', '   ')).status).toBe(400);
  expect((await ask('tariq', 'me', 'a'.repeat(CONTACT_LIMITS_START.requestCharacters + 1))).status).toBe(400);
  expect((await ask('tariq', 'nobody')).status).toBe(404);
  expect((await ask('tariq', 'tariq')).status).toBe(400);
  addUser('guest', 'Guest', { isGuest: true });
  expect((await ask('guest', 'me')).status).toBe(403);
  expect((await ask('tariq', 'guest')).status).toBe(404);
  as(null);
  expect((await GET(new NextRequest(URL))).status).toBe(401);
  as('me');
  const stranger = { headers: { origin: 'https://elsewhere.example' } };
  expect((await GET(new NextRequest(URL, stranger))).status).toBe(403);
  expect((await OPTIONS(new NextRequest(URL, { method: 'OPTIONS', ...stranger }))).status).toBe(403);
});
