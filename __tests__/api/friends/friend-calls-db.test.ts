/** Run against a migrated throwaway Postgres, as in db-tests.yml. */
import { randomUUID } from 'node:crypto';
import { readFileSync } from 'node:fs';
import path from 'node:path';
import { Prisma } from '@prisma/client';
import { NextRequest } from 'next/server';
import { POST } from '@/app/api/friends/calls/route';
import { prisma } from '@/lib/db';
import { applyFriendAction, orderedPair, savePeopleSettings, type Account } from '@/lib/friends';
import { changeGrant, checkFriendCall, readCallSettings, saveCallSetting } from '@/lib/friend-calls';

jest.mock('@/lib/push-messages', () => ({ notifyFriendRequest: jest.fn(), notifyFriendAccepted: jest.fn() }));

const run = process.env.ROLES_DB_TEST === 'yes' ? describe : describe.skip;
const people: string[] = [];
const denied = { allowed: false, allowedByMe: false };

async function person(name = 'Lime', isGuest = false, matrixChatId = `@leaf-${randomUUID()}:example.test`) {
  const user = await prisma.user.create({ data: { uuid: `calls-${randomUUID()}`, name, isGuest, matrixChatId } });
  people.push(user.id);
  return { id: user.id, uuid: user.uuid, name, matrixChatId };
}

const friends = (a: Account, b: Account) => prisma.friendship.create({
  data: { ...orderedPair(a.id, b.id), status: 'accepted' },
});

function post(me: Account, payload: Record<string, unknown>, authenticated = true) {
  return POST(new NextRequest('https://orbit.example.test/api/friends/calls', {
    method: 'POST',
    headers: authenticated ? { Authorization: `Bearer ${process.env.ADMIN_API_TOKEN}` } : {},
    body: JSON.stringify({ userUuid: me.uuid, ...payload }),
  }));
}

run('private call permission on the existing friends service', () => {
  afterAll(async () => {
    await prisma.user.deleteMany({ where: { id: { in: people } } });
    await prisma.$disconnect();
  });

  it('requires the authenticated service and a signed-in actor and refuses an invitation-only choice', async () => {
    const me = await person();
    expect((await post(me, { action: 'settings' }, false)).status).toBe(401);
    expect((await post(await person('Dune', true), { action: 'settings' })).status).toBe(403);
    expect((await post(me, { action: 'set', callFrom: 'friends_and_members' })).status).toBe(400);
    expect((await post(me, { action: 'check' })).status).toBe(400);
    expect((await post(me, { action: 'other' })).status).toBe(400);
    const result = await post(me, { action: 'settings' });
    expect(result.headers.get('cache-control')).toBe('no-store');
    expect(await result.json()).toEqual({ callFrom: 'friends', allowed: [] });
  });

  it('copies legacy Nobody once, and later edits of either preference are independent', async () => {
    const a = await person();
    const b = await person();
    await friends(a, b);
    await savePeopleSettings(a.id, { ringFrom: 'nobody' });
    // Exercise the actual data-copy statement with a pre-existing choice, after CI migrated an empty DB.
    const sql = readFileSync(path.join(process.cwd(), 'prisma/migrations/20270102120000_friend_calls/migration.sql'), 'utf8');
    const seed = sql.match(/INSERT INTO "user_preferences"[\s\S]*?DO NOTHING;/)?.[0];
    if (!seed) throw new Error('Missing call preference migration');
    await prisma.$executeRaw(Prisma.raw(seed));
    expect((await readCallSettings(a)).callFrom).toBe('nobody');
    expect(await checkFriendCall(b, a.uuid)).toEqual(denied);
    await savePeopleSettings(a.id, { ringFrom: 'friends' });
    expect((await readCallSettings(a)).callFrom).toBe('nobody');
    await savePeopleSettings(b.id, { ringFrom: 'nobody' });
    expect((await checkFriendCall(a, b.uuid)).allowed).toBe(true);
    await saveCallSetting(a, 'friends');
    expect((await checkFriendCall(b, a.uuid)).allowed).toBe(true);
    await saveCallSetting(b, 'friends');
    const choice = await prisma.userPreference.findUnique({ where: { userId_key: { userId: b.id, key: 'people.ringFrom' } } });
    expect(choice?.value).toBe('nobody');
  });

  it('uses real friendship and explicit permission, never a flag, and leaves the opposite direction alone', async () => {
    const a = await person();
    const b = await person('Clover');
    const check = { action: 'check', targetUuid: b.uuid, friends: true, allowed: true, callFrom: 'friends' };
    expect(await (await post(a, check)).json()).toEqual(denied);
    await friends(a, b);
    expect(await (await post(a, check)).json()).toEqual({
      allowed: true, allowedByMe: false, targetUuid: b.uuid, name: b.name, isFriend: true, chatId: b.matrixChatId,
    });
    await applyFriendAction(b, a, 'remove');
    expect(await (await post(a, check)).json()).toEqual(denied);

    const allow = { action: 'allow', targetUuid: a.matrixChatId };
    const grant = await (await post(b, allow)).json();
    expect(grant).toEqual({ changedUuid: a.uuid, callFrom: 'friends', allowed: [
      { uuid: a.uuid, name: a.name, isFriend: false, allowedAt: expect.any(Number) },
    ] });
    expect(await (await post(b, allow)).json()).toEqual(grant);
    expect(await checkFriendCall(b, a.uuid)).toEqual({ allowed: false, allowedByMe: true });
    expect(await checkFriendCall(a, b.uuid)).toMatchObject({ allowed: true, chatId: null });
    expect(await checkFriendCall(a, b.matrixChatId)).toMatchObject({ allowed: true, chatId: b.matrixChatId });
    await friends(a, b);
    expect((await readCallSettings(b)).allowed[0].isFriend).toBe(true);
    await applyFriendAction(a, b, 'remove');
    expect((await checkFriendCall(a, b.uuid)).allowed).toBe(true);
    await post(b, { action: 'set', callFrom: 'nobody' });
    expect(await checkFriendCall(a, b.uuid)).toEqual(denied);
    expect((await (await post(a, { action: 'check', targetUuid: b.uuid, running: true })).json()).allowed).toBe(true);
    expect((await (await post(a, { action: 'check', targetUuid: b.uuid, running: 'true' })).json()).allowed).toBe(false);
    await post(b, { action: 'set', callFrom: 'friends' });
    expect((await checkFriendCall(a, b.uuid)).allowed).toBe(true);
    const stop = { action: 'stop', targetUuid: a.uuid };
    for (const response of [await post(b, stop), await post(b, stop)]) {
      expect(await response.json()).toEqual({ changedUuid: a.uuid, callFrom: 'friends', allowed: [] });
    }
    expect(await checkFriendCall(a, b.uuid)).toEqual(denied);
  });

  it('does not pick an account for an ambiguous address, a guest, an unknown person or oneself', async () => {
    const a = await person();
    const b = await person();
    await person('Fern', false, b.matrixChatId);
    await friends(a, b);
    for (const targetUuid of [a.uuid, b.matrixChatId, (await person('Pine', true)).uuid, 'missing']) {
      expect(await checkFriendCall(a, targetUuid)).toEqual(denied);
      expect((await post(a, { action: 'allow', targetUuid })).status).toBe(409);
    }
    expect(await checkFriendCall(a, b.uuid)).toMatchObject({ allowed: true, chatId: null });
  });

  it.each(['block', 'block_requests'] as const)('revokes both grants on %s, even if a friendship remains', async (action) => {
    const a = await person();
    const b = await person();
    const c = await person();
    await friends(a, b);
    await changeGrant(a, b.uuid, 'allow');
    await changeGrant(b, a.uuid, 'allow');
    await changeGrant(a, c.uuid, 'allow');
    await applyFriendAction(a, b, action, null, { device: 'panel', seq: 1 });
    expect(await checkFriendCall(a, b.uuid)).toEqual(denied);
    expect(await checkFriendCall(b, a.uuid)).toEqual(denied);
    expect((await readCallSettings(a)).allowed.map((entry) => entry.uuid)).toEqual([c.uuid]);
    expect((await readCallSettings(b)).allowed).toEqual([]);
    await expect(changeGrant(b, a.uuid, 'allow')).rejects.toMatchObject({ code: 'unavailable' });
    await applyFriendAction(a, b, action === 'block' ? 'unblock' : 'unblock_requests', null, { device: 'panel', seq: 2 });
    await applyFriendAction(a, b, 'remove');
    expect(await checkFriendCall(b, a.uuid)).toEqual(denied);
    expect(await checkFriendCall(a, b.uuid)).toEqual(denied);
  });

  it.each(['block', 'block_requests'] as const)('a racing grant cannot survive %s and its undo', async (action) => {
    const a = await person();
    const b = await person();
    const [result] = await Promise.all([
      changeGrant(a, b.uuid, 'allow').then(() => 'saved', (error) => error.code),
      applyFriendAction(b, a, action, null, { device: 'panel', seq: 1 }),
    ]);
    expect(['saved', 'unavailable']).toContain(result);
    await applyFriendAction(b, a, action === 'block' ? 'unblock' : 'unblock_requests', null, { device: 'panel', seq: 2 });
    expect(await checkFriendCall(b, a.uuid)).toEqual(denied);
    expect((await readCallSettings(a)).allowed).toEqual([]);
  });

  it('deleting an account clears its grants in both directions', async () => {
    const a = await person();
    const b = await person();
    await changeGrant(a, b.uuid, 'allow');
    await changeGrant(b, a.uuid, 'allow');
    await prisma.user.delete({ where: { id: b.id } });
    expect((await readCallSettings(a)).allowed).toEqual([]);
    expect(await prisma.friendCallGrant.count({ where: { OR: [{ recipientId: b.id }, { callerId: b.id }] } })).toBe(0);
  });
});
