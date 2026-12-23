/**
 * A room's Brick visits another place (lib/room-brick-visit.ts), against a real database. What these tests are for is
 * that nothing of home reaches the other place (its instructions, memory, AI and Apps stay with the home bot), that only
 * someone who manages the home bot takes it out, and that the visiting record is nobody's Brick. Runs only with
 * ROLES_DB_TEST=yes and a DATABASE_URL to a migrated throwaway database:
 *
 *   ROLES_DB_TEST=yes DATABASE_URL=postgres://... npx jest __tests__/api/room-brick-visit-db.test.ts
 */
import { randomUUID } from 'node:crypto';
import { NextRequest } from 'next/server';

jest.mock('@/lib/auth-session', () => ({ getSessionUser: jest.fn(async () => null) }));
jest.mock('@sentry/nextjs', () => ({ captureException: jest.fn() }));

import { prisma } from '@/lib/db';
import { getSessionUser } from '@/lib/auth-session';
import { createBrick } from '@/lib/brick-create';
import { checkBotAccess } from '@/lib/bot-access';
import { credentialsForBot } from '@/lib/bot-ai-credentials';
import { deleteWithHiddenBotData } from '@/lib/bot-privacy';
import { recordSpeechHeard } from '@/lib/meter-speech';
import { listBricks, listDeletedBricks } from '@/lib/brick-default';
import { makeBrickFromChat } from '@/lib/brick-make';
import { describeBot } from '@/lib/meter';
import { isPurged } from '@/lib/brick-purge';
import { ownsBrick } from '@/lib/brick';
import { ruleOwnerFor } from '@/lib/spend-rules';
import { payerOf } from '@/lib/paid-by';
import { startVisit } from '@/lib/brick-visit';
import { startRoomBrickVisit } from '@/lib/room-brick-visit';
import { answerVisit } from '@/lib/room-brick-host';
import { contentOf } from '@/lib/room-brick-host';
import { visitVersion } from '@/lib/room-brick-stands';
import { saveServerLimits } from '@/lib/bot-limits';
import { checkReplyAllowance } from '@/lib/reply-limits';
import { GET as myMemory } from '@/app/api/bots/[id]/my-memory/route';
import { DELETE as deleteAsk } from '@/app/api/room-bricks/[id]/ask/route';
import { POST as draftSourceRoute } from '@/app/api/room-bricks/draft-source/route';
import { POST as hostRoute } from '@/app/api/room-bricks/host/[id]/route';
import { UNIVERSE_AI_REF } from '@/lib/universe-ai';
import { GET as listRoute } from '@/app/api/room-bricks/route';
import { GET as getSetup, PUT as putSetup } from '@/app/api/room-bricks/[id]/setup/route';
import { POST as postVisit, DELETE as deleteVisit } from '@/app/api/room-bricks/[id]/visit/route';
import { POST as postOwnVisit } from '@/app/api/bricks/[id]/visit/route';
import { POST as roomFeed } from '@/app/api/brick-visits/room/route';
import { POST as seenFeed } from '@/app/api/brick-visits/seen/route';
import { GET as getConfiguration } from '@/app/api/bots/configuration/[id]/route';
import { DELETE as deleteBrickRoute } from '@/app/api/bricks/[id]/route';
import { POST as undoRoute } from '@/app/api/bricks/[id]/undo/route';

const run = process.env.ROLES_DB_TEST === 'yes' ? describe : describe.skip;

const tag = randomUUID().slice(0, 8);
const SERVICE_TOKEN = `service-${tag}`;
const ADMIN_TOKEN = `admin-${tag}`;
const BASE = 'http://play.workadventure.localhost';
const HOME_SECRET = `the door code is 4471 ${tag}`;
const session = getSessionUser as jest.Mock;

type Person = { id: string; uuid: string; email: string };
type Spot = { universeId: string; worldId: string; roomId: string; roomUrl: string; otherRoomUrl: string };
/** sara manages the home world; host owns both places; omar is only a member of the home world. */
let sara: Person;
let omar: Person;
let host: Person;
let home: Spot;
let away: Spot;
let further: Spot;
let shut: Spot;
let halaId = '';
let ownBrickId = '';
let serverProviderId = '';
const tokensBefore = { service: process.env.BOT_SERVICE_TOKEN, admin: process.env.ADMIN_API_TOKEN };

const as = (user: Person | null) => session.mockResolvedValue(user ? { id: user.id, email: user.email, name: 'x', isSuperAdmin: false } : null);
const ids = (id: string) => ({ params: Promise.resolve({ id }) });
const call = (method: string, url: string, body?: unknown, headers: Record<string, string> = {}) =>
  new NextRequest(`http://localhost${url}`, { method, headers: { 'content-type': 'application/json', ...headers }, ...(body === undefined ? {} : { body: JSON.stringify(body) }) });
/** What the app does: one tap. */
const tap = (roomUrl: string, id = halaId) => postVisit(call('POST', `/api/room-bricks/${id}/visit`, { roomUrl }), ids(id));
/** A tap, and where the world has not answered yet, its owner's yes and the tap again: what most tests here start from. */
const take = async (roomUrl: string, id = halaId) => {
  const first = await tap(roomUrl, id);
  if (first.status !== 200 || (await first.clone().json()).state !== 'asked') return first;
  const asked = await prisma.roomVisitPermit.findFirstOrThrow({ where: { state: 'asked', bot: { visitOfBotId: id } } });
  expect(await answerVisit(host.id, asked.botId, roomUrl, true, await versionOf(asked.botId))).toBe('ok');
  return tap(roomUrl, id);
};
/** What a host would be shown now, so a yes is for that. */
const versionOf = async (recordId: string) => {
  const bot = await prisma.bot.findUnique({ where: { id: recordId }, select: { name: true, characterTextureId: true, chatInstructions: true, behaviorConfig: true } });
  return bot ? visitVersion(contentOf(bot)) : 'gone';
};
const answer = async (recordId: string, roomUrl: string, yes: boolean, version?: string) =>
  hostRoute(call('POST', `/api/room-bricks/host/${recordId}`, { roomUrl, yes, ...(yes ? { version: version ?? (await versionOf(recordId)) } : {}) }), ids(recordId));
const cancelAsk = (roomUrl: string, id = halaId) => deleteAsk(call('DELETE', `/api/room-bricks/${id}/ask?roomUrl=${encodeURIComponent(roomUrl)}`), ids(id));
const save = (roomUrl: string, body: Record<string, unknown>) => putSetup(call('PUT', `/api/room-bricks/${halaId}/setup`, { roomUrl, ...body }), ids(halaId));
const notices = async (person: Person) => (await prisma.userNotice.findMany({ where: { userId: person.id, kind: 'room-visit', dismissedAt: null }, orderBy: { createdAt: 'asc' } })).map((notice) => notice.title);
const bringBack = (id = halaId) => deleteVisit(call('DELETE', `/api/room-bricks/${id}/visit`), ids(id));
const write = (roomUrl: string, text: string) => putSetup(call('PUT', `/api/room-bricks/${halaId}/setup`, { roomUrl, text }), ids(halaId));
const read = (roomUrl: string) => getSetup(call('GET', `/api/room-bricks/${halaId}/setup?roomUrl=${encodeURIComponent(roomUrl)}`), ids(halaId));
const list = async (roomUrl: string) => (await listRoute(call('GET', `/api/room-bricks?roomUrl=${encodeURIComponent(roomUrl)}`))).json();
const feed = async (roomUrl: string, people: Person[]) => {
  const response = await roomFeed(call('POST', '/api/brick-visits/room', { roomUrl, people: people.map((person) => person.uuid) }, { Authorization: `Bearer ${SERVICE_TOKEN}` }));
  expect(response.status).toBe(200);
  return (await response.json()) as { botId: string; name: string; chatInstructions: string | null; aiProviderRef: string | null; brick: { visiting?: { ownerUuid: string; roomBrickFrom?: string; orders?: string } } }[];
};
const stillAlive = async (botId: string, owner: Person, roomUrl: string) => {
  const response = await seenFeed(call('POST', '/api/brick-visits/seen', { botId, ownerUuid: owner.uuid, roomUrl }, { Authorization: `Bearer ${SERVICE_TOKEN}` }));
  return (await response.json()) as Record<string, unknown>;
};
const records = () => prisma.bot.findMany({ where: { visitOfBotId: halaId } });
const record = async (universeId: string) => prisma.bot.findUniqueOrThrow({ where: { visitOfBotId_visitUniverseId: { visitOfBotId: halaId, visitUniverseId: universeId } } });
const access = async (botId: string, person: Person, action: 'chat' | 'dm' | 'call' | 'summon' | 'change' | 'deleteOrSend', roomUrl?: string) =>
  (await checkBotAccess({ botId, action, roomUrl: roomUrl ?? null, person: { signedIn: true, identifier: person.email } }))?.allowed;
const manages = (person: Person, spot: Spot) =>
  prisma.worldMember.upsert({ where: { userId_worldId: { userId: person.id, worldId: spot.worldId } }, update: { tags: ['admin'] }, create: { userId: person.id, worldId: spot.worldId, tags: ['admin'] } });
const stopsManaging = (person: Person, spot: Spot) => prisma.worldMember.updateMany({ where: { userId: person.id, worldId: spot.worldId }, data: { tags: [] } });

run('a room’s Brick visits another place, in a real database', () => {
  beforeAll(async () => {
    process.env.BOT_SERVICE_TOKEN = SERVICE_TOKEN;
    process.env.ADMIN_API_TOKEN = ADMIN_TOKEN;
    const person = async (name: string): Promise<Person> => {
      const user = await prisma.user.create({ data: { uuid: `${name}-${tag}`, email: `${name}-${tag}@example.test`, name } });
      return { id: user.id, uuid: user.uuid, email: user.email! };
    };
    sara = await person('sara');
    omar = await person('omar');
    host = await person('host');
    const make = async (slug: string, takesVisits: boolean): Promise<Spot> => {
      const universe = await prisma.universe.create({ data: { slug: `${slug}-${tag}`, name: `${slug} place`, ownerId: host.id, allowVisitingBricks: takesVisits } });
      const world = await prisma.world.create({ data: { universeId: universe.id, slug: 'hq', name: 'HQ' } });
      const room = await prisma.room.create({ data: { worldId: world.id, slug: 'lobby', name: 'Lobby' } });
      await prisma.room.create({ data: { worldId: world.id, slug: 'cafe', name: 'Cafe' } });
      const base = `${BASE}/@/${universe.slug}/hq`;
      return { universeId: universe.id, worldId: world.id, roomId: room.id, roomUrl: `${base}/lobby`, otherRoomUrl: `${base}/cafe` };
    };
    home = await make('home', true);
    away = await make('away', true);
    further = await make('further', true);
    shut = await make('shut', false);
    await manages(sara, home);
    await prisma.worldMember.create({ data: { userId: omar.id, worldId: home.worldId, tags: [] } });
    serverProviderId = `srv-${tag}`;
    await prisma.botsAiProvider.create({ data: { providerId: serverProviderId, name: `Server ${tag}`, type: 'openai', enabled: true, isDefault: true, model: 'server-model' } });
    ownBrickId = (await createBrick({ ownerId: sara.id, name: 'Brick' })).id;
    halaId = (
      await prisma.bot.create({
        data: { roomId: home.roomId, name: 'Hala', createdById: host.id, behaviorConfig: { assignedSpace: { center: { x: 5, y: 7 }, radius: 3 } }, chatInstructions: HOME_SECRET, aiProviderRef: serverProviderId, characterTextureId: 'male1' },
      })
    ).id;
  });

  afterAll(async () => {
    await prisma.botsMemory.deleteMany({ where: { userUuid: omar.uuid } });
    await prisma.botsAiProvider.deleteMany({ where: { providerId: serverProviderId } });
    await prisma.universe.deleteMany({ where: { id: { in: [home.universeId, away.universeId, further.universeId, shut.universeId] } } });
    await prisma.user.deleteMany({ where: { id: { in: [sara.id, omar.id, host.id] } } });
    if (tokensBefore.service === undefined) delete process.env.BOT_SERVICE_TOKEN;
    else process.env.BOT_SERVICE_TOKEN = tokensBefore.service;
    if (tokensBefore.admin === undefined) delete process.env.ADMIN_API_TOKEN;
    else process.env.ADMIN_API_TOKEN = tokensBefore.admin;
    await prisma.$disconnect();
  });

  beforeEach(async () => {
    await prisma.brickVisit.deleteMany({ where: { userId: { in: [sara.id, omar.id, host.id] } } });
    await prisma.bot.deleteMany({ where: { visitOfBotId: halaId } });
    await prisma.roomVisitAsk.deleteMany({ where: { userId: { in: [sara.id, omar.id, host.id] } } });
    await prisma.userNotice.deleteMany({ where: { userId: { in: [sara.id, omar.id, host.id] } } });
    await prisma.bot.update({ where: { id: halaId }, data: { enabled: true } });
    await manages(sara, home);
    as(sara);
  });

  describe('what goes with it', () => {
    it('walks as a record of its own with the name, the look and only what was written for that place', async () => {
      expect((await write(away.roomUrl, '  We open at nine.\n\nAsk about the demo.  ')).status).toBe(200);
      expect((await take(away.roomUrl)).status).toBe(200);
      const made = await record(away.universeId);
      expect(made).toMatchObject({ name: 'Hala', characterTextureId: 'male1', chatInstructions: 'We open at nine.\n\nAsk about the demo.', aiProviderRef: UNIVERSE_AI_REF, roomId: null, behaviorConfig: { visit: { homeInstructions: false, orders: 'nobody' } } });
      const here = await feed(away.roomUrl, [sara]);
      expect(here).toHaveLength(1);
      expect(here[0]).toMatchObject({ botId: made.id, name: 'Hala', chatInstructions: made.chatInstructions, aiProviderRef: UNIVERSE_AI_REF });
      expect(here[0].brick.visiting).toMatchObject({ ownerUuid: sara.uuid, roomBrickFrom: 'home place' });
      expect(JSON.stringify(here)).not.toContain(HOME_SECRET);
      // Home is as it was: the same bot, on, in its room, with its own words
      expect(await prisma.bot.findUniqueOrThrow({ where: { id: halaId }, select: { roomId: true, enabled: true, chatInstructions: true } })).toEqual({ roomId: home.roomId, enabled: true, chatInstructions: HOME_SECRET });
    });

    it('knows its name only where nothing was written, and one place’s words never show in another', async () => {
      await write(away.roomUrl, 'Only for away.');
      expect(await (await read(further.roomUrl)).json()).toEqual({ place: 'further place', text: '', homeInstructions: false, orders: 'nobody' });
      expect((await take(further.roomUrl)).status).toBe(200);
      const here = await feed(further.roomUrl, [sara]);
      expect(here[0].chatInstructions).toBeNull();
      expect(JSON.stringify(here)).not.toContain('Only for away.');
      expect(JSON.stringify(here)).not.toContain(HOME_SECRET);
      expect(await (await read(away.roomUrl)).json()).toEqual({ place: 'away place', text: 'Only for away.', homeInstructions: false, orders: 'nobody' });
      // Saving words takes it nowhere, and there is one record a place however often it is saved
      await write(away.roomUrl, 'Changed.');
      expect((await records()).length).toBe(2);
      expect((await prisma.brickVisit.findUniqueOrThrow({ where: { userId: sara.id } })).roomId).toBe(further.roomId);
    });

    it('runs on Universe AI for everyone, the one who took it out included, and on nothing from a room it is not in', async () => {
      await take(away.roomUrl);
      const { id } = await record(away.universeId);
      for (const person of [sara, omar, host]) {
        const answer = await credentialsForBot(id, { asker: person.uuid, roomUrl: away.roomUrl });
        expect(answer).toMatchObject({ status: 200, body: { source: 'universe-ai', forOthers: true } });
      }
      expect((await credentialsForBot(id, { asker: sara.uuid, roomUrl: home.roomUrl })).status).toBe(404);
      await bringBack();
      for (const options of [{ asker: sara.uuid }, {}, { roomUrl: away.roomUrl }]) expect((await credentialsForBot(id, options)).status).toBe(404);
    });

    it('is talked to nearby and nothing else, by the one who took it out too', async () => {
      await take(away.roomUrl);
      const { id } = await record(away.universeId);
      for (const person of [sara, omar, host]) {
        expect(await access(id, person, 'chat', away.roomUrl)).toBe(true);
        for (const action of ['dm', 'call', 'summon', 'change', 'deleteOrSend'] as const) expect(await access(id, person, action, away.roomUrl)).toBe(false);
      }
      expect(await access(id, omar, 'chat', home.roomUrl)).toBe(false);
      expect(await access(id, omar, 'chat')).toBe(false);
      // Talking to it there leaves no standing that would let them write to it once it has gone
      expect(await prisma.brickMet.count({ where: { botId: id } })).toBe(0);
    });

    it('is nobody’s Brick: not in a list, not openable, not brought as one’s own, and no rules or bill as its owner', async () => {
      await take(away.roomUrl);
      const made = await record(away.universeId);
      expect(ownsBrick(made, sara.id)).toBe(false);
      expect((await listBricks(sara.id)).map((card) => card.id)).toEqual([ownBrickId]);
      for (const headers of [{}, { Authorization: `Bearer ${ADMIN_TOKEN}` }] as Record<string, string>[]) {
        expect((await getConfiguration(call('GET', `/api/bots/configuration/${made.id}?bricks=1`, undefined, headers), ids(made.id))).status).toBe(404);
      }
      expect((await postOwnVisit(call('POST', `/api/bricks/${made.id}/visit`, { roomUrl: away.roomUrl }), ids(made.id))).status).toBe(404);
      expect(await ruleOwnerFor(made.id, sara.id, 'bot')).toBeNull();
      expect(await payerOf(made.id)).toEqual({ kind: 'platform' });
    });
  });

  describe('what the manager lets it do there', () => {
    it('brings the home instructions only while the setting is on, and keeps no copy of them', async () => {
      expect(await (await save(away.roomUrl, { text: 'We open at nine.', homeInstructions: true, orders: 'walker' })).json()).toMatchObject({ place: 'away place', text: 'We open at nine.', homeInstructions: true, orders: 'walker', asked: false });
      await take(away.roomUrl);
      let here = await feed(away.roomUrl, [sara]);
      expect(here[0].chatInstructions).toBe(`We open at nine.\n\n${HOME_SECRET}`);
      expect(here[0].brick.visiting).toMatchObject({ orders: 'walker' });
      expect((await record(away.universeId)).chatInstructions).toBe('We open at nine.');
      // Its host is shown the words written for them, never home's
      as(host);
      const hosting = (await list(away.roomUrl)).hosting;
      expect(hosting.visitors).toMatchObject([{ name: 'Hala', from: 'home place', by: 'sara', text: 'We open at nine.', settings: { homeInstructions: true, orders: 'walker' } }]);
      expect(JSON.stringify(hosting)).not.toContain(HOME_SECRET);
      // Saving the words alone leaves the settings as they were
      as(sara);
      expect(await (await save(away.roomUrl, { text: 'We open at nine.' })).json()).toMatchObject({ homeInstructions: true, orders: 'walker', asked: false });
      // Taking something away needs no new yes
      expect(await (await save(away.roomUrl, { text: 'We open at nine.', homeInstructions: false, orders: 'nobody' })).json()).toMatchObject({ asked: false });
      here = await feed(away.roomUrl, [sara]);
      expect(here[0].chatInstructions).toBe('We open at nine.');
      // New words, or something switched back on, do: nothing the host has not seen is said there
      for (const change of [{ text: 'Closed today.' }, { text: 'Closed today.', homeInstructions: true }, { text: 'Closed today.', orders: 'walker' }]) {
        as(sara);
        expect(await (await save(away.roomUrl, change)).json()).toMatchObject({ asked: true });
        expect(await feed(away.roomUrl, [sara])).toEqual([]);
        as(host);
        const made = await record(away.universeId);
        expect((await list(away.roomUrl)).hosting.asks).toHaveLength(1);
        expect(await notices(host)).toEqual(['Hala asks to visit HQ (away place)']);
        expect((await answer(made.id, away.roomUrl, true)).status).toBe(200);
        expect(await notices(host)).toEqual([]);
        // It went home while the question waited: brought again, it walks there
        as(sara);
        expect((await tap(away.roomUrl)).status).toBe(200);
      }
      // A host saving their own place's words is their own yes
      as(host);
      expect(await (await save(away.roomUrl, { text: 'Open late.' })).json()).toMatchObject({ asked: false });
      expect(await (await save(away.roomUrl, { text: 'Closed today.', homeInstructions: false, orders: 'nobody' })).json()).toMatchObject({ asked: false });
      as(sara);
      here = await feed(away.roomUrl, [sara]);
      expect(here[0].chatInstructions).toBe('Closed today.');
      expect(here[0].brick.visiting).toMatchObject({ orders: 'nobody' });
      expect(JSON.stringify(here)).not.toContain(HOME_SECRET);
    });
  });

  describe('asking it to draft', () => {
    const source = (person: Person, roomUrl: string, token = SERVICE_TOKEN) =>
      draftSourceRoute(call('POST', '/api/room-bricks/draft-source', { brickId: halaId, userUuid: person.uuid, roomUrl }, { Authorization: `Bearer ${token}` }));

    it('gives the bot server the home instructions only for someone who may take it out, and saves nothing', async () => {
      const answer = await source(sara, away.roomUrl);
      expect(answer.status).toBe(200);
      const made = await record(away.universeId);
      expect(await answer.json()).toEqual({ recordId: made.id, name: 'Hala', place: 'away place', instructions: HOME_SECRET });
      expect(made.chatInstructions).toBeNull();
      expect(await prisma.brickVisit.count({ where: { userId: sara.id } })).toBe(0);
      // Words already kept are left as they are
      await write(away.roomUrl, 'Kept.');
      await source(sara, away.roomUrl);
      expect((await record(away.universeId)).chatInstructions).toBe('Kept.');
      for (const [person, url] of [[omar, away.roomUrl], [sara, home.roomUrl]] as const) expect((await source(person, url)).status).toBe(404);
      expect((await source(sara, away.roomUrl, 'wrong')).status).toBe(401);
    });
  });

  describe('the world visited says yes first', () => {
    it('only asks until someone who manages Bricks there says yes, and tells them once', async () => {
      await write(away.roomUrl, 'We open at nine.');
      for (let i = 0; i < 2; i++) expect(await (await tap(away.roomUrl)).json()).toMatchObject({ state: 'asked', place: 'away place' });
      const { id } = await record(away.universeId);
      expect(await prisma.brickVisit.count({ where: { userId: sara.id } })).toBe(0);
      expect(await notices(host)).toEqual(['Hala asks to visit HQ (away place)']);
      expect((await list(away.roomUrl)).bricks[0]).toMatchObject({ permit: 'asked', visit: null });
      // Only a host of this world sees the question or answers it: not the asker, and not someone who is merely here
      expect((await list(away.roomUrl)).hosting).toBeNull();
      expect((await answer(id, away.roomUrl, true)).status).toBe(404);
      as(omar);
      expect((await answer(id, away.roomUrl, true)).status).toBe(404);
      as(host);
      expect((await list(away.roomUrl)).hosting).toEqual({
        asks: [{ id, name: 'Hala', look: 'male1', from: 'home place', by: 'sara', text: 'We open at nine.', settings: { homeInstructions: false, orders: 'nobody' }, version: await versionOf(id) }],
        visitors: [],
        allowed: [],
      });
      // A yes is for what was shown: words that changed since are looked at again
      const seen = await versionOf(id);
      as(sara);
      await write(away.roomUrl, 'We open at ten.');
      as(host);
      const stale = await answer(id, away.roomUrl, true, seen);
      expect(stale.status).toBe(409);
      expect(await stale.json()).toMatchObject({ reason: 'changed' });
      // A world that was never asked has nothing to answer
      expect((await answer(id, further.roomUrl, true)).status).toBe(404);
      for (let i = 0; i < 2; i++) expect((await answer(id, away.roomUrl, true)).status).toBe(200);
      expect(await notices(host)).toEqual([]);
      expect(await notices(sara)).toEqual(['Hala can visit HQ (away place)']);
      as(sara);
      expect(await (await tap(away.roomUrl)).json()).toMatchObject({ state: 'visiting', place: 'away place' });
      expect((await feed(away.roomUrl, [sara])).map((one) => one.botId)).toEqual([id]);
    });

    it('can be sent home at any time, and then has to ask again', async () => {
      await take(away.roomUrl);
      const { id } = await record(away.universeId);
      as(host);
      expect((await answer(id, away.roomUrl, false)).status).toBe(200);
      expect(await prisma.brickVisit.count({ where: { userId: sara.id } })).toBe(0);
      expect(await feed(away.roomUrl, [sara])).toEqual([]);
      expect(await access(id, omar, 'chat', away.roomUrl)).toBe(false);
      expect(JSON.stringify(await stillAlive(id, sara, away.roomUrl))).toContain('false');
      expect(await notices(sara)).toContain('Hala was sent home from HQ (away place)');
      as(sara);
      expect((await list(away.roomUrl)).bricks[0]).toMatchObject({ permit: 'home', visit: null });
      // Said again it stays as it is, and the one who asked is not told twice
      as(host);
      expect((await answer(id, away.roomUrl, false)).status).toBe(200);
      // Another host's Yes, tapped on a screen that is out of date, does not undo it
      expect((await answer(id, away.roomUrl, true)).status).toBe(409);
      expect((await prisma.roomVisitPermit.findFirstOrThrow({ where: { botId: id } })).state).toBe('home');
      // It waits before it asks that world again (a Limit), then it may
      as(sara);
      const soon = await tap(away.roomUrl);
      expect(soon.status).toBe(429);
      expect(await soon.json()).toMatchObject({ reason: 'wait', retryAt: expect.any(String) });
      await prisma.roomVisitPermit.updateMany({ where: { botId: id }, data: { answeredAt: new Date(Date.now() - 25 * 60 * 60 * 1000) } });
      expect(await (await tap(away.roomUrl)).json()).toMatchObject({ state: 'asked' });
    });

    it('keeps a yes listed while the Brick is away, so the host can take it back', async () => {
      await take(away.roomUrl);
      const { id } = await record(away.universeId);
      await bringBack();
      as(host);
      expect((await list(away.roomUrl)).hosting).toMatchObject({ visitors: [], allowed: [{ id, name: 'Hala' }] });
      expect((await answer(id, away.roomUrl, false)).status).toBe(200);
      expect((await list(away.roomUrl)).hosting.allowed).toEqual([]);
      expect(await notices(sara)).toContain('Hala can no longer visit HQ (away place)');
    });

    it('lets an ask be taken back, and drops one whose asker no longer manages the Brick', async () => {
      await tap(away.roomUrl);
      const { id } = await record(away.universeId);
      expect((await cancelAsk(away.roomUrl)).status).toBe(200);
      expect(await notices(host)).toEqual([]);
      expect((await list(away.roomUrl)).bricks[0].permit).toBeNull();
      as(host);
      expect((await list(away.roomUrl)).hosting.asks).toEqual([]);
      expect((await answer(id, away.roomUrl, true)).status).toBe(409);
      // Asked again the same day, the question the host already had waits again: no second one
      as(sara);
      expect(await (await tap(away.roomUrl)).json()).toMatchObject({ state: 'asked' });
      expect(await notices(host)).toEqual(['Hala asks to visit HQ (away place)']);
      expect(await prisma.userNotice.count({ where: { userId: host.id, kind: 'room-visit' } })).toBe(1);
      await stopsManaging(sara, home);
      as(host);
      expect((await list(away.roomUrl)).hosting.asks).toEqual([]);
      expect((await answer(id, away.roomUrl, true)).status).toBe(409);
      as(omar);
      expect((await cancelAsk(away.roomUrl)).status).toBe(404);
    });

    it('asks again when it would walk in under another name or look, and takes it off the map meanwhile', async () => {
      await take(away.roomUrl);
      try {
        for (const changed of [{ name: 'Away Official Support' }, { characterTextureId: 'female2' }]) {
          await prisma.bot.update({ where: { id: halaId }, data: changed });
          as(sara);
          expect(await (await tap(away.roomUrl)).json()).toMatchObject({ state: 'asked' });
          expect((await list(away.roomUrl)).bricks[0]).toMatchObject({ permit: 'asked', visit: null });
          expect(await notices(host)).toHaveLength(1);
          const { id } = await record(away.universeId);
          as(host);
          expect((await answer(id, away.roomUrl, true)).status).toBe(200);
          as(sara);
          expect((await tap(away.roomUrl)).status).toBe(200);
          await prisma.userNotice.deleteMany({ where: { userId: host.id } });
        }
      } finally {
        await prisma.bot.update({ where: { id: halaId }, data: { name: 'Hala', characterTextureId: 'male1' } });
      }
    });

    it('tells another world it is asked again even when the ask here is refused', async () => {
      const second = await prisma.world.create({ data: { universeId: away.universeId, slug: `annex-${tag}`, name: 'Annex' } });
      await prisma.room.create({ data: { worldId: second.id, slug: 'lobby', name: 'Lobby' } });
      try {
        // It has a yes here, and a no that is still fresh in the other world of the same universe
        await take(away.roomUrl);
        const made = await record(away.universeId);
        await prisma.roomVisitPermit.create({ data: { botId: made.id, worldId: second.id, state: 'no', askedAt: new Date(), answeredAt: new Date() } });
        await prisma.userNotice.deleteMany({ where: { userId: host.id } });
        await prisma.bot.update({ where: { id: halaId }, data: { name: 'Hala Official' } });
        as(sara);
        const refused = await tap(`${BASE}/@/away-${tag}/annex-${tag}/lobby`);
        expect(refused.status).toBe(429);
        expect(await refused.json()).toMatchObject({ reason: 'wait' });
        expect(await notices(host)).toEqual(['Hala Official asks to visit HQ (away place)']);
      } finally {
        await prisma.bot.update({ where: { id: halaId }, data: { name: 'Hala' } });
        await prisma.world.delete({ where: { id: second.id } });
      }
    });

    it('takes it off the map while a change of its words waits, and says the world here was asked only when it was', async () => {
      await take(away.roomUrl);
      as(sara);
      expect(await (await save(away.roomUrl, { text: 'something new' })).json()).toMatchObject({ asked: true });
      expect((await list(away.roomUrl)).bricks[0]).toMatchObject({ permit: 'asked', visit: null });
      // Whoever speaks for this world is not asked about their own change
      await manages(sara, away);
      expect((await tap(away.roomUrl)).status).toBe(200);
      expect(await (await save(away.roomUrl, { text: 'and newer' })).json()).toMatchObject({ asked: false });
      await prisma.worldMember.deleteMany({ where: { userId: sara.id, worldId: away.worldId } });
    });

    it('lets another manager ask when the one who asked no longer manages the Brick', async () => {
      await tap(away.roomUrl);
      await stopsManaging(sara, home);
      await manages(omar, home);
      try {
        as(omar);
        expect(await (await tap(away.roomUrl)).json()).toMatchObject({ state: 'asked' });
        as(host);
        expect((await list(away.roomUrl)).hosting.asks).toMatchObject([{ by: 'omar' }]);
      } finally {
        await stopsManaging(omar, home);
      }
    });

    it('keeps a visiting record with whoever owns the universe it visits', async () => {
      await tap(away.roomUrl);
      try {
        await prisma.universe.update({ where: { id: away.universeId }, data: { ownerId: omar.id } });
        expect((await record(away.universeId)).ownerId).toBe(omar.id);
      } finally {
        await prisma.universe.update({ where: { id: away.universeId }, data: { ownerId: host.id } });
      }
    });

    it('holds one person to the day’s number of asks, a Limit a super admin sets', async () => {
      await saveServerLimits({ bricks: { visitAsksPerDay: 1 } }, host.id);
      try {
        await tap(away.roomUrl);
        const second = await tap(further.roomUrl);
        expect(second.status).toBe(429);
        expect(await second.json()).toMatchObject({ reason: 'too_many' });
        // Taking the first back does not give it back, and nor does removing what was asked with
        await cancelAsk(away.roomUrl);
        expect((await tap(further.roomUrl)).status).toBe(429);
        await prisma.bot.deleteMany({ where: { visitOfBotId: halaId } });
        expect((await tap(further.roomUrl)).status).toBe(429);
      } finally {
        await saveServerLimits({ bricks: { visitAsksPerDay: 50 } }, host.id);
      }
    });

    it('never ends with a visit in a world that just sent it home', async () => {
      for (let round = 0; round < 20; round++) {
        await prisma.brickVisit.deleteMany({ where: { bot: { visitOfBotId: halaId } } });
        await prisma.roomVisitPermit.deleteMany({ where: { bot: { visitOfBotId: halaId } } });
        await take(away.roomUrl);
        await bringBack();
        const { id } = await record(away.universeId);
        await Promise.all([startRoomBrickVisit(halaId, sara.id, away.roomUrl), answerVisit(host.id, id, away.roomUrl, false)]);
        const permit = await prisma.roomVisitPermit.findFirstOrThrow({ where: { botId: id } });
        if (permit.state !== 'yes') expect(await prisma.brickVisit.count({ where: { botId: id } })).toBe(0);
      }
    });

    it('is a yes for one world only, and at once for the one who would be asked', async () => {
      const second = await prisma.world.create({ data: { universeId: away.universeId, slug: 'annex', name: 'Annex' } });
      await prisma.room.create({ data: { worldId: second.id, slug: 'lobby', name: 'Lobby' } });
      const annex = away.roomUrl.replace('/hq/lobby', '/annex/lobby');
      await take(away.roomUrl);
      const { id } = await record(away.universeId);
      expect((await list(away.roomUrl)).bricks[0].visit).toMatchObject({ mine: true, here: true });
      expect((await list(annex)).bricks[0]).toMatchObject({ permit: null, visit: { mine: true, here: false } });
      // Its person walks on into the next world of the same place: it waits off the map until that one says yes too
      expect(await feed(annex, [sara])).toEqual([]);
      expect(await access(id, omar, 'chat', annex)).toBe(false);
      expect(await (await tap(annex)).json()).toMatchObject({ state: 'asked' });
      await prisma.world.delete({ where: { id: second.id } });
      await bringBack();
      // The host taking it somewhere of their own is not asked whether they agree
      as(host);
      const before = await notices(host);
      expect(await (await tap(further.roomUrl)).json()).toMatchObject({ state: 'visiting', place: 'further place' });
      expect(await notices(host)).toEqual(before);
    });

    it('answers a waiting ask when a host brings it themselves', async () => {
      await tap(away.roomUrl);
      as(host);
      expect(await (await tap(away.roomUrl)).json()).toMatchObject({ state: 'visiting' });
      expect(await notices(host)).toEqual([]);
      expect(await notices(sara)).toEqual(['Hala can visit HQ (away place)']);
    });
  });

  describe('who takes it out, and for how long', () => {
    it('is offered to those who manage it, and is "not found" to everyone else', async () => {
      expect((await list(away.roomUrl)).bricks).toEqual([
        { id: halaId, name: 'Hala', look: 'male1', home: { universe: 'home place', room: 'Lobby' }, atHome: false, knows: 0, settings: { homeInstructions: false, orders: 'nobody' }, permit: null, visit: null },
      ]);
      expect((await list(home.roomUrl)).bricks[0].atHome).toBe(true);
      as(omar);
      expect((await list(away.roomUrl)).bricks).toEqual([]);
      for (const response of [await take(away.roomUrl), await bringBack(), await write(away.roomUrl, 'x'), await read(away.roomUrl)]) expect(response.status).toBe(404);
      expect(await records()).toEqual([]);
      as(null);
      expect((await take(away.roomUrl)).status).toBe(401);
    });

    it('is not taken where visits are off, not to its own room, and not while it is off', async () => {
      const refused = await take(shut.roomUrl);
      expect(refused.status).toBe(409);
      expect(await refused.json()).toMatchObject({ reason: 'not_taken', place: 'shut place' });
      // Nothing is written or drafted for a place that takes none
      expect(await (await write(shut.roomUrl, 'x')).json()).toMatchObject({ reason: 'not_taken' });
      expect(await records()).toEqual([]);
      // Its own universe is home, its other rooms included: it is not taken round them past its own Private setting and rules
      for (const url of [home.roomUrl, home.otherRoomUrl]) {
        expect(await (await take(url)).json()).toMatchObject({ reason: 'at_home' });
        expect(await (await write(url, 'x')).json()).toMatchObject({ reason: 'at_home' });
      }
      await prisma.bot.update({ where: { id: halaId }, data: { enabled: false } });
      expect(await (await take(away.roomUrl)).json()).toMatchObject({ reason: 'off' });
      expect(await prisma.brickVisit.count({ where: { userId: sara.id } })).toBe(0);
    });

    it('is out with one person at a time, and anyone who manages it can bring it back', async () => {
      expect((await take(away.roomUrl)).status).toBe(200);
      expect((await list(away.roomUrl)).bricks[0].visit).toEqual({ mine: true, by: 'sara', place: 'away place', here: true });
      as(host);
      const taken = await take(further.roomUrl);
      expect(taken.status).toBe(409);
      expect(await taken.json()).toMatchObject({ reason: 'out', by: 'sara', place: 'away place' });
      expect((await list(further.roomUrl)).bricks[0].visit).toEqual({ mine: false, by: 'sara', place: 'away place', here: false });
      for (let i = 0; i < 2; i++) expect((await bringBack()).status).toBe(200);
      expect(await prisma.brickVisit.count({ where: { userId: sara.id } })).toBe(0);
      expect((await take(further.roomUrl)).status).toBe(200);
    });

    it('lets only one of two people who tap at once have it', async () => {
      await take(away.roomUrl);
      await bringBack();
      const answers = await Promise.all([startRoomBrickVisit(halaId, sara.id, away.roomUrl), startRoomBrickVisit(halaId, host.id, further.roomUrl)]);
      expect(answers.filter((answer) => answer.ok)).toHaveLength(1);
      expect(await prisma.brickVisit.count({ where: { bot: { visitOfBotId: halaId } } })).toBe(1);
    });

    it('ends as one visit when the same person takes two Bricks at the same moment', async () => {
      const nora = (await prisma.bot.create({ data: { roomId: home.roomId, name: 'Nora', behaviorConfig: {} } })).id;
      for (const id of [halaId, nora]) {
        await take(away.roomUrl, id);
        await bringBack(id);
      }
      for (let round = 0; round < 3; round++) {
        const answers = await Promise.all([startRoomBrickVisit(halaId, sara.id, away.roomUrl), startRoomBrickVisit(nora, sara.id, away.roomUrl), startVisit(ownBrickId, sara.id, away.roomUrl)]);
        expect(answers.every((answer) => answer.ok)).toBe(true);
        expect(await prisma.brickVisit.count({ where: { userId: sara.id } })).toBe(1);
      }
      await prisma.bot.delete({ where: { id: nora } });
    });

    it('walks in place of the person’s own Brick, and goes home when they bring their own again', async () => {
      await startVisit(ownBrickId, sara.id, away.roomUrl);
      await take(away.roomUrl);
      expect((await feed(away.roomUrl, [sara])).map((one) => one.name)).toEqual(['Hala']);
      await startVisit(ownBrickId, sara.id, away.roomUrl);
      expect((await feed(away.roomUrl, [sara])).map((one) => one.botId)).toEqual([ownBrickId]);
      expect(await prisma.brickVisit.count({ where: { bot: { visitOfBotId: halaId } } })).toBe(0);
    });

    it('stands only in the universe it was taken to', async () => {
      await take(away.roomUrl);
      const { id } = await record(away.universeId);
      // Its person walks on to another place that takes visits: the words written for `away` do not walk there
      expect(await feed(further.roomUrl, [sara])).toEqual([]);
      expect(await access(id, omar, 'chat', further.roomUrl)).toBe(false);
      expect((await credentialsForBot(id, { asker: omar.uuid, roomUrl: further.roomUrl })).status).toBe(404);
      // Another room of the same place is the same place
      expect((await feed(away.otherRoomUrl, [sara])).map((one) => one.botId)).toEqual([id]);
      // And never where it lives
      for (const url of [home.roomUrl, home.otherRoomUrl]) expect(await feed(url, [sara])).toEqual([]);
    });

    it('leaves at once when its taker stops managing it, or it is switched off at home, and another manager may then take it', async () => {
      for (const lose of [() => stopsManaging(sara, home), () => prisma.bot.update({ where: { id: halaId }, data: { enabled: false } })]) {
        await manages(sara, home);
        await prisma.bot.update({ where: { id: halaId }, data: { enabled: true } });
        as(sara);
        expect((await take(away.roomUrl)).status).toBe(200);
        const { id } = await record(away.universeId);
        await lose();
        expect(await feed(away.roomUrl, [sara])).toEqual([]);
        expect(await access(id, omar, 'chat', away.roomUrl)).toBe(false);
        expect((await credentialsForBot(id, { asker: omar.uuid, roomUrl: away.roomUrl })).status).toBe(404);
        expect(JSON.stringify(await stillAlive(id, sara, away.roomUrl))).toContain('false');
      }
      await prisma.bot.update({ where: { id: halaId }, data: { enabled: true } });
      await stopsManaging(sara, home);
      as(host);
      expect((await take(further.roomUrl)).status).toBe(200);
      expect(await prisma.brickVisit.count({ where: { userId: sara.id } })).toBe(0);
    });
  });

  describe('the record is never handled as somebody’s Brick', () => {
    it('cannot be deleted or brought back by the one who took it out, and never shows as theirs deleted', async () => {
      await take(away.roomUrl);
      const made = await record(away.universeId);
      await stopsManaging(sara, home);
      expect((await deleteBrickRoute(call('DELETE', `/api/bricks/${made.id}`), ids(made.id))).status).toBe(404);
      expect((await undoRoute(call('POST', `/api/bricks/${made.id}/undo`), ids(made.id))).status).toBe(404);
      expect(await prisma.bot.findUniqueOrThrow({ where: { id: made.id }, select: { enabled: true, deletedAt: true } })).toEqual({ enabled: true, deletedAt: null });
      expect(await listDeletedBricks(sara.id)).toEqual([]);
    });

    it('belongs to the visited universe’s owner on the row, offers no maker or key card, and lets people see what it keeps of them', async () => {
      await take(away.roomUrl);
      const made = await record(away.universeId);
      expect(made.ownerId).toBe(host.id);
      // The first question opens the person's window; what they are answered after it counts
      await checkReplyAllowance(made.id, { userId: sara.uuid, source: 'universe-ai' });
      await prisma.botsAiUsage.createMany({ data: Array.from({ length: 30 }, () => ({ botId: made.id, talkedUserId: sara.uuid, talkedPersonId: sara.id, talkedGuest: false, providerId: serverProviderId })) });
      expect(await checkReplyAllowance(made.id, { userId: sara.uuid, source: 'universe-ai' })).toMatchObject({ allowed: false, who: 'visitor' });
      await prisma.botsAiUsage.deleteMany({ where: { botId: made.id } });
      as(omar);
      expect((await myMemory(call('GET', `/api/bots/${made.id}/my-memory`), ids(made.id))).status).toBe(200);
    });

    it('does not stand in the way of a Brick of the same name, and books nothing on its taker', async () => {
      await take(away.roomUrl);
      const made = await record(away.universeId);
      const answer = await makeBrickFromChat(ownBrickId, { userId: sara.uuid, name: 'Hala' });
      if (!answer.ok) throw new Error(answer.error);
      expect(answer).toMatchObject({ made: true });
      expect(answer.brick.id).not.toBe(made.id);
      await prisma.bot.delete({ where: { id: answer.brick.id } });
      expect(await describeBot(made.id)).toEqual({ brick: false, ownerId: null });
      const turn = { id: `turn-${tag}`, scope: 'nearby', personKey: `person:${omar.id}`, botId: made.id, payer: 'universe' };
      await recordSpeechHeard(turn, 3, null);
      expect(await prisma.meterEvent.findUniqueOrThrow({ where: { eventId: `speech:note:${turn.id}` }, select: { brick: true, payerPersonId: true } })).toEqual({ brick: false, payerPersonId: null });
      await prisma.meterEvent.delete({ where: { eventId: `speech:note:${turn.id}` } });
    });

    it('tells a co-manager who has it out, and names the place only if they may see it', async () => {
      await prisma.universe.update({ where: { id: away.universeId }, data: { isPublic: false } });
      await manages(omar, home);
      await prisma.worldMember.create({ data: { userId: sara.id, worldId: away.worldId, tags: [] } });
      expect((await take(away.roomUrl)).status).toBe(200);
      as(omar);
      expect((await list(further.roomUrl)).bricks[0].visit).toEqual({ mine: false, by: 'sara', place: null, here: false });
      expect(await (await take(further.roomUrl)).json()).toMatchObject({ reason: 'out', by: 'sara', place: null });
      await prisma.universe.update({ where: { id: away.universeId }, data: { isPublic: true } });
      await prisma.worldMember.deleteMany({ where: { userId: sara.id, worldId: away.worldId } });
      await stopsManaging(omar, home);
    });
  });

  describe('when something is deleted', () => {
    const remember = (botId: string) => prisma.botsMemory.create({ data: { botId, userUuid: omar.uuid, memories: ['likes tea'] } });

    it('leaves the marker and nothing under its id however the row goes, a bare delete included', async () => {
      await take(away.roomUrl);
      const made = await record(away.universeId);
      await remember(made.id);
      await prisma.botFile.create({ data: { botId: made.id, number: 1, source: 'person', kind: 'document', name: 'menu.pdf', chatKind: 'nearby', chatRef: 'x', bucket: 'chat', fileId: `file-${tag}` } });
      await prisma.spendRule.create({ data: { ruleKey: `rule-${tag}`, ownerPersonId: omar.id, scope: 'bot', botId: made.id, words: 'x', onlyOwnAccounts: true, createdById: omar.id } });
      await prisma.bot.delete({ where: { id: made.id } });
      expect(await isPurged(made.id)).toBe(true);
      expect(await prisma.botsMemory.count({ where: { botId: made.id } })).toBe(0);
      expect(await prisma.spendRule.count({ where: { botId: made.id } })).toBe(0);
      expect(await prisma.botFileRemoval.findMany({ where: { botId: made.id }, select: { bucket: true, fileId: true } })).toEqual([{ bucket: 'chat', fileId: `file-${tag}` }]);
      await prisma.botFileRemoval.deleteMany({ where: { botId: made.id } });
    });

    it('takes its records and what they remembered with the home bot, and with the place it visited', async () => {
      const doomed = (await prisma.bot.create({ data: { roomId: home.roomId, name: 'Nora', behaviorConfig: {} } })).id;
      expect((await take(away.roomUrl, doomed)).status).toBe(200);
      const made = await prisma.bot.findFirstOrThrow({ where: { visitOfBotId: doomed } });
      await remember(made.id);
      await deleteWithHiddenBotData({ id: doomed }, () => prisma.bot.delete({ where: { id: doomed } }));
      expect(await prisma.bot.count({ where: { id: made.id } })).toBe(0);
      expect(await prisma.brickVisit.count({ where: { botId: made.id } })).toBe(0);
      expect(await prisma.botsMemory.count({ where: { botId: made.id } })).toBe(0);
      // A bot server that was still standing it somewhere writes nothing back for it
      expect(await isPurged(made.id)).toBe(true);

      const gone = await prisma.universe.create({ data: { slug: `gone-${tag}`, name: 'gone place', ownerId: host.id, allowVisitingBricks: true } });
      const world = await prisma.world.create({ data: { universeId: gone.id, slug: 'hq', name: 'HQ' } });
      await prisma.room.create({ data: { worldId: world.id, slug: 'lobby', name: 'Lobby' } });
      expect((await take(`${BASE}/@/${gone.slug}/hq/lobby`)).status).toBe(200);
      const there = await record(gone.id);
      await remember(there.id);
      await deleteWithHiddenBotData({ room: { world: { universeId: gone.id } } }, () => prisma.universe.delete({ where: { id: gone.id } }));
      expect(await prisma.bot.count({ where: { id: there.id } })).toBe(0);
      expect(await prisma.botsMemory.count({ where: { botId: there.id } })).toBe(0);
      expect(await isPurged(there.id)).toBe(true);
    });
  });
});
