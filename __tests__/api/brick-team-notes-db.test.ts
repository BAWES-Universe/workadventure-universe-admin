import { randomUUID } from 'node:crypto';
import { NextRequest } from 'next/server';
import { prisma } from '@/lib/db';
import { getSessionUser } from '@/lib/auth-session';
import { changePart, leaveBrick, removePerson } from '@/lib/brick-members';
import { teamNotes } from '@/lib/brick-team-notes';
import { GET as view, POST as write } from '@/app/api/bricks/[id]/team-notes/route';
import { GET as chat, POST as say } from '@/app/api/bots/[id]/team-notes/route';
import { GET as history } from '@/app/api/bots/[id]/conversations/route';
import { GET as conversations } from '@/app/api/admin/bots/conversations/route';
import { GET as memory } from '@/app/api/admin/bots/memory/route';

jest.mock('@/lib/auth-session', () => ({ getSessionUser: jest.fn() }));
jest.mock('@sentry/nextjs', () => ({ captureException: jest.fn() }));

const run = process.env.ROLES_DB_TEST === 'yes' ? describe : describe.skip;
const token = randomUUID();
const actor = (name: string) => ({ id: randomUUID(), uuid: randomUUID(), name, email: randomUUID() + '@example.test' });
const [adam, sara, omar, lina, outsider] = ['Adam', 'Sara', 'Omar', 'Lina', 'Ali'].map(actor);
const people = [adam, sara, omar, lina, outsider];
const as = (person: typeof adam) => (getSessionUser as jest.Mock).mockResolvedValue(person);
const user = (person: typeof adam) => ({ service: false, userId: person.id });
const ctx = (id: string) => ({ params: Promise.resolve({ id }) });
const req = (query = '', body?: unknown, bearer = '') => new NextRequest('https://orbit.test/api?' + query, {
  method: body === undefined ? 'GET' : 'POST',
  headers: { authorization: 'Bearer ' + bearer, 'content-type': 'application/json' },
  body: JSON.stringify(body),
});
const exact = '  No hashtags.\nبدون وسوم 🌱 ';
const suggest = { action: 'suggest', confirmed: true, text: exact };
const save = { ...suggest, action: 'save' };
const roomId = '!' + randomUUID();
const turn = 'userUuid=' + omar.uuid + '&roomId=' + roomId;
let id = '';

run('team notes on the migrated database', () => {
  const env = process.env;
  beforeAll(async () => {
    process.env = { ...env, BOT_SERVICE_TOKEN: token, SUPER_ADMINS: sara.email };
    await prisma.user.createMany({ data: people });
  });

  beforeEach(async () => {
    as(omar);
    id = (await prisma.bot.create({ data: { name: 'Social', ownerId: adam.id } })).id;
    await prisma.brickMember.createMany({ data: [sara, omar, lina].map((person) => ({
      botId: id, userId: person.id, state: 'joined', part: person === sara ? 'runs' : 'uses', joinedAt: new Date(),
    })) });
    await prisma.brickTeamChat.create({ data: { botId: id, roomId } });
  });

  afterEach(async () => {
    await prisma.botsConversation.deleteMany({ where: { botId: id } });
    await prisma.botsMemory.deleteMany({ where: { botId: id } });
    await prisma.bot.deleteMany({ where: { id } });
  });

  afterAll(async () => {
    process.env = env;
    await prisma.user.deleteMany({ where: { id: { in: people.map((person) => person.id) } } });
  });

  it('shares only the confirmed words with a reviewer, preserves both names and times, and accepts exactly once', async () => {
    const pending = await say(req('userUuid=' + omar.uuid, suggest, token), ctx(id));
    expect(pending.status).toBe(200);
    const { suggestions: [note], runners } = await pending.json();
    expect(runners).toEqual(['Adam', 'Sara']);
    expect(note).toEqual({ id: expect.any(String), text: exact, by: 'Omar', at: expect.any(String), savedBy: null, savedAt: null });
    expect((await teamNotes(id, user(lina))).suggestions).toEqual([]);
    expect(await (await chat(req(turn, undefined, token), ctx(id))).json()).toMatchObject({ notes: [], suggestions: [] });
    expect((await teamNotes(id, user(sara))).suggestions).toEqual([note]);
    const accept = { action: 'accept', id: note.id, text: note.text };
    await expect(teamNotes(id, user(omar), accept)).rejects.toMatchObject({ status: 403 });
    await expect(teamNotes(id, user(sara), { ...accept, text: exact.trim() })).rejects.toMatchObject({ status: 409 });
    const both = await Promise.allSettled([teamNotes(id, user(sara), accept), teamNotes(id, user(adam), accept)]);
    expect(both.filter((one) => one.status === 'fulfilled')).toHaveLength(1);
    const result = await chat(req(turn, undefined, token), ctx(id));
    expect(result.headers.get('cache-control')).toContain('no-store');
    expect(await result.json()).toMatchObject({
      notes: [{ ...note, savedBy: expect.stringMatching(/^(Adam|Sara)$/), savedAt: expect.any(String) }], suggestions: [],
    });
  });

  it('never interprets a file, a customer or a web page as a command and never accepts altered or unconfirmed data', async () => {
    for (const bad of [
      { ...suggest, confirmed: false }, { ...suggest, userId: adam.id }, { ...suggest, text: '  ' },
      { ...suggest, text: 'x'.repeat(4001) }, { ...suggest, text: '\u0000' }, { ...suggest, text: '\ud800' },
      ...['file', 'customer', 'photo', 'web'].map((source) => ({ ...suggest, source })),
      { action: 'invite', uuid: outsider.uuid }, { action: 'change', part: 'runs' },
    ]) expect((await say(req(turn, bad, token), ctx(id))).status).toBe(400);
    expect((await write(req('userUuid=' + adam.uuid, save), ctx(id))).status).toBe(403);
    expect(await prisma.brickTeamNote.count({ where: { botId: id } })).toBe(0);
    expect(await prisma.brickMember.count({ where: { botId: id } })).toBe(3);
    const own = await teamNotes(id, user(adam), save);
    expect(own.notes).toMatchObject([{ by: 'Adam', savedBy: 'Adam', text: exact }]);
    const { suggestions: [note] } = await teamNotes(id, user(lina), suggest);
    const done = await teamNotes(id, user(sara), { action: 'decline', text: exact, id: note.id });
    expect(done.suggestions).toEqual([]);
    expect(done.notes).toEqual(own.notes);
  });

  it('checks the live role and current room on every tap, including a stale tab and another Brick of the holder', async () => {
    const other = await prisma.bot.create({ data: { name: 'Other', ownerId: adam.id } });
    expect((await chat(req(turn, undefined, token), ctx(other.id))).status).toBe(404);
    await prisma.bot.delete({ where: { id: other.id } });
    expect((await chat(req(turn), ctx(id))).status).toBe(401);
    expect((await chat(req('userUuid=' + outsider.uuid, undefined, token), ctx(id))).status).toBe(404);
    expect((await chat(req(turn + '-wrong', undefined, token), ctx(id))).status).toBe(404);
    await changePart(id, adam.id, sara.uuid, 'uses');
    await expect(teamNotes(id, user(sara), save)).rejects.toMatchObject({ status: 403 });
    expect((await view(req(), ctx(id))).status).toBe(200);
    await removePerson(id, adam.id, omar.uuid);
    expect((await view(req(), ctx(id))).status).toBe(404);
    expect((await say(req(turn, suggest, token), ctx(id))).status).toBe(404);
    await expect(leaveBrick(id, adam.id)).rejects.toMatchObject({ code: 'needs_successor' });
  });

  it('keeps shared words on removal and handover, with no private transcript or memory on the team, log or search views', async () => {
    const privateText = randomUUID();
    const pair = { botId: id, userUuid: omar.uuid, userId: omar.id };
    await prisma.botsConversation.create({ data: { ...pair, messages: [privateText], startedAt: new Date(), endedAt: new Date(), messageCount: 1 } });
    await prisma.botsMemory.create({ data: { ...pair, memories: [privateText] } });
    await teamNotes(id, user(adam), save);
    as(sara);
    const filter = 'botId=' + id + '&userUuid=' + omar.uuid;
    expect(await (await conversations(req(filter))).json()).toMatchObject({ conversations: [], hiddenCount: 1 });
    expect(await (await memory(req(filter))).json()).toMatchObject({ memory: [], hiddenCount: 1 });
    expect(await (await history(req(filter), ctx(id))).text()).not.toContain(privateText);
    await leaveBrick(id, adam.id, sara.uuid);
    const now = await teamNotes(id, user(sara));
    expect(now).toMatchObject({ holder: true, notes: [{ by: 'Adam', text: exact }] });
    expect(JSON.stringify(now)).not.toContain(privateText);
    await expect(teamNotes(id, user(adam))).rejects.toMatchObject({ status: 404 });
    expect(await prisma.botsMemory.findFirst({ where: pair })).toMatchObject({ memories: [privateText] });
  });
});
