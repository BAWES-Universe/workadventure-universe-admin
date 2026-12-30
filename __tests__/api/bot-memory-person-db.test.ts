/**
 * What a bot remembers about a person, and Forget, against a real database (game #2003): what only the database can
 * show. Two accounts: a person sees and forgets their own list and nobody else's, a bot's owner and managers never read
 * it, and a forgotten thing stays gone however it comes back (a stale save, a restored row, a read on startup). Runs only
 * with ROLES_DB_TEST=yes and a DATABASE_URL to a migrated throwaway database:
 *
 *   ROLES_DB_TEST=yes DATABASE_URL=postgres://... npx jest __tests__/api/bot-memory-person-db.test.ts
 */
import { randomUUID } from 'node:crypto';
import { NextRequest } from 'next/server';
import { Prisma } from '@prisma/client';

jest.mock('@sentry/nextjs', () => ({ captureException: jest.fn() }));
jest.mock('@/lib/auth-session', () => ({ getSessionUser: jest.fn() }));

import { prisma } from '@/lib/db';
import { getSessionUser } from '@/lib/auth-session';
import { createBrick } from '@/lib/brick-create';
import { memoryItemKey } from '@/lib/bot-memory-items';
import { storedPlayerId } from '@/lib/player-id';
import { passBotGate, seenByAll } from '@/lib/bot-files';
import { moveToTrash } from '@/lib/drive-trash';
import { dropForgottenFrom, sweepForgetNotes } from '@/lib/bot-privacy';
import { adoptEmailRows, forgetKeys, forgetMyEverything, ITEM_FORGET_BATCH, lockForgetNumbers, lockPeople, lockRowMoves, rememberingOf, saveMemoryRow, takeItemForgets } from '@/lib/bot-memory-person';
import { findFiles } from '@/lib/bot-file-search';
import { acknowledgeForgets, takeForgets } from '@/lib/bot-privacy';
import { GET as listMine } from '@/app/api/bots/[id]/my-memory/route';
import { POST as forgetMine } from '@/app/api/bots/[id]/my-memory/forget/route';
import { GET as readSaved, POST as save } from '@/app/api/bots/memory/[id]/route';
import { POST as forgetByKey } from '@/app/api/bots/memory/[id]/items/route';
import { POST as reportDropped } from '@/app/api/bots/memory/[id]/forgotten/route';
import { POST as managerForget } from '@/app/api/bots/[id]/forget/route';
import { POST as startChat } from '@/app/api/bots/[id]/conversations/route';
import { GET as privacy } from '@/app/api/bots/[id]/privacy/route';

const run = process.env.ROLES_DB_TEST === 'yes' ? describe : describe.skip;
const session = getSessionUser as jest.Mock;

const SERVICE_TOKEN = 'service-secret';
const tag = randomUUID().slice(0, 8);
const people: Record<string, { id: string; uuid: string }> = {};
let universeId = '';
let melodyId = '';
let saraBrick = '';
const params = (id: string) => ({ params: Promise.resolve({ id }) });

type Who = 'sara' | 'omar' | 'root' | 'guest' | null;

function as(who: Who, path: string, body?: unknown, method = body === undefined ? 'GET' : 'POST') {
  session.mockResolvedValue(who ? { id: people[who].id, uuid: people[who].uuid, email: `${who}-${tag}@example.test`, name: who, tags: [], isSuperAdmin: who === 'root' } : null);
  return new NextRequest(`http://localhost${path}`, { method, ...(body === undefined ? {} : { body: JSON.stringify(body), headers: { 'content-type': 'application/json' } }) });
}
function asBotServer(path: string, body?: unknown, method = body === undefined ? 'GET' : 'POST') {
  session.mockResolvedValue(null);
  return new NextRequest(`http://localhost${path}`, { method, headers: { authorization: `Bearer ${SERVICE_TOKEN}`, 'content-type': 'application/json' }, ...(body === undefined ? {} : { body: JSON.stringify(body) }) });
}

/** A bot server that matches saved ids: it is told of everybody. */
function asCurrentBotServer(path: string, body?: unknown) {
  const request = asBotServer(path, body);
  request.headers.set('x-player-ids', 'saved');
  return request;
}

const COFFEE = 'coffee, no sugar';
const memoryOf = (extra: Record<string, unknown> = {}) => ({
  personalInfo: {
    name: 'Sara',
    preferences: [COFFEE, 'lo-fi'],
    facts: [['current_state', 'tired'], ['tired_mentioned_at', '1000']],
    lastInfoUpdate: 1000,
    heard: { name: { place: 'dm', with: [] }, [`pref:${COFFEE}`]: { place: 'dm', with: [] } },
    ...extra,
  },
  relationship: { firstMet: 1, lastMet: 2, totalConversations: 1, totalMessages: 2, importantEvents: [] },
  conversationHistory: [
    { sender: 'person', message: `I like ${COFFEE}`, timestamp: 5000 },
    { sender: 'person', message: 'What is the weather', timestamp: 6000 },
  ],
});

async function rows(botId: string, userUuid: string) {
  return prisma.botsMemory.findUnique({ where: { botId_userUuid: { botId, userUuid } } });
}
async function valuesOf(who: Who, botId: string): Promise<string[]> {
  const answer = await listMine(as(who, `/api/bots/${botId}/my-memory`), params(botId));
  expect(answer.status).toBe(200);
  return ((await answer.json()) as { items: { value: string }[] }).items.map((item) => item.value);
}
const settle = () => new Promise((resolve) => setTimeout(resolve, 150));
/** The bot server says it dropped everybody it was told to. */
async function dropped(): Promise<void> {
  const ids = (await prisma.botMemoryForget.findMany({ where: { botId: melodyId }, select: { id: true } })).map((one) => one.id);
  await reportDropped(asBotServer(`/api/bots/memory/${melodyId}/forgotten`, { ids }), params(melodyId));
}

run('what a bot remembers about a person (real database)', () => {
  beforeAll(async () => {
    process.env.BOT_SERVICE_TOKEN = SERVICE_TOKEN;
    for (const name of ['sara', 'omar', 'root', 'guest']) {
      const user = await prisma.user.create({ data: { uuid: `${name}-${tag}`, email: `${name}-${tag}@example.test`, name, isGuest: name === 'guest' } });
      people[name] = { id: user.id, uuid: user.uuid };
    }
    const universe = await prisma.universe.create({ data: { slug: `mem-${tag}`, name: 'Memory', ownerId: people.omar.id, isPublic: true } });
    universeId = universe.id;
    const world = await prisma.world.create({ data: { universeId, slug: 'hq', name: 'HQ' } });
    const room = await prisma.room.create({ data: { worldId: world.id, slug: 'lobby', name: 'Lobby' } });
    melodyId = (await prisma.bot.create({ data: { roomId: room.id, name: 'Melody', createdById: people.omar.id } })).id;
    saraBrick = (await createBrick({ ownerId: people.sara.id, name: 'Brick' })).id;
  });

  afterAll(async () => {
    const botIds = [melodyId, saraBrick].filter(Boolean);
    await prisma.botMemoryItemForget.deleteMany({ where: { botId: { in: botIds } } });
    await prisma.botMemoryForget.deleteMany({ where: { botId: { in: botIds } } });
    await prisma.botsMemory.deleteMany({ where: { botId: { in: botIds } } });
    await prisma.botFile.deleteMany({ where: { botId: { in: botIds } } });
    await prisma.driveTrash.deleteMany({ where: { botId: { in: botIds } } });
    if (universeId) await prisma.universe.deleteMany({ where: { id: universeId } });
    await prisma.bot.deleteMany({ where: { id: { in: botIds } } });
    await prisma.user.deleteMany({ where: { id: { in: Object.values(people).map((person) => person.id) } } });
    await prisma.$disconnect();
  });

  beforeEach(async () => {
    const botIds = [melodyId, saraBrick];
    await prisma.botMemoryItemForget.deleteMany({ where: { botId: { in: botIds } } });
    await prisma.botMemoryForget.deleteMany({ where: { botId: { in: botIds } } });
    await prisma.botMemoryForgetDone.deleteMany({ where: { botId: { in: botIds } } });
    await prisma.botsMemory.deleteMany({ where: { botId: { in: botIds } } });
    for (const botId of botIds) {
      await prisma.botsMemory.create({ data: { botId, userUuid: people.sara.uuid, userId: people.sara.id, isGuest: false, memories: memoryOf() } });
    }
    // Omar's own, so the two lists are told apart
    await prisma.botsMemory.create({ data: { botId: melodyId, userUuid: people.omar.uuid, userId: people.omar.id, isGuest: false, memories: { personalInfo: { name: 'Omar', preferences: ['jazz'], facts: [], lastInfoUpdate: 1 } } } });
  });

  describe('saves in the order they were made', () => {
    const at = (lastUpdated: number, line: string) => ({ ...memoryOf(), lastUpdated, conversationHistory: [{ sender: 'person', message: line, timestamp: lastUpdated }] });
    const send = (lastUpdated: number, line: string, extra: Record<string, unknown> = {}) =>
      save(asCurrentBotServer(`/api/bots/memory/${melodyId}`, { memories: [{ userUuid: people.sara.uuid, isGuest: false, memories: at(lastUpdated, line), ...extra }] }), params(melodyId));
    const lines = async () => ((await rows(melodyId, people.sara.uuid))?.memories as { conversationHistory: { message: string }[] }).conversationHistory.map((one) => one.message);

    it('is written when "saved" is answered', async () => {
      const answer = await send(9000, 'second');
      expect(await answer.json()).toEqual(expect.objectContaining({ status: 'saved' }));
      expect(await lines()).toEqual(['second']);
    });

    it('does not write an older copy over a newer one', async () => {
      await send(9000, 'second');
      const answer = await send(8000, 'first');
      expect(answer.status).toBe(200);
      expect(await lines()).toEqual(['second']);
    });

    it('writes over a time that no clock here has reached', async () => {
      await send(Date.now() + 24 * 60 * 60 * 1000, 'clock gone wrong');
      await send(9000, 'after it was set right');
      expect(await lines()).toEqual(['after it was set right']);
    });

    const numbered = (revision: number, line: string, lastUpdated = 9000) =>
      save(asCurrentBotServer(`/api/bots/memory/${melodyId}`, { memories: [{ userUuid: people.sara.uuid, isGuest: false, memories: { ...at(lastUpdated, line), revision } }] }), params(melodyId));

    it('keeps the higher numbered save, whatever the times say, and reports what became of each', async () => {
      const first = await numbered(2000, 'second', 9000);
      expect((await first.json()).rows).toEqual([{ userUuid: people.sara.uuid, revision: 2000, committed: true }]);
      // Made earlier, arriving late, with the same time of change
      const late = await numbered(1999, 'first', 9000);
      expect((await late.json()).rows).toEqual([{ userUuid: people.sara.uuid, revision: 1999, committed: false, stored: 2000 }]);
      expect(await lines()).toEqual(['second']);
      // The same save sent again is written
      const again = await numbered(2000, 'second', 9000);
      expect((await again.json()).rows[0]).toEqual(expect.objectContaining({ committed: true }));
    });

    it('writes a mood save that also lists the numbered copy once, with the mood', async () => {
      const copy = at(9000, 'said once');
      const answer = await save(
        asCurrentBotServer(`/api/bots/memory/${melodyId}`, {
          saveType: 'immediate',
          userUuid: people.sara.uuid,
          emotions: { mood: 3 },
          memories: [{ userUuid: people.sara.uuid, isGuest: false, memories: { ...copy, revision: 5000 } }],
        }),
        params(melodyId),
      );
      expect((await answer.json()).rows).toEqual([
        { userUuid: people.sara.uuid, revision: 5000, committed: true },
        { userUuid: people.sara.uuid, revision: 5000, committed: true },
      ]);
      // The mood at the top does not say whether they are a guest: the row still names their account
      expect(await rows(melodyId, people.sara.uuid)).toEqual(expect.objectContaining({ emotions: { mood: 3 }, isGuest: false, userId: people.sara.id }));
      expect(await lines()).toEqual(['said once']);
    });

    it('lists no row, rather than saying nothing, when a Forget keeps a numbered save at the top from being written', async () => {
      await prisma.botMemoryForget.create({ data: { botId: melodyId, userUuid: people.sara.uuid } });
      for (const key of ['memories', 'memory', 'memoryData']) {
        const answer = await save(asCurrentBotServer(`/api/bots/memory/${melodyId}`, { saveType: 'immediate', userUuid: people.sara.uuid, emotions: { mood: 1 }, [key]: { revision: 7 } }), params(melodyId));
        expect((await answer.json()).rows).toEqual([]);
      }
    });

    it('keeps the higher number of two saves that arrive at once', async () => {
      for (let round = 0; round < 5; round++) {
        const low = 3000 + round * 10;
        await Promise.all([numbered(low + 1, `newer ${round}`), numbered(low, `older ${round}`)]);
        expect(await lines()).toEqual([`newer ${round}`]);
      }
    });

    it('keeps the first of two different copies with one number, and answers the same one sent again without writing it', async () => {
      await numbered(2000, 'first', 9000);
      const written = (await rows(melodyId, people.sara.uuid))?.updatedAt;
      const again = await numbered(2000, 'first', 9000);
      expect((await again.json()).rows).toEqual([{ userUuid: people.sara.uuid, revision: 2000, committed: true }]);
      expect((await rows(melodyId, people.sara.uuid))?.updatedAt).toEqual(written);
      // A server that restarted can give the number it had already given
      const other = await numbered(2000, 'other words', 9000);
      expect((await other.json()).rows).toEqual([{ userUuid: people.sara.uuid, revision: 2000, committed: false, stored: 2000 }]);
      expect(await lines()).toEqual(['first']);
    });

    it('does not take the time of a change for a number', async () => {
      await numbered(2000, 'numbered');
      await send(2000, 'a time that looks like its number');
      expect(await lines()).toEqual(['numbered']);
    });

    it('keeps the first of two different copies with one time of change', async () => {
      await send(2000, 'first');
      await send(2000, 'other words');
      expect(await lines()).toEqual(['first']);
    });

    it('does not write a copy that cannot be placed over one that can', async () => {
      const { lastUpdated, ...unplaced } = at(9000, 'no order at all');
      expect(lastUpdated).toBe(9000);
      for (const first of [() => send(2000, 'placed'), () => numbered(3000, 'placed')]) {
        await first();
        await save(asCurrentBotServer(`/api/bots/memory/${melodyId}`, { memories: [{ userUuid: people.sara.uuid, isGuest: false, memories: unplaced }] }), params(melodyId));
        expect(await lines()).toEqual(['placed']);
      }
    });

    it('takes a change of mood alone from a bot server that does not move the time', async () => {
      await send(9000, 'said', { emotions: { botEmotion: { anger: 0 } } });
      await send(9000, 'said', { emotions: { botEmotion: { anger: 40 } } });
      expect((await rows(melodyId, people.sara.uuid))?.emotions).toEqual({ botEmotion: { anger: 40 } });
    });

    it('takes a save from a bot server that gives no number by when it changed', async () => {
      await numbered(2000, 'numbered', 1500);
      await send(1000, 'older than the numbered one');
      expect(await lines()).toEqual(['numbered']);
      // Changed after the numbered one last changed, though before that one was sent
      await send(1800, 'said after it');
      expect(await lines()).toEqual(['said after it']);
    });

    it('does not let the number of a send put an older copy over one a server without numbers changed later', async () => {
      await send(3000, 'from the server without numbers');
      // Sent at 5000, holding nothing newer than 2000
      const answer = await numbered(5000, 'older words', 2000);
      expect((await answer.json()).rows).toEqual([{ userUuid: people.sara.uuid, revision: 5000, committed: false, stored: 3000 }]);
      expect(await lines()).toEqual(['from the server without numbers']);
      // With what was stored merged into it, it has changed since
      const merged = await numbered(5001, 'both', 3001);
      expect((await merged.json()).rows[0]).toEqual(expect.objectContaining({ committed: true }));
      expect(await lines()).toEqual(['both']);
    });

    it('takes a name and whether they are a guest from a copy that is stored already, without writing it again', async () => {
      await numbered(2000, 'first');
      const before = (await rows(melodyId, people.sara.uuid))!;
      await prisma.botsMemory.update({ where: { id: before.id }, data: { userName: null, isGuest: true, updatedAt: before.updatedAt } });
      const felt = Date.now();
      const answer = await save(
        asCurrentBotServer(`/api/bots/memory/${melodyId}`, { memories: [{ userUuid: people.sara.uuid, isGuest: false, userName: 'Sara', lastEmotionUpdate: felt, memories: { ...at(9000, 'first'), revision: 2000 } }] }),
        params(melodyId),
      );
      expect((await answer.json()).rows[0]).toEqual(expect.objectContaining({ committed: true }));
      expect(await rows(melodyId, people.sara.uuid)).toEqual(expect.objectContaining({ userName: 'Sara', isGuest: false, lastEmotionUpdate: new Date(felt), updatedAt: before.updatedAt, memories: before.memories }));
    });

    it('answers an error, not "saved", when the write fails', async () => {
      const logged = jest.spyOn(console, 'error').mockImplementation(() => {});
      const failing = jest.spyOn(prisma, '$transaction').mockRejectedValue(new Error('the database is away'));
      try {
        const answer = await send(9000, 'lost');
        expect(answer.status).toBe(500);
        expect((await answer.json()).status).toBeUndefined();
      } finally {
        failing.mockRestore();
        logged.mockRestore();
      }
    });

    it.each([
      ['half an emoji', 'hi \ud83d', 'hi \ufffd'],
      ['a NUL', 'hi\u0000 there', 'hi there'],
      ['a whole emoji', 'hi \u{1F600}', 'hi \u{1F600}'],
    ])('saves a line with %s in it, and what comes after', async (_name, line, kept) => {
      const answer = await send(9000, line, { userName: 'Sa\u0000ra', emotions: { wounds: [{ trigger: line }] } });
      expect(answer.status).toBe(200);
      expect(await lines()).toEqual([kept]);
      const row = await rows(melodyId, people.sara.uuid);
      expect(row?.userName).toBe('Sara');
      expect(row?.emotions).toEqual({ wounds: [{ trigger: kept }] });
    });
  });

  it('lists a person’s own things on their own Brick, and on someone else’s bot', async () => {
    expect(await valuesOf('sara', saraBrick)).toEqual(expect.arrayContaining(['Sara', COFFEE, 'lo-fi', 'tired']));
    expect(await valuesOf('sara', melodyId)).toEqual(expect.arrayContaining(['Sara', COFFEE]));
    expect(await valuesOf('omar', melodyId)).toEqual(expect.arrayContaining(['Omar', 'jazz']));
  });

  it('never lets a bot’s owner, its managers or a super admin read another person’s list', async () => {
    // Omar made Melody and owns its universe: his list on it is his own
    expect(await valuesOf('omar', melodyId)).not.toContain(COFFEE);
    expect(await valuesOf('root', melodyId)).toEqual([]);
    // Sara's Brick is not there for anyone else, a super admin included
    for (const who of ['omar', 'root'] as const) {
      const answer = await listMine(as(who, `/api/bots/${saraBrick}/my-memory`), params(saraBrick));
      expect(answer.status).toBe(404);
      const forgot = await forgetMine(as(who, `/api/bots/${saraBrick}/my-memory/forget`, { everything: true }), params(saraBrick));
      expect(forgot.status).toBe(404);
    }
    expect(await rows(saraBrick, people.sara.uuid)).not.toBeNull();
    // The request carries no "who": a person named in the query changes nothing
    const answer = await listMine(as('omar', `/api/bots/${melodyId}/my-memory?userUuid=${people.sara.uuid}&userId=${people.sara.id}`), params(melodyId));
    expect(((await answer.json()) as { items: { value: string }[] }).items.map((item) => item.value)).not.toContain(COFFEE);
  });

  it('answers a guest and nobody signed in with a refusal', async () => {
    expect((await listMine(as(null, `/api/bots/${melodyId}/my-memory`), params(melodyId))).status).toBe(401);
    expect((await listMine(as('guest', `/api/bots/${melodyId}/my-memory`), params(melodyId))).status).toBe(403);
    expect((await listMine(as('sara', '/api/bots/nope/my-memory'), params('nope'))).status).toBe(404);
  });

  it('forgets one thing at once: gone from the list and the row, with what was built from it, and nothing else', async () => {
    const id = memoryItemKey('pref', null, COFFEE);
    const answer = await forgetMine(as('sara', `/api/bots/${melodyId}/my-memory/forget`, { itemId: id }), params(melodyId));
    expect(answer.status).toBe(200);
    expect(await answer.json()).toEqual({ forgotten: 1, everything: false });
    expect(await valuesOf('sara', melodyId)).not.toContain(COFFEE);
    const row = await rows(melodyId, people.sara.uuid);
    const text = JSON.stringify(row?.memories);
    expect(text).not.toContain(COFFEE);
    expect(text).toContain('What is the weather');
    expect(text).toContain('lo-fi');
    // Her other bot, and Omar's list, are untouched
    expect(await valuesOf('sara', saraBrick)).toContain(COFFEE);
    expect(await valuesOf('omar', melodyId)).toEqual(expect.arrayContaining(['Omar', 'jazz']));
  });

  it('never writes over a save that arrived after the row was read', async () => {
    const stale = await rows(melodyId, people.sara.uuid);
    // The bot server saves one more thing after Orbit read the row, before the Forget is written
    await prisma.botsMemory.update({ where: { id: stale!.id }, data: { memories: memoryOf({ preferences: [COFFEE, 'lo-fi', 'chess'] }) } });
    await forgetKeys(melodyId, [stale!.userUuid], new Map([[memoryItemKey('pref', null, COFFEE), 'pref']]));
    const text = JSON.stringify((await rows(melodyId, people.sara.uuid))?.memories);
    expect(text).not.toContain(COFFEE);
    expect(text).toContain('chess');
  });

  it('takes turns with a save: a save that waits for a Forget is written without what it forgot', async () => {
    const chess = memoryItemKey('pref', null, 'chess');
    let release!: () => void;
    const gate = new Promise<void>((resolve) => {
      release = resolve;
    });
    // A Forget in the middle of its transaction, holding the person's lock
    const forgetting = prisma.$transaction(async (tx) => {
      await lockPeople(tx, melodyId, [people.sara.uuid]);
      await tx.botMemoryItemForget.create({ data: { botId: melodyId, userUuid: people.sara.uuid, itemKey: chess, kind: 'pref', createdAt: new Date() } });
      await gate;
    });
    await settle();
    // A save that began before the Forget was written: it has to wait, and then it reads what was forgotten
    const saving = saveMemoryRow(melodyId, people.sara.uuid, memoryOf({ preferences: [COFFEE, 'chess'] }), (tx, clean) =>
      tx.botsMemory.update({ where: { botId_userUuid: { botId: melodyId, userUuid: people.sara.uuid } }, data: { memories: clean as Prisma.InputJsonValue } }),
    );
    await settle();
    release();
    await forgetting;
    await saving;
    const text = JSON.stringify((await rows(melodyId, people.sara.uuid))?.memories);
    expect(text).not.toContain('chess');
    expect(text).toContain(COFFEE);
  });

  it('takes turns with a save: a Forget that waits for a save takes out what it wrote', async () => {
    let release!: () => void;
    const gate = new Promise<void>((resolve) => {
      release = resolve;
    });
    const saving = prisma.$transaction(async (tx) => {
      await lockPeople(tx, melodyId, [people.sara.uuid]);
      await tx.botsMemory.update({ where: { botId_userUuid: { botId: melodyId, userUuid: people.sara.uuid } }, data: { memories: memoryOf({ preferences: [COFFEE, 'chess'] }) } });
      await gate;
    });
    await settle();
    const forgetting = forgetKeys(melodyId, [people.sara.uuid], new Map([[memoryItemKey('pref', null, 'chess'), 'pref']]));
    await settle();
    release();
    await saving;
    await forgetting;
    expect(JSON.stringify((await rows(melodyId, people.sara.uuid))?.memories)).not.toContain('chess');
  });

  it('a late report of a Forget keeps the time the person asked, and never makes an older Forget newer', async () => {
    const id = memoryItemKey('pref', null, COFFEE);
    const asked = Date.now() - 60 * 60 * 1000;
    const late = await forgetByKey(asBotServer(`/api/bots/memory/${melodyId}/items`, { userUuid: people.sara.uuid, itemKey: id, kind: 'pref', at: asked }), params(melodyId));
    expect(late.status).toBe(200);
    expect((await prisma.botMemoryItemForget.findFirstOrThrow({ where: { botId: melodyId, itemKey: id } })).createdAt.getTime()).toBe(asked);
    // The same thing reported again with an older time: the newer Forget stays
    await forgetByKey(asBotServer(`/api/bots/memory/${melodyId}/items`, { userUuid: people.sara.uuid, itemKey: id, kind: 'pref', at: asked - 1000 }), params(melodyId));
    expect((await prisma.botMemoryItemForget.findFirstOrThrow({ where: { botId: melodyId, itemKey: id } })).createdAt.getTime()).toBe(asked);
    // A time in the future is not believed
    const future = memoryItemKey('pref', null, 'chess');
    await forgetByKey(asBotServer(`/api/bots/memory/${melodyId}/items`, { userUuid: people.sara.uuid, itemKey: future, kind: 'pref', at: Date.now() + 10 * 60 * 60 * 1000 }), params(melodyId));
    expect((await prisma.botMemoryItemForget.findFirstOrThrow({ where: { botId: melodyId, itemKey: future } })).createdAt.getTime()).toBeLessThanOrEqual(Date.now());
    // An old time is kept as the bot server sent it: its report is the truth of when they asked
    const old = memoryItemKey('pref', null, 'lo-fi');
    const longAgo = Date.now() - 3 * 24 * 60 * 60 * 1000;
    await forgetByKey(asBotServer(`/api/bots/memory/${melodyId}/items`, { userUuid: people.sara.uuid, itemKey: old, kind: 'pref', at: longAgo }), params(melodyId));
    expect((await prisma.botMemoryItemForget.findFirstOrThrow({ where: { botId: melodyId, itemKey: old } })).createdAt.getTime()).toBe(longAgo);
    // Not a time at all is a bad request
    expect((await forgetByKey(asBotServer(`/api/bots/memory/${melodyId}/items`, { userUuid: people.sara.uuid, itemKey: id, kind: 'pref', at: 'x' }), params(melodyId))).status).toBe(400);
  });

  it('never saves a person under their email, and still shows them what was saved under the guest id', async () => {
    const email = `sara-${tag}@example.test`;
    const guest = storedPlayerId(email);
    // A bot server from before this sends the email; one from after sends the guest id
    for (const userUuid of [email, guest]) {
      await save(asBotServer(`/api/bots/memory/${melodyId}`, { memories: [{ userUuid, isGuest: false, memories: memoryOf({ preferences: ['tea'] }) }] }), params(melodyId));
      await new Promise((done) => setTimeout(done, 500));
    }
    expect(await prisma.botsMemory.count({ where: { botId: melodyId, userUuid: email } })).toBe(0);
    // The save without an account leaves the row linked to hers
    expect((await rows(melodyId, guest))?.userId).toBe(people.sara.id);
    const listed = await listMine(as('sara', `/api/bots/${melodyId}/my-memory`), params(melodyId));
    expect(JSON.stringify(await listed.json())).toContain('tea');
  });

  it('hands an account whose own id is an email back under it, to the bot server only, so a direct message still finds it', async () => {
    const own = `old-${tag}@example.test`;
    const user = await prisma.user.create({ data: { uuid: own, email: `new-${tag}@example.test`, name: 'Old', isGuest: false } });
    await prisma.botsMemory.create({ data: { botId: melodyId, userUuid: storedPlayerId(own), userId: user.id, isGuest: false, memories: memoryOf() } });
    const read = await readSaved(asBotServer(`/api/bots/memory/${melodyId}`), params(melodyId));
    const ids = ((await read.json()) as { memories: { userUuid: string }[] }).memories.map((memory) => memory.userUuid);
    expect(ids).toContain(own);
    expect(ids).not.toContain(storedPlayerId(own));
  });

  it('forgets nothing under an account’s own email-shaped id while another account holds the saved id made from it', async () => {
    const own = `twice-${tag}@example.test`;
    const [mine, theirs] = await Promise.all(
      [
        { uuid: own, email: `twice-new-${tag}@example.test` },
        { uuid: `twice-other-${tag}`, email: `twice-other-${tag}@example.test` },
      ].map((account) => prisma.user.create({ data: { ...account, name: 'Twice', isGuest: false } }))
    );
    await prisma.botsMemory.create({ data: { botId: melodyId, userUuid: storedPlayerId(own), userId: theirs.id, isGuest: false, memories: memoryOf() } });
    await forgetMyEverything(melodyId, (await rememberingOf(mine.id))!);
    const told = await prisma.botMemoryForget.findMany({ where: { botId: melodyId, userUuid: { in: [own, storedPlayerId(own)] } } });
    expect(told).toEqual([]);
    expect(await rows(melodyId, storedPlayerId(own))).not.toBeNull();
  });

  it('keeps a Forget waiting for someone a bot server from before #505 only knows by email, and names them both ways as each needs', async () => {
    const email = `wait-${tag}@example.test`;
    const saved = storedPlayerId(email);
    const row = await prisma.botMemoryForget.create({ data: { botId: melodyId, userUuid: saved } });
    const poll = async (headers: Record<string, string>) => {
      const request = asBotServer(`/api/bots/${melodyId}/privacy`);
      for (const [name, value] of Object.entries(headers)) request.headers.set(name, value);
      return ((await (await privacy(request, params(melodyId))).json()) as { forget?: { userUuids: string[]; rows: { id: string; userUuid: string | null }[] } }).forget;
    };
    // The old one is not told: it would find nobody and report it done
    expect((await poll({}))?.rows.some((one) => one.id === row.id) ?? false).toBe(false);
    expect((await poll({ 'x-player-ids': 'saved' }))?.rows).toContainEqual({ id: row.id, userUuid: saved });
    // On a save it sends under the email, it is told by the email, once, and nothing is written for them
    const answer = await save(asBotServer(`/api/bots/memory/${melodyId}`, { memories: [{ userUuid: email, isGuest: true, memories: memoryOf() }] }), params(melodyId));
    const forget = ((await answer.json()) as { forget: { userUuids: string[]; rows: { id: string; userUuid: string | null }[] } }).forget;
    expect(forget.userUuids).toContain(email);
    expect(forget.userUuids).not.toContain(saved);
    expect(forget.rows.filter((one) => one.id === row.id)).toEqual([{ id: row.id, userUuid: email }]);
    expect(await rows(melodyId, saved)).toBeNull();
    await prisma.botMemoryForget.delete({ where: { id: row.id } });
  });

  it('moves files the release before kept under an email, and a row under it on a mood save', async () => {
    const email = `file-${tag}@example.test`;
    const saved = storedPlayerId(email);
    const file = await prisma.botFile.create({ data: { botId: melodyId, number: 9000, personRef: email, source: 'sent', kind: 'file', name: 'a.txt', chatKind: 'dm', chatRef: 'r', seenBy: ['guest-1', email] } });
    // Somebody refused (a direct message needs a sign-in) changes nothing; somebody let in has their earlier files moved
    await passBotGate({ botId: melodyId, chat: { kind: 'dm', ref: 'r' }, person: { signedIn: false, identifier: email, name: 'F' } }).catch(() => undefined);
    expect((await prisma.botFile.findUniqueOrThrow({ where: { id: file.id } })).personRef).toBe(email);
    await passBotGate({ botId: melodyId, chat: { kind: 'nearby', ref: 'r' }, person: { signedIn: true, identifier: email, name: 'F' } });
    expect(await prisma.botFile.findUnique({ where: { id: file.id }, select: { personRef: true, seenBy: true } })).toEqual({ personRef: saved, seenBy: ['guest-1', saved] });
    await prisma.botsMemory.create({ data: { botId: melodyId, userUuid: email, memories: memoryOf() } });
    await save(asBotServer(`/api/bots/memory/${melodyId}`, { saveType: 'immediate', userUuid: email, emotions: { mood: 1 }, memories: [{ userUuid: email, isGuest: true, memories: memoryOf() }] }), params(melodyId));
    for (let tries = 0; tries < 100 && (await rows(melodyId, email)); tries += 1) await new Promise((resolve) => setTimeout(resolve, 50));
    expect(await rows(melodyId, email)).toBeNull();
  });

  it('moves what the release before saved under an email while this one was going out, on the next save and chat', async () => {
    const email = `stray-${tag}@example.test`;
    await prisma.botsMemory.create({ data: { botId: melodyId, userUuid: email, memories: memoryOf() } });
    await prisma.botsConversation.create({ data: { botId: melodyId, userUuid: email, messages: [], messageCount: 0, startedAt: new Date('2026-12-01'), endedAt: new Date('2026-12-01') } });
    await save(asBotServer(`/api/bots/memory/${melodyId}`, { memories: [{ userUuid: email, isGuest: true, memories: memoryOf() }] }), params(melodyId));
    // The save is answered before it is written
    for (let tries = 0; tries < 100 && (await rows(melodyId, email)); tries += 1) await new Promise((resolve) => setTimeout(resolve, 50));
    expect(await rows(melodyId, email)).toBeNull();
    expect(await rows(melodyId, storedPlayerId(email))).not.toBeNull();
    const started = await startChat(asBotServer(`/api/bots/${melodyId}/conversations`, { userUuid: email, isGuest: true, messages: [], startedAt: Date.now() }), params(melodyId));
    expect(started.status).toBeLessThan(300);
    const chats = await prisma.botsConversation.findMany({ where: { botId: melodyId, userUuid: { in: [email, storedPlayerId(email)] } } });
    expect(chats.map((chat) => chat.userUuid)).toEqual([storedPlayerId(email), storedPlayerId(email)]);
  });

  it('gives the bot server one row for a person the release before saved under their email again, the newest, under that address', async () => {
    const email = `again-${tag}@example.test`;
    const user = await prisma.user.create({ data: { uuid: `sub-again-${tag}`, email, name: 'Again', isGuest: false } });
    await prisma.botsMemory.create({ data: { botId: melodyId, userUuid: storedPlayerId(email), userId: user.id, isGuest: false, memories: { ...memoryOf(), userName: 'older' }, updatedAt: new Date('2026-12-01') } });
    await prisma.botsMemory.create({ data: { botId: melodyId, userUuid: email, userId: user.id, isGuest: false, memories: { ...memoryOf(), userName: 'newer' } } });
    const read = await readSaved(asBotServer(`/api/bots/memory/${melodyId}`), params(melodyId));
    const mine = ((await read.json()) as { memories: { userUuid: string; memories: { userName: string } }[] }).memories.filter((memory) => memory.userUuid === email || memory.userUuid === storedPlayerId(email));
    expect(mine.map((memory) => [memory.userUuid, memory.memories.userName])).toEqual([[email, 'newer']]);
  });

  const restored = async (botId: string, headers: Record<string, string> = {}, query = '') => {
    const request = asBotServer(`/api/bots/memory/${botId}${query}`);
    for (const [name, value] of Object.entries(headers)) request.headers.set(name, value);
    return ((await (await readSaved(request, params(botId))).json()) as { memories: { userUuid: string; memories: unknown }[] }).memories;
  };
  const SAVED = { 'x-player-ids': 'saved' };

  it('gives a bot server that matches saved ids the saved id, and finds one person by their email', async () => {
    const own = `own-${tag}@example.test`;
    const user = await prisma.user.create({ data: { uuid: own, email: `own-new-${tag}@example.test`, name: 'Own', isGuest: false } });
    await prisma.botsMemory.create({ data: { botId: melodyId, userUuid: storedPlayerId(own), userId: user.id, isGuest: false, memories: memoryOf() } });
    const ids = (await restored(melodyId, SAVED)).map((memory) => memory.userUuid);
    expect(ids).toContain(storedPlayerId(own));
    expect(ids).not.toContain(own);
    expect((await restored(melodyId, SAVED, `?userUuid=${encodeURIComponent(own)}`)).map((memory) => memory.userUuid)).toEqual([storedPlayerId(own)]);
  });

  it('keeps what was remembered under an email when only a mood is saved', async () => {
    const email = `mood-${tag}@example.test`;
    const saved = storedPlayerId(email);
    await prisma.botsMemory.create({ data: { botId: melodyId, userUuid: email, memories: memoryOf() } });
    await save(asBotServer(`/api/bots/memory/${melodyId}`, { saveType: 'immediate', userUuid: email, emotions: { mood: 2 } }), params(melodyId));
    for (let tries = 0; tries < 100 && !(await rows(melodyId, saved))?.emotions; tries += 1) await new Promise((resolve) => setTimeout(resolve, 50));
    expect(await rows(melodyId, email)).toBeNull();
    expect(JSON.stringify((await rows(melodyId, saved))?.memories)).toContain(COFFEE);
    expect((await rows(melodyId, saved))?.emotions).toEqual({ mood: 2 });
  });

  it('keeps a thing forgotten that the release before wrote down under an email, and in the row kept as history', async () => {
    const email = `hist-${tag}@example.test`;
    const saved = storedPlayerId(email);
    const earlier = saved.replace('unverified-', 'earlier-');
    const coffee = memoryItemKey('pref', null, COFFEE);
    await prisma.botsMemory.create({ data: { botId: melodyId, userUuid: saved, memories: memoryOf() } });
    await prisma.botsMemory.create({ data: { botId: melodyId, userUuid: earlier, userId: people.sara.id, isGuest: false, memories: memoryOf() } });
    await prisma.botMemoryItemForget.create({ data: { botId: melodyId, userUuid: email, itemKey: coffee, kind: 'pref' } });
    const mine = await restored(melodyId, SAVED);
    // History is not handed back to a bot server, and what was forgotten is gone from what is
    expect(mine.map((memory) => memory.userUuid)).not.toContain(earlier);
    expect(JSON.stringify(mine.find((memory) => memory.userUuid === saved))).not.toContain(COFFEE);
    expect(await prisma.botMemoryItemForget.count({ where: { botId: melodyId, userUuid: email } })).toBe(0);
    // Her own list reads the row kept as history without it too
    await prisma.botsMemory.deleteMany({ where: { botId: melodyId, userUuid: people.sara.uuid } });
    expect(await valuesOf('sara', melodyId)).not.toContain(COFFEE);
    // And a "forget that" in the chat takes the thing out of that row as well
    await forgetByKey(asBotServer(`/api/bots/memory/${melodyId}/items`, { userUuid: email, itemKey: memoryItemKey('pref', null, 'lo-fi'), kind: 'pref' }), params(melodyId));
    expect(JSON.stringify((await rows(melodyId, earlier))?.memories)).not.toContain('lo-fi');
  });

  it('tells a bot server from before #505 to drop one thing only when it can name the person to it', async () => {
    const email = `notice-${tag}@example.test`;
    const saved = storedPlayerId(email);
    const notice = await prisma.botMemoryItemForget.create({ data: { botId: melodyId, userUuid: saved, itemKey: 'a'.repeat(32), kind: 'fact' } });
    const poll = async (headers: Record<string, string>) => {
      const request = asBotServer(`/api/bots/${melodyId}/privacy`);
      for (const [name, value] of Object.entries(headers)) request.headers.set(name, value);
      return ((await (await privacy(request, params(melodyId))).json()) as { forgetItems?: { id: string; userUuid: string }[] }).forgetItems ?? [];
    };
    expect((await poll({})).map((one) => one.id)).not.toContain(notice.id);
    expect(await poll(SAVED)).toContainEqual(expect.objectContaining({ id: notice.id, userUuid: saved }));
    const answer = await save(asBotServer(`/api/bots/memory/${melodyId}`, { memories: [{ userUuid: email, isGuest: true, memories: memoryOf() }] }), params(melodyId));
    expect(((await answer.json()) as { forgetItems: unknown[] }).forgetItems).toContainEqual(expect.objectContaining({ id: notice.id, userUuid: email }));
    await settle();
  });

  it('takes what is forgotten out of what a sparse save moves in, on both save paths', async () => {
    const coffee = memoryItemKey('pref', null, COFFEE);
    for (const kind of ['periodic', 'immediate']) {
      const email = `${kind}-${tag}@example.test`;
      const saved = storedPlayerId(email);
      await prisma.botsMemory.create({ data: { botId: melodyId, userUuid: email, memories: memoryOf() } });
      await prisma.botMemoryItemForget.create({ data: { botId: melodyId, userUuid: saved, itemKey: coffee, kind: 'pref' } });
      const body = kind === 'periodic' ? { memories: [{ userUuid: email, isGuest: true, userName: 'Sparse' }] } : { saveType: 'immediate', userUuid: email, emotions: { mood: 3 } };
      expect((await save(asBotServer(`/api/bots/memory/${melodyId}`, body), params(melodyId))).status).toBe(200);
      await settle();
      const kept = JSON.stringify((await rows(melodyId, saved))?.memories);
      expect(kept).toContain('lo-fi');
      expect(kept).not.toContain(COFFEE);
    }
  });

  it('refuses a save and a Forget when the earlier rows cannot be moved, and still restores', async () => {
    const email = `down-${tag}@example.test`;
    const saved = storedPlayerId(email);
    await prisma.botsMemory.create({ data: { botId: melodyId, userUuid: email, memories: memoryOf() } });
    const failing = jest.spyOn(prisma, '$transaction').mockRejectedValueOnce(new Error('down'));
    const refused = await save(asBotServer(`/api/bots/memory/${melodyId}`, { saveType: 'immediate', userUuid: email, emotions: { mood: 1 } }), params(melodyId));
    expect(refused.status).toBe(500);
    failing.mockRejectedValueOnce(new Error('down'));
    const forget = await forgetByKey(asBotServer(`/api/bots/memory/${melodyId}/items`, { userUuid: email, itemKey: memoryItemKey('pref', null, COFFEE), kind: 'pref' }), params(melodyId));
    expect(forget.status).toBe(500);
    failing.mockRejectedValueOnce(new Error('down'));
    expect((await readSaved(asBotServer(`/api/bots/memory/${melodyId}`), params(melodyId))).status).toBe(200);
    failing.mockRestore();
    await settle();
    expect(await rows(melodyId, saved)).toBeNull();
    // Refused, so the bot server says it again, and kept meanwhile
    expect(await prisma.botMemoryItemForget.count({ where: { botId: melodyId, userUuid: saved } })).toBe(1);
  });

  it('writes nothing from a save that arrived before the bot server reported a whole Forget, of the person or of everyone', async () => {
    const write = jest.fn(async () => 'written');
    for (const userUuid of [people.sara.uuid, null]) {
      const forget = await prisma.botMemoryForget.create({ data: { botId: melodyId, userUuid } });
      const arrived = performance.now();
      await settle();
      expect(await acknowledgeForgets(melodyId, [forget.id])).toBe(1);
      expect(await saveMemoryRow(melodyId, people.sara.uuid, null, write, arrived)).toBe(false);
      expect(write).not.toHaveBeenCalled();
      // One that arrives afterwards is from what the bot server holds now
      await settle();
      expect(await saveMemoryRow(melodyId, people.sara.uuid, null, write, performance.now())).toBe('written');
      write.mockClear();
    }
    // Somebody else's Forget holds nobody else's save
    const other = await prisma.botMemoryForget.create({ data: { botId: melodyId, userUuid: people.omar.uuid } });
    const arrived = performance.now();
    await settle();
    await acknowledgeForgets(melodyId, [other.id]);
    expect(await saveMemoryRow(melodyId, people.sara.uuid, null, write, arrived)).toBe('written');
  });

  it('holds a save to a Forget reported after it arrived, and keeps its note, whatever this server’s clock says', async () => {
    const write = jest.fn(async () => 'written');
    const real = Date.now.bind(Date);
    for (const off of [5_000, -5_000, 61 * 60 * 1000]) {
      const forget = await prisma.botMemoryForget.create({ data: { botId: melodyId, userUuid: people.sara.uuid } });
      const arrived = performance.now();
      const clock = jest.spyOn(Date, 'now').mockImplementation(() => real() + off);
      try {
        await settle();
        await acknowledgeForgets(melodyId, [forget.id]);
        await sweepForgetNotes();
        expect(await saveMemoryRow(melodyId, people.sara.uuid, null, write, arrived)).toBe(false);
      } finally {
        clock.mockRestore();
      }
    }
    expect(write).not.toHaveBeenCalled();
  });

  it('writes nothing from a save whose body was still coming in when a whole Forget was reported', async () => {
    // As a Forget leaves it: the row gone, the mark waiting for the bot server
    await prisma.botsMemory.deleteMany({ where: { botId: melodyId, userUuid: people.sara.uuid } });
    const forget = await prisma.botMemoryForget.create({ data: { botId: melodyId, userUuid: people.sara.uuid } });
    const body = { memories: [{ userUuid: people.sara.uuid, isGuest: false, memories: memoryOf() }] };
    const late = asCurrentBotServer(`/api/bots/memory/${melodyId}`, body);
    jest.spyOn(late, 'json').mockImplementation(async () => {
      await settle();
      await acknowledgeForgets(melodyId, [forget.id]);
      return body;
    });
    expect((await save(late, params(melodyId))).status).toBe(200);
    await settle();
    expect(await rows(melodyId, people.sara.uuid)).toBeNull();
  });

  it('writes nothing from a save held up so long that the note of a Forget may be gone', async () => {
    const write = jest.fn(async () => 'written');
    const arrived = performance.now() - 61 * 60 * 1000;
    // The Forget was reported after the save arrived, and its note has had its time since
    const forget = await prisma.botMemoryForget.create({ data: { botId: melodyId, userUuid: people.sara.uuid } });
    await acknowledgeForgets(melodyId, [forget.id]);
    await sweepForgetNotes(performance.now() + 9 * 24 * 60 * 60 * 1000);
    expect(await saveMemoryRow(melodyId, people.sara.uuid, null, write, arrived)).toBe(false);
    expect(await saveMemoryRow(melodyId, people.sara.uuid, null, write, performance.now() - 31 * 60 * 1000)).toBe(false);
    expect(write).not.toHaveBeenCalled();
    expect(await saveMemoryRow(melodyId, people.sara.uuid, null, write, performance.now() - 29 * 60 * 1000)).toBe('written');
  });

  type Told = { forget?: { everyone: boolean; userUuids: string[]; rows: { id: string; userUuid: string | null; number: number }[] }; forgetsHeard?: number; memories?: { userUuid: string }[] };

  /** A save as a bot server that numbers Forgets sends it: what it had heard when it made it. */
  const sendHeard = async (saved: string, heard: Record<string, number>, how: 'list' | 'immediate' = 'list') => {
    const entry = { userUuid: saved, isGuest: false, memories: memoryOf() };
    const body = how === 'list' ? { memories: [entry], ...heard } : { saveType: 'immediate', ...entry, emotions: { mood: 1 }, memories: [entry], ...heard };
    const answer = await save(asCurrentBotServer(`/api/bots/memory/${melodyId}`, body), params(melodyId));
    await settle();
    return (await answer.json()) as Told;
  };
  const askNumbered = async (query: string) => (await (await privacy(asCurrentBotServer(`/api/bots/${melodyId}/privacy?${query}`), params(melodyId))).json()) as Told;
  /** Another bot server heard the Forget and reported it. */
  async function forgetAndReport(userUuid: string | null) {
    const forget = await prisma.botMemoryForget.create({ data: { botId: melodyId, userUuid } });
    await acknowledgeForgets(melodyId, [forget.id]);
    return { id: forget.id, userUuid, number: forget.number! };
  }

  it('refuses a copy from a bot server that has not heard of a Forget another one reported, tells it, and takes what it learns after', async () => {
    const saved = storedPlayerId(`unheard-${tag}@example.test`);
    const before = (await askNumbered('forgetsHeldMs=0')).forgetsHeard!;
    const note = await forgetAndReport(saved);
    expect(note.number).toBeGreaterThan(before);
    for (const how of ['list', 'immediate'] as const) {
      const told = await sendHeard(saved, { forgetsHeard: before }, how);
      expect(await rows(melodyId, saved)).toBeNull();
      expect(told.forget).toEqual({ everyone: false, userUuids: [saved], rows: [note] });
      expect(told.forgetsHeard).toBe(note.number);
    }
    // It applied the notice, so what it sends from here on was made after the Forget, whatever any clock says
    const after = await sendHeard(saved, { forgetsHeard: note.number });
    expect(after.forget).toBeUndefined();
    expect(after.forgetsHeard).toBe(note.number);
    expect(await rows(melodyId, saved)).not.toBeNull();
  });

  it('leaves nothing waiting of a person’s own Forget once the address one is reported, where their account id is an address', async () => {
    const email = `own-press-${tag}@example.test`;
    const user = await prisma.user.create({ data: { uuid: email, email, name: 'Own' } });
    await forgetMyEverything(melodyId, (await rememberingOf(user.id))!);
    const put = await prisma.botMemoryForget.findMany({ where: { botId: melodyId, userUuid: { in: [email, storedPlayerId(email)] } }, orderBy: { number: 'asc' } });
    expect(put.map((one) => one.userUuid)).toEqual([storedPlayerId(email), email]);
    // A bot server from before the saved ids reports the one it knows them by
    await acknowledgeForgets(melodyId, [put[1].id]);
    expect(await prisma.botMemoryForget.count({ where: { id: { in: put.map((one) => one.id) } } })).toBe(0);
    await prisma.user.delete({ where: { id: user.id } });
  });

  it('keeps a saved id’s Forget put down after the address one, whatever the times say', async () => {
    const email = `after-${tag}@example.test`;
    const address = await prisma.botMemoryForget.create({ data: { botId: melodyId, userUuid: email, createdAt: new Date('2026-12-02') } });
    const later = await prisma.botMemoryForget.create({ data: { botId: melodyId, userUuid: storedPlayerId(email), createdAt: new Date('2026-12-01') } });
    expect(await acknowledgeForgets(melodyId, [address.id])).toBe(1);
    expect((await prisma.botMemoryForget.findMany({ where: { botId: melodyId }, select: { id: true } })).map((one) => one.id)).toEqual([later.id]);
  });

  it('never counts a bot server as having heard a Forget it cannot be told', async () => {
    const email = `unnamed-${tag}@example.test`;
    const saved = storedPlayerId(email);
    const before = (await askNumbered('forgetsHeldMs=0')).forgetsHeard!;
    const unnamed = await forgetAndReport(saved);
    const named = await forgetAndReport(people.sara.uuid);
    // It matches no saved ids and sent no address: the first notice is left out, and stays ahead of it
    const ask = async (from: number) => (await (await privacy(asBotServer(`/api/bots/${melodyId}/privacy?forgetsHeard=${from}`), params(melodyId))).json()) as Told;
    const told = await ask(before);
    expect(told.forget!.rows).toEqual([named]);
    expect(told.forgetsHeard).toBe(unnamed.number - 1);
    expect((await ask(told.forgetsHeard!)).forgetsHeard).toBe(unnamed.number - 1);
    const current = await askNumbered(`forgetsHeard=${told.forgetsHeard}`);
    expect(current.forget!.rows).toEqual(expect.arrayContaining([unnamed, named]));
    expect(current.forgetsHeard).toBe(named.number);
  });

  it('tells a bot server that saves nothing about a reported Forget, with its check and with what it reads', async () => {
    const heard = (await askNumbered('forgetsHeldMs=0')).forgetsHeard!;
    const note = await forgetAndReport(people.sara.uuid);
    const everyone = await forgetAndReport(null);
    const told = await askNumbered(`forgetsHeard=${heard}`);
    expect(told.forget!.everyone).toBe(true);
    expect(told.forget!.rows).toEqual(expect.arrayContaining([note, everyone]));
    expect(told.forgetsHeard).toBe(everyone.number);
    expect((await askNumbered(`forgetsHeard=${everyone.number}`)).forget).toBeUndefined();
    const read = (await (await readSaved(asCurrentBotServer(`/api/bots/memory/${melodyId}?forgetsHeard=${note.number}`), params(melodyId))).json()) as Told;
    expect(read.forget!.rows).toEqual([everyone]);
    expect(read.forgetsHeard).toBe(everyone.number);
    // A bot server from before the numbers is told what still waits, as before
    expect(await askNumbered('')).not.toHaveProperty('forgetsHeard');
    expect((await askNumbered('')).forget).toBeUndefined();
  });

  it('before its first number, goes by how long the bot server has held anything', async () => {
    const saved = storedPlayerId(`first-${tag}@example.test`);
    await forgetAndReport(saved);
    await settle();
    // Held only since after the Forget: nothing it has is from before it
    const fresh = await sendHeard(saved, { forgetsHeldMs: 50 });
    expect(fresh.forget).toBeUndefined();
    expect(await rows(melodyId, saved)).not.toBeNull();
    await prisma.botsMemory.deleteMany({ where: { botId: melodyId, userUuid: saved } });
    const old = await sendHeard(saved, { forgetsHeldMs: 60_000 });
    expect(await rows(melodyId, saved)).toBeNull();
    expect(old.forget!.userUuids).toEqual([saved]);
  });

  it('shows the numbers of one Brick in order, also where the first is written last', async () => {
    let release!: () => void;
    const gate = new Promise<void>((resolve) => {
      release = resolve;
    });
    let first = 0;
    const slow = prisma.$transaction(async (tx) => {
      first = (await tx.botMemoryForget.create({ data: { botId: melodyId, userUuid: people.sara.uuid } })).number!;
      await gate;
    }, { timeout: 20_000 });
    await settle();
    let second = 0;
    const fast = prisma.botMemoryForget.create({ data: { botId: melodyId, userUuid: people.omar.uuid } }).then((row) => (second = row.number!));
    await settle();
    // It waits for the first, so no look can see it alone and pass the first over for good
    expect(second).toBe(0);
    expect((await askNumbered('forgetsHeard=0')).forget).toBeUndefined();
    release();
    await Promise.all([slow, fast]);
    expect(second).toBeGreaterThan(first);
    expect((await askNumbered('forgetsHeard=0')).forgetsHeard).toBe(second);
  });

  it("runs a 'forget everyone' beside a person's own Forget without the two waiting on each other", async () => {
    for (let round = 0; round < 5; round++) {
      await prisma.botsMemory.deleteMany({ where: { botId: melodyId, userUuid: people.sara.uuid } });
      await prisma.botsMemory.create({ data: { botId: melodyId, userUuid: people.sara.uuid, userId: people.sara.id, isGuest: false, memories: memoryOf() } });
      const own = forgetMyEverything(melodyId, { userId: people.sara.id, refs: [people.sara.uuid] });
      const everyone = prisma.$transaction([
        lockRowMoves(prisma, melodyId),
        lockForgetNumbers(prisma, melodyId),
        prisma.botMemoryForget.create({ data: { botId: melodyId, userUuid: null } }),
        prisma.botsMemory.deleteMany({ where: { botId: melodyId } }),
      ]);
      await Promise.all([own, everyone]);
    }
  });

  it('drops the note of a reported Forget once nothing can still hold what it was about, with no later report', async () => {
    const forget = await prisma.botMemoryForget.create({ data: { botId: melodyId, userUuid: people.sara.uuid } });
    await acknowledgeForgets(melodyId, [forget.id]);
    const notes = () => prisma.botMemoryForgetDone.count({ where: { botId: melodyId } });
    const now = performance.now();
    await sweepForgetNotes(now + (8 * 24 - 1) * 60 * 60 * 1000);
    expect(await notes()).toBe(1);
    await sweepForgetNotes(now + (8 * 24 + 1) * 60 * 60 * 1000);
    expect(await notes()).toBe(0);
  });

  it('keeps a fresh row saved after the Forget was reported, while the cleanup of an earlier save waited', async () => {
    const saved = storedPlayerId(`fresh-${tag}@example.test`);
    const notice = await prisma.botMemoryForget.create({ data: { botId: melodyId, userUuid: saved } });
    let release!: () => void;
    const gate = new Promise<void>((resolve) => {
      release = resolve;
    });
    // Under the person's lock: the bot server reports the Forget, and someone new is saved
    const holding = prisma.$transaction(async (tx) => {
      await lockPeople(tx, melodyId, [saved]);
      await gate;
      await tx.botMemoryForget.delete({ where: { id: notice.id } });
      await tx.botsMemory.create({ data: { botId: melodyId, userUuid: saved, isGuest: true, memories: memoryOf() } });
    });
    await settle();
    const cleaning = dropForgottenFrom(melodyId, [saved]);
    await settle();
    release();
    await holding;
    expect(await cleaning).toBe(0);
    expect(await rows(melodyId, saved)).not.toBeNull();
    await prisma.botsMemory.deleteMany({ where: { botId: melodyId, userUuid: saved } });
  });

  it('writes nothing while a "forget everyone" waits to be reported', async () => {
    const saved = storedPlayerId(`everyone-${tag}@example.test`);
    const notice = await prisma.botMemoryForget.create({ data: { botId: melodyId, userUuid: null } });
    const write = jest.fn(async () => 'written');
    expect(await saveMemoryRow(melodyId, saved, null, write)).toBe(false);
    await prisma.botMemoryForget.delete({ where: { id: notice.id } });
    expect(await saveMemoryRow(melodyId, saved, null, write)).toBe('written');
  });

  it('two Forgets that reach one moved-off row under different locks both hold', async () => {
    const saved = storedPlayerId(`both-${tag}@example.test`);
    const aside = `${saved.replace('unverified-', 'apart-')}-${people.omar.id}`;
    const coffee = memoryItemKey('pref', null, COFFEE);
    const row = await prisma.botsMemory.create({ data: { botId: melodyId, userUuid: aside, userId: people.omar.id, isGuest: false, memories: memoryOf({ preferences: [COFFEE, 'chess'] }) } });
    let release!: () => void;
    const gate = new Promise<void>((resolve) => {
      release = resolve;
    });
    // Another Forget, holding another name's lock, has written the row without chess and has not committed yet
    const first = prisma.$transaction(async (tx) => {
      await tx.botsMemory.update({ where: { id: row.id }, data: { memories: memoryOf({ preferences: [COFFEE] }) as Prisma.InputJsonValue } });
      await gate;
    });
    await settle();
    const second = forgetKeys(melodyId, [aside], new Map([[coffee, 'pref']]));
    await settle();
    release();
    await Promise.all([first, second]);
    const text = JSON.stringify((await rows(melodyId, aside))?.memories);
    expect(text).not.toContain(COFFEE);
    expect(text).not.toContain('chess');
  });

  it('a manager who forgets a former account’s history never has the bot server drop whoever has the address now, row or not', async () => {
    const email = `sara-${tag}@example.test`;
    const saved = storedPlayerId(email);
    await prisma.botsMemory.deleteMany({ where: { botId: melodyId, userUuid: people.sara.uuid } });
    const history = await prisma.botsMemory.create({ data: { botId: melodyId, userUuid: saved.replace('unverified-', 'earlier-'), userId: people.omar.id, isGuest: false, memories: memoryOf() } });
    await prisma.bot.update({ where: { id: melodyId }, data: { hideConversations: true } });
    const answer = await managerForget(as('omar', `/api/bots/${melodyId}/forget`, { memoryId: history.id }), params(melodyId));
    expect(answer.status).toBe(200);
    expect(await noticed()).not.toContain(saved);
    expect(await prisma.botsMemory.findUnique({ where: { id: history.id } })).toBeNull();
  });

  it('takes a thing forgotten in the chat out of a row written under the email while the Forget was running', async () => {
    const email = `race-${tag}@example.test`;
    const saved = storedPlayerId(email);
    await prisma.botsMemory.create({ data: { botId: melodyId, userUuid: saved, memories: memoryOf() } });
    const real = prisma.$queryRaw.bind(prisma) as (...args: unknown[]) => Promise<unknown>;
    // The older release writes just after the first look for its rows
    const spy = jest.spyOn(prisma, '$queryRaw').mockImplementationOnce((async (...args: unknown[]) => {
      const found = await real(...args);
      await prisma.botsMemory.create({ data: { botId: melodyId, userUuid: email, memories: memoryOf() } });
      return found;
    }) as never);
    const answer = await forgetByKey(asBotServer(`/api/bots/memory/${melodyId}/items`, { userUuid: email, itemKey: memoryItemKey('pref', null, COFFEE), kind: 'pref' }), params(melodyId));
    spy.mockRestore();
    expect(answer.status).toBe(200);
    const theirs = await prisma.botsMemory.findMany({ where: { botId: melodyId, OR: [{ userUuid: { in: [email, saved] } }, { userUuid: { startsWith: saved.replace('unverified-', 'earlier-') } }] } });
    expect(theirs.map((row) => row.userUuid)).not.toContain(email);
    expect(theirs.map((row) => JSON.stringify((row.memories as { personalInfo: unknown }).personalInfo)).join()).not.toContain(COFFEE);
  });

  it('leaves an id with a space the database does not count, without failing the rest', async () => {
    const odd = `no\u00a0break-${tag}@example.test`;
    const email = `plain-${tag}@example.test`;
    await prisma.botsMemory.create({ data: { botId: melodyId, userUuid: odd, memories: memoryOf() } });
    await prisma.botsMemory.create({ data: { botId: melodyId, userUuid: email, memories: memoryOf() } });
    await adoptEmailRows(melodyId);
    expect(await rows(melodyId, odd)).not.toBeNull();
    expect(await rows(melodyId, storedPlayerId(email))).not.toBeNull();
  });

  it('hides what was forgotten under the saved id in a row still under the email', async () => {
    const email = `sara-${tag}@example.test`;
    await prisma.botsMemory.deleteMany({ where: { botId: melodyId, userUuid: people.sara.uuid } });
    await prisma.botsMemory.create({ data: { botId: melodyId, userUuid: email, userId: people.sara.id, isGuest: false, memories: memoryOf() } });
    await prisma.botMemoryItemForget.create({ data: { botId: melodyId, userUuid: storedPlayerId(email), itemKey: memoryItemKey('pref', null, COFFEE), kind: 'pref' } });
    expect(await valuesOf('sara', melodyId)).not.toContain(COFFEE);
  });

  it('moves nothing in for somebody whose whole Forget is still on its way', async () => {
    const email = `gone-${tag}@example.test`;
    const saved = storedPlayerId(email);
    await prisma.botMemoryForget.create({ data: { botId: melodyId, userUuid: saved } });
    await prisma.botsMemory.create({ data: { botId: melodyId, userUuid: email, memories: memoryOf() } });
    await adoptEmailRows(melodyId);
    expect(await prisma.botsMemory.count({ where: { botId: melodyId, userUuid: { in: [email, saved] } } })).toBe(0);
  });

  it('keeps the older of two memories as history, each time, and forgets a thing in every one', async () => {
    const email = `twice-${tag}@example.test`;
    const saved = storedPlayerId(email);
    const history = saved.replace('unverified-', 'earlier-');
    await prisma.botsMemory.create({ data: { botId: melodyId, userUuid: saved, memories: { ...memoryOf(), userName: 'first' }, updatedAt: new Date('2026-12-01') } });
    for (const [userName, day] of [['second', '2026-12-02'], ['third', '2026-12-03']]) {
      await prisma.botsMemory.create({ data: { botId: melodyId, userUuid: email, memories: { ...memoryOf(), userName }, updatedAt: new Date(day) } });
      await adoptEmailRows(melodyId);
    }
    const kept = await prisma.botsMemory.findMany({ where: { botId: melodyId, OR: [{ userUuid: saved }, { userUuid: { startsWith: history } }] }, orderBy: { updatedAt: 'desc' } });
    expect(kept.map((row) => (row.memories as { userName: string }).userName)).toEqual(['third', 'second', 'first']);
    expect(kept[0].userUuid).toBe(saved);
    await forgetKeys(melodyId, [saved], new Map([[memoryItemKey('pref', null, COFFEE), 'pref' as const]]));
    const after = await prisma.botsMemory.findMany({ where: { botId: melodyId, OR: [{ userUuid: saved }, { userUuid: { startsWith: history } }] } });
    expect(after.map((row) => JSON.stringify((row.memories as { personalInfo: unknown }).personalInfo)).join()).not.toContain(COFFEE);
  });

  it('leaves nothing the release before wrote under an email while a Forget waited, once the bot server reports it', async () => {
    const wrote = (userUuid: string, like: string, userId?: string) => prisma.botsMemory.create({ data: { botId: melodyId, userUuid, ...(userId && { userId }), memories: { personalInfo: { name: 'X', preferences: [like], facts: [], lastInfoUpdate: 1 } } } });
    // Their own Forget
    const address = `omar-${tag}@example.test`;
    expect((await forgetMine(as('omar', `/api/bots/${melodyId}/my-memory/forget`, { everything: true }), params(melodyId))).status).toBe(200);
    await wrote(address, 'said during the deploy', people.omar.id);
    await dropped();
    expect(await valuesOf('omar', melodyId)).toEqual([]);
    // A manager's, of somebody with no account
    const guest = `nobody-${tag}@example.test`;
    const picked = await wrote(storedPlayerId(guest), 'tea');
    await prisma.bot.update({ where: { id: melodyId }, data: { hideConversations: true } });
    const answer = await managerForget(as('omar', `/api/bots/${melodyId}/forget`, { memoryId: picked.id }), params(melodyId));
    await prisma.bot.update({ where: { id: melodyId }, data: { hideConversations: null } });
    expect(answer.status).toBe(200);
    await wrote(guest, 'tea');
    await dropped();
    await adoptEmailRows(melodyId);
    expect(await prisma.botsMemory.count({ where: { botId: melodyId, userUuid: { in: [address, storedPlayerId(address), guest, storedPlayerId(guest)] } } })).toBe(0);
  });

  it('a manager’s Forget of a row still under an email takes the person whole', async () => {
    const email = `late-${tag}@example.test`;
    const saved = storedPlayerId(email);
    await prisma.botsMemory.create({ data: { botId: melodyId, userUuid: saved, memories: memoryOf() } });
    const late = await prisma.botsMemory.create({ data: { botId: melodyId, userUuid: email, memories: memoryOf() } });
    await prisma.bot.update({ where: { id: melodyId }, data: { hideConversations: true } });
    const answer = await managerForget(as('omar', `/api/bots/${melodyId}/forget`, { memoryId: late.id }), params(melodyId));
    await prisma.bot.update({ where: { id: melodyId }, data: { hideConversations: null } });
    expect(await answer.json()).toEqual({ forgotten: 1, everyone: false });
    expect(await prisma.botsMemory.count({ where: { botId: melodyId, OR: [{ userUuid: { in: [email, saved] } }, { userUuid: { startsWith: saved.replace('unverified-', 'earlier-') } }] } })).toBe(0);
    // Named both ways, for whichever bot server hears it, the address last: its report takes the saved id's notice too
    expect((await prisma.botMemoryForget.findMany({ where: { botId: melodyId }, select: { userUuid: true }, orderBy: { number: 'asc' } })).map((one) => one.userUuid)).toEqual([saved, email]);
  });

  it('a manager’s Forget of one person takes the row kept as history too', async () => {
    const saved = storedPlayerId(`both-${tag}@example.test`);
    const current = await prisma.botsMemory.create({ data: { botId: melodyId, userUuid: saved, memories: memoryOf() } });
    await prisma.botsMemory.create({ data: { botId: melodyId, userUuid: saved.replace('unverified-', 'earlier-'), memories: memoryOf() } });
    await prisma.bot.update({ where: { id: melodyId }, data: { hideConversations: true } });
    const answer = await managerForget(as('omar', `/api/bots/${melodyId}/forget`, { memoryId: current.id }), params(melodyId));
    await prisma.bot.update({ where: { id: melodyId }, data: { hideConversations: null } });
    expect(await answer.json()).toEqual({ forgotten: 1, everyone: false });
    expect(await prisma.botsMemory.count({ where: { botId: melodyId, userUuid: { in: [saved, saved.replace('unverified-', 'earlier-')] } } })).toBe(0);
    expect(await prisma.botMemoryForget.findMany({ where: { botId: melodyId }, select: { userUuid: true } })).toEqual([{ userUuid: saved }]);
  });

  it('a manager’s Forget of a guest takes the files and the “was there” marks still under their email', async () => {
    const email = `filed-${tag}@example.test`;
    const saved = storedPlayerId(email);
    const row = await prisma.botsMemory.create({ data: { botId: melodyId, userUuid: saved, memories: memoryOf() } });
    const file = { botId: melodyId, source: 'sent', kind: 'file', chatKind: 'dm', chatRef: 'r' } as const;
    await prisma.botFile.create({ data: { ...file, number: 9101, name: 'theirs.txt', personRef: email } });
    const shared = await prisma.botFile.create({ data: { ...file, number: 9102, name: 'shared.txt', personRef: 'guest-2', seenBy: ['guest-2', email] } });
    await prisma.bot.update({ where: { id: melodyId }, data: { hideConversations: true } });
    const answer = await managerForget(as('omar', `/api/bots/${melodyId}/forget`, { memoryId: row.id }), params(melodyId));
    await prisma.bot.update({ where: { id: melodyId }, data: { hideConversations: null } });
    expect(await answer.json()).toEqual({ forgotten: 1, everyone: false });
    expect(await prisma.botFile.count({ where: { botId: melodyId, name: 'theirs.txt' } })).toBe(0);
    expect((await prisma.botFile.findUniqueOrThrow({ where: { id: shared.id } })).seenBy).toEqual(['guest-2']);
    // Named both ways: a save the release before finishes now is dropped by it
    expect((await prisma.botMemoryForget.findMany({ where: { botId: melodyId }, select: { userUuid: true } })).map((one) => one.userUuid).sort()).toEqual([email, saved].sort());
  });

  it('a manager’s Forget lists the stored copies of direct files, under every id the person is kept by, to leave the uploader', async () => {
    const email = `stored-${tag}@example.test`;
    const saved = storedPlayerId(email);
    const row = await prisma.botsMemory.create({ data: { botId: melodyId, userUuid: saved, memories: memoryOf() } });
    const file = { botId: melodyId, source: 'person', kind: 'file', chatKind: 'dm', chatRef: 'r', bucket: 'refs' } as const;
    await prisma.botFile.create({ data: { ...file, number: 9103, name: 'saved.txt', personRef: saved, fileId: `saved-${tag}` } });
    await prisma.botFile.create({ data: { ...file, number: 9104, name: 'emailed.txt', personRef: email, fileId: `emailed-${tag}` } });
    await prisma.bot.update({ where: { id: melodyId }, data: { hideConversations: true } });
    const answer = await managerForget(as('omar', `/api/bots/${melodyId}/forget`, { memoryId: row.id }), params(melodyId));
    await prisma.bot.update({ where: { id: melodyId }, data: { hideConversations: null } });
    expect(await answer.json()).toEqual({ forgotten: 1, everyone: false });
    expect(await prisma.botFile.count({ where: { botId: melodyId, number: { in: [9103, 9104] } } })).toBe(0);
    const listed = await prisma.botFileRemoval.findMany({ where: { botId: melodyId }, select: { fileId: true } });
    expect(listed.map((one) => one.fileId).sort()).toEqual([`emailed-${tag}`, `saved-${tag}`]);
    await prisma.botFileRemoval.deleteMany({ where: { botId: melodyId } });
  });

  it('keeps what an email row forgot out of a restore that could not move it, and gives one row with what either holds', async () => {
    const email = `both-ways-${tag}@example.test`;
    const saved = storedPlayerId(email);
    await prisma.botsMemory.create({ data: { botId: melodyId, userUuid: email, memories: memoryOf(), updatedAt: new Date('2026-12-01') } });
    await prisma.botsMemory.create({ data: { botId: melodyId, userUuid: saved, emotions: { mood: 7 }, updatedAt: new Date('2026-12-02') } });
    await prisma.botMemoryItemForget.create({ data: { botId: melodyId, userUuid: email, itemKey: memoryItemKey('pref', null, COFFEE), kind: 'pref' } });
    const failing = jest.spyOn(prisma, '$transaction').mockRejectedValueOnce(new Error('down'));
    const answer = await readSaved(asCurrentBotServer(`/api/bots/memory/${melodyId}`), params(melodyId));
    failing.mockRestore();
    const theirs = ((await answer.json()) as { memories: { userUuid: string; memories: unknown; emotions: unknown }[] }).memories.filter((memory) => memory.userUuid === saved);
    expect(theirs).toHaveLength(1);
    expect(theirs[0].emotions).toEqual({ mood: 7 });
    expect(JSON.stringify(theirs[0].memories)).toContain('lo-fi');
    expect(JSON.stringify((theirs[0].memories as { personalInfo: unknown }).personalInfo)).not.toContain(COFFEE);
  });

  it('names a person to a bot server from before #505 on a mood save, and from their account on the privacy check', async () => {
    const email = `mood-only-${tag}@example.test`;
    const saved = storedPlayerId(email);
    const row = await prisma.botMemoryForget.create({ data: { botId: melodyId, userUuid: saved } });
    const answer = await save(asBotServer(`/api/bots/memory/${melodyId}`, { saveType: 'immediate', userUuid: email, emotions: { mood: 1 } }), params(melodyId));
    expect(((await answer.json()) as { forget: { userUuids: string[] } }).forget.userUuids).toContain(email);
    const account = `sara-${tag}@example.test`;
    const notice = await prisma.botMemoryItemForget.create({ data: { botId: melodyId, userUuid: storedPlayerId(account), itemKey: 'b'.repeat(32), kind: 'fact' } });
    const polled = (await (await privacy(asBotServer(`/api/bots/${melodyId}/privacy`), params(melodyId))).json()) as { forgetItems?: { id: string; userUuid: string }[] };
    expect(polled.forgetItems).toContainEqual(expect.objectContaining({ id: notice.id, userUuid: account }));
    await prisma.botMemoryForget.delete({ where: { id: row.id } });
    await settle();
  });

  it('never lets notices it cannot name hold back the ones it can from a bot server from before #505', async () => {
    await prisma.botMemoryItemForget.createMany({
      data: Array.from({ length: ITEM_FORGET_BATCH }, (_, index) => ({ botId: melodyId, userUuid: storedPlayerId(`full-${index}-${tag}@example.test`), itemKey: 'c'.repeat(32), kind: 'fact', createdAt: new Date('2026-01-01') })),
    });
    const later = await prisma.botMemoryItemForget.create({ data: { botId: melodyId, userUuid: 'guest-later', itemKey: 'd'.repeat(32), kind: 'fact' } });
    expect((await takeItemForgets(melodyId, { savedIds: false })).map((one) => one.id)).toEqual([later.id]);
    expect(await takeItemForgets(melodyId, { savedIds: true })).toHaveLength(ITEM_FORGET_BATCH);
  });

  it('finds a file for readers one of whom is still recorded by email', async () => {
    const email = `reader-${tag}@example.test`;
    await prisma.botFile.create({ data: { botId: melodyId, number: 9201, source: 'sent', kind: 'file', name: 'minutes.txt', chatKind: 'nearby', chatRef: 'room', personRef: 'guest-3', seenBy: ['guest-3', email] } });
    const found = await findFiles({ botId: melodyId, chat: { kind: 'nearby', ref: 'room' }, person: { signedIn: false, identifier: 'guest-3' }, everyoneHere: true, others: [storedPlayerId(email)], limit: 10 });
    expect(JSON.stringify(found)).toContain('minutes.txt');
  });

  it('never makes one row of two accounts’ rows, when moving them or restoring without moving them', async () => {
    const email = `two-${tag}@example.test`;
    const saved = storedPlayerId(email);
    await prisma.botsMemory.create({ data: { botId: melodyId, userUuid: saved, userId: people.omar.id, isGuest: false, memories: memoryOf(), updatedAt: new Date('2026-12-01') } });
    await prisma.botsMemory.create({ data: { botId: melodyId, userUuid: email, userId: people.sara.id, isGuest: false, emotions: { mood: 7 }, updatedAt: new Date('2026-12-02') } });
    const failing = jest.spyOn(prisma, '$transaction').mockRejectedValueOnce(new Error('down'));
    const answer = await readSaved(asCurrentBotServer(`/api/bots/memory/${melodyId}`), params(melodyId));
    failing.mockRestore();
    const restored = ((await answer.json()) as { memories: { userUuid: string; memories: unknown }[] }).memories.filter((memory) => memory.userUuid === saved);
    expect(restored).toEqual([expect.objectContaining({ memories: null })]);
    await adoptEmailRows(melodyId);
    expect((await rows(melodyId, saved))?.userId).toBe(people.sara.id);
    expect((await rows(melodyId, saved))?.memories).toBeNull();
    expect((await rows(melodyId, `${saved.replace('unverified-', 'apart-')}-${people.omar.id}`))?.userId).toBe(people.omar.id);
  });

  it('takes a "forget that" from a chat opened before the address changed out of the former account’s row', async () => {
    const saved = storedPlayerId(`gone-${tag}@example.test`);
    await prisma.botsMemory.create({ data: { botId: melodyId, userUuid: saved, userId: people.omar.id, isGuest: false, memories: memoryOf() } });
    const itemKey = memoryItemKey('pref', null, COFFEE);
    await forgetByKey(asBotServer(`/api/bots/memory/${melodyId}/items`, { userUuid: saved, itemKey, kind: 'pref' }), params(melodyId));
    expect(JSON.stringify((await rows(melodyId, saved))?.memories)).not.toContain(COFFEE);
    expect((await rows(melodyId, saved))?.userId).toBe(people.omar.id);
    expect(await prisma.botMemoryItemForget.count({ where: { botId: melodyId, userUuid: saved, itemKey } })).toBe(1);
  });

  const poll = async (saved = false) => {
    const request = saved ? asCurrentBotServer(`/api/bots/${melodyId}/privacy`) : asBotServer(`/api/bots/${melodyId}/privacy`);
    return ((await (await privacy(request, params(melodyId))).json()) as { forget?: { userUuids: string[]; rows: { id: string; userUuid: string | null }[] } }).forget;
  };
  const noticed = async () => (await prisma.botMemoryForget.findMany({ where: { botId: melodyId }, select: { userUuid: true } })).map((one) => one.userUuid).sort();

  it('takes a thing out of no other account’s history under the same address', async () => {
    const email = `sara-${tag}@example.test`;
    const saved = storedPlayerId(email);
    const history = saved.replace('unverified-', 'earlier-');
    const itemKey = memoryItemKey('pref', null, COFFEE);
    const holds = async (userUuid: string) => JSON.stringify((await rows(melodyId, userUuid))?.memories).includes(COFFEE);
    // Omar had Sara's address: what was kept of him as history is still under it
    await prisma.botsMemory.create({ data: { botId: melodyId, userUuid: history, userId: people.omar.id, isGuest: false, memories: memoryOf() } });
    const forgetThat = () => forgetByKey(asBotServer(`/api/bots/memory/${melodyId}/items`, { userUuid: saved, itemKey, kind: 'pref' }), params(melodyId));
    // Before she is saved, after she is, and with a late row under her address moved in
    await forgetThat();
    expect(await holds(history)).toBe(true);
    await prisma.botsMemory.create({ data: { botId: melodyId, userUuid: saved, userId: people.sara.id, isGuest: false, memories: memoryOf() } });
    await prisma.botsMemory.create({ data: { botId: melodyId, userUuid: email, userId: people.sara.id, isGuest: false, memories: null as never } });
    await forgetThat();
    expect(await holds(history)).toBe(true);
    expect(await holds(saved)).toBe(false);
    // The account's own history loses it
    await prisma.botsMemory.create({ data: { botId: melodyId, userUuid: `${history}-1`, userId: people.sara.id, isGuest: false, memories: memoryOf() } });
    await forgetThat();
    expect(await holds(`${history}-1`)).toBe(false);
    expect(await holds(history)).toBe(true);
  });

  it('tells the bot server about a row a save put on an account while the manager’s Forget waited', async () => {
    const saved = storedPlayerId(`late-${tag}@example.test`);
    const picked = await prisma.botsMemory.create({ data: { botId: melodyId, userUuid: saved, memories: memoryOf() } });
    await prisma.botMemoryForget.deleteMany({ where: { botId: melodyId } });
    await prisma.bot.update({ where: { id: melodyId }, data: { hideConversations: true } });
    const real = prisma.botsMemory.findFirst.bind(prisma.botsMemory);
    let named = false;
    const read = jest.spyOn(prisma.botsMemory, 'findFirst').mockImplementation(((args: Parameters<typeof real>[0]) => {
      const after = async () => {
        const row = await real(args);
        // The read that says who was picked: a save names them right after it
        if (!named && args?.select?.userId && args.select.userUuid) {
          const again = args.where?.id === picked.id && !args.where.botId;
          if (again) {
            named = true;
            await prisma.botsMemory.update({ where: { id: picked.id }, data: { userId: people.omar.id, isGuest: false } });
          }
        }
        return row;
      };
      return after();
    }) as never);
    const answer = await managerForget(as('omar', `/api/bots/${melodyId}/forget`, { memoryId: picked.id }), params(melodyId));
    read.mockRestore();
    await prisma.bot.update({ where: { id: melodyId }, data: { hideConversations: null } });
    expect(named).toBe(true);
    expect(await answer.json()).toEqual({ forgotten: 1, everyone: false });
    expect(await rows(melodyId, saved)).toBeNull();
    expect(await noticed()).toContain(saved);
  });

  it('keeps an account’s history showing a thing that whoever has the address now forgot', async () => {
    const saved = storedPlayerId(`sara-${tag}@example.test`);
    const history = saved.replace('unverified-', 'earlier-');
    const only = memoryOf({ preferences: ['only-his'] });
    await prisma.botsMemory.create({ data: { botId: melodyId, userUuid: history, userId: people.omar.id, isGuest: false, memories: only } });
    await prisma.botsMemory.create({ data: { botId: melodyId, userUuid: saved, userId: people.sara.id, isGuest: false, memories: only } });
    await prisma.botMemoryItemForget.create({ data: { botId: melodyId, userUuid: saved, itemKey: memoryItemKey('pref', null, 'only-his'), kind: 'pref' } });
    expect(await valuesOf('omar', melodyId)).toContain('only-his');
    expect(await valuesOf('sara', melodyId)).not.toContain('only-his');
  });

  it('takes one report of every row a large Forget was told in', async () => {
    await prisma.botMemoryForget.createMany({ data: Array.from({ length: 1_200 }, (_, i) => ({ botId: melodyId, userUuid: `guest-${i}` })) });
    await dropped();
    expect(await prisma.botMemoryForget.count({ where: { botId: melodyId } })).toBe(0);
  });

  it('leaves a row under a saved id with the account that still has the address', async () => {
    const saved = storedPlayerId(`sara-${tag}@example.test`);
    await prisma.botsMemory.create({ data: { botId: melodyId, userUuid: saved, userId: people.sara.id, isGuest: false, memories: memoryOf() } });
    await adoptEmailRows(melodyId);
    expect((await rows(melodyId, saved))?.userId).toBe(people.sara.id);
  });


  it('lets a bot server from before #505 finish a Forget kept under an email and the saved id, in one report', async () => {
    const email = `twice-${tag}@example.test`;
    const saved = storedPlayerId(email);
    const createdAt = new Date('2026-12-20');
    // As a press puts them down: the saved id first, an address last
    const bySaved = await prisma.botMemoryForget.create({ data: { botId: melodyId, userUuid: saved, createdAt } });
    const byEmail = await prisma.botMemoryForget.create({ data: { botId: melodyId, userUuid: email, createdAt } });
    const told = await poll();
    expect(told?.userUuids).toEqual([email]);
    expect(told?.rows.map((one) => one.id).sort()).toEqual([byEmail.id, bySaved.id].sort());
    expect(told?.rows.every((one) => one.userUuid === email)).toBe(true);
    // Even one that only reports the email one (told before the saved id's was there) is done
    const later = await prisma.botMemoryForget.create({ data: { botId: melodyId, userUuid: saved, createdAt: new Date('2026-12-21') } });
    const answer = await reportDropped(asBotServer(`/api/bots/memory/${melodyId}/forgotten`, { ids: [byEmail.id] }), params(melodyId));
    expect(await answer.json()).toEqual({ acknowledged: 1 });
    // One asked for later is a Forget of its own and still waits
    expect((await prisma.botMemoryForget.findMany({ where: { botId: melodyId }, select: { id: true } })).map((one) => one.id)).toEqual([later.id]);
  });

  it('takes a row off the account that lost its address also when the same numbered copy is sent again', async () => {
    const email = `handed-${tag}@example.test`;
    const saved = storedPlayerId(email);
    const first = await prisma.user.create({ data: { uuid: `first-holder-${tag}`, email, name: 'First' } });
    const copy = { ...memoryOf(), revision: 7000 };
    const send = () => save(asCurrentBotServer(`/api/bots/memory/${melodyId}`, { memories: [{ userUuid: email, isGuest: true, memories: copy }] }), params(melodyId));
    await send();
    expect((await rows(melodyId, saved))?.userId).toBe(first.id);
    await prisma.user.update({ where: { id: first.id }, data: { email: `moved-${tag}@example.test` } });
    const second = await prisma.user.create({ data: { uuid: `second-holder-${tag}`, email, name: 'Second' } });
    const written = (await rows(melodyId, saved))!.memories;
    expect(((await (await send()).json()) as { rows: { committed: boolean }[] }).rows).toEqual([expect.objectContaining({ committed: true })]);
    const after = await rows(melodyId, saved);
    expect(after?.userId).not.toBe(first.id);
    expect(after?.memories).toEqual(written);
    await prisma.botsMemory.deleteMany({ where: { botId: melodyId, userUuid: saved } });
    await prisma.user.deleteMany({ where: { id: { in: [first.id, second.id] } } });
  });

  it('holds a Forget written under an email for the saved id too, and tells a current bot server the saved id', async () => {
    const email = `old-way-${tag}@example.test`;
    const saved = storedPlayerId(email);
    await prisma.botMemoryForget.create({ data: { botId: melodyId, userUuid: email } });
    const told = await poll(true);
    expect(told?.userUuids).toEqual([saved]);
    expect(told?.rows.map((one) => one.userUuid)).toEqual([saved]);
    const request = asBotServer(`/api/bots/memory/${melodyId}`, { memories: [{ userUuid: saved, isGuest: true, memories: memoryOf() }] });
    request.headers.set('x-player-ids', 'saved');
    await save(request, params(melodyId));
    await settle();
    expect(await rows(melodyId, saved)).toBeNull();
    expect((await takeForgets(melodyId)).userUuids.has(saved)).toBe(true);
  });

  it('keeps each account’s Forgets with its own row when one is set aside, and hands the set-aside one to no bot server', async () => {
    const email = `apart-${tag}@example.test`;
    const saved = storedPlayerId(email);
    const apart = `${saved.replace('unverified-', 'apart-')}-${people.omar.id}`;
    const coffee = memoryItemKey('pref', null, COFFEE);
    const tea = 'f'.repeat(32);
    await prisma.botsMemory.create({ data: { botId: melodyId, userUuid: saved, userId: people.omar.id, isGuest: false, memories: memoryOf(), updatedAt: new Date('2026-12-01') } });
    await prisma.botsMemory.create({ data: { botId: melodyId, userUuid: email, userId: people.sara.id, isGuest: false, memories: memoryOf(), updatedAt: new Date('2026-12-02') } });
    // The address is Sara's now
    await prisma.user.update({ where: { id: people.sara.id }, data: { email } });
    // Omar's, forgotten before the move; Sara's, written under her address
    await prisma.botMemoryItemForget.create({ data: { botId: melodyId, userUuid: saved, itemKey: tea, kind: 'pref' } });
    await adoptEmailRows(melodyId);
    expect((await rows(melodyId, apart))?.userId).toBe(people.omar.id);
    expect((await rows(melodyId, saved))?.userId).toBe(people.sara.id);
    const forgets = await prisma.botMemoryItemForget.findMany({ where: { botId: melodyId } });
    expect(forgets.map((one) => [one.userUuid, one.droppedAt !== null])).toEqual([[apart, true]]);
    // What is forgotten under the saved id now is Sara's: Omar keeps his
    await forgetKeys(melodyId, [saved], new Map([[coffee, 'pref' as const]]), undefined, people.sara.id);
    expect(JSON.stringify((await rows(melodyId, apart))?.memories)).toContain(COFFEE);
    expect(JSON.stringify((await rows(melodyId, saved))?.memories)).not.toContain(COFFEE);
    const answer = await readSaved(asCurrentBotServer(`/api/bots/memory/${melodyId}`), params(melodyId));
    expect(((await answer.json()) as { memories: { userUuid: string }[] }).memories.map((one) => one.userUuid).filter((id) => id === saved || id === apart)).toEqual([saved]);
    await prisma.user.update({ where: { id: people.sara.id }, data: { email: `sara-${tag}@example.test` } });
  });

  it('a manager’s Forget of a row that the move sets aside names nobody the other account is known by', async () => {
    const email = `aside-${tag}@example.test`;
    const saved = storedPlayerId(email);
    const other = await prisma.botsMemory.create({ data: { botId: melodyId, userUuid: saved, userId: people.omar.id, isGuest: false, memories: memoryOf(), updatedAt: new Date('2026-12-02') } });
    const late = await prisma.botsMemory.create({ data: { botId: melodyId, userUuid: email, userId: people.sara.id, isGuest: false, memories: memoryOf(), updatedAt: new Date('2026-12-01') } });
    await prisma.bot.update({ where: { id: melodyId }, data: { hideConversations: true } });
    const answer = await managerForget(as('omar', `/api/bots/${melodyId}/forget`, { memoryId: late.id }), params(melodyId));
    await prisma.bot.update({ where: { id: melodyId }, data: { hideConversations: null } });
    expect(await answer.json()).toEqual({ forgotten: 1, everyone: false });
    expect((await prisma.botsMemory.findMany({ where: { botId: melodyId, OR: [{ userUuid: email }, { userUuid: saved }, { userUuid: { startsWith: saved.replace('unverified-', 'apart-') } }] } })).map((one) => one.id)).toEqual([other.id]);
    // No bot server holds the row set apart, so none is told anything of the address. Her other row goes with her, under her own id
    expect(await rows(melodyId, people.sara.uuid)).toBeNull();
    expect(await noticed()).toEqual([people.sara.uuid, storedPlayerId(`sara-${tag}@example.test`)].sort());
  });

  it('keeps another account’s late row when the waiting Forget is under the saved id alone', async () => {
    const email = `sara-${tag}@example.test`;
    const saved = storedPlayerId(email);
    const late = await prisma.botsMemory.create({ data: { botId: melodyId, userUuid: email, userId: people.omar.id, isGuest: false, memories: memoryOf() } });
    // Sara, who has the address now, forgot under the saved id
    await prisma.botMemoryForget.create({ data: { botId: melodyId, userUuid: saved } });
    await adoptEmailRows(melodyId);
    expect(await prisma.botsMemory.findUnique({ where: { id: late.id }, select: { userId: true, userUuid: true } })).toEqual({ userId: people.omar.id, userUuid: `${saved.replace('unverified-', 'apart-')}-${people.omar.id}` });
    expect(await rows(melodyId, saved)).toBeNull();
  });

  it('keeps one account’s single Forgets from the other’s row when a waiting Forget removed its own', async () => {
    const email = `gone-${tag}@example.test`;
    const saved = storedPlayerId(email);
    await prisma.botMemoryForget.create({ data: { botId: melodyId, userUuid: saved } });
    await prisma.botMemoryItemForget.create({ data: { botId: melodyId, userUuid: email, itemKey: memoryItemKey('pref', null, COFFEE), kind: 'pref' } });
    await prisma.botsMemory.create({ data: { botId: melodyId, userUuid: saved, userId: people.omar.id, isGuest: false, memories: memoryOf() } });
    await prisma.botsMemory.create({ data: { botId: melodyId, userUuid: email, userId: people.sara.id, isGuest: false, memories: memoryOf() } });
    await adoptEmailRows(melodyId);
    expect(JSON.stringify((await rows(melodyId, saved))?.memories)).toContain(COFFEE);
    expect(await prisma.botMemoryItemForget.findMany({ where: { botId: melodyId }, select: { userUuid: true, droppedAt: true } })).toEqual([{ userUuid: `${saved.replace('unverified-', 'apart-')}-${people.sara.id}`, droppedAt: expect.any(Date) }]);
  });

  it('keeps one account’s single Forgets from the other’s row when it has no row under the address', async () => {
    const email = `sara-${tag}@example.test`;
    const saved = storedPlayerId(email);
    await prisma.botMemoryItemForget.create({ data: { botId: melodyId, userUuid: email, itemKey: memoryItemKey('pref', null, COFFEE), kind: 'pref' } });
    await prisma.botsMemory.create({ data: { botId: melodyId, userUuid: saved, userId: people.omar.id, isGuest: false, memories: memoryOf() } });
    await adoptEmailRows(melodyId);
    expect(JSON.stringify((await rows(melodyId, saved))?.memories)).toContain(COFFEE);
    expect(await prisma.botMemoryItemForget.count({ where: { botId: melodyId, userUuid: saved } })).toBe(0);
  });

  it('takes a late row that names no account as the account with that address, never as whoever holds the saved id', async () => {
    const email = `sara-${tag}@example.test`;
    const saved = storedPlayerId(email);
    await prisma.botsMemory.create({ data: { botId: melodyId, userUuid: saved, userId: people.omar.id, isGuest: false, memories: memoryOf(), updatedAt: new Date('2026-12-01') } });
    const late = await prisma.botsMemory.create({ data: { botId: melodyId, userUuid: email, memories: memoryOf({ name: 'Later' }), updatedAt: new Date('2026-12-02') } });
    await adoptEmailRows(melodyId);
    expect(await prisma.botsMemory.findUnique({ where: { id: late.id }, select: { userId: true, userUuid: true } })).toEqual({ userId: people.sara.id, userUuid: saved });
    expect((await rows(melodyId, `${saved.replace('unverified-', 'apart-')}-${people.omar.id}`))?.userId).toBe(people.omar.id);
  });

  it('a manager’s Forget of a row that folds into its account’s row forgets that row', async () => {
    const own = `folded-${tag}@example.test`;
    const saved = storedPlayerId(own);
    const user = await prisma.user.create({ data: { uuid: own, email: `folded-new-${tag}@example.test`, name: 'moved' } });
    try {
      await prisma.botsMemory.create({ data: { botId: melodyId, userUuid: saved, userId: user.id, isGuest: false, emotions: { mood: 1 }, updatedAt: new Date('2026-12-01') } });
      const late = await prisma.botsMemory.create({ data: { botId: melodyId, userUuid: own, memories: memoryOf(), updatedAt: new Date('2026-12-02') } });
      await prisma.bot.update({ where: { id: melodyId }, data: { hideConversations: true } });
      const answer = await managerForget(as('omar', `/api/bots/${melodyId}/forget`, { memoryId: late.id }), params(melodyId));
      await prisma.bot.update({ where: { id: melodyId }, data: { hideConversations: null } });
      expect(await answer.json()).toEqual({ forgotten: 1, everyone: false });
      expect(await prisma.botsMemory.count({ where: { botId: melodyId, userUuid: { in: [own, saved] } } })).toBe(0);
    } finally {
      await prisma.user.delete({ where: { id: user.id } });
    }
  });

  it('keeps Forgets waiting apart away from another account’s row that is set aside later', async () => {
    const email = `sara-${tag}@example.test`;
    const saved = storedPlayerId(email);
    await prisma.botMemoryItemForget.create({ data: { botId: melodyId, userUuid: email, itemKey: memoryItemKey('pref', null, COFFEE), kind: 'pref' } });
    await prisma.botsMemory.create({ data: { botId: melodyId, userUuid: saved, userId: people.omar.id, isGuest: false, memories: memoryOf(), updatedAt: new Date('2026-12-01') } });
    await adoptEmailRows(melodyId);
    await prisma.botsMemory.create({ data: { botId: melodyId, userUuid: email, userId: people.sara.id, isGuest: false, memories: memoryOf(), updatedAt: new Date('2026-12-02') } });
    await adoptEmailRows(melodyId);
    const omars = await prisma.botsMemory.findFirst({ where: { botId: melodyId, userId: people.omar.id, userUuid: { startsWith: saved.replace('unverified-', 'apart-') } } });
    expect(JSON.stringify(omars?.memories)).toContain(COFFEE);
  });

  it('a manager’s Forget of a row that the move puts on an account takes that account’s files and older row too', async () => {
    const own = `moved-${tag}@example.test`;
    const saved = storedPlayerId(own);
    const user = await prisma.user.create({ data: { uuid: own, email: `moved-new-${tag}@example.test`, name: 'moved' } });
    try {
      const late = await prisma.botsMemory.create({ data: { botId: melodyId, userUuid: own, memories: memoryOf() } });
      await prisma.botsMemory.create({ data: { botId: melodyId, userUuid: saved.replace('unverified-', 'earlier-'), userId: user.id, isGuest: false, memories: memoryOf() } });
      await prisma.botFile.create({ data: { botId: melodyId, number: 9777, source: 'sent', kind: 'file', name: 'mine.txt', chatKind: 'nearby', chatRef: 'room', personRef: saved, ownerId: user.id, seenBy: [saved] } });
      await prisma.bot.update({ where: { id: melodyId }, data: { hideConversations: true } });
      const answer = await managerForget(as('omar', `/api/bots/${melodyId}/forget`, { memoryId: late.id }), params(melodyId));
      await prisma.bot.update({ where: { id: melodyId }, data: { hideConversations: null } });
      expect(await answer.json()).toEqual({ forgotten: 1, everyone: false });
      expect(await prisma.botFile.count({ where: { botId: melodyId, number: 9777 } })).toBe(0);
      expect(await prisma.botsMemory.count({ where: { botId: melodyId, userId: user.id } })).toBe(0);
    } finally {
      await prisma.user.delete({ where: { id: user.id } });
    }
  });

  /** Runs `act` and lets a report land after its first look: the Forgets cannot be read until the report's own two writes are in. */
  async function whileReported<T>(forget: { id: string }, act: () => Promise<T>): Promise<T> {
    let running: Promise<T> | undefined;
    await prisma.$transaction(async (tx) => {
      await tx.$executeRaw`LOCK TABLE "bot_memory_forgets" IN ACCESS EXCLUSIVE MODE`;
      running = act();
      await settle();
      // The database notes it as it goes
      await tx.botMemoryForget.deleteMany({ where: { id: forget.id } });
    }, { timeout: 20_000 });
    return running!;
  }

  it('writes nothing from an old save when the report lands between its two looks at the Forgets', async () => {
    const write = jest.fn(async () => 'written');
    const forget = await prisma.botMemoryForget.create({ data: { botId: melodyId, userUuid: people.sara.uuid } });
    const arrived = performance.now();
    await settle();
    expect(await whileReported(forget, () => saveMemoryRow(melodyId, people.sara.uuid, null, write, arrived))).toBe(false);
    expect(write).not.toHaveBeenCalled();
  });

  // Today's sign-in cannot move an address to another account (only a change in the database could). The memory stays with the
  // address, as it did before #505: the next account is given it, and can see and forget it, and the former one no longer can
  it.each([
    ['a copy restored under the former account', 'omar' as const],
    ['a copy that names no account', null],
    ['a copy that names the new account', 'sara' as const],
  ])('leaves a memory with its address for the account that takes it over, from %s', async (_name, named) => {
    const saved = storedPlayerId(`sara-${tag}@example.test`);
    const his = memoryOf({ preferences: ['kept-under-the-address'] });
    await prisma.botsMemory.deleteMany({ where: { botId: melodyId, userUuid: saved } });
    await prisma.botsMemory.create({ data: { botId: melodyId, userUuid: saved, userId: people.omar.id, isGuest: false, memories: his } });
    const answer = await readSaved(asCurrentBotServer(`/api/bots/memory/${melodyId}`), params(melodyId));
    expect(((await answer.json()) as { memories: { userUuid: string }[] }).memories.map((memory) => memory.userUuid)).toContain(saved);
    expect(await valuesOf('sara', melodyId)).not.toContain('kept-under-the-address');
    const entry = { userUuid: saved, ...(named ? { userId: people[named].id } : {}), isGuest: false, memories: his };
    for (const body of [{ memories: [entry] }, { saveType: 'immediate', ...entry, emotions: { mood: 1 }, memories: [entry] }]) {
      await save(asBotServer(`/api/bots/memory/${melodyId}`, body), params(melodyId));
      await settle();
      expect((await rows(melodyId, saved))?.userId).toBe(named === 'sara' ? people.sara.id : null);
      expect(await valuesOf('sara', melodyId)).toContain('kept-under-the-address');
      expect(await valuesOf('omar', melodyId)).not.toContain('kept-under-the-address');
    }
    expect(await prisma.botMemoryForget.count({ where: { botId: melodyId, userUuid: saved } })).toBe(0);
  });

  it.each([
    ['a list save that names the account', 'list', true],
    ['a list save that names nobody', 'list', false],
    ['an immediate save that names the account', 'immediate', true],
    ['an immediate save that names nobody', 'immediate', false],
  ])('keeps a memory under an address nobody has any more with its account, after %s', async (_name, how, named) => {
    const t = randomUUID().slice(0, 8);
    const saved = storedPlayerId(`old-${t}@example.test`);
    // An account that has another address by now, and nobody has the old one
    const account = await prisma.user.create({ data: { uuid: `old-${t}`, email: `now-${t}@example.test`, name: 'Changed', isGuest: false } });
    await prisma.botsMemory.create({ data: { botId: melodyId, userUuid: saved, userId: account.id, isGuest: false, memories: memoryOf() } });
    const entry = { userUuid: saved, ...(named ? { userId: account.id } : {}), isGuest: false, memories: memoryOf() };
    const body = how === 'list' ? { memories: [entry] } : { ...entry, emotions: { mood: 1 }, saveType: 'immediate' };
    await save(asCurrentBotServer(`/api/bots/memory/${melodyId}`, body), params(melodyId));
    await settle();
    expect((await rows(melodyId, saved))?.userId).toBe(account.id);
    await prisma.botsMemory.deleteMany({ where: { botId: melodyId, userUuid: saved } });
    await prisma.user.delete({ where: { id: account.id } });
  });

  it('a manager’s Forget that finds the person’s own Forget reported still takes everything of theirs, newer too', async () => {
    const saved = storedPlayerId(`both-${tag}@example.test`);
    const account = await prisma.user.create({ data: { uuid: `both-${tag}`, email: `both-${tag}@example.test`, name: 'Both', isGuest: false } });
    const picked = await prisma.botsMemory.create({ data: { botId: melodyId, userUuid: saved, userId: account.id, isGuest: false, memories: memoryOf() } });
    await prisma.botMemoryForget.deleteMany({ where: { botId: melodyId } });
    await prisma.bot.update({ where: { id: melodyId }, data: { hideConversations: true } });
    const file = { botId: melodyId, source: 'sent', kind: 'file', chatKind: 'nearby', chatRef: 'r' } as const;
    await prisma.botFile.create({ data: { ...file, number: 9555, name: 'theirs.txt', personRef: saved, ownerId: account.id } });
    const shared = { ...file, personRef: 'guest-9', seenBy: ['guest-9', saved] };
    await prisma.botFile.create({ data: { ...shared, number: 9556, name: 'seen-before.txt' } });
    // Between the read that says who was picked and the Forget's own transaction
    const real = prisma.botsMemory.findFirst.bind(prisma.botsMemory);
    let first = false;
    const lookup = jest.spyOn(prisma.botsMemory, 'findFirst').mockImplementation(((args: Parameters<typeof real>[0]) => {
      const after = async () => {
        if (!first && args?.where?.id === picked.id && !args.where.botId) {
          first = true;
          await forgetMyEverything(melodyId, { userId: account.id, refs: [account.uuid, saved] });
          await dropped();
          await prisma.botFile.create({ data: { ...shared, number: 9557, name: 'seen-since.txt' } });
          await prisma.botsMemory.create({ data: { botId: melodyId, userUuid: saved, userId: account.id, isGuest: false, memories: memoryOf() } });
        }
        return real(args);
      };
      return after();
    }) as never);
    const answer = await managerForget(as('omar', `/api/bots/${melodyId}/forget`, { memoryId: picked.id }), params(melodyId));
    lookup.mockRestore();
    await prisma.bot.update({ where: { id: melodyId }, data: { hideConversations: null } });
    expect(await answer.json()).toEqual({ forgotten: 1, everyone: false });
    expect(await rows(melodyId, saved)).toBeNull();
    expect(await noticed()).toContain(saved);
    const left = await prisma.botFile.findMany({ where: { botId: melodyId, number: { in: [9555, 9556, 9557] } }, select: { name: true, seenBy: true }, orderBy: { number: 'asc' } });
    expect(left).toEqual([{ name: 'seen-before.txt', seenBy: ['guest-9'] }, { name: 'seen-since.txt', seenBy: ['guest-9'] }]);
    await prisma.botMemoryForget.deleteMany({ where: { botId: melodyId } });
    await prisma.botFile.deleteMany({ where: { botId: melodyId, number: { in: [9555, 9556, 9557] } } });
    await prisma.botsMemory.deleteMany({ where: { botId: melodyId, userUuid: saved } });
    await prisma.user.delete({ where: { id: account.id } });
  });

  it.each([
    ['an id made from their address', 'address' as const, 'list'],
    ['their account’s own id', 'uuid' as const, 'list'],
    ['an immediate save', 'address' as const, 'immediate'],
  ])('writes nothing for a deleted account and still saves the people after them, under %s', async (_name, kind, how) => {
    const t = randomUUID().slice(0, 8);
    const gone = await prisma.user.create({ data: { uuid: `gone-${t}`, email: `gone-${t}@example.test`, name: 'Gone', isGuest: false } });
    const ref = kind === 'address' ? storedPlayerId(gone.email!) : gone.uuid;
    await prisma.user.delete({ where: { id: gone.id } });
    const theirs = { userUuid: ref, userId: gone.id, isGuest: false, memories: memoryOf() };
    const memories = [theirs, { userUuid: `after-${t}`, isGuest: true, memories: memoryOf() }];
    const body = how === 'list' ? { memories } : { ...theirs, saveType: 'immediate', emotions: { mood: 1 }, memories };
    await save(asCurrentBotServer(`/api/bots/memory/${melodyId}`, body), params(melodyId));
    await settle();
    expect(await rows(melodyId, ref)).toBeNull();
    expect(await rows(melodyId, `after-${t}`)).not.toBeNull();
    await prisma.botsMemory.deleteMany({ where: { botId: melodyId, userUuid: `after-${t}` } });
  });

  it.each([
    ['in the list', (one: object) => ({ memories: [one] })],
    ['in the list of an immediate save', (one: object) => ({ ...one, saveType: 'immediate', emotions: { mood: 1 }, memories: [one] })],
    ['at the top of an immediate save', (one: object) => ({ ...one, saveType: 'immediate', emotions: { mood: 1 } })],
  ])('answers a numbered save of a deleted account as done, so the bot server does not hold it for good: %s', async (_name, body) => {
    const t = randomUUID().slice(0, 8);
    const account = await prisma.user.create({ data: { uuid: `gone-${t}`, email: `gone-${t}@example.test`, name: 'Gone', isGuest: false } });
    await prisma.user.delete({ where: { id: account.id } });
    const theirs = { userUuid: account.uuid, userId: account.id, isGuest: false, memories: { ...memoryOf(), revision: 9000 } };
    const answer = await (await save(asCurrentBotServer(`/api/bots/memory/${melodyId}`, body(theirs)), params(melodyId))).json();
    await settle();
    expect(answer.rows).toContainEqual({ userUuid: account.uuid, revision: 9000, committed: true });
    expect(await rows(melodyId, account.uuid)).toBeNull();
  });

  it('a manager’s Forget sent twice takes what arrived between the two', async () => {
    const saved = storedPlayerId(`double-${tag}@example.test`);
    const account = await prisma.user.create({ data: { uuid: `double-${tag}`, email: `double-${tag}@example.test`, name: 'Double', isGuest: false } });
    const picked = await prisma.botsMemory.create({ data: { botId: melodyId, userUuid: saved, userId: account.id, isGuest: false, memories: memoryOf() } });
    await prisma.botMemoryForget.deleteMany({ where: { botId: melodyId } });
    await prisma.bot.update({ where: { id: melodyId }, data: { hideConversations: true } });
    const forget = () => managerForget(as('omar', `/api/bots/${melodyId}/forget`, { memoryId: picked.id }), params(melodyId));
    // While the second request is still on its way to the lock: the first is carried out, the bot server reports it, and they talk on
    // Between the read that says who was picked and the Forget's own transaction
    const real = prisma.botsMemory.findFirst.bind(prisma.botsMemory);
    let first = false;
    const lookup = jest.spyOn(prisma.botsMemory, 'findFirst').mockImplementation(((args: Parameters<typeof real>[0]) => {
      const after = async () => {
        if (!first && args?.where?.id === picked.id && !args.where.botId) {
          first = true;
          await forget();
          await dropped();
          await prisma.botsMemory.create({ data: { botId: melodyId, userUuid: saved, userId: account.id, isGuest: false, memories: memoryOf({ preferences: ['said-since'] }) } });
          await prisma.botFile.create({ data: { botId: melodyId, number: 9601, source: 'sent', kind: 'file', name: 'added-since.txt', chatKind: 'dm', chatRef: 'r', personRef: saved, ownerId: account.id } });
        }
        return real(args);
      };
      return after();
    }) as never);
    const answer = await forget();
    lookup.mockRestore();
    await prisma.bot.update({ where: { id: melodyId }, data: { hideConversations: null } });
    expect(first).toBe(true);
    expect(await answer.json()).toEqual({ forgotten: 1, everyone: false });
    expect(await rows(melodyId, saved)).toBeNull();
    expect(await prisma.botFile.count({ where: { botId: melodyId, number: 9601 } })).toBe(0);
    expect(await noticed()).toContain(saved);
    await prisma.botMemoryForget.deleteMany({ where: { botId: melodyId } });
    await prisma.user.delete({ where: { id: account.id } });
  });

  it('a manager’s Forget stays with the person picked when a save puts another account on their row meanwhile', async () => {
    const saved = storedPlayerId(`taken-over-${tag}@example.test`);
    const picked = await prisma.botsMemory.create({ data: { botId: melodyId, userUuid: saved, userId: people.omar.id, isGuest: false, memories: memoryOf() } });
    const omars = await prisma.botsMemory.create({ data: { botId: melodyId, userUuid: `omar-own-${tag}`, userId: people.omar.id, isGuest: false, memories: memoryOf() } });
    const saras = await prisma.botsMemory.create({ data: { botId: melodyId, userUuid: `sara-own-${tag}`, userId: people.sara.id, isGuest: false, memories: memoryOf() } });
    await prisma.botMemoryForget.deleteMany({ where: { botId: melodyId } });
    await prisma.bot.update({ where: { id: melodyId }, data: { hideConversations: true } });
    const real = prisma.botsMemory.findFirst.bind(prisma.botsMemory);
    let reads = 0;
    const lookup = jest.spyOn(prisma.botsMemory, 'findFirst').mockImplementation(((args: Parameters<typeof real>[0]) => {
      const after = async () => {
        // The first read says who was picked; the save lands right after it
        const found = await real(args);
        if (++reads === 1) await prisma.botsMemory.update({ where: { id: picked.id }, data: { userId: people.sara.id } });
        return found;
      };
      return after();
    }) as never);
    const answer = await managerForget(as('omar', `/api/bots/${melodyId}/forget`, { memoryId: picked.id }), params(melodyId));
    lookup.mockRestore();
    await prisma.bot.update({ where: { id: melodyId }, data: { hideConversations: null } });
    expect(await answer.json()).toEqual({ forgotten: 1, everyone: false });
    expect(await prisma.botsMemory.findUnique({ where: { id: omars.id } })).toBeNull();
    expect(await prisma.botsMemory.findUnique({ where: { id: saras.id } })).not.toBeNull();
    expect(await noticed()).not.toContain(`sara-own-${tag}`);
    // The row that was picked goes whoever is on it now, so the bot server is told to drop it too
    expect(await noticed()).toContain(saved);
    await prisma.botsMemory.deleteMany({ where: { id: saras.id } });
    await prisma.botMemoryForget.deleteMany({ where: { botId: melodyId } });
  });

  it('a manager’s Forget of a row the move removes takes no account from another row', async () => {
    const email = `nobodys-${tag}@example.test`;
    const saved = storedPlayerId(email);
    const picked = await prisma.botsMemory.create({ data: { botId: melodyId, userUuid: email, memories: memoryOf() } });
    const kept = await prisma.botsMemory.create({ data: { botId: melodyId, userUuid: saved, userId: people.sara.id, isGuest: false, memories: memoryOf() } });
    const own = await prisma.botsMemory.create({ data: { botId: melodyId, userUuid: `sara-own-${tag}`, userId: people.sara.id, isGuest: false, memories: memoryOf() } });
    await prisma.botMemoryForget.deleteMany({ where: { botId: melodyId } });
    // A Forget still on its way: the move removes the picked row instead of moving it
    await prisma.botMemoryForget.create({ data: { botId: melodyId, userUuid: email } });
    await prisma.bot.update({ where: { id: melodyId }, data: { hideConversations: true } });
    const answer = await managerForget(as('omar', `/api/bots/${melodyId}/forget`, { memoryId: picked.id }), params(melodyId));
    await prisma.bot.update({ where: { id: melodyId }, data: { hideConversations: null } });
    // The row is gone and names nobody, so there is nobody to forget: the manager picks again
    expect(answer.status).toBe(404);
    expect(await prisma.botsMemory.count({ where: { id: { in: [kept.id, own.id] } } })).toBe(2);
    // Nor is the bot server told anything new that it would read as her id: only the Forget that was waiting is there
    expect((await noticed()).filter((name) => name === email || name === saved)).toEqual([email]);
    await prisma.botsMemory.deleteMany({ where: { id: { in: [kept.id, own.id] } } });
    await prisma.botMemoryForget.deleteMany({ where: { botId: melodyId } });
  });

  it('a manager’s Forget tells no bot server to drop an id another account is kept under, by any name', async () => {
    const formerly = `formerly-${tag}@example.test`;
    const held = storedPlayerId(formerly);
    // Their account id is an address they no longer have, and somebody else is kept under it
    const account = await prisma.user.create({ data: { uuid: formerly, email: `moved-on-${tag}@example.test`, name: 'Moved on', isGuest: false } });
    const picked = await prisma.botsMemory.create({ data: { botId: melodyId, userUuid: storedPlayerId(`moved-on-${tag}@example.test`), userId: account.id, isGuest: false, memories: memoryOf() } });
    const saras = await prisma.botsMemory.create({ data: { botId: melodyId, userUuid: held, userId: people.sara.id, isGuest: false, memories: memoryOf() } });
    await prisma.botMemoryForget.deleteMany({ where: { botId: melodyId } });
    await prisma.bot.update({ where: { id: melodyId }, data: { hideConversations: true } });
    const answer = await managerForget(as('omar', `/api/bots/${melodyId}/forget`, { memoryId: picked.id }), params(melodyId));
    await prisma.bot.update({ where: { id: melodyId }, data: { hideConversations: null } });
    expect(await answer.json()).toEqual({ forgotten: 1, everyone: false });
    expect(await prisma.botsMemory.findUnique({ where: { id: saras.id } })).not.toBeNull();
    const told = await noticed();
    expect(told).toContain(picked.userUuid);
    expect(told.filter((name) => name !== null && storedPlayerId(name) === held)).toEqual([]);
    await prisma.botsMemory.deleteMany({ where: { id: saras.id } });
    await prisma.botMemoryForget.deleteMany({ where: { botId: melodyId } });
    await prisma.user.delete({ where: { id: account.id } });
  });

  it('a manager’s Forget tells a bot server the person’s own saved id when another account’s row lands under their plain address', async () => {
    for (const pickedItself of [true, false]) {
      const t = randomUUID().slice(0, 8);
      const email = `held-${t}@example.test`;
      const saved = storedPlayerId(email);
      // Their row under the saved id is the one picked, or another row of their account
      const account = await prisma.user.create({ data: { uuid: pickedItself ? `held-${t}` : email, email: pickedItself ? email : `held-new-${t}@example.test`, name: 'Held', isGuest: false } });
      await prisma.botMemoryForget.deleteMany({ where: { botId: melodyId } });
      const row = await prisma.botsMemory.create({ data: { botId: melodyId, userUuid: saved, userId: account.id, isGuest: false, memories: memoryOf() } });
      const picked = pickedItself ? row : await prisma.botsMemory.create({ data: { botId: melodyId, userUuid: `apart-from-${t}`, userId: account.id, isGuest: false, memories: memoryOf() } });
      await prisma.bot.update({ where: { id: melodyId }, data: { hideConversations: true } });
      const real = prisma.botsMemory.findFirst.bind(prisma.botsMemory);
      let reads = 0;
      let late: number | undefined;
      const lookup = jest.spyOn(prisma.botsMemory, 'findFirst').mockImplementation(((args: Parameters<typeof real>[0]) => {
        const after = async () => {
          const found = await real(args);
          // The release before writes another account's row under the address as it is, after the move
          if (++reads === 2) late = (await prisma.botsMemory.create({ data: { botId: melodyId, userUuid: email, userId: people.sara.id, isGuest: false, memories: memoryOf() } })).id;
          return found;
        };
        return after();
      }) as never);
      const answer = await managerForget(as('omar', `/api/bots/${melodyId}/forget`, { memoryId: picked.id }), params(melodyId));
      lookup.mockRestore();
      await prisma.bot.update({ where: { id: melodyId }, data: { hideConversations: null } });
      expect(answer.status).toBe(200);
      expect(late).toBeDefined();
      expect((await prisma.botMemoryForget.findMany({ where: { botId: melodyId }, select: { userUuid: true } })).map((one) => one.userUuid)).toContain(saved);
      expect(await rows(melodyId, saved)).toBeNull();
      await prisma.botsMemory.deleteMany({ where: { id: late } });
      // Told of it, the bot server does not save the forgotten words back
      await save(asCurrentBotServer(`/api/bots/memory/${melodyId}`, { memories: [{ userUuid: saved, userId: account.id, isGuest: false, memories: memoryOf() }] }), params(melodyId));
      await settle();
      expect(await rows(melodyId, saved)).toBeNull();
      await prisma.botsMemory.deleteMany({ where: { botId: melodyId, userId: account.id } });
      await prisma.botMemoryForget.deleteMany({ where: { botId: melodyId } });
      await prisma.user.delete({ where: { id: account.id } });
    }
  });

  it('a manager’s Forget still takes the person when a move folds the picked row into another that names nobody', async () => {
    const email = `folded-nobody-${tag}@example.test`;
    const saved = storedPlayerId(email);
    const kept = await prisma.botsMemory.create({ data: { botId: melodyId, userUuid: saved } });
    const picked = await prisma.botsMemory.create({ data: { botId: melodyId, userUuid: email, memories: memoryOf() } });
    await prisma.botMemoryForget.deleteMany({ where: { botId: melodyId } });
    await prisma.bot.update({ where: { id: melodyId }, data: { hideConversations: true } });
    const real = prisma.botsMemory.findFirst.bind(prisma.botsMemory);
    let reads = 0;
    const lookup = jest.spyOn(prisma.botsMemory, 'findFirst').mockImplementation(((args: Parameters<typeof real>[0]) => {
      const after = async () => {
        const found = await real(args);
        // Another request moves what is kept under the address while this one is between its looks
        if (++reads === 1) await adoptEmailRows(melodyId);
        return found;
      };
      return after();
    }) as never);
    const answer = await managerForget(as('omar', `/api/bots/${melodyId}/forget`, { memoryId: picked.id }), params(melodyId));
    lookup.mockRestore();
    await prisma.bot.update({ where: { id: melodyId }, data: { hideConversations: null } });
    expect(answer.status).toBe(200);
    expect(await prisma.botsMemory.count({ where: { id: { in: [kept.id, picked.id] } } })).toBe(0);
    expect((await prisma.botMemoryForget.findMany({ where: { botId: melodyId }, select: { userUuid: true } })).map((one) => one.userUuid)).toContain(saved);
    await prisma.botMemoryForget.deleteMany({ where: { botId: melodyId } });
  });

  it('a manager’s Forget takes only the picked entry when a save names it while the Forget waits for their lock', async () => {
    const saved = storedPlayerId(`named-late-${tag}@example.test`);
    const account = await prisma.user.create({ data: { uuid: `named-late-${tag}`, email: `named-late-new-${tag}@example.test`, name: 'Named', isGuest: false } });
    const picked = await prisma.botsMemory.create({ data: { botId: melodyId, userUuid: saved, memories: memoryOf() } });
    const other = await prisma.botsMemory.create({ data: { botId: melodyId, userUuid: account.uuid, userId: account.id, isGuest: false, memories: memoryOf() } });
    await prisma.botMemoryForget.deleteMany({ where: { botId: melodyId } });
    await prisma.bot.update({ where: { id: melodyId }, data: { hideConversations: true } });
    let running: ReturnType<typeof managerForget> | undefined;
    // Told once the Forget has made its first look at the row, which still names nobody
    let looked!: () => void;
    const firstLook = new Promise<void>((resolve) => (looked = resolve));
    const real = prisma.botsMemory.findFirst.bind(prisma.botsMemory);
    const lookup = jest.spyOn(prisma.botsMemory, 'findFirst').mockImplementation(((args: Parameters<typeof real>[0]) => {
      const after = async () => {
        const found = await real(args);
        looked();
        return found;
      };
      return after();
    }) as never);
    await prisma.$transaction(async (tx) => {
      // A save of theirs that is running: the Forget has looked, and waits for this lock
      await lockPeople(tx, melodyId, [saved]);
      running = managerForget(as('omar', `/api/bots/${melodyId}/forget`, { memoryId: picked.id }), params(melodyId));
      await firstLook;
      await tx.botsMemory.update({ where: { id: picked.id }, data: { userId: account.id, isGuest: false } });
    }, { timeout: 20_000 });
    const answer = await running!;
    lookup.mockRestore();
    await prisma.bot.update({ where: { id: melodyId }, data: { hideConversations: null } });
    expect(await answer.json()).toEqual({ forgotten: 1, everyone: false });
    expect((await prisma.botsMemory.findMany({ where: { id: { in: [picked.id, other.id] } }, select: { id: true } })).map((row) => row.id)).toEqual([other.id]);
    expect(await noticed()).not.toContain(account.uuid);
    await prisma.botMemoryForget.deleteMany({ where: { botId: melodyId } });
    await prisma.botsMemory.deleteMany({ where: { id: other.id } });
    await prisma.user.delete({ where: { id: account.id } });
  });

  it.each([
    ['signs in and saves on it', 'named' as const],
    ['forgets themselves', 'removed' as const],
  ])('a manager’s Forget of a row that names nobody keeps to that entry when the person %s just after it was read', async (_name, what) => {
    const t = randomUUID().slice(0, 8);
    const account = await prisma.user.create({ data: { uuid: `mid-${t}`, email: `mid-${t}@example.test`, name: 'Mid', isGuest: false } });
    const saved = storedPlayerId(account.email!);
    const picked = await prisma.botsMemory.create({ data: { botId: melodyId, userUuid: saved, memories: memoryOf() } });
    const other = await prisma.botsMemory.create({ data: { botId: melodyId, userUuid: account.uuid, userId: account.id, isGuest: false, memories: memoryOf() } });
    const file = { botId: melodyId, source: 'sent', kind: 'file', chatKind: 'dm', chatRef: 'r', personRef: saved } as const;
    await prisma.botFile.create({ data: { ...file, number: 9401, name: 'picked.txt' } });
    await prisma.botMemoryForget.deleteMany({ where: { botId: melodyId } });
    await prisma.bot.update({ where: { id: melodyId }, data: { hideConversations: true } });
    const real = prisma.botsMemory.findFirst.bind(prisma.botsMemory);
    let reads = 0;
    const lookup = jest.spyOn(prisma.botsMemory, 'findFirst').mockImplementation(((args: Parameters<typeof real>[0]) => {
      const after = async () => {
        const found = await real(args);
        if (++reads === 1) {
          if (what === 'named') await prisma.botsMemory.update({ where: { id: picked.id }, data: { userId: account.id, isGuest: false } });
          else await prisma.botsMemory.delete({ where: { id: picked.id } });
        }
        return found;
      };
      return after();
    }) as never);
    const answer = await managerForget(as('omar', `/api/bots/${melodyId}/forget`, { memoryId: picked.id }), params(melodyId));
    lookup.mockRestore();
    await prisma.bot.update({ where: { id: melodyId }, data: { hideConversations: null } });
    expect(answer.status).toBe(what === 'named' ? 200 : 404);
    expect((await prisma.botsMemory.findMany({ where: { id: { in: [picked.id, other.id] } }, select: { id: true } })).map((row) => row.id)).toEqual([other.id]);
    expect(await prisma.botFile.count({ where: { botId: melodyId, number: 9401 } })).toBe(0);
    expect(await noticed()).toContain(saved);
    await prisma.botMemoryForget.deleteMany({ where: { botId: melodyId } });
    await prisma.botsMemory.deleteMany({ where: { id: other.id } });
    await prisma.user.delete({ where: { id: account.id } });
  });

  it('a manager’s Forget still takes the picked person’s memory when their row is made one with a newer one as it waits', async () => {
    const email = `folded-${tag}@example.test`;
    const saved = storedPlayerId(email);
    const account = await prisma.user.create({ data: { uuid: `folded-${tag}`, email, name: 'Folded', isGuest: false } });
    const picked = await prisma.botsMemory.create({ data: { botId: melodyId, userUuid: email, memories: memoryOf(), updatedAt: new Date('2026-12-01') } });
    await prisma.botMemoryForget.deleteMany({ where: { botId: melodyId } });
    await prisma.bot.update({ where: { id: melodyId }, data: { hideConversations: true } });
    // The picked row is read and moved; then, before the Forget takes its locks, another move folds it into a row made since
    const real = prisma.botsMemory.findFirst.bind(prisma.botsMemory);
    let reads = 0;
    const lookup = jest.spyOn(prisma.botsMemory, 'findFirst').mockImplementation(((args: Parameters<typeof real>[0]) => {
      const after = async () => {
        const found = await real(args);
        if (++reads === 2) {
          await prisma.botsMemory.delete({ where: { id: picked.id } });
          await prisma.botsMemory.create({ data: { botId: melodyId, userUuid: saved, userId: account.id, isGuest: false, memories: memoryOf({ preferences: ['folded-in'] }) } });
        }
        return found;
      };
      return after();
    }) as never);
    const answer = await managerForget(as('omar', `/api/bots/${melodyId}/forget`, { memoryId: picked.id }), params(melodyId));
    lookup.mockRestore();
    await prisma.bot.update({ where: { id: melodyId }, data: { hideConversations: null } });
    expect(await answer.json()).toEqual({ forgotten: 1, everyone: false });
    expect(await rows(melodyId, saved)).toBeNull();
    expect(await noticed()).toContain(saved);
    await prisma.botMemoryForget.deleteMany({ where: { botId: melodyId } });
    await prisma.user.delete({ where: { id: account.id } });
  });

  it('a manager’s Forget takes what was added before the bot server reported the person’s own Forget', async () => {
    const saved = storedPlayerId(`window-${tag}@example.test`);
    const account = await prisma.user.create({ data: { uuid: `window-${tag}`, email: `window-${tag}@example.test`, name: 'Window', isGuest: false } });
    const picked = await prisma.botsMemory.create({ data: { botId: melodyId, userUuid: saved, userId: account.id, isGuest: false, memories: memoryOf() } });
    await prisma.botMemoryForget.deleteMany({ where: { botId: melodyId } });
    await prisma.bot.update({ where: { id: melodyId }, data: { hideConversations: true } });
    const file = { botId: melodyId, source: 'sent', kind: 'file', chatKind: 'dm', chatRef: 'r', personRef: saved, ownerId: account.id } as const;
    // Between the read that says who was picked and the Forget's own transaction
    const real = prisma.botsMemory.findFirst.bind(prisma.botsMemory);
    let first = false;
    const lookup = jest.spyOn(prisma.botsMemory, 'findFirst').mockImplementation(((args: Parameters<typeof real>[0]) => {
      const after = async () => {
        if (!first && args?.where?.id === picked.id && !args.where.botId) {
          first = true;
          await prisma.botFile.create({ data: { ...file, number: 9602, name: 'before-the-report.txt' } });
          await forgetMyEverything(melodyId, { userId: account.id, refs: [account.uuid, saved] });
          await settle();
          await dropped();
        }
        return real(args);
      };
      return after();
    }) as never);
    await managerForget(as('omar', `/api/bots/${melodyId}/forget`, { memoryId: picked.id }), params(melodyId));
    lookup.mockRestore();
    await prisma.bot.update({ where: { id: melodyId }, data: { hideConversations: null } });
    expect(first).toBe(true);
    expect(await prisma.botFile.count({ where: { botId: melodyId, number: 9602 } })).toBe(0);
    await prisma.user.delete({ where: { id: account.id } });
  });

  it.each([
    ['their account’s own id', 'uuid' as const],
    ['the id made from their address', 'address' as const],
  ])('a manager’s Forget of one person takes every row of their account, picked by %s', async (_name, pick) => {
    const t = randomUUID().slice(0, 8);
    const account = await prisma.user.create({ data: { uuid: `two-ids-${t}`, email: `two-ids-${t}@example.test`, name: 'Two', isGuest: false } });
    const saved = storedPlayerId(account.email!);
    const byUuid = await prisma.botsMemory.create({ data: { botId: melodyId, userUuid: account.uuid, userId: account.id, isGuest: false, memories: memoryOf() } });
    const byAddress = await prisma.botsMemory.create({ data: { botId: melodyId, userUuid: saved, userId: account.id, isGuest: false, memories: memoryOf() } });
    await prisma.botMemoryForget.deleteMany({ where: { botId: melodyId } });
    await prisma.bot.update({ where: { id: melodyId }, data: { hideConversations: true } });
    const answer = await managerForget(as('omar', `/api/bots/${melodyId}/forget`, { memoryId: (pick === 'uuid' ? byUuid : byAddress).id }), params(melodyId));
    await prisma.bot.update({ where: { id: melodyId }, data: { hideConversations: null } });
    expect(await answer.json()).toEqual({ forgotten: 1, everyone: false });
    expect(await rows(melodyId, account.uuid)).toBeNull();
    expect(await rows(melodyId, saved)).toBeNull();
    expect(await noticed()).toEqual(expect.arrayContaining([account.uuid, saved]));
    await prisma.botMemoryForget.deleteMany({ where: { botId: melodyId } });
    await prisma.user.delete({ where: { id: account.id } });
  });

  it('a manager’s Forget of one account never drops whoever is kept under its address id now', async () => {
    const t = randomUUID().slice(0, 8);
    const account = await prisma.user.create({ data: { uuid: `moved-${t}`, email: `moved-${t}@example.test`, name: 'Moved', isGuest: false } });
    const saved = storedPlayerId(account.email!);
    const picked = await prisma.botsMemory.create({ data: { botId: melodyId, userUuid: account.uuid, userId: account.id, isGuest: false, memories: memoryOf() } });
    await prisma.botsMemory.create({ data: { botId: melodyId, userUuid: saved, userId: people.omar.id, isGuest: false, memories: memoryOf() } });
    await prisma.botMemoryForget.deleteMany({ where: { botId: melodyId } });
    await prisma.bot.update({ where: { id: melodyId }, data: { hideConversations: true } });
    await managerForget(as('omar', `/api/bots/${melodyId}/forget`, { memoryId: picked.id }), params(melodyId));
    await prisma.bot.update({ where: { id: melodyId }, data: { hideConversations: null } });
    expect(await rows(melodyId, account.uuid)).toBeNull();
    expect((await rows(melodyId, saved))?.userId).toBe(people.omar.id);
    expect(await noticed()).toEqual([account.uuid]);
    await prisma.botMemoryForget.deleteMany({ where: { botId: melodyId } });
    await prisma.botsMemory.deleteMany({ where: { botId: melodyId, userUuid: saved } });
    await prisma.user.delete({ where: { id: account.id } });
  });

  it('a manager’s Forget waits for a save that is running under the account’s other id, then takes it', async () => {
    const t = randomUUID().slice(0, 8);
    const account = await prisma.user.create({ data: { uuid: `running-${t}`, email: `running-${t}@example.test`, name: 'Running', isGuest: false } });
    const saved = storedPlayerId(account.email!);
    const picked = await prisma.botsMemory.create({ data: { botId: melodyId, userUuid: saved, userId: account.id, isGuest: false, memories: memoryOf() } });
    await prisma.botMemoryForget.deleteMany({ where: { botId: melodyId } });
    await prisma.bot.update({ where: { id: melodyId }, data: { hideConversations: true } });
    let forgetting: Promise<unknown> | undefined;
    let finished = false;
    await saveMemoryRow(melodyId, account.uuid, memoryOf(), async (tx, memories) => {
      forgetting = managerForget(as('omar', `/api/bots/${melodyId}/forget`, { memoryId: picked.id }), params(melodyId)).then(() => (finished = true));
      await new Promise((resolve) => setTimeout(resolve, 500));
      return tx.botsMemory.create({ data: { botId: melodyId, userUuid: account.uuid, userId: account.id, isGuest: false, memories: memories as Prisma.InputJsonValue } });
    }, performance.now());
    expect(finished).toBe(false);
    await forgetting;
    await prisma.bot.update({ where: { id: melodyId }, data: { hideConversations: null } });
    expect(await rows(melodyId, account.uuid)).toBeNull();
    expect(await noticed()).toContain(account.uuid);
    await prisma.botMemoryForget.deleteMany({ where: { botId: melodyId } });
    await prisma.user.delete({ where: { id: account.id } });
  });

  it.each([
    ['their account’s own id', 'uuid' as const],
    ['the id made from their address', 'address' as const],
  ])('a manager’s Forget takes the account’s other row where it names nobody, picked by %s', async (_name, pick) => {
    const t = randomUUID().slice(0, 8);
    const account = await prisma.user.create({ data: { uuid: `unnamed-${t}`, email: `unnamed-${t}@example.test`, name: 'Unnamed', isGuest: false } });
    const saved = storedPlayerId(account.email!);
    const [one, other] = pick === 'uuid' ? [account.uuid, saved] : [saved, account.uuid];
    const picked = await prisma.botsMemory.create({ data: { botId: melodyId, userUuid: one, userId: account.id, isGuest: false, memories: memoryOf() } });
    await prisma.botsMemory.create({ data: { botId: melodyId, userUuid: other, isGuest: true, memories: memoryOf() } });
    await prisma.botMemoryForget.deleteMany({ where: { botId: melodyId } });
    await prisma.bot.update({ where: { id: melodyId }, data: { hideConversations: true } });
    await managerForget(as('omar', `/api/bots/${melodyId}/forget`, { memoryId: picked.id }), params(melodyId));
    await prisma.bot.update({ where: { id: melodyId }, data: { hideConversations: null } });
    expect(await rows(melodyId, other)).toBeNull();
    expect(await noticed()).toContain(other);
    await prisma.botMemoryForget.deleteMany({ where: { botId: melodyId } });
    await prisma.user.delete({ where: { id: account.id } });
  });

  it('notes a Forget reported through an Orbit from before the notes, under the saved id', async () => {
    const botId = `old-orbit-${tag}`;
    const email = `during-deploy-${tag}@example.test`;
    await prisma.botMemoryForget.create({ data: { botId, userUuid: email } });
    try {
      // The release before only removes the row
      await prisma.botMemoryForget.deleteMany({ where: { botId } });
      expect(await prisma.botMemoryForgetDone.findMany({ where: { botId }, select: { userUuid: true } })).toEqual([{ userUuid: storedPlayerId(email) }]);
    } finally {
      await prisma.botMemoryForgetDone.deleteMany({ where: { botId } });
    }
  });

  it('moves a chat written under an email during a deploy, though the person never returns', async () => {
    const botId = `late-chat-${tag}`;
    const email = `late-${tag}@example.test`;
    const startedAt = new Date();
    await prisma.botsConversation.create({ data: { botId, userUuid: email, isGuest: true, messages: [], messageCount: 0, startedAt, endedAt: startedAt } });
    try {
      await sweepForgetNotes();
      const [chat] = await prisma.botsConversation.findMany({ where: { botId } });
      expect(chat.userUuid).toBe(storedPlayerId(email));
      expect(chat.endedAt.getTime()).toBeGreaterThan(startedAt.getTime());
    } finally {
      await prisma.botsConversation.deleteMany({ where: { botId } });
    }
  });

  it('gives a late chat its account, and leaves one under an id the routes do not take for an email', async () => {
    const botId = `late-account-${tag}`;
    const email = `late-account-${tag}@example.test`;
    // A space Postgres does not count: the routes keep such an id as it is, so what is under it must stay there
    const odd = `late\uFEFF-${tag}@example.test`;
    const user = await prisma.user.create({ data: { uuid: `late-account-${tag}`, email, name: 'Late' } });
    for (const userUuid of [email, odd]) {
      await prisma.botsConversation.create({ data: { botId, userUuid, isGuest: true, messages: [], messageCount: 0, startedAt: new Date('2026-12-01'), endedAt: new Date('2026-12-02') } });
    }
    try {
      await sweepForgetNotes();
      const chats = await prisma.botsConversation.findMany({ where: { botId }, select: { userUuid: true, userId: true } });
      expect(chats).toEqual(expect.arrayContaining([{ userUuid: storedPlayerId(email), userId: user.id }, { userUuid: odd, userId: null }]));
      await prisma.botMemoryForget.create({ data: { botId, userUuid: odd } });
      await prisma.botMemoryForget.deleteMany({ where: { botId } });
      expect(await prisma.botMemoryForgetDone.findMany({ where: { botId }, select: { userUuid: true } })).toEqual([{ userUuid: odd }]);
    } finally {
      await prisma.botsConversation.deleteMany({ where: { botId } });
      await prisma.botMemoryForgetDone.deleteMany({ where: { botId } });
      await prisma.user.delete({ where: { id: user.id } });
    }
  });

  it('notes nothing for a Brick that has been purged', async () => {
    const botId = `purged-${tag}`;
    const forget = await prisma.botMemoryForget.create({ data: { botId, userUuid: people.sara.uuid } });
    await prisma.brickPurge.create({ data: { botId } });
    try {
      // The Forget pressed while the purge ran still goes
      expect(await acknowledgeForgets(botId, [forget.id])).toBe(1);
      expect(await prisma.botMemoryForget.count({ where: { botId } })).toBe(0);
      expect(await prisma.botMemoryForgetDone.count({ where: { botId } })).toBe(0);
    } finally {
      await prisma.brickPurge.deleteMany({ where: { botId } });
      await prisma.botMemoryForget.deleteMany({ where: { botId } });
    }
  });

  it('what an account forgot stays gone from its own history, also after a restore', async () => {
    const saved = storedPlayerId(`sara-${tag}@example.test`);
    const history = saved.replace('unverified-', 'earlier-');
    await prisma.botsMemory.create({ data: { botId: melodyId, userUuid: history, userId: people.omar.id, isGuest: false, memories: memoryOf({ preferences: ['his-forgotten'] }) } });
    await prisma.botsMemory.create({ data: { botId: melodyId, userUuid: saved, userId: people.omar.id, isGuest: false, memories: memoryOf({ preferences: ['his-kept'] }) } });
    await prisma.botMemoryItemForget.create({ data: { botId: melodyId, userUuid: saved, itemKey: memoryItemKey('pref', null, 'his-forgotten'), kind: 'pref' } });
    expect(await valuesOf('omar', melodyId)).not.toContain('his-forgotten');
    await readSaved(asBotServer(`/api/bots/memory/${melodyId}`), params(melodyId));
    expect(await valuesOf('omar', melodyId)).not.toContain('his-forgotten');
  });
  it('never takes another account’s row under the saved id with one person’s waiting Forget', async () => {
    const email = `waiting-${tag}@example.test`;
    const saved = storedPlayerId(email);
    await prisma.botMemoryForget.create({ data: { botId: melodyId, userUuid: saved } });
    await prisma.botsMemory.create({ data: { botId: melodyId, userUuid: saved, userId: people.omar.id, isGuest: false, memories: memoryOf() } });
    await prisma.botsMemory.create({ data: { botId: melodyId, userUuid: email, userId: people.sara.id, isGuest: false, memories: memoryOf() } });
    await adoptEmailRows(melodyId);
    expect(await rows(melodyId, email)).toBeNull();
    expect((await rows(melodyId, saved))?.userId).toBe(people.omar.id);
  });

  it('a manager’s Forget of a row that names no account leaves an account’s row beside it', async () => {
    const saved = storedPlayerId(`unnamed-${tag}@example.test`);
    const history = saved.replace('unverified-', 'earlier-');
    const unnamed = await prisma.botsMemory.create({ data: { botId: melodyId, userUuid: saved, memories: memoryOf() } });
    await prisma.botsMemory.create({ data: { botId: melodyId, userUuid: history, userId: people.sara.id, isGuest: false, memories: memoryOf() } });
    await prisma.bot.update({ where: { id: melodyId }, data: { hideConversations: true } });
    const answer = await managerForget(as('omar', `/api/bots/${melodyId}/forget`, { memoryId: unnamed.id }), params(melodyId));
    await prisma.bot.update({ where: { id: melodyId }, data: { hideConversations: null } });
    expect(await answer.json()).toEqual({ forgotten: 1, everyone: false });
    expect(await rows(melodyId, saved)).toBeNull();
    expect((await rows(melodyId, history))?.userId).toBe(people.sara.id);
  });

  it('a manager’s Forget of one account never takes another account’s memory under the same address', async () => {
    const email = `shared-${tag}@example.test`;
    const saved = storedPlayerId(email);
    const history = saved.replace('unverified-', 'earlier-');
    const theirs = await prisma.botsMemory.create({ data: { botId: melodyId, userUuid: saved, userId: people.omar.id, isGuest: false, memories: memoryOf() } });
    const picked = await prisma.botsMemory.create({ data: { botId: melodyId, userUuid: history, userId: people.sara.id, isGuest: false, memories: memoryOf() } });
    const file = { botId: melodyId, source: 'sent', kind: 'file', chatKind: 'dm', chatRef: 'r', personRef: saved } as const;
    await prisma.botFile.create({ data: { ...file, number: 9301, name: 'omars.txt', ownerId: people.omar.id } });
    await prisma.botFile.create({ data: { ...file, number: 9302, name: 'saras.txt', ownerId: people.sara.id } });
    await prisma.bot.update({ where: { id: melodyId }, data: { hideConversations: true } });
    const answer = await managerForget(as('omar', `/api/bots/${melodyId}/forget`, { memoryId: picked.id }), params(melodyId));
    expect(await answer.json()).toEqual({ forgotten: 1, everyone: false });
    expect(await rows(melodyId, history)).toBeNull();
    expect((await rows(melodyId, saved))?.id).toBe(theirs.id);
    expect((await prisma.botFile.findMany({ where: { botId: melodyId, number: { in: [9301, 9302] } }, select: { name: true } })).map((one) => one.name)).toEqual(['omars.txt']);
    // The bot server holds the other account under the saved id: it is not told to drop that. Her other row goes with her
    expect(await rows(melodyId, people.sara.uuid)).toBeNull();
    expect(await noticed()).toEqual([people.sara.uuid, storedPlayerId(`sara-${tag}@example.test`)].sort());

    // Picking the account in use leaves the other one's history
    await prisma.botMemoryForget.deleteMany({ where: { botId: melodyId } });
    await prisma.botsMemory.create({ data: { botId: melodyId, userUuid: history, userId: people.sara.id, isGuest: false, memories: memoryOf() } });
    await managerForget(as('omar', `/api/bots/${melodyId}/forget`, { memoryId: theirs.id }), params(melodyId));
    await prisma.bot.update({ where: { id: melodyId }, data: { hideConversations: null } });
    expect(await rows(melodyId, saved)).toBeNull();
    expect((await rows(melodyId, history))?.userId).toBe(people.sara.id);
  });

  it('never shows or forgets another account’s memory kept under the id made from her address', async () => {
    const saved = storedPlayerId(`sara-${tag}@example.test`);
    const other = { personalInfo: { name: 'Other', preferences: ['chess'], facts: [], lastInfoUpdate: 1 } };
    await prisma.botsMemory.create({ data: { botId: melodyId, userUuid: saved, userId: people.omar.id, isGuest: false, memories: other } });
    expect(await valuesOf('sara', melodyId)).not.toContain('chess');
    await forgetMine(as('sara', `/api/bots/${melodyId}/my-memory/forget`, { itemId: memoryItemKey('pref', null, COFFEE) }), params(melodyId));
    expect((await forgetMine(as('sara', `/api/bots/${melodyId}/my-memory/forget`, { everything: true }), params(melodyId))).status).toBe(200);
    // The other account's row is left as it is, and the bot server is not told to drop whoever it holds under that id
    expect((await rows(melodyId, saved))?.memories).toEqual(other);
    expect(await noticed()).not.toContain(saved);
    expect(await prisma.botMemoryItemForget.count({ where: { botId: melodyId, userUuid: saved } })).toBe(0);
  });

  it('shows and forgets what the release before wrote under her address after the move', async () => {
    const email = `sara-${tag}@example.test`;
    await prisma.botsMemory.create({ data: { botId: melodyId, userUuid: email, memories: { personalInfo: { name: 'Sara', preferences: ['kites'], facts: [], lastInfoUpdate: 1 } } } });
    expect(await valuesOf('sara', melodyId)).toContain('kites');
    await prisma.botsMemory.create({ data: { botId: saraBrick, userUuid: email, memories: memoryOf() } });
    expect((await forgetMine(as('sara', `/api/bots/${saraBrick}/my-memory/forget`, { everything: true }), params(saraBrick))).status).toBe(200);
    expect(await prisma.botsMemory.count({ where: { botId: saraBrick } })).toBe(0);
  });

  it('says a thing is forgotten once it is kept, even when the move after it fails', async () => {
    // In turn: the look for rows to move, the look that the bot is still there, then the second look for rows to move
    const query = jest.spyOn(prisma, '$queryRaw').mockResolvedValueOnce([]).mockResolvedValueOnce([{}]).mockRejectedValueOnce(new Error('down'));
    const answer = await forgetByKey(asBotServer(`/api/bots/memory/${melodyId}/items`, { userUuid: people.sara.uuid, itemKey: 'e'.repeat(32), kind: 'fact' }), params(melodyId));
    query.mockRestore();
    expect(answer.status).toBe(200);
    expect(await prisma.botMemoryItemForget.count({ where: { botId: melodyId, itemKey: 'e'.repeat(32) } })).toBe(1);
  });

  it('finds a file when another reader’s id has a space the database does not count', async () => {
    const odd = 'no\u00a0break@example.test';
    // A space some database locales count and others do not: the routes count it, so it is never an email
    const ogham = 'no\u1680break@example.test';
    const email = `plain-${tag}@example.test`;
    await prisma.botFile.create({ data: { botId: melodyId, number: 9401, source: 'sent', kind: 'file', name: 'agenda.txt', chatKind: 'nearby', chatRef: 'room', personRef: 'guest-3', seenBy: ['guest-3', odd, ogham, email] } });
    const found = await findFiles({ botId: melodyId, chat: { kind: 'nearby', ref: 'room' }, person: { signedIn: false, identifier: 'guest-3' }, everyoneHere: true, others: [odd, ogham, storedPlayerId(email)], limit: 10 });
    expect(JSON.stringify(found)).toContain('agenda.txt');
  });

  it('counts a reader recorded by email as the same reader of a shared file', () => {
    const email = `seen-${tag}@example.test`;
    expect(seenByAll({ seenBy: [email, 'guest-1'] }, [storedPlayerId(email), 'guest-1'])).toBe(true);
  });

  it('keeps the Forget for every name the bot server may know her by, not only for a row that holds the thing', async () => {
    const id = memoryItemKey('pref', null, COFFEE);
    // The guest id a sign-in of hers that could not be checked is saved under
    const email = storedPlayerId(`sara-${tag}@example.test`);
    expect((await forgetMine(as('sara', `/api/bots/${melodyId}/my-memory/forget`, { itemId: id }), params(melodyId))).status).toBe(200);
    // That id has no saved row, and the bot server may hold the thing under it: a save under it must not bring it back
    expect(await prisma.botMemoryItemForget.count({ where: { botId: melodyId, userUuid: email, itemKey: id } })).toBe(1);
    expect(await prisma.botMemoryItemForget.count({ where: { botId: melodyId, userUuid: people.sara.uuid, itemKey: id } })).toBe(1);
  });

  it('never makes a Forget older than one another Forget wrote first, one thing or everything', async () => {
    const id = memoryItemKey('pref', null, COFFEE);
    const ahead = new Date(Date.now() + 60 * 60 * 1000);
    await prisma.botMemoryItemForget.create({ data: { botId: melodyId, userUuid: people.sara.uuid, itemKey: id, kind: 'pref', createdAt: ahead, droppedAt: new Date() } });
    await forgetKeys(melodyId, [people.sara.uuid], new Map([[id, 'pref']]));
    const kept = await prisma.botMemoryItemForget.findFirstOrThrow({ where: { botId: melodyId, userUuid: people.sara.uuid, itemKey: id } });
    expect(kept.createdAt.getTime()).toBe(ahead.getTime());
    // Said once more and forgotten again: the bot server is told again
    expect(kept.droppedAt).toBeNull();
    await prisma.botMemoryItemForget.update({ where: { id: kept.id }, data: { droppedAt: new Date() } });
    // The thing is in her saved row again (said after even the Forget that is ahead of the clock), so the Forget of everything really meets it
    await save(asBotServer(`/api/bots/memory/${melodyId}`, { memories: [{ userUuid: people.sara.uuid, isGuest: false, memories: memoryOf({ drawnFrom: { [`pref:${COFFEE}`]: ahead.getTime() + 60_000 } }) }] }), params(melodyId));
    await settle();
    expect(prefsOf(await rows(melodyId, people.sara.uuid))).toContain(COFFEE);
    expect((await forgetMine(as('sara', `/api/bots/${melodyId}/my-memory/forget`, { everything: true }), params(melodyId))).status).toBe(200);
    const again = await prisma.botMemoryItemForget.findFirstOrThrow({ where: { botId: melodyId, userUuid: people.sara.uuid, itemKey: id } });
    expect(again.createdAt.getTime()).toBe(ahead.getTime());
    // It was said again, so the bot server is told again
    expect(again.droppedAt).toBeNull();
  });

  const prefsOf = (row: { memories: unknown } | null | undefined) => ((row?.memories as { personalInfo?: { preferences?: string[] } } | null)?.personalInfo?.preferences ?? []);

  it('a late report of a Forget leaves in the saved row what the person said after they asked', async () => {
    const id = memoryItemKey('pref', null, COFFEE);
    const asked = Date.now() - 60 * 60 * 1000;
    // The row already holds the thing said again 30 minutes after they asked (a save reached Orbit before the retried report)
    const again = memoryOf({ drawnFrom: { [`pref:${COFFEE}`]: asked + 30 * 60 * 1000 } });
    await save(asBotServer(`/api/bots/memory/${melodyId}`, { memories: [{ userUuid: people.sara.uuid, isGuest: false, memories: again }] }), params(melodyId));
    await settle();
    await forgetByKey(asBotServer(`/api/bots/memory/${melodyId}/items`, { userUuid: people.sara.uuid, itemKey: id, kind: 'pref', at: asked }), params(melodyId));
    expect(prefsOf(await rows(melodyId, people.sara.uuid))).toContain(COFFEE);
    // Said before they asked, the same late report takes it out of the row
    const before = memoryOf({ drawnFrom: { [`pref:${COFFEE}`]: asked - 30 * 60 * 1000 } });
    await save(asBotServer(`/api/bots/memory/${melodyId}`, { memories: [{ userUuid: people.sara.uuid, isGuest: false, memories: before }] }), params(melodyId));
    await settle();
    await forgetByKey(asBotServer(`/api/bots/memory/${melodyId}/items`, { userUuid: people.sara.uuid, itemKey: id, kind: 'pref', at: asked }), params(melodyId));
    expect(prefsOf(await rows(melodyId, people.sara.uuid))).not.toContain(COFFEE);
  });

  it('keeps only a key, never the words', async () => {
    const id = memoryItemKey('pref', null, COFFEE);
    await forgetMine(as('sara', `/api/bots/${melodyId}/my-memory/forget`, { itemId: id }), params(melodyId));
    const kept = await prisma.botMemoryItemForget.findMany({ where: { botId: melodyId } });
    // Under each name the bot server may know her by: her id, and the guest id made from her email. Never the email.
    expect(kept.map((row) => row.userUuid).sort()).toEqual([people.sara.uuid, storedPlayerId(`sara-${tag}@example.test`)].sort());
    for (const row of kept) expect(row).toMatchObject({ itemKey: id, kind: 'pref', droppedAt: null });
    expect(JSON.stringify(kept)).not.toContain('coffee');
  });

  it('forgetting what is gone already is fine and writes nothing', async () => {
    const answer = await forgetMine(as('sara', `/api/bots/${melodyId}/my-memory/forget`, { itemId: 'f'.repeat(32) }), params(melodyId));
    expect(answer.status).toBe(200);
    expect(await answer.json()).toEqual({ forgotten: 0, everything: false });
    expect(await prisma.botMemoryItemForget.count({ where: { botId: melodyId } })).toBe(0);
  });

  it('refuses a body that names someone else or anything but a thing or everything', async () => {
    for (const body of [{ itemId: 'x', userUuid: people.omar.uuid }, {}, { everything: false }, { itemId: '' }]) {
      expect((await forgetMine(as('sara', `/api/bots/${melodyId}/my-memory/forget`, body), params(melodyId))).status).toBe(400);
    }
  });

  it('keeps it gone when the bot server saves a copy it still held', async () => {
    const id = memoryItemKey('pref', null, COFFEE);
    await forgetMine(as('sara', `/api/bots/${melodyId}/my-memory/forget`, { itemId: id }), params(melodyId));
    // The bot server's memory still holds it and saves everything
    const answer = await save(asBotServer(`/api/bots/memory/${melodyId}`, { memories: [{ userUuid: people.sara.uuid, isGuest: false, memories: memoryOf() }] }), params(melodyId));
    expect(answer.status).toBe(200);
    // ... and is told to drop it, by key
    const body = (await answer.json()) as { forgetItems?: { itemKey: string; userUuid: string }[] };
    expect(body.forgetItems).toEqual(expect.arrayContaining([expect.objectContaining({ itemKey: id, userUuid: people.sara.uuid, at: expect.any(Number) })]));
    await settle();
    expect(JSON.stringify((await rows(melodyId, people.sara.uuid))?.memories)).not.toContain(COFFEE);
    expect(await valuesOf('sara', melodyId)).toEqual(expect.arrayContaining(['Sara', 'lo-fi']));
  });

  it('keeps it gone in an immediate save too', async () => {
    const id = memoryItemKey('pref', null, COFFEE);
    await forgetMine(as('sara', `/api/bots/${melodyId}/my-memory/forget`, { itemId: id }), params(melodyId));
    await save(asBotServer(`/api/bots/memory/${melodyId}`, { saveType: 'immediate', userUuid: people.sara.uuid, isGuest: false, emotions: { botEmotion: {} }, memories: [{ userUuid: people.sara.uuid, isGuest: false, memories: memoryOf() }] }), params(melodyId));
    await settle();
    expect(JSON.stringify((await rows(melodyId, people.sara.uuid))?.memories)).not.toContain(COFFEE);
  });

  it('keeps it gone when an old row is restored and read back on startup', async () => {
    const id = memoryItemKey('pref', null, COFFEE);
    await forgetMine(as('sara', `/api/bots/${melodyId}/my-memory/forget`, { itemId: id }), params(melodyId));
    // A restore puts the old row back, with the thing and the chat line in it
    await prisma.botsMemory.update({ where: { botId_userUuid: { botId: melodyId, userUuid: people.sara.uuid } }, data: { memories: memoryOf() } });
    expect(await valuesOf('sara', melodyId)).not.toContain(COFFEE);
    const read = await readSaved(asBotServer(`/api/bots/memory/${melodyId}`), params(melodyId));
    const text = JSON.stringify(((await read.json()) as { memories: unknown[] }).memories);
    expect(text).not.toContain(COFFEE);
    expect(text).toContain('lo-fi');
  });

  it('learns it again when the person says it again afterwards', async () => {
    const id = memoryItemKey('pref', null, COFFEE);
    await forgetMine(as('sara', `/api/bots/${melodyId}/my-memory/forget`, { itemId: id }), params(melodyId));
    const later = memoryOf({ drawnFrom: { [`pref:${COFFEE}`]: Date.now() + 60_000 } });
    await save(asBotServer(`/api/bots/memory/${melodyId}`, { memories: [{ userUuid: people.sara.uuid, isGuest: false, memories: later }] }), params(melodyId));
    await settle();
    expect(await valuesOf('sara', melodyId)).toContain(COFFEE);
  });

  it('tells the bot server until it reports it dropped the thing, and keeps the Forget after', async () => {
    const id = memoryItemKey('pref', null, COFFEE);
    await forgetMine(as('sara', `/api/bots/${melodyId}/my-memory/forget`, { itemId: id }), params(melodyId));
    const asked = await privacy(asCurrentBotServer(`/api/bots/${melodyId}/privacy`), params(melodyId));
    const notice = ((await asked.json()) as { forgetItems?: { id: string; itemKey: string }[] }).forgetItems;
    // One for each name the bot server may hold it under
    expect(notice).toHaveLength(2);
    const reported = await reportDropped(asBotServer(`/api/bots/memory/${melodyId}/forgotten`, { itemIds: notice!.map((one) => one.id) }), params(melodyId));
    expect(await reported.json()).toMatchObject({ itemsAcknowledged: 2 });
    const again = await privacy(asCurrentBotServer(`/api/bots/${melodyId}/privacy`), params(melodyId));
    expect(((await again.json()) as { forgetItems?: unknown }).forgetItems).toBeUndefined();
    // The Forget itself stays, so a stale copy still cannot bring it back
    expect(await prisma.botMemoryItemForget.count({ where: { botId: melodyId, itemKey: id } })).toBe(2);
    await save(asBotServer(`/api/bots/memory/${melodyId}`, { memories: [{ userUuid: people.sara.uuid, isGuest: false, memories: memoryOf() }] }), params(melodyId));
    await settle();
    expect(JSON.stringify((await rows(melodyId, people.sara.uuid))?.memories)).not.toContain(COFFEE);
  });

  it('a Forget said again after a notice went out is not marked dropped by that notice, and is handed out again', async () => {
    const id = memoryItemKey('pref', null, COFFEE);
    await forgetMine(as('sara', `/api/bots/${melodyId}/my-memory/forget`, { itemId: id }), params(melodyId));
    const asked = await privacy(asCurrentBotServer(`/api/bots/${melodyId}/privacy`), params(melodyId));
    const notice = ((await asked.json()) as { forgetItems?: { id: string; at: number }[] }).forgetItems!;
    expect(notice).toHaveLength(2);
    // The person says it again, after the notice went out and before the bot server reports it dropped what it was told
    await new Promise((resolve) => setTimeout(resolve, 20));
    await forgetKeys(melodyId, (await prisma.botMemoryItemForget.findMany({ where: { botId: melodyId, itemKey: id }, select: { userUuid: true } })).map((one) => one.userUuid), new Map([[id, 'pref' as const]]));
    const reported = await reportDropped(asBotServer(`/api/bots/memory/${melodyId}/forgotten`, { items: notice.map((one) => ({ id: one.id, at: one.at })) }), params(melodyId));
    expect(await reported.json()).toMatchObject({ itemsAcknowledged: 0 });
    const again = await privacy(asCurrentBotServer(`/api/bots/${melodyId}/privacy`), params(melodyId));
    const second = ((await again.json()) as { forgetItems?: { id: string; at: number }[] }).forgetItems!;
    expect(second).toHaveLength(2);
    expect(second.every((one) => one.at > notice[0].at)).toBe(true);
    // Reported with the new time: dropped. And ids sent the old way (no time) still work
    const done = await reportDropped(asBotServer(`/api/bots/memory/${melodyId}/forgotten`, { items: second.map((one) => ({ id: one.id, at: one.at })) }), params(melodyId));
    expect(await done.json()).toMatchObject({ itemsAcknowledged: 2 });
    const none = await privacy(asCurrentBotServer(`/api/bots/${melodyId}/privacy`), params(melodyId));
    expect(((await none.json()) as { forgetItems?: unknown }).forgetItems).toBeUndefined();
  });

  it('takes a "forget that" said in the chat by its key, even for a thing Orbit has not saved yet', async () => {
    const heldOnly = memoryItemKey('pref', null, 'chess');
    const refused = await forgetByKey(new NextRequest('http://localhost/x', { method: 'POST', body: JSON.stringify({ userUuid: people.sara.uuid, itemKey: heldOnly, kind: 'pref' }) }), params(melodyId));
    expect(refused.status).toBe(401);
    const answer = await forgetByKey(asBotServer(`/api/bots/memory/${melodyId}/items`, { userUuid: people.sara.uuid, itemKey: heldOnly, kind: 'pref' }), params(melodyId));
    expect(answer.status).toBe(200);
    await save(asBotServer(`/api/bots/memory/${melodyId}`, { memories: [{ userUuid: people.sara.uuid, isGuest: false, memories: memoryOf({ preferences: ['chess', 'lo-fi'] }) }] }), params(melodyId));
    await settle();
    expect(await valuesOf('sara', melodyId)).not.toContain('chess');
    const saved = await forgetByKey(asBotServer(`/api/bots/memory/${melodyId}/items`, { userUuid: people.sara.uuid, itemKey: memoryItemKey('pref', null, COFFEE), kind: 'pref' }), params(melodyId));
    expect(saved.status).toBe(200);
    expect(await valuesOf('sara', melodyId)).not.toContain(COFFEE);
    const bad = await forgetByKey(asBotServer(`/api/bots/memory/${melodyId}/items`, { userUuid: people.sara.uuid, itemKey: 'not a key', kind: 'pref' }), params(melodyId));
    expect(bad.status).toBe(400);
  });

  it('takes a "forget that" for a row whose memories are empty (null) without failing', async () => {
    await prisma.botsMemory.update({ where: { botId_userUuid: { botId: melodyId, userUuid: people.sara.uuid } }, data: { memories: Prisma.DbNull } });
    const answer = await forgetByKey(asBotServer(`/api/bots/memory/${melodyId}/items`, { userUuid: people.sara.uuid, itemKey: memoryItemKey('pref', null, COFFEE), kind: 'pref' }), params(melodyId));
    expect(answer.status).toBe(200);
    expect(await prisma.botMemoryItemForget.count({ where: { botId: melodyId, userUuid: people.sara.uuid, itemKey: memoryItemKey('pref', null, COFFEE) } })).toBe(1);
  });

  it('forgets everything even before anything was saved: the bot server is still told to drop her from memory', async () => {
    await prisma.botsMemory.deleteMany({ where: { botId: melodyId, userUuid: people.sara.uuid } });
    const answer = await forgetMine(as('sara', `/api/bots/${melodyId}/my-memory/forget`, { everything: true }), params(melodyId));
    expect(answer.status).toBe(200);
    expect(((await answer.json()) as { forgotten: number }).forgotten).toBe(0);
    expect(await prisma.botMemoryForget.count({ where: { botId: melodyId, userUuid: people.sara.uuid } })).toBe(1);
    // By the guest id the bot server may name her by too, and never by her email
    expect(await prisma.botMemoryForget.count({ where: { botId: melodyId, userUuid: storedPlayerId(`sara-${tag}@example.test`) } })).toBe(1);
    expect(await prisma.botMemoryForget.count({ where: { botId: melodyId, userUuid: { contains: '@' } } })).toBe(0);
    // Omar's list is untouched
    expect(await valuesOf('omar', melodyId)).toEqual(expect.arrayContaining(['Omar', 'jazz']));
  });

  it('forgets everything: the row, the feelings and the lines of the chat; their files stay, and so does everyone else', async () => {
    await prisma.botFile.create({ data: { botId: melodyId, number: 1, ownerId: people.sara.id, source: 'person', kind: 'document', name: 'passport.pdf', chatKind: 'dm', chatRef: 'r1' } });
    const answer = await forgetMine(as('sara', `/api/bots/${melodyId}/my-memory/forget`, { everything: true }), params(melodyId));
    expect(answer.status).toBe(200);
    expect(((await answer.json()) as { forgotten: number }).forgotten).toBeGreaterThan(0);
    expect(await rows(melodyId, people.sara.uuid)).toBeNull();
    expect(await valuesOf('sara', melodyId)).toEqual([]);
    expect(await prisma.botFile.count({ where: { botId: melodyId, ownerId: people.sara.id } })).toBe(1);
    expect(await valuesOf('omar', melodyId)).toEqual(expect.arrayContaining(['Omar', 'jazz']));
    // The bot server is told to drop her whole, as for a Forget a manager pressed, and her Brick is untouched
    expect(await prisma.botMemoryForget.count({ where: { botId: melodyId, userUuid: people.sara.uuid } })).toBe(1);
    // Also by the guest id made from her email, which has no saved row, so what the bot server holds under it is dropped too
    expect(await prisma.botMemoryForget.count({ where: { botId: melodyId, userUuid: storedPlayerId(`sara-${tag}@example.test`) } })).toBe(1);
    expect(await valuesOf('sara', saraBrick)).toContain(COFFEE);
    // A row restored afterwards is as empty as this one
    await prisma.botsMemory.create({ data: { botId: melodyId, userUuid: people.sara.uuid, userId: people.sara.id, isGuest: false, memories: memoryOf() } });
    expect(await valuesOf('sara', melodyId)).toEqual([]);
  });

  it('never hands a bot server the id of a row kept as history, for one thing forgotten or for everything', async () => {
    const saved = storedPlayerId(`sara-${tag}@example.test`);
    const history = saved.replace('unverified-', 'earlier-');
    const coffee = memoryItemKey('pref', null, COFFEE);
    const told = async () => [
      ...(await takeItemForgets(melodyId, { savedIds: true })).map((notice) => notice.userUuid),
      ...[...(await takeForgets(melodyId)).userUuids],
    ];
    await prisma.botsMemory.create({ data: { botId: melodyId, userUuid: history, userId: people.sara.id, isGuest: false, memories: memoryOf() } });
    await forgetMine(as('sara', `/api/bots/${melodyId}/my-memory/forget`, { itemId: coffee }), params(melodyId));
    expect((await told()).length).toBeGreaterThan(0);
    expect(await told()).not.toContain(history);
    // The marker under it is still kept, so a restored copy of that row loses the thing too
    expect(await prisma.botMemoryItemForget.count({ where: { botId: melodyId, userUuid: history, itemKey: coffee, droppedAt: { not: null } } })).toBe(1);
    expect(JSON.stringify((await rows(melodyId, history))?.memories)).not.toContain(COFFEE);
    await forgetMine(as('sara', `/api/bots/${melodyId}/my-memory/forget`, { everything: true }), params(melodyId));
    expect(await told()).not.toContain(history);
    expect(await rows(melodyId, history)).toBeNull();
  });

  it('counts every report it was sent, where the twin of an address went with an earlier part', async () => {
    const email = `twin-${tag}@example.test`;
    const twin = await prisma.botMemoryForget.create({ data: { botId: melodyId, userUuid: storedPlayerId(email) } });
    const address = await prisma.botMemoryForget.create({ data: { botId: melodyId, userUuid: email } });
    const filler = Array.from({ length: 499 }, () => randomUUID());
    await prisma.botMemoryForget.createMany({ data: filler.map((id) => ({ id, botId: melodyId, userUuid: `filler-${id}` })) });
    expect(await acknowledgeForgets(melodyId, [address.id, ...filler, twin.id])).toBe(501);
    expect(await prisma.botMemoryForget.count({ where: { botId: melodyId } })).toBe(0);
  });

  it('keeps the number of the row a manager picked when the move folds two rows into one, so the request can be sent again', async () => {
    const email = `cut-${tag}@example.test`;
    const saved = storedPlayerId(email);
    await prisma.botsMemory.create({ data: { botId: melodyId, userUuid: saved, emotions: { mood: 1 }, updatedAt: new Date('2026-12-01') } });
    const late = await prisma.botsMemory.create({ data: { botId: melodyId, userUuid: email, memories: memoryOf(), updatedAt: new Date('2026-12-02') } });
    await adoptEmailRows(melodyId, late.id);
    expect(await prisma.botsMemory.findUnique({ where: { id: late.id }, select: { userUuid: true, emotions: true } })).toEqual({ userUuid: saved, emotions: { mood: 1 } });
    expect(await prisma.botsMemory.count({ where: { botId: melodyId, userUuid: { in: [email, saved] } } })).toBe(1);
  });

  describe('a manager’s Forget and what waits in Deleted files', () => {
    let number = 9800;
    /** A file a Brick holds for an account, then deleted from that person’s Drive. */
    async function binned(botId: string, owner: 'sara' | 'omar', seenBy: string[], personRef = people[owner].uuid): Promise<string> {
      number += 1;
      const data = { botId, number, ownerId: people[owner].id, personRef, source: 'person', kind: 'document', name: `binned-${number}.pdf`, chatKind: 'nearby', chatRef: 'hq', seenBy };
      const { id } = await prisma.botFile.create({ data });
      expect(await prisma.$transaction((tx) => moveToTrash(tx, id, people[owner].id, new Date()))).toBe(true);
      return id;
    }
    const waiting = async (botId: string) => (await prisma.driveTrash.findMany({ where: { botId }, select: { id: true } })).map((entry) => entry.id).sort();
    const seenOn = async (id: string) => ((await prisma.driveTrash.findUniqueOrThrow({ where: { id } })).row as { seenBy: string[] }).seenBy;
    async function forget(body: unknown): Promise<void> {
      await prisma.bot.update({ where: { id: melodyId }, data: { hideConversations: true } });
      const answer = await managerForget(as('omar', `/api/bots/${melodyId}/forget`, body), params(melodyId));
      await prisma.bot.update({ where: { id: melodyId }, data: { hideConversations: null } });
      expect(answer.status).toBe(200);
    }

    beforeEach(async () => {
      await prisma.driveTrash.deleteMany({ where: { botId: { in: [melodyId, saraBrick] } } });
    });

    it('removes the picked account’s entries of this Brick for good, and nothing else', async () => {
      await binned(melodyId, 'sara', [people.sara.uuid]);
      const elsewhere = await binned(saraBrick, 'sara', [people.sara.uuid]);
      const omars = await binned(melodyId, 'omar', [people.omar.uuid, people.sara.uuid]);
      await forget({ memoryId: (await rows(melodyId, people.sara.uuid))!.id });
      expect(await waiting(melodyId)).toEqual([omars]);
      expect(await waiting(saraBrick)).toEqual([elsewhere]);
      expect(await seenOn(omars)).toEqual([people.omar.uuid]);
    });

    it('keeps an account’s entries when the picked row names no account, and takes that person’s name and email off them', async () => {
      const email = `binned-${tag}@example.test`;
      const saved = storedPlayerId(email);
      const row = await prisma.botsMemory.create({ data: { botId: melodyId, userUuid: saved, memories: memoryOf() } });
      // The email is only in Deleted files: nowhere else in the Brick
      const omars = await binned(melodyId, 'omar', [people.omar.uuid, email, saved], saved);
      await forget({ memoryId: row.id });
      expect(await waiting(melodyId)).toEqual([omars]);
      expect(await seenOn(omars)).toEqual([people.omar.uuid]);
    });

    it('removes every entry of this Brick when the manager forgets everyone', async () => {
      await binned(melodyId, 'sara', [people.sara.uuid]);
      await binned(melodyId, 'omar', [people.omar.uuid]);
      const elsewhere = await binned(saraBrick, 'sara', [people.sara.uuid]);
      await forget({ everyone: true });
      expect(await waiting(melodyId)).toEqual([]);
      expect(await waiting(saraBrick)).toEqual([elsewhere]);
    });
  });

  it('waits its turn behind a manager’s Forget that itself waits for a long delete, and still goes through', async () => {
    const email = `behind-${tag}@example.test`;
    const who = await rememberingOf(people.sara.id);
    await prisma.botsMemory.create({ data: { botId: melodyId, userUuid: email, memories: memoryOf() } });
    let holding = () => undefined as void;
    const held = new Promise<void>((resolve) => (holding = resolve));
    const manager = prisma.$transaction(async (tx) => {
      await lockRowMoves(tx, melodyId);
      await lockForgetNumbers(tx, melodyId);
      await lockPeople(tx, melodyId, who!.refs);
      holding();
      // Longer than the five seconds a transaction has when nothing else is said
      await new Promise((resolve) => setTimeout(resolve, 5500));
    }, { timeout: 30_000 });
    await held;
    await Promise.all([adoptEmailRows(melodyId), forgetKeys(melodyId, who!.refs, new Map([[memoryItemKey('pref', null, COFFEE), 'pref']])), forgetMyEverything(melodyId, who!), manager]);
    expect(await rows(melodyId, email)).toBeNull();
  }, 30_000);
});
