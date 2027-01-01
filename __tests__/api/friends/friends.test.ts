import { savePeopleSettings } from '@/lib/friends';
import { prisma } from '@/lib/db';
import { NextRequest } from 'next/server';
import { GET as list } from '@/app/api/friends/route';
import { POST as act } from '@/app/api/friends/action/route';
import { GET as search } from '@/app/api/friends/search/route';
import { GET as getSettings, PUT as putSettings } from '@/app/api/friends/settings/route';
import { GET as relationship } from '@/app/api/friends/relationship/route';
import { POST as places } from '@/app/api/friends/places/route';
import { MAX_OPEN_REQUESTS } from '@/lib/friends';
import { addUser, db, fakePrisma } from '../../helpers/friends-db';
import { notifyFriendAccepted, notifyFriendRequest } from '@/lib/push-messages';
import { wokaTexturesForMany } from '@/lib/woka-avatar';
import { visibleStamps } from '@/lib/passport';

jest.mock('@/lib/db', () => ({ prisma: jest.requireActual('../../helpers/friends-db').fakePrisma }));
jest.mock('@/lib/push-messages', () => ({ notifyFriendRequest: jest.fn(), notifyFriendAccepted: jest.fn() }));
jest.mock('@/lib/woka-avatar', () => ({ wokaTexturesForMany: jest.fn() }));
// Who may see a passport is its own rule, tested with it; here it says what this viewer is shown.
jest.mock('@/lib/passport', () => ({ visibleStamps: jest.fn(async () => []) }));

const BASE = 'http://localhost:3333/api/friends';
const TOKEN = 'test-admin-token';
const auth = { Authorization: `Bearer ${TOKEN}` };

function get(handler: (r: NextRequest) => Promise<Response>, path: string, query: Record<string, string>, headers = auth) {
  return handler(new NextRequest(`${BASE}${path}?${new URLSearchParams(query)}`, { headers }));
}

function send(handler: (r: NextRequest) => Promise<Response>, path: string, method: string, body: unknown, headers = auth) {
  return handler(new NextRequest(`${BASE}${path}`, {
    method,
    headers: { 'Content-Type': 'application/json', ...headers },
    body: JSON.stringify(body),
  }));
}

/** As the game sends an everyday choice: from one browser, each counted higher than the last. */
let counted = 0;
const inBrowser = () => ({ device: 'tab', seq: ++counted });

async function action(from: string, to: string, kind: string) {
  const res = await send(act, '/action', 'POST', { userUuid: `uuid-${from}`, targetUuid: `uuid-${to}`, action: kind, ...(kind.endsWith('_requests') ? inBrowser() : {}) });
  return { status: res.status, body: await res.json() };
}

async function friendsOf(id: string) {
  const res = await get(list, '', { userUuid: `uuid-${id}` });
  expect(res.status).toBe(200);
  return res.json();
}

/** The next look at a passport shows this one world. */
function showsStamp(worldId: string, world: string) {
  jest.mocked(visibleStamps).mockResolvedValueOnce([{ worldId, world, universe: { id: 'u', name: 'Bawes' }, visits: 1, since: '' }]);
}

/** Both are members of the same world, which is what the "Shared worlds" request setting needs. */
function shareWorld(...ids: string[]) {
  for (const id of ids) db.members.push({ userId: id, worldId: 'w1', worldName: 'Main Hall', universeName: 'Bawes' });
}

describe('/api/friends', () => {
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
  });

  it('refuses calls without the service token', async () => {
    expect((await get(list, '', { userUuid: 'uuid-a' }, { Authorization: 'Bearer wrong' })).status).toBe(401);
    expect((await send(act, '/action', 'POST', { userUuid: 'uuid-a', targetUuid: 'uuid-b', action: 'request' }, {} as typeof auth)).status).toBe(401);
    expect(db.friendships).toHaveLength(0);
  });

  it('is for signed-in players only, on both sides', async () => {
    expect((await action('g', 'a', 'request')).body).toEqual({ error: 'sign_in_required' });
    expect(await action('a', 'g', 'request')).toEqual({ status: 404, body: { error: 'player_not_found' } });
    expect((await get(list, '', { userUuid: 'uuid-missing' })).status).toBe(403);
    expect((await get(list, '', {})).status).toBe(400);
  });

  it('rejects unknown actions and yourself', async () => {
    expect((await action('a', 'b', 'poke')).status).toBe(400);
    expect(await action('a', 'a', 'request')).toEqual({ status: 400, body: { error: 'cannot_friend_yourself' } });
  });

  it('request then accept makes friends, listed alphabetically on both sides', async () => {
    shareWorld('a', 'b', 'c');
    expect((await action('a', 'b', 'request')).body).toEqual({ relationship: 'request_sent' });
    expect((await action('a', 'b', 'request')).body).toEqual({ relationship: 'request_sent' });
    expect(db.friendships).toHaveLength(1);

    showsStamp('w1', 'Main Hall');
    const bilal = await friendsOf('b');
    expect(bilal.incoming).toEqual([expect.objectContaining({ uuid: 'uuid-a', name: 'Alice', sharedWorld: 'Main Hall' })]);
    expect((await friendsOf('a')).outgoing).toEqual([expect.objectContaining({ uuid: 'uuid-b' })]);
    // The chat id is built from the person's email: a request, either way, never shows it.
    expect(JSON.stringify(bilal.incoming)).not.toContain('@a:chat');
    expect(JSON.stringify((await friendsOf('a')).outgoing)).not.toContain('@b:chat');

    expect((await action('b', 'a', 'accept')).body).toEqual({ relationship: 'friends' });
    await action('c', 'a', 'request');
    await action('a', 'c', 'accept');

    const alice = await friendsOf('a');
    expect(alice.friends.map((f: { name: string }) => f.name)).toEqual(['Bilal', 'Carla']);
    expect(alice.friends[0]).toEqual(expect.objectContaining({ chatId: '@b:chat', shareLocation: true }));
    expect(alice.incoming).toEqual([]);
    expect(alice.outgoing).toEqual([]);
  });

  it('lists friends and requests with their real Woka layers, and a request without a Woka gets none', async () => {
    const woka = [{ id: 'body', url: 'https://assets.example/body.png' }, { id: 'hat', url: 'https://assets.example/hat.png' }];
    jest.mocked(wokaTexturesForMany).mockImplementation(async (ids: string[]) => new Map(ids.filter((id) => id !== 'c').map((id) => [id, woka])));
    await action('a', 'b', 'request');
    await action('c', 'a', 'request');
    expect((await friendsOf('a')).outgoing).toEqual([expect.objectContaining({ uuid: 'uuid-b', characterTextures: woka })]);
    expect((await friendsOf('a')).incoming).toEqual([expect.objectContaining({ uuid: 'uuid-c', characterTextures: [] })]);
    expect((await friendsOf('b')).incoming).toEqual([expect.objectContaining({ uuid: 'uuid-a', characterTextures: woka })]);
    await action('b', 'a', 'accept');
    expect((await friendsOf('a')).friends).toEqual([expect.objectContaining({ uuid: 'uuid-b', characterTextures: woka })]);
    // A failing Woka lookup never fails the list.
    jest.mocked(wokaTexturesForMany).mockRejectedValue(new Error('db down'));
    expect((await friendsOf('a')).friends).toEqual([expect.objectContaining({ uuid: 'uuid-b', characterTextures: [] })]);
  });

  it('notifies the person asked, and the person who asked when it is accepted; nothing else notifies', async () => {
    await action('a', 'b', 'request');
    expect(notifyFriendRequest).toHaveBeenCalledTimes(1);
    expect(notifyFriendRequest).toHaveBeenCalledWith(expect.objectContaining({ id: 'b' }), expect.objectContaining({ uuid: 'uuid-a', name: 'Alice' }));
    await action('a', 'b', 'request');
    expect(notifyFriendRequest).toHaveBeenCalledTimes(1);

    await action('b', 'a', 'accept');
    expect(notifyFriendAccepted).toHaveBeenCalledTimes(1);
    expect(notifyFriendAccepted).toHaveBeenCalledWith(expect.objectContaining({ id: 'a' }), expect.objectContaining({ uuid: 'uuid-b', name: 'Bilal' }));
    await action('b', 'a', 'accept');
    await action('a', 'b', 'remove');
    expect(notifyFriendAccepted).toHaveBeenCalledTimes(1);
  });

  it('a request back to someone who asked you tells them it was accepted', async () => {
    await action('a', 'b', 'request');
    await action('b', 'a', 'request');
    expect(notifyFriendRequest).toHaveBeenCalledTimes(1);
    expect(notifyFriendAccepted).toHaveBeenCalledWith(expect.objectContaining({ id: 'a' }), expect.objectContaining({ uuid: 'uuid-b' }));
  });

  it('a request back to someone who asked you accepts theirs', async () => {
    shareWorld('a', 'b');
    await action('a', 'b', 'request');
    expect((await action('b', 'a', 'request')).body).toEqual({ relationship: 'friends' });
    expect(db.friendships).toEqual([expect.objectContaining({ status: 'accepted' })]);
  });

  it('"Not now" hides the request from the receiver while the sender still sees it waiting', async () => {
    shareWorld('a', 'b');
    await action('a', 'b', 'request');
    expect((await action('b', 'a', 'ignore')).body).toEqual({ relationship: 'request_received' });
    expect((await friendsOf('b')).incoming).toEqual([]);
    expect((await friendsOf('a')).outgoing).toHaveLength(1);
    expect((await action('a', 'b', 'request')).body).toEqual({ relationship: 'request_sent' });
    expect(db.friendships[0].status).toBe('ignored');
    // The receiver can still change their mind.
    expect((await action('b', 'a', 'accept')).body).toEqual({ relationship: 'friends' });
  });

  it('accept or ignore without a request is a conflict', async () => {
    expect((await action('a', 'b', 'accept')).status).toBe(409);
    expect((await action('a', 'b', 'ignore')).status).toBe(409);
    shareWorld('a', 'b');
    await action('a', 'b', 'request');
    // Only the receiver can accept.
    expect((await action('a', 'b', 'accept')).status).toBe(409);
  });

  it('cancel and remove delete the pair; both are safe to repeat', async () => {
    shareWorld('a', 'b');
    await action('a', 'b', 'request');
    expect((await action('a', 'b', 'cancel')).body).toEqual({ relationship: 'none' });
    expect((await action('a', 'b', 'cancel')).body).toEqual({ relationship: 'none' });
    expect(db.friendships).toHaveLength(0);

    await action('a', 'b', 'request');
    await action('b', 'a', 'accept');
    expect((await action('b', 'a', 'remove')).body).toEqual({ relationship: 'none' });
    expect((await action('b', 'a', 'remove')).body).toEqual({ relationship: 'none' });
    expect(db.friendships).toHaveLength(0);
  });

  it('block ends a friendship, stops requests both ways, and only the blocker can undo it', async () => {
    shareWorld('a', 'b');
    await action('a', 'b', 'request');
    await action('b', 'a', 'accept');
    expect((await action('a', 'b', 'block')).body).toEqual({ relationship: 'blocked_by_me' });
    expect(db.friendships).toEqual([expect.objectContaining({ status: 'blocked', requestedById: 'a', acceptedAt: null })]);

    expect(await action('a', 'b', 'request')).toEqual({ status: 403, body: { error: 'blocked' } });
    // The blocked side is never told
    expect((await action('b', 'a', 'unblock')).body).toEqual({ relationship: 'none' });
    expect(db.friendships[0].requestedById).toBe('a');

    expect((await friendsOf('a')).blocked).toEqual([{ uuid: 'uuid-b', name: 'Bilal' }]);
    expect((await friendsOf('b')).friends).toEqual([]);
    expect((await friendsOf('b')).blocked).toEqual([]);

    expect((await action('a', 'b', 'unblock')).body).toEqual({ relationship: 'none' });
    expect(db.friendships).toHaveLength(0);
  });

  describe('a request to someone who blocked you', () => {
    for (const kind of ['block', 'block_requests']) {
      it(`looks sent, and they get nothing (${kind})`, async () => {
        await action('a', 'b', kind);
        expect((await action('b', 'a', 'request')).body).toEqual({ relationship: 'request_sent' });
        expect((await friendsOf('b')).outgoing).toEqual([expect.objectContaining({ uuid: 'uuid-a', name: 'Alice' })]);
        const theirs = await friendsOf('a');
        expect(theirs.incoming).toEqual([]);
        expect(theirs.outgoing).toEqual([]);
        expect(notifyFriendRequest).not.toHaveBeenCalled();
        // Asking again, and cancelling, work as for any waiting request
        expect((await action('b', 'a', 'request')).body).toEqual({ relationship: 'request_sent' });
        expect((await action('b', 'a', 'cancel')).body).toEqual({ relationship: 'none' });
        expect((await friendsOf('b')).outgoing).toEqual([]);
      });

      it(`keeps a request that was already waiting on its sender's screen only (${kind})`, async () => {
        await action('b', 'a', 'request');
        await action('a', 'b', kind);
        expect((await friendsOf('a')).incoming).toEqual([]);
        expect((await friendsOf('b')).outgoing).toEqual([expect.objectContaining({ uuid: 'uuid-a' })]);
        expect((await action('a', 'b', 'accept')).status).toBe(409);
      });
    }

    it('meets the same rules as anyone, so no answer gives the block away', async () => {
      await send(putSettings, '/settings', 'PUT', { userUuid: 'uuid-a', settings: { friendRequestsFrom: 'nobody' } });
      await action('a', 'b', 'block_requests');
      expect(await action('b', 'a', 'request')).toEqual({ status: 403, body: { error: 'not_accepting_requests' } });
      expect(db.held).toEqual([]);
    });

    it('counts towards the waiting requests one person can have', async () => {
      for (let i = 0; i < MAX_OPEN_REQUESTS; i++) db.held.push({ fromId: 'b', toId: `z${i}`, createdAt: new Date() });
      expect(await action('b', 'a', 'request')).toEqual({ status: 429, body: { error: 'too_many_open_requests' } });
    });

    it('stays unsent after an unblock, and asking them yourself then makes you friends', async () => {
      await action('a', 'b', 'block_requests');
      await action('b', 'a', 'request');
      await action('a', 'b', 'unblock_requests');
      expect((await friendsOf('a')).incoming).toEqual([]);
      expect((await friendsOf('b')).outgoing).toHaveLength(1);
      expect((await action('a', 'b', 'request')).body).toEqual({ relationship: 'friends' });
      expect(db.held).toEqual([]);
      expect((await friendsOf('b')).outgoing).toEqual([]);
    });

    it('makes friends when both had asked while blocked, once both lifted their blocks', async () => {
      await action('a', 'b', 'block_requests');
      await action('b', 'a', 'block_requests');
      await action('a', 'b', 'request');
      await action('b', 'a', 'request');
      await action('a', 'b', 'unblock_requests');
      await action('b', 'a', 'unblock_requests');
      expect(db.held).toHaveLength(2);
      expect((await action('a', 'b', 'request')).body).toEqual({ relationship: 'friends' });
      expect(db.held).toEqual([]);
    });

    it('an everyday block leaves a friendship as it is, and is listed for whoever made it', async () => {
      await action('a', 'b', 'request');
      await action('b', 'a', 'accept');
      expect((await action('a', 'b', 'block_requests')).body).toEqual({ relationship: 'friends' });
      expect((await friendsOf('a')).requestBlocked).toEqual(['uuid-b']);
      expect((await friendsOf('b')).requestBlocked).toEqual([]);
      expect((await friendsOf('b')).friends).toHaveLength(1);
    });

    it('takes the everyday Block, and its undo, by chat address, for someone who is away', async () => {
      const omar = db.users.find((user) => user.uuid === 'uuid-b')!;
      omar.matrixChatId = '@omar:chat';
      const byChat = (kind: string) =>
        send(act, '/action', 'POST', { userUuid: 'uuid-a', targetUuid: '@omar:chat', action: kind, ...inBrowser() }).then((res) => res.status);
      expect(await byChat('block_requests')).toBe(200);
      expect((await friendsOf('a')).requestBlocked).toEqual(['uuid-b']);
      expect(await byChat('unblock_requests')).toBe(200);
      expect((await friendsOf('a')).requestBlocked).toEqual([]);
      // Only for those two
      expect(await byChat('request')).toBe(404);
    });

    describe('choices that arrive out of order', () => {
      const HOUR = 60 * 60 * 1000;
      /** A list read after everything stored so far: what somebody looking at it now has seen. */
      const readList = async () => {
        await new Promise((resolve) => setTimeout(resolve, 2));
        return (await friendsOf('a')).readAt as number;
      };
      const post = (body: Record<string, unknown>) =>
        send(act, '/action', 'POST', { userUuid: 'uuid-a', ...body }).then(async (res) => ({ status: res.status, body: await res.json() }));
      /** From one browser, which counts a choice by when it was made; one of unknown time says nothing about its place. */
      const choose = async (targetUuid: string, kind: string, chosenAt?: number) =>
        post({
          targetUuid,
          action: kind,
          chosenAt,
          ...(chosenAt === 0 ? {} : { device: 'tab', seq: chosenAt ?? Date.now() }),
          ...(kind === 'unblock_requests' ? { seen: await readList() } : {}),
        });
      const blocked = async () => (await friendsOf('a')).requestBlocked;
      const refused = { status: 409, body: { error: 'superseded' } };
      let now: number;

      beforeEach(() => {
        now = Date.now();
        db.users.find((user) => user.uuid === 'uuid-b')!.matrixChatId = '@omar:chat';
      });

      it.each([
        ['@omar:chat', 'uuid-b'],
        ['uuid-b', '@omar:chat'],
      ])('keeps a Block against an older unblock that did not get through, made as %s before a Block as %s', async (first, second) => {
        await choose(first, 'block_requests', now - 3 * HOUR);
        expect((await choose(second, 'block_requests', now - HOUR)).status).toBe(200);
        expect(await choose(first, 'unblock_requests', now - 2 * HOUR)).toEqual(refused);
        expect(await blocked()).toEqual(['uuid-b']);
      });

      it.each([
        ['@omar:chat', 'uuid-b'],
        ['uuid-b', '@omar:chat'],
      ])('keeps a lift against an older Block that did not get through, made as %s before a lift as %s', async (first, second) => {
        expect((await choose(second, 'unblock_requests', now - HOUR)).status).toBe(200);
        expect(await choose(first, 'block_requests', now - 2 * HOUR)).toEqual(refused);
        expect(await blocked()).toEqual([]);
      });

      it('notes a lift without it counting as a Block', async () => {
        await choose('uuid-b', 'block_requests', now - 2 * HOUR);
        await choose('uuid-b', 'unblock_requests', now - HOUR);
        expect(await blocked()).toEqual([]);
        await action('b', 'a', 'request');
        expect((await friendsOf('a')).incoming).toEqual([expect.objectContaining({ uuid: 'uuid-b' })]);
      });

      it('takes a Block whose time is not known only where no lift is noted', async () => {
        await choose('@omar:chat', 'block_requests', 0);
        expect(await blocked()).toEqual(['uuid-b']);
        await choose('uuid-b', 'unblock_requests', now - HOUR);
        expect(await choose('@omar:chat', 'block_requests', 0)).toEqual(refused);
        expect(await blocked()).toEqual([]);
        // Chosen now, or by a game that says no time, it is a new choice
        expect((await choose('@omar:chat', 'block_requests')).status).toBe(200);
        expect(await blocked()).toEqual(['uuid-b']);
      });

      it('takes a time ahead of its clock as now', async () => {
        await post({ targetUuid: 'uuid-b', action: 'block_requests', chosenAt: now + 24 * HOUR });
        expect(db.playerBlocks[0].createdAt.getTime()).toBeLessThanOrEqual(Date.now());
      });

      const block = (extra: Record<string, unknown> = {}) => post({ targetUuid: 'uuid-b', action: 'block_requests', chosenAt: now - HOUR, ...extra });
      const unblock = (extra: Record<string, unknown> = {}) => post({ targetUuid: '@omar:chat', action: 'unblock_requests', ...extra });

      it('keeps a Block against an unblock that says nothing of what its maker had seen', async () => {
        await block({ device: 'phone', seq: 1 });
        // An older app, and a browser that had read no list: neither is told apart from a late one
        expect(await unblock()).toEqual(refused);
        expect(await unblock({ chosenAt: now })).toEqual(refused);
        expect(await unblock({ chosenAt: now, device: 'tab', seq: 9 })).toEqual(refused);
        expect(await blocked()).toEqual(['uuid-b']);
      });

      it('keeps a Block stored after the list its maker had was read, whatever the two times say', async () => {
        const seen = await readList();
        // Made on the phone before the unblock below by every clock, and stored after its maker last looked
        await block({ device: 'phone', seq: 1 });
        expect(await unblock({ chosenAt: now, device: 'tab', seq: 2, seen })).toEqual(refused);
        expect(await blocked()).toEqual(['uuid-b']);
        // Looked again, and chosen again
        expect((await unblock({ chosenAt: now, device: 'tab', seq: 3, seen: await readList() })).status).toBe(200);
        expect(await blocked()).toEqual([]);
      });

      it('leaves a tie with the Block', async () => {
        await block({ device: 'phone', seq: 1 });
        const stored = db.playerBlocks[0].writtenAt!.getTime();
        expect(await unblock({ chosenAt: now, seen: stored })).toEqual(refused);
        await new Promise((resolve) => setTimeout(resolve, 2));
        expect((await unblock({ chosenAt: now, seen: stored + 1 })).status).toBe(200);
      });

      it('goes by one browser’s own count, also when the road makes the earlier choice look later', async () => {
        await post({ targetUuid: 'uuid-b', action: 'block_requests', chosenAt: now, device: 'tab', seq: 1 });
        expect((await unblock({ chosenAt: now - 500, device: 'tab', seq: 2 })).status).toBe(200);
        expect(await blocked()).toEqual([]);
        // Sent again, it is answered the same way
        expect((await unblock({ chosenAt: now - 500, device: 'tab', seq: 2 })).status).toBe(200);
        // And once it was blocked again, the old one lifts nothing: from this browser or from another one
        await post({ targetUuid: 'uuid-b', action: 'block_requests', chosenAt: now - HOUR, device: 'tab', seq: 3 });
        expect(await unblock({ chosenAt: now, device: 'tab', seq: 2, seen: await readList() })).toEqual(refused);
        expect(await blocked()).toEqual(['uuid-b']);
      });

      it('takes a Block chosen since the list an unblock was made from', async () => {
        const seen = now - 2 * HOUR;
        expect((await unblock({ chosenAt: now, device: 'phone', seq: 1, seen })).status).toBe(200);
        // Not known to be older than the unblock, so it holds
        expect((await block({ device: 'tab', seq: 1 })).status).toBe(200);
        expect(await blocked()).toEqual(['uuid-b']);
      });

      it('drops a note of a lift once no device sends a choice that old', async () => {
        const then = new Date(now - 40 * 24 * HOUR);
        db.lifts.push({ blockerId: 'a', blockedId: 'c', createdAt: then, writtenAt: then });
        await choose('uuid-b', 'block_requests', now);
        expect(db.lifts).toEqual([]);
      });

      it('keeps the note of a lift made now from a list read longer ago than that', async () => {
        const seen = now - 40 * 24 * HOUR;
        await post({ targetUuid: 'uuid-b', action: 'block_requests', chosenAt: seen - HOUR, device: 'tab', seq: 1 });
        db.playerBlocks[0].writtenAt = new Date(seen - HOUR);
        expect((await unblock({ chosenAt: now, device: 'phone', seq: 1, seen })).status).toBe(200);
        // Ordered by what its maker had seen, and kept by when it was noted here
        expect(db.lifts).toEqual([expect.objectContaining({ blockedId: 'b', createdAt: new Date(seen) })]);
        expect(await blocked()).toEqual([]);
      });
    });

    it('lifting a People list Block leaves the everyday Block', async () => {
      await action('a', 'b', 'block_requests');
      await action('a', 'b', 'block');
      await action('a', 'b', 'unblock');
      expect((await friendsOf('a')).requestBlocked).toEqual(['uuid-b']);
      expect((await action('b', 'a', 'request')).body).toEqual({ relationship: 'request_sent' });
      expect((await friendsOf('a')).incoming).toEqual([]);
    });

    it('stops everyone holding a chat address that two accounts hold', async () => {
      db.users.find((user) => user.uuid === 'uuid-b')!.matrixChatId = '@twice:chat';
      addUser('t', 'Twin', { matrixChatId: '@twice:chat' });
      const byChat = (kind: string) => send(act, '/action', 'POST', { userUuid: 'uuid-a', targetUuid: '@twice:chat', action: kind, ...inBrowser() });
      expect((await byChat('block_requests')).status).toBe(200);
      expect((await friendsOf('a')).requestBlocked).toEqual(expect.arrayContaining(['uuid-b', 'uuid-t']));
      expect((await byChat('unblock_requests')).status).toBe(200);
      expect((await friendsOf('a')).requestBlocked).toEqual([]);
    });

    it('tells the game a held request is sent, and still tells it of a block', async () => {
      const standing = () => get(relationship, '/relationship', { userUuid: 'uuid-b', targetUuid: 'uuid-a' }).then((res) => res.json());
      await action('a', 'b', 'block_requests');
      await action('b', 'a', 'request');
      expect((await standing()).relationship).toBe('request_sent');
      await action('a', 'b', 'block');
      expect((await standing()).relationship).toBe('blocked_by_them');
    });

    it('keeps your own Block as yours when they block back', async () => {
      await action('a', 'b', 'block');
      await action('b', 'a', 'block');
      for (const from of ['a', 'b']) {
        const to = from === 'a' ? 'b' : 'a';
        const res = await get(relationship, '/relationship', { userUuid: `uuid-${from}`, targetUuid: `uuid-${to}` });
        expect((await res.json()).relationship).toBe('blocked_by_me');
      }
    });

    it('does not list a request an older Orbit let through an everyday Block', async () => {
      await action('b', 'a', 'request');
      db.playerBlocks.push({ blockerId: 'a', blockedId: 'b', kind: 'requests', createdAt: new Date() });
      expect((await friendsOf('a')).incoming).toEqual([]);
    });

    it('can block back without learning they blocked first', async () => {
      await action('a', 'b', 'block');
      expect((await action('b', 'a', 'block')).body).toEqual({ relationship: 'blocked_by_me' });
      // Theirs looks and works like any Block, before and after the first one is lifted
      for (const lift of [false, true]) {
        if (lift) await action('a', 'b', 'unblock');
        expect(await friendsOf('b')).toMatchObject({ blocked: [{ uuid: 'uuid-a' }], outgoing: [], requestBlocked: [] });
        expect(await action('b', 'a', 'request')).toEqual({ status: 403, body: { error: 'blocked' } });
      }
      expect((await action('a', 'b', 'request')).body).toEqual({ relationship: 'request_sent' });
      expect((await friendsOf('b')).incoming).toEqual([]);
    });
  });

  it('by default anyone signed in can send a request', async () => {
    expect((await action('a', 'b', 'request')).body).toEqual({ relationship: 'request_sent' });
    expect((await friendsOf('b')).incoming[0].sharedWorld).toBeNull();
  });

  it('with "Shared worlds" only people who share a world can send a request', async () => {
    await send(putSettings, '/settings', 'PUT', { userUuid: 'uuid-b', settings: { friendRequestsFrom: 'shared_world' } });
    expect(await action('a', 'b', 'request')).toEqual({ status: 403, body: { error: 'no_shared_world' } });

    // A visit to the same world in the last 30 days counts.
    db.visits.push({ userId: 'a', worldId: 'w9', worldName: 'Cafe', accessedAt: new Date() });
    db.visits.push({ userId: 'b', worldId: 'w9', worldName: 'Cafe', accessedAt: new Date() });
    expect((await action('a', 'b', 'request')).body).toEqual({ relationship: 'request_sent' });
    // Named beside the request only when they show it on their passport
    expect((await friendsOf('b')).incoming[0].sharedWorld).toBeNull();
    showsStamp('w9', 'Cafe');
    expect((await friendsOf('b')).incoming[0].sharedWorld).toBe('Cafe');
  });

  it('respects "nobody" for friend requests', async () => {
    shareWorld('a', 'c');
    await send(putSettings, '/settings', 'PUT', { userUuid: 'uuid-c', settings: { friendRequestsFrom: 'nobody' } });
    expect(await action('a', 'c', 'request')).toEqual({ status: 403, body: { error: 'not_accepting_requests' } });
  });

  it(`caps open requests at ${MAX_OPEN_REQUESTS}`, async () => {
    for (let i = 0; i < MAX_OPEN_REQUESTS; i++) {
      db.friendships.push({
        id: `x${i}`, user1Id: 'a', user2Id: `z${i}`, status: i % 2 ? 'pending' : 'ignored',
        requestedById: 'a', createdAt: new Date(), acceptedAt: null,
      });
    }
    shareWorld('a', 'b');
    expect(await action('a', 'b', 'request')).toEqual({ status: 429, body: { error: 'too_many_open_requests' } });
  });

  describe('settings', () => {
    it('start at the defaults', async () => {
      const res = await get(getSettings, '/settings', { userUuid: 'uuid-a' });
      expect(await res.json()).toEqual({
        settings: { ringFrom: 'friends_and_members', friendRequestsFrom: 'anyone', findableByName: true, friendsSeeLocation: true },
      });
    });

    it('save partial changes and reject unknown fields or values', async () => {
      const res = await send(putSettings, '/settings', 'PUT', { userUuid: 'uuid-a', settings: { ringFrom: 'nobody', findableByName: true } });
      expect((await res.json()).settings).toEqual(expect.objectContaining({ ringFrom: 'nobody', findableByName: true, friendsSeeLocation: true }));

      expect((await send(putSettings, '/settings', 'PUT', { userUuid: 'uuid-a', settings: { ringFrom: 'everyone' } })).status).toBe(400);
      expect((await send(putSettings, '/settings', 'PUT', { userUuid: 'uuid-a', settings: { email: 'x' } })).status).toBe(400);
      expect((await send(putSettings, '/settings', 'PUT', { userUuid: 'uuid-a', settings: { toString: 'x' } })).status).toBe(400);
      expect((await send(putSettings, '/settings', 'PUT', { userUuid: 'uuid-a', settings: [] })).status).toBe(400);
      expect(db.preferences.find((p) => p.key === 'people.ringFrom')?.value).toBe('nobody');
    });

    it('a friend who hides their location shows shareLocation false and no last seen', async () => {
      shareWorld('a', 'b');
      await action('a', 'b', 'request');
      await action('b', 'a', 'accept');
      const at = new Date('2026-10-04T10:00:00Z');
      db.visits.push({ userId: 'b', worldId: 'w1', worldName: 'Main Hall', accessedAt: new Date('2026-10-03T10:00:00Z') });
      db.visits.push({ userId: 'b', worldId: 'w1', worldName: 'Main Hall', accessedAt: at });
      expect((await friendsOf('a')).friends[0]).toEqual(expect.objectContaining({ shareLocation: true, lastSeenAt: at.toISOString() }));

      await send(putSettings, '/settings', 'PUT', { userUuid: 'uuid-b', settings: { friendsSeeLocation: false } });
      expect((await friendsOf('a')).friends[0]).toEqual(expect.objectContaining({ shareLocation: false, lastSeenAt: null }));
    });

    it('turning the switch back on never shares with more than friends', async () => {
      const room = () => db.preferences.find((p) => p.userId === 'b' && p.key === 'people.shareRoom')?.value;
      db.preferences.push({ userId: 'b', key: 'people.shareRoom', value: 'friends' });
      await send(putSettings, '/settings', 'PUT', { userUuid: 'uuid-b', settings: { friendsSeeLocation: false } });
      expect(room()).toBe('nobody');
      await send(putSettings, '/settings', 'PUT', { userUuid: 'uuid-b', settings: { friendsSeeLocation: true } });
      expect(room()).toBe('friends');
    });

    it('turning the switch on leaves a choice saved in Sharing while it was running', async () => {
      const row = { userId: 'b', key: 'people.shareRoom', value: 'nobody' as string };
      db.preferences.push(row);
      const real = (prisma.userPreference.findMany as jest.Mock).getMockImplementation()!;
      (prisma.userPreference.findMany as jest.Mock).mockImplementationOnce(async (args: unknown) => {
        const read = await real(args);
        row.value = 'everyone';
        return read;
      });
      await savePeopleSettings('b', { friendsSeeLocation: true });
      expect(row.value).toBe('everyone');
    });
  });

  describe('search', () => {
    beforeEach(async () => {
      addUser('d', 'Bilal Two');
      db.preferences.push({ userId: 'd', key: 'people.findableByName', value: false });
      db.members.push({ userId: 'b', worldId: 'w1', worldName: 'Main Hall', universeName: 'Bawes' });
      db.members.push({ userId: 'b', worldId: 'w2', worldName: 'Lab', universeName: 'Other' });
      db.members.push({ userId: 'b', worldId: 'w3', worldName: 'Third', universeName: 'Third' });
    });

    it('finds people unless they turned it off, with up to two universes', async () => {
      await send(putSettings, '/settings', 'PUT', { userUuid: 'uuid-b', settings: { findableByName: false } });
      expect(await (await get(search, '/search', { userUuid: 'uuid-a', q: 'bil' })).json()).toEqual({ results: [] });

      await send(putSettings, '/settings', 'PUT', { userUuid: 'uuid-b', settings: { findableByName: true } });
      const res = await get(search, '/search', { userUuid: 'uuid-a', q: 'BIL' });
      expect(await res.json()).toEqual({
        results: [{ uuid: 'uuid-b', name: 'Bilal', chatId: null, characterTextures: [], universes: ['Bawes', 'Other'], relationship: 'none' }],
      });
    });

    it('gives the chat id, which is built from the email, only to a friend, never to a stranger or a pending request', async () => {
      const chatIdOf = async (as: string, q = 'bil') => (await (await get(search, '/search', { userUuid: `uuid-${as}`, q })).json()).results[0];
      expect(await chatIdOf('a')).toMatchObject({ relationship: 'none', chatId: null });
      await action('a', 'b', 'request');
      expect(await chatIdOf('a')).toMatchObject({ relationship: 'request_sent', chatId: null });
      expect(await chatIdOf('b', 'ali')).toMatchObject({ relationship: 'request_received', chatId: null });
      await action('b', 'a', 'accept');
      expect(await chatIdOf('a')).toMatchObject({ relationship: 'friends', chatId: '@b:chat' });
    });

    describe('the Woka shown next to a name', () => {
      const bilalsWoka = [{ id: 'body', url: 'https://assets.example/body.png' }, { id: 'hat', url: 'https://assets.example/hat.png' }];
      const firstResult = async (as: string) => (await (await get(search, '/search', { userUuid: `uuid-${as}`, q: 'bil' })).json()).results[0];

      it("gives a stranger their real Woka layers without their chat id", async () => {
        jest.mocked(wokaTexturesForMany).mockImplementation(async (ids: string[]) => new Map(ids.map((id) => [id, bilalsWoka])));
        const stranger = await firstResult('a');
        expect(stranger).toMatchObject({ relationship: 'none', chatId: null, characterTextures: bilalsWoka });
        expect(JSON.stringify(stranger)).not.toContain('@b:chat');
      });

      it('gives none to someone without a Woka of their own, so the game draws its default', async () => {
        expect(await firstResult('a')).toMatchObject({ characterTextures: [] });
      });

      it('still lists people when the Woka lookup fails', async () => {
        jest.mocked(wokaTexturesForMany).mockRejectedValue(new Error('db down'));
        expect(await firstResult('a')).toMatchObject({ uuid: 'uuid-b', name: 'Bilal', characterTextures: [] });
      });
    });

    describe('the universes shown next to a name', () => {
      const universesOf = async (as: string, q = 'bil') => {
        const res = await get(search, '/search', { userUuid: `uuid-${as}`, q });
        return (await res.json()).results.map((r: { universes: string[] }) => r.universes);
      };
      const befriend = async (from: string, to: string) => {
        await action(from, to, 'request');
        await action(to, from, 'accept');
      };

      it('leaves out private worlds and private universes', async () => {
        db.members.length = 0;
        db.members.push({ userId: 'b', worldId: 'w1', worldName: 'Main Hall', universeName: 'Bawes' });
        db.members.push({ userId: 'b', worldId: 'w2', worldName: 'Lab', universeName: 'Secret universe', universePublic: false });
        db.members.push({ userId: 'b', worldId: 'w3', worldName: 'Back room', universeName: 'Quiet', worldPublic: false });
        expect(await universesOf('a')).toEqual([['Bawes']]);
      });

      it('shows none to a stranger when the person shows their passport to friends, but shows them to a friend', async () => {
        db.preferences.push({ userId: 'b', key: 'people.sharePassport', value: 'friends' });
        expect(await universesOf('a')).toEqual([[]]);
        await befriend('a', 'b');
        expect(await universesOf('a')).toEqual([['Bawes', 'Other']]);
      });

      it('shows none to anyone, friends included, when the person shows their passport to no one', async () => {
        db.preferences.push({ userId: 'b', key: 'people.sharePassport', value: 'nobody' });
        expect(await universesOf('a')).toEqual([[]]);
        await befriend('a', 'b');
        expect(await universesOf('a')).toEqual([[]]);
      });

      it('still finds the person by name when no universe may be shown', async () => {
        db.preferences.push({ userId: 'b', key: 'people.sharePassport', value: 'nobody' });
        const res = await get(search, '/search', { userUuid: 'uuid-a', q: 'bil' });
        expect((await res.json()).results.map((r: { uuid: string }) => r.uuid)).toEqual(['uuid-b']);
      });
    });

    it('sends a null chatId for someone without a chat account yet, so the game keeps the default Woka', async () => {
      db.users.find((u) => u.id === 'b')!.matrixChatId = null;
      const res = await get(search, '/search', { userUuid: 'uuid-a', q: 'bil' });
      expect((await res.json()).results).toEqual([expect.objectContaining({ uuid: 'uuid-b', chatId: null })]);
    });

    it('finds someone who never touched the setting', async () => {
      const res = await get(search, '/search', { userUuid: 'uuid-a', q: 'bil' });
      expect((await res.json()).results.map((r: { uuid: string }) => r.uuid)).toEqual(['uuid-b']);
    });

    it('hides blocked pairs in both directions and never returns yourself', async () => {
      await action('b', 'a', 'block');
      expect((await (await get(search, '/search', { userUuid: 'uuid-a', q: 'bil' })).json()).results).toEqual([]);
      expect((await (await get(search, '/search', { userUuid: 'uuid-b', q: 'ali' })).json()).results).toEqual([]);
      expect((await (await get(search, '/search', { userUuid: 'uuid-a', q: 'ali' })).json()).results).toEqual([]);
    });

    it('needs 2 to 64 characters', async () => {
      expect((await get(search, '/search', { userUuid: 'uuid-a', q: ' b ' })).status).toBe(400);
      expect((await get(search, '/search', { userUuid: 'uuid-a', q: 'b'.repeat(65) })).status).toBe(400);
    });
  });

  it('places says nothing of where a kept room is to anyone who may not go in', async () => {
    const link = 'https://play.example/@/bawes/hub/finance';
    const finance = {
      id: 'finance', slug: 'finance', name: 'Finance', isPublic: false, enterRoleIds: ['r-accountant'],
      world: { id: 'hub', slug: 'hub', name: 'Hub', isPublic: true, universe: { slug: 'bawes', name: 'Bawes', ownerId: 'somebody', isPublic: true } },
    };
    const find = jest.mocked(fakePrisma.room.findMany);
    find.mockResolvedValueOnce([finance] as never);
    expect(await (await send(places, '/places', 'POST', { playUris: [link] })).json()).toEqual({
      places: { [link]: { universe: '', world: '', room: 'Private room', restricted: true } },
    });
    // Its universe's owner is named it
    const owner = db.users[0];
    find.mockResolvedValueOnce([finance] as never);
    const owned = { ...finance, world: { ...finance.world, universe: { ownerId: owner.id } } };
    find.mockResolvedValueOnce([owned] as never);
    find.mockResolvedValueOnce([owned] as never);
    expect(await (await send(places, '/places', 'POST', { playUris: [link], viewerUuid: owner.uuid })).json()).toEqual({
      places: { [link]: { universe: 'Bawes', world: 'Hub', room: 'Finance' } },
    });
  });

  it('places names Universe rooms and leaves other links unnamed', async () => {
    db.rooms.push({ universe: 'bawes', universeName: 'Bawes', world: 'hub', worldName: 'Hub', slug: 'lobby', name: 'Main Hall' });
    const known = 'https://play.example/@/bawes/hub/lobby';
    const res = await send(places, '/places', 'POST', { playUris: [known, 'https://play.example/@/bawes/hub/gone', 'https://play.example/~/maps/x.wam'] });
    expect(await res.json()).toEqual({
      places: {
        [known]: { universe: 'Bawes', world: 'Hub', room: 'Main Hall' },
        'https://play.example/@/bawes/hub/gone': null,
        'https://play.example/~/maps/x.wam': null,
      },
    });
    db.rooms.push({ universe: 'bawes', universeName: 'Bawes', world: 'hub', worldName: 'Hub', slug: 'café corner', name: 'Café' });
    db.rooms.push({ universe: 'bawes', universeName: 'Bawes', world: 'hub', worldName: 'Hub', slug: '50%-off', name: 'Sale' });
    const encoded = 'https://play.example/@/bawes/hub/caf%C3%A9%20corner';
    const percent = 'https://play.example/@/bawes/hub/50%25-off';
    const malformed = 'https://play.example/@/bawes/hub/50%';
    expect(await (await send(places, '/places', 'POST', { playUris: [encoded, percent, malformed] })).json()).toEqual({
      places: {
        [encoded]: { universe: 'Bawes', world: 'Hub', room: 'Café' },
        [percent]: { universe: 'Bawes', world: 'Hub', room: 'Sale' },
        [malformed]: null,
      },
    });
    expect((await send(places, '/places', 'POST', { playUris: Array(51).fill(known) })).status).toBe(400);
    expect((await send(places, '/places', 'POST', { playUris: [1] })).status).toBe(400);
    expect((await send(places, '/places', 'POST', { playUris: [known] }, {} as typeof auth)).status).toBe(401);
  });

  it('relationship returns the pair, whether they share a world as members, and the target invite and location settings', async () => {
    shareWorld('a', 'b');
    await action('a', 'b', 'request');
    await send(putSettings, '/settings', 'PUT', { userUuid: 'uuid-b', settings: { ringFrom: 'friends_and_members' } });
    const res = await get(relationship, '/relationship', { userUuid: 'uuid-b', targetUuid: 'uuid-a' });
    expect(await res.json()).toEqual({ relationship: 'request_received', sharedWorld: true, target: { ringFrom: 'friends_and_members', friendsSeeLocation: true } });
    const back = await get(relationship, '/relationship', { userUuid: 'uuid-a', targetUuid: 'uuid-b' });
    expect(await back.json()).toEqual({ relationship: 'request_sent', sharedWorld: true, target: { ringFrom: 'friends_and_members', friendsSeeLocation: true } });
    expect((await get(relationship, '/relationship', { userUuid: 'uuid-a', targetUuid: 'uuid-g' })).status).toBe(404);
  });

  it('relationship says sharedWorld only when both are members of one world', async () => {
    db.members.push({ userId: 'a', worldId: 'w1', worldName: 'Main Hall', universeName: 'Bawes' });
    db.members.push({ userId: 'b', worldId: 'w2', worldName: 'Other', universeName: 'Bawes' });
    const apart = await get(relationship, '/relationship', { userUuid: 'uuid-a', targetUuid: 'uuid-b' });
    expect((await apart.json()).sharedWorld).toBe(false);
    db.members.push({ userId: 'b', worldId: 'w1', worldName: 'Main Hall', universeName: 'Bawes' });
    const together = await get(relationship, '/relationship', { userUuid: 'uuid-a', targetUuid: 'uuid-b' });
    expect((await together.json()).sharedWorld).toBe(true);
  });

  it('a player who never chose gets Everyone it reaches, and a saved choice is kept', async () => {
    expect((await (await get(getSettings, '/settings', { userUuid: 'uuid-a' })).json()).settings.ringFrom).toBe('friends_and_members');
    await send(putSettings, '/settings', 'PUT', { userUuid: 'uuid-a', settings: { ringFrom: 'friends' } });
    expect((await (await get(getSettings, '/settings', { userUuid: 'uuid-a' })).json()).settings.ringFrom).toBe('friends');
  });
});

describe('/api/friends: words sent with a request ("Ask to meet")', () => {
  const env = process.env.ADMIN_API_TOKEN;
  beforeAll(() => { process.env.ADMIN_API_TOKEN = TOKEN; });
  afterAll(() => { process.env.ADMIN_API_TOKEN = env; });

  beforeEach(() => {
    db.reset();
    jest.clearAllMocks();
    jest.mocked(wokaTexturesForMany).mockResolvedValue(new Map());
    addUser('a', 'Adam');
    addUser('l', 'Lina');
  });

  async function ask(from: string, to: string, reason: unknown, kind = 'request') {
    const res = await send(act, '/action', 'POST', { userUuid: `uuid-${from}`, targetUuid: `uuid-${to}`, action: kind, reason });
    return { status: res.status, body: await res.json() };
  }

  it('names a world beside a request only when the sender shows it and the person asked has been there', async () => {
    shareWorld('a', 'l');
    await ask('a', 'l', 'Hi Lina');
    // Both are members, but Adam shows nothing: the world is not named
    expect((await friendsOf('l')).incoming[0].sharedWorld).toBeNull();
    jest.mocked(visibleStamps).mockResolvedValueOnce([
      { worldId: 'w9', world: 'Elsewhere', universe: { id: 'u', name: 'U' }, visits: 1, since: '' },
      { worldId: 'w1', world: 'Main Hall', universe: { id: 'u', name: 'U' }, visits: 1, since: '' },
    ]);
    expect((await friendsOf('l')).incoming[0].sharedWorld).toBe('Main Hall');
    expect(visibleStamps).toHaveBeenLastCalledWith('l', 'a', expect.any(Number));
  });

  it('shows the words to the person asked, and to nobody as their own', async () => {
    expect(await ask('a', 'l', '  Hi Lina,\n  I\u2019m Adam.\u202e ')).toEqual({ status: 200, body: { relationship: 'request_sent' } });
    expect((await friendsOf('l')).incoming[0].reason).toBe('Hi Lina, I\u2019m Adam.');
    expect((await friendsOf('a')).outgoing[0]).not.toHaveProperty('reason');
  });

  it('keeps the words as the first thing between friends, saying whose they were', async () => {
    await ask('a', 'l', 'Hi Lina');
    await action('l', 'a', 'accept');
    expect((await friendsOf('a')).friends[0].hello).toEqual({ text: 'Hi Lina', fromMe: true });
    expect((await friendsOf('l')).friends[0].hello).toEqual({ text: 'Hi Lina', fromMe: false });
  });

  it('has no words for a plain request', async () => {
    await action('a', 'l', 'request');
    expect((await friendsOf('l')).incoming[0].reason).toBeNull();
    await action('l', 'a', 'accept');
    expect((await friendsOf('l')).friends[0].hello).toBeNull();
  });

  it('adds words to a waiting plain request once, and refuses other words after that', async () => {
    await action('a', 'l', 'request');
    expect((await ask('a', 'l', 'Hi Lina')).status).toBe(200);
    expect((await ask('a', 'l', 'Hi Lina')).status).toBe(200);
    expect(await ask('a', 'l', 'Other words')).toEqual({ status: 409, body: { error: 'already_asked' } });
    expect((await friendsOf('l')).incoming[0].reason).toBe('Hi Lina');
    expect(notifyFriendRequest).toHaveBeenCalledTimes(1);
  });

  it('answers the same after "Not now" as while waiting, and shows them nothing new', async () => {
    await ask('a', 'l', 'Hi Lina');
    await action('l', 'a', 'ignore');
    expect((await ask('a', 'l', 'Hi Lina')).body).toEqual({ relationship: 'request_sent' });
    expect((await friendsOf('l')).incoming).toEqual([]);
  });

  it('drops the words when either blocks', async () => {
    await ask('a', 'l', 'Hi Lina');
    await action('l', 'a', 'block');
    expect(db.friendships[0].reason).toBeNull();
  });

  it('refuses words that are too long or not words, and stores nothing', async () => {
    expect(await ask('a', 'l', 'x'.repeat(301))).toEqual({ status: 400, body: { error: 'reason_too_long' } });
    expect(await ask('a', 'l', { text: 'hi' })).toEqual({ status: 400, body: { error: 'invalid_reason' } });
    expect(db.friendships).toHaveLength(0);
    // 300 characters outside the basic plane are 300, not 600.
    expect((await ask('a', 'l', '\u{1F600}'.repeat(300))).status).toBe(200);
  });
});
