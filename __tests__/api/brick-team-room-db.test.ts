/**
 * The team chat of a shared Brick, step 2, against a real database: who may be in it, that it follows the Brick's people at
 * once, the one room kept for each Brick, and what a person's Bricks page is told. Runs only with ROLES_DB_TEST=yes and a
 * DATABASE_URL to a migrated throwaway database:
 *
 *   ROLES_DB_TEST=yes DATABASE_URL=postgres://... npx jest __tests__/api/brick-team-room-db.test.ts
 */
import { randomUUID } from 'node:crypto';
import { NextRequest } from 'next/server';

jest.mock('@/lib/auth-session', () => ({ getSessionUser: jest.fn(async () => null) }));
jest.mock('@sentry/nextjs', () => ({ captureException: jest.fn() }));

import { prisma } from '@/lib/db';
import { getSessionUser } from '@/lib/auth-session';
import { createBrick } from '@/lib/brick-create';
import { activeMember, activeMembers, answerInvite, invite, leaveBrick, removePerson, removeTeam } from '@/lib/brick-members';
import { keepTeamRoom, teamRoom, teamRooms } from '@/lib/brick-team-room';
import { GET as readRoute, PUT as keepRoute } from '@/app/api/bots/[id]/team-chat/route';
import { GET as roomsRoute } from '@/app/api/team-chats/route';
import { GET as listBricks } from '@/app/api/bricks/route';

const run = process.env.ROLES_DB_TEST === 'yes' ? describe : describe.skip;

const tag = randomUUID().slice(0, 8);
const session = getSessionUser as jest.Mock;

type Person = { id: string; uuid: string; email: string; name: string; chatId: string };
let sara: Person;
let omar: Person;
let lina: Person;
let adam: Person;
let universeId = '';

const as = (user: Person) => session.mockResolvedValue({ id: user.id, email: user.email, name: user.name, isSuperAdmin: false });
const ids = (id: string) => ({ params: Promise.resolve({ id }) });
const service = (method: string, url: string, body?: unknown, token = `service-${tag}`) =>
  new NextRequest(`http://localhost${url}`, {
    method,
    headers: { 'content-type': 'application/json', authorization: `Bearer ${token}` },
    ...(body === undefined ? {} : { body: JSON.stringify(body) }),
  });
const newBrick = async (name: string) => (await createBrick({ ownerId: sara.id, name })).id;
const join = async (botId: string, person: Person, part: 'runs' | 'uses') => {
  await invite(botId, sara.id, { people: [{ uuid: person.uuid, part }] });
  await answerInvite(botId, person.id, true);
};
const inIt = async (botId: string) => (await teamRoom(botId))!.people.map((person) => person.name).sort();

run('the team chat of a shared Brick, in a real database', () => {
  const token = process.env.BOT_SERVICE_TOKEN;

  beforeAll(async () => {
    process.env.ENCRYPTION_KEY ??= 'a'.repeat(64);
    process.env.BOT_SERVICE_TOKEN = `service-${tag}`;
    const person = async (name: string): Promise<Person> => {
      const chatId = `@${name}-${tag}:chat.test`;
      const user = await prisma.user.create({ data: { uuid: `${name}-room-${tag}`, email: `${name}-room-${tag}@example.test`, name, matrixChatId: chatId } });
      return { id: user.id, uuid: user.uuid, email: user.email!, name, chatId };
    };
    sara = await person('sara');
    omar = await person('omar');
    lina = await person('lina');
    adam = await person('adam');
    const universe = await prisma.universe.create({
      data: { slug: `room-${tag}`, name: 'Sunset Studio', ownerId: sara.id, members: { create: [{ userId: omar.id }, { userId: lina.id }, { userId: adam.id }] } },
    });
    universeId = universe.id;
  });

  afterAll(async () => {
    process.env.BOT_SERVICE_TOKEN = token;
    await prisma.universe.deleteMany({ where: { id: universeId } });
    await prisma.user.deleteMany({ where: { id: { in: [sara.id, omar.id, lina.id, adam.id] } } });
  });

  it('has a team only once somebody has joined, and lists whoever holds it with the people in it', async () => {
    const botId = await newBrick('Social');
    await invite(botId, sara.id, { people: [{ uuid: omar.uuid, part: 'runs' }] });
    expect(await teamRoom(botId)).toMatchObject({ shared: false, roomId: null, people: [{ uuid: sara.uuid, holder: true, chatId: sara.chatId }] });
    await answerInvite(botId, omar.id, true);
    await join(botId, lina, 'uses');
    const room = (await teamRoom(botId))!;
    expect(room).toMatchObject({ botId, name: 'Social', shared: true });
    expect(room.people.map(({ name, part, holder, chatId }) => ({ name, part, holder, chatId }))).toEqual([
      { name: 'sara', part: 'runs', holder: true, chatId: sara.chatId },
      { name: 'omar', part: 'runs', holder: false, chatId: omar.chatId },
      { name: 'lina', part: 'uses', holder: false, chatId: lina.chatId },
    ]);
  });

  it('drops someone who leaves, is taken off or is banned at once, and someone who leaves the universe they came in with', async () => {
    const botId = await newBrick('Leavers');
    await join(botId, omar, 'uses');
    await join(botId, lina, 'uses');
    await invite(botId, sara.id, { people: [], universeId });
    await answerInvite(botId, adam.id, true);
    expect(await inIt(botId)).toEqual(['adam', 'lina', 'omar', 'sara']);

    await leaveBrick(botId, omar.id);
    expect(await inIt(botId)).toEqual(['adam', 'lina', 'sara']);
    await removePerson(botId, sara.id, lina.uuid);
    expect(await inIt(botId)).toEqual(['adam', 'sara']);

    const ban = await prisma.ban.create({ data: { userId: adam.id, universeId, isActive: true, reason: 'test', bannedById: sara.id } });
    expect(await inIt(botId)).toEqual(['sara']);
    await prisma.ban.delete({ where: { id: ban.id } });
    expect(await inIt(botId)).toEqual(['adam', 'sara']);
    await prisma.universeMember.deleteMany({ where: { universeId, userId: adam.id } });
    try {
      expect(await inIt(botId)).toEqual(['sara']);
    } finally {
      await prisma.universeMember.create({ data: { universeId, userId: adam.id } });
    }
    await removeTeam(botId, sara.id, universeId);
    expect(await inIt(botId)).toEqual(['sara']);
  });

  it('says yes to exactly the people the one-at-a-time rule says yes to', async () => {
    const botId = await newBrick('Same rules');
    await join(botId, omar, 'runs');
    await join(botId, lina, 'uses');
    await invite(botId, sara.id, { people: [], universeId });
    await answerInvite(botId, adam.id, true);
    const bans = [
      await prisma.ban.create({ data: { userId: omar.id, universeId: null, isActive: true, reason: 'test', bannedById: sara.id } }),
      // Over: an ended ban keeps nobody out
      await prisma.ban.create({ data: { userId: lina.id, universeId: null, isActive: true, expiresAt: new Date(Date.now() - 1000), reason: 'test', bannedById: sara.id } }),
    ];
    try {
      const expected: string[] = [];
      for (const person of [omar, lina, adam]) if (await activeMember(botId, person.id)) expected.push(person.id);
      expect((await activeMembers(botId)).map((member) => member.userId).sort()).toEqual(expected.sort());
      expect(expected.sort()).toEqual([lina.id, adam.id].sort());
    } finally {
      await prisma.ban.deleteMany({ where: { id: { in: bans.map((ban) => ban.id) } } });
    }
  });

  it('never gives out a chat address that two accounts claim', async () => {
    const botId = await newBrick('Claimed');
    await join(botId, omar, 'uses');
    await prisma.user.update({ where: { id: adam.id }, data: { matrixChatId: omar.chatId } });
    try {
      expect((await teamRoom(botId))!.people.map((person) => [person.name, person.chatId])).toEqual([['sara', sara.chatId], ['omar', null]]);
    } finally {
      await prisma.user.update({ where: { id: adam.id }, data: { matrixChatId: adam.chatId } });
    }
  });

  it('never gives an address to the person it has just moved away from', async () => {
    const botId = await newBrick('Moved');
    await join(botId, omar, 'uses');
    const read = prisma.user.findMany.bind(prisma.user);
    // The address moves to another account after the people are read and before it is looked up who holds it
    const spy = jest.spyOn(prisma.user, 'findMany').mockImplementation(((args: Parameters<typeof read>[0]) => {
      if (!args?.where?.matrixChatId) return read(args);
      return prisma
        .$transaction([
          prisma.user.update({ where: { id: omar.id }, data: { matrixChatId: null } }),
          prisma.user.update({ where: { id: adam.id }, data: { matrixChatId: omar.chatId } }),
        ])
        .then(() => read(args));
    }) as never);
    try {
      expect((await teamRoom(botId))!.people.map((person) => [person.name, person.chatId])).toEqual([['sara', sara.chatId], ['omar', null]]);
    } finally {
      spy.mockRestore();
      await prisma.user.update({ where: { id: adam.id }, data: { matrixChatId: adam.chatId } });
      await prisma.user.update({ where: { id: omar.id }, data: { matrixChatId: omar.chatId } });
    }
  });

  it('keeps one room per Brick, swaps out only the one that was kept, and gives a room to one Brick', async () => {
    const botId = await newBrick('One room');
    const other = await newBrick('Other room');
    expect(await keepTeamRoom(botId, `!first-${tag}:chat.test`)).toEqual({ roomId: `!first-${tag}:chat.test` });
    expect(await keepTeamRoom(botId, `!second-${tag}:chat.test`)).toEqual({ roomId: `!first-${tag}:chat.test` });
    expect(await keepTeamRoom(botId, `!second-${tag}:chat.test`, `!not-it-${tag}:chat.test`)).toEqual({ roomId: `!first-${tag}:chat.test` });
    expect(await keepTeamRoom(botId, `!second-${tag}:chat.test`, `!first-${tag}:chat.test`)).toEqual({ roomId: `!second-${tag}:chat.test` });
    expect(await keepTeamRoom(other, `!second-${tag}:chat.test`)).toBeNull();
    expect(await teamRooms(`!second-${tag}:chat.test`)).toEqual([{ botId, roomId: `!second-${tag}:chat.test` }]);

    // A deleted Brick has no team chat to anyone; Undo gives the same room back
    await prisma.bot.update({ where: { id: botId }, data: { deletedAt: new Date(), goneAt: new Date(Date.now() + 60_000), enabled: false } });
    expect(await teamRoom(botId)).toBeNull();
    expect(await teamRooms(`!second-${tag}:chat.test`)).toEqual([]);
    expect(await keepTeamRoom(botId, `!third-${tag}:chat.test`)).toBeNull();
    await prisma.bot.update({ where: { id: botId }, data: { deletedAt: null, goneAt: null, enabled: true } });
    expect((await teamRoom(botId))!.roomId).toBe(`!second-${tag}:chat.test`);
  });

  it('refuses to swap in a room another Brick keeps, and both Bricks keep their own', async () => {
    const botId = await newBrick('Keeps one');
    const other = await newBrick('Keeps two');
    await keepTeamRoom(botId, `!one-${tag}:chat.test`);
    await keepTeamRoom(other, `!two-${tag}:chat.test`);
    expect(await keepTeamRoom(botId, `!two-${tag}:chat.test`, `!one-${tag}:chat.test`)).toBeNull();
    expect((await keepRoute(service('PUT', `/api/bots/${botId}/team-chat`, { roomId: `!two-${tag}:chat.test`, replaces: `!one-${tag}:chat.test` }), ids(botId))).status).toBe(404);
    expect((await teamRoom(botId))!.roomId).toBe(`!one-${tag}:chat.test`);
    expect((await teamRoom(other))!.roomId).toBe(`!two-${tag}:chat.test`);
  });

  it('answers the bot server only with its token, and keeps only a room id', async () => {
    const botId = await newBrick('Routes');
    await join(botId, omar, 'uses');
    expect((await readRoute(service('GET', `/api/bots/${botId}/team-chat`, undefined, 'wrong'), ids(botId))).status).toBe(401);
    expect((await keepRoute(service('PUT', `/api/bots/${botId}/team-chat`, { roomId: `!r-${tag}:chat.test` }, 'wrong'), ids(botId))).status).toBe(401);
    expect((await roomsRoute(service('GET', '/api/team-chats', undefined, 'wrong'))).status).toBe(401);
    expect((await keepRoute(service('PUT', `/api/bots/${botId}/team-chat`, { roomId: 'not a room' }), ids(botId))).status).toBe(400);
    expect((await keepRoute(service('PUT', `/api/bots/${botId}/team-chat`, { roomId: `!r-${tag}:chat.test` }), ids(botId))).status).toBe(200);
    expect(await (await readRoute(service('GET', `/api/bots/${botId}/team-chat`), ids(botId))).json()).toMatchObject({ roomId: `!r-${tag}:chat.test`, shared: true });
    expect((await (await roomsRoute(service('GET', `/api/team-chats?roomId=${encodeURIComponent(`!r-${tag}:chat.test`)}`))).json()).chats).toEqual([{ botId, roomId: `!r-${tag}:chat.test` }]);
    expect((await readRoute(service('GET', '/api/bots/nothing/team-chat'), ids('nothing'))).status).toBe(404);
  });

  it('tells the Bricks page the team chat of a Brick to the people in it, and to nobody who left', async () => {
    const botId = await newBrick('Listed');
    await join(botId, omar, 'uses');
    await keepTeamRoom(botId, `!listed-${tag}:chat.test`);
    const chats = async (who: Person) => {
      as(who);
      return (await (await listBricks(new NextRequest('http://localhost/api/bricks'))).json()).teamChats as Record<string, string>;
    };
    expect((await chats(sara))[botId]).toBe(`!listed-${tag}:chat.test`);
    expect((await chats(omar))[botId]).toBe(`!listed-${tag}:chat.test`);
    expect((await chats(lina))[botId]).toBeUndefined();
    await leaveBrick(botId, omar.id);
    expect((await chats(omar))[botId]).toBeUndefined();
  });
});
