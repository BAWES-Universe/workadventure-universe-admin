/**
 * A Brick a team shares, step 1, against a real database: who gets in, what they get, and what ends it. Somebody always
 * runs it; a hand-over takes the holder's things off first; a member is served like anyone who is not the holder. Runs only
 * with ROLES_DB_TEST=yes and a DATABASE_URL to a migrated throwaway database:
 *
 *   ROLES_DB_TEST=yes DATABASE_URL=postgres://... npx jest __tests__/api/brick-people-db.test.ts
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
import { UNIVERSE_AI_REF } from '@/lib/universe-ai';
import {
  activeMember,
  answerInvite,
  askFirstWhenShared,
  candidates,
  changePart,
  invite,
  leaveBrick,
  peopleView,
  removePerson,
  removeTeam,
  sharedWithMe,
} from '@/lib/brick-people';
import { GET as listBricks } from '@/app/api/bricks/route';
import { PATCH as patchBrick, GET as getBrick, DELETE as deleteBrickRoute } from '@/app/api/bricks/[id]/route';
import { POST as addPeople } from '@/app/api/bricks/[id]/people/route';
import { POST as leaveRoute } from '@/app/api/bricks/[id]/leave/route';
import { GET as readTeamRoute, POST as changeTeamRoute } from '@/app/api/bots/[id]/team/route';

const run = process.env.ROLES_DB_TEST === 'yes' ? describe : describe.skip;

const tag = randomUUID().slice(0, 8);
const session = getSessionUser as jest.Mock;

type Person = { id: string; uuid: string; email: string; name: string };
let sara: Person;
let omar: Person;
let lina: Person;
let stranger: Person;
let universeId = '';
const serverProviderId = `srv-people-${tag}`;
const keyId = `key-people-${tag}`;

const as = (user: Person | null) => session.mockResolvedValue(user ? { id: user.id, email: user.email, name: user.name, isSuperAdmin: false } : null);
const ids = (id: string) => ({ params: Promise.resolve({ id }) });
const call = (method: string, url: string, body?: unknown) =>
  new NextRequest(`http://localhost${url}`, { method, headers: { 'content-type': 'application/json' }, ...(body === undefined ? {} : { body: JSON.stringify(body) }) });
const dm = (botId: string, user: Person) => checkBotAccess({ botId, action: 'dm', roomUrl: null, person: { signedIn: true, identifier: user.email } });
const newBrick = async (name = 'Social Brick') => (await createBrick({ ownerId: sara.id, name })).id;
const holderOf = async (botId: string) => (await prisma.bot.findUniqueOrThrow({ where: { id: botId }, select: { ownerId: true } })).ownerId;
/** `person` is asked by Sara and joins. */
const join = async (botId: string, person: Person, part: 'runs' | 'uses') => {
  await invite(botId, sara.id, { people: [{ uuid: person.uuid, part }] });
  await answerInvite(botId, person.id, true);
};

run('a Brick a team shares, in a real database', () => {
  beforeAll(async () => {
    const person = async (name: string): Promise<Person> => {
      const user = await prisma.user.create({ data: { uuid: `${name}-${tag}`, email: `${name}-${tag}@example.test`, name } });
      return { id: user.id, uuid: user.uuid, email: user.email!, name };
    };
    sara = await person('sara');
    omar = await person('omar');
    lina = await person('lina');
    stranger = await person('stranger');
    const universe = await prisma.universe.create({
      data: { slug: `studio-${tag}`, name: 'Sunset Studio', ownerId: sara.id, members: { create: [{ userId: omar.id }, { userId: lina.id }] } },
    });
    universeId = universe.id;
    await prisma.botsAiProvider.create({ data: { providerId: serverProviderId, name: `Server ${tag}`, type: 'openai', enabled: true, isDefault: true, model: 'server-model' } });
    await prisma.botsAiProvider.create({ data: { providerId: keyId, name: 'Sara key', type: 'openai', enabled: true, ownerId: sara.id, model: 'key-model' } });
  });

  afterAll(async () => {
    await prisma.botsAiProvider.deleteMany({ where: { providerId: { in: [serverProviderId, keyId] } } });
    await prisma.universe.deleteMany({ where: { id: universeId } });
    await prisma.user.deleteMany({ where: { id: { in: [sara.id, omar.id, lina.id, stranger.id] } } });
  });

  it('asks before it lets anyone in, and shows them who is in it first', async () => {
    const botId = await newBrick();
    await invite(botId, sara.id, { people: [{ uuid: omar.uuid, part: 'runs' }] });
    expect(await activeMember(botId, omar.id)).toBeNull();
    expect((await dm(botId, omar))!.allowed).toBe(false);
    const waiting = (await sharedWithMe(omar.id)).invites.find((one) => one.id === botId)!;
    expect(waiting).toMatchObject({ name: 'Social Brick', part: 'runs', invitedBy: 'sara', with: ['sara'] });
    expect((await peopleView(botId, omar.id)).you).toBe('invited');

    await answerInvite(botId, omar.id, true);
    expect(await activeMember(botId, omar.id)).toEqual({ part: 'runs' });
    expect((await dm(botId, omar))!.allowed).toBe(true);
    const mine = await sharedWithMe(omar.id);
    expect(mine.invites.find((one) => one.id === botId)).toBeUndefined();
    expect(mine.shared.find((one) => one.id === botId)).toMatchObject({ part: 'runs', holderName: 'sara', people: 2 });
    expect((await sharedWithMe(sara.id)).ownShared[botId]).toBe(2);
  });

  it('keeps someone who only uses it from adding, changing or removing anyone or the Brick', async () => {
    const botId = await newBrick();
    await join(botId, omar, 'uses');
    await join(botId, lina, 'uses');
    await expect(invite(botId, omar.id, { people: [{ uuid: stranger.uuid, part: 'uses' }] })).rejects.toMatchObject({ code: 'not_allowed' });
    await expect(changePart(botId, omar.id, omar.uuid, 'runs')).rejects.toMatchObject({ code: 'not_allowed' });
    await expect(removePerson(botId, omar.id, lina.uuid)).rejects.toMatchObject({ code: 'not_allowed' });
    await expect(candidates(botId, omar.id)).rejects.toMatchObject({ code: 'not_allowed' });
    as(omar);
    expect((await patchBrick(call('PATCH', `/api/bricks/${botId}`, { name: 'Mine now' }), ids(botId))).status).toBe(404);
    expect((await getBrick(call('GET', `/api/bricks/${botId}`), ids(botId))).status).toBe(404);
    expect((await deleteBrickRoute(call('DELETE', `/api/bricks/${botId}`), ids(botId))).status).toBe(404);
  });

  it('lets someone who runs it change what the team shares, and nothing of the holder’s', async () => {
    const botId = await newBrick();
    await join(botId, omar, 'runs');
    as(omar);
    const saved = await patchBrick(call('PATCH', `/api/bricks/${botId}`, { name: 'Studio Brick', chatInstructions: 'Be brief' }), ids(botId));
    expect(saved.status).toBe(200);
    expect(await prisma.bot.findUniqueOrThrow({ where: { id: botId }, select: { name: true, chatInstructions: true } })).toEqual({ name: 'Studio Brick', chatInstructions: 'Be brief' });
    for (const theirs of [{ enabled: false }, { aiProviderRef: keyId }, { behaviorType: 'patrol' }]) {
      expect((await patchBrick(call('PATCH', `/api/bricks/${botId}`, theirs), ids(botId))).status).toBe(400);
    }
    expect((await deleteBrickRoute(call('DELETE', `/api/bricks/${botId}`), ids(botId))).status).toBe(404);
    // And nobody takes the holder out or steps them down
    await expect(removePerson(botId, omar.id, sara.uuid)).rejects.toMatchObject({ code: 'holder' });
    await expect(changePart(botId, omar.id, sara.uuid, 'uses')).rejects.toMatchObject({ code: 'holder' });
  });

  it('adds only friends and people in the adder’s universes', async () => {
    const botId = await newBrick();
    await expect(invite(botId, sara.id, { people: [{ uuid: omar.uuid, part: 'uses' }, { uuid: stranger.uuid, part: 'uses' }] })).rejects.toMatchObject({ code: 'unknown_person' });
    expect(await prisma.brickMember.count({ where: { botId } })).toBe(0);
    const offered = await candidates(botId, sara.id);
    expect(offered.people.map((one) => one.name)).toEqual(['lina', 'omar']);
    expect(offered.universes).toEqual([{ universeId, name: 'Sunset Studio' }]);
    as(stranger);
    expect((await addPeople(call('POST', `/api/bricks/${botId}/people`, { people: [{ uuid: stranger.uuid, part: 'runs' }] }), ids(botId))).status).toBe(404);
  });

  it('gives a member their own chat: Universe AI, never the holder’s key', async () => {
    const botId = await newBrick();
    await prisma.bot.update({ where: { id: botId }, data: { aiProviderRef: keyId } });
    expect(await credentialsForBot(botId, { asker: omar.uuid })).toMatchObject({ status: 404 });
    await join(botId, omar, 'uses');
    const served = await credentialsForBot(botId, { asker: omar.uuid });
    expect(served).toMatchObject({ status: 200, body: { source: 'universe-ai', forOthers: true, member: { part: 'uses', holderName: 'sara' } } });
    expect(JSON.stringify(served)).not.toContain('key-model');
    const own = await credentialsForBot(botId, { asker: sara.uuid });
    expect(own).toMatchObject({ status: 200, body: { source: 'own-key' } });
    expect(own.status === 200 && 'forOthers' in own.body).toBe(false);
  });

  it('has the holder’s Apps ask first once someone else has been in it', async () => {
    const botId = await newBrick();
    const chosen = {
      settings: { looksUp: 'rightAway', makesNew: 'rightAway', changesThings: 'rightAway', deletesOrSends: 'off' },
      tools: [{ heading: 'changesThings', setting: 'rightAway' }, { heading: 'looksUp', setting: 'rightAway' }],
    };
    expect(await askFirstWhenShared(botId, chosen)).toEqual(chosen);
    await join(botId, omar, 'runs');
    expect(await askFirstWhenShared(botId, chosen)).toEqual({
      settings: { looksUp: 'rightAway', makesNew: 'rightAway', changesThings: 'asksFirst', deletesOrSends: 'off' },
      tools: [{ heading: 'changesThings', setting: 'asksFirst' }, { heading: 'looksUp', setting: 'rightAway' }],
    });
    // Still so after they are gone: what they wrote may still be there
    await removePerson(botId, sara.id, omar.uuid);
    expect((await askFirstWhenShared(botId, chosen)).settings.changesThings).toBe('asksFirst');
  });

  it('ends access at once when someone is removed, and says why', async () => {
    const botId = await newBrick();
    await join(botId, omar, 'uses');
    await prisma.brickMet.create({ data: { botId, userId: omar.id, metAt: new Date(), lastMetAt: new Date() } });
    await removePerson(botId, sara.id, omar.uuid);
    expect(await activeMember(botId, omar.id)).toBeNull();
    expect(await dm(botId, omar)).toMatchObject({ allowed: false, reason: 'You’re no longer in Social Brick. This chat is still yours to read.' });
    expect(await credentialsForBot(botId, { asker: omar.uuid })).toMatchObject({ status: 404 });
    const theirs = await sharedWithMe(omar.id);
    expect(theirs.former).toContainEqual(expect.objectContaining({ id: botId, name: 'Social Brick' }));
    expect(theirs.shared.map((one) => one.id)).not.toContain(botId);
    // Removed is removed: only being added by name brings them back
    await invite(botId, sara.id, { people: [], universeId });
    expect((await sharedWithMe(omar.id)).invites.find((one) => one.id === botId)).toBeUndefined();
    await expect(answerInvite(botId, omar.id, true)).rejects.toMatchObject({ code: 'not_found' });
    await join(botId, omar, 'uses');
    expect((await dm(botId, omar))!.allowed).toBe(true);
  });

  it('offers it to everyone in a universe, to use, and follows who is in that universe', async () => {
    const botId = await newBrick();
    await invite(botId, sara.id, { people: [], universeId });
    expect((await sharedWithMe(lina.id)).invites.find((one) => one.id === botId)).toMatchObject({ part: 'uses', universe: 'Sunset Studio' });
    expect((await sharedWithMe(stranger.id)).invites.find((one) => one.id === botId)).toBeUndefined();
    await answerInvite(botId, lina.id, true);
    await answerInvite(botId, omar.id, false);
    expect(await activeMember(botId, lina.id)).toEqual({ part: 'uses' });
    expect((await sharedWithMe(omar.id)).invites.find((one) => one.id === botId)).toBeUndefined();

    await prisma.universeMember.delete({ where: { universeId_userId: { universeId, userId: lina.id } } });
    expect(await activeMember(botId, lina.id)).toBeNull();
    expect((await dm(botId, lina))!.allowed).toBe(false);
    await prisma.universeMember.create({ data: { universeId, userId: lina.id } });
    expect(await activeMember(botId, lina.id)).toEqual({ part: 'uses' });

    await removeTeam(botId, sara.id, universeId);
    expect(await activeMember(botId, lina.id)).toBeNull();
    expect((await sharedWithMe(omar.id)).invites.find((one) => one.id === botId)).toBeUndefined();
  });

  it('is never left with nobody running it', async () => {
    const botId = await newBrick();
    await join(botId, omar, 'uses');
    as(sara);
    const alone = await leaveRoute(call('POST', `/api/bricks/${botId}/leave`, {}), ids(botId));
    expect(alone.status).toBe(409);
    expect(await alone.json()).toMatchObject({ code: 'needs_successor' });
    expect((await peopleView(botId, sara.id)).needsSuccessor).toBe(true);
    expect(await holderOf(botId)).toBe(sara.id);
    await expect(leaveBrick(botId, sara.id, stranger.uuid)).rejects.toMatchObject({ code: 'unknown_person' });
  });

  it('hands it on with nothing of the holder’s on it', async () => {
    const botId = await newBrick();
    await join(botId, omar, 'runs');
    await join(botId, lina, 'uses');
    await prisma.bot.update({ where: { id: botId }, data: { aiProviderRef: keyId, aiModel: 'key-model' } });
    await prisma.botMcpServer.create({ data: { botId, name: 'instagram', serverUrl: 'https://apps.example.test/mcp' } });
    await prisma.brickMet.create({ data: { botId, userId: stranger.id, metAt: new Date(), lastMetAt: new Date() } });

    await leaveBrick(botId, sara.id);

    expect(await holderOf(botId)).toBe(omar.id);
    const after = await prisma.bot.findUniqueOrThrow({ where: { id: botId }, select: { aiProviderRef: true, aiModel: true } });
    expect(after).toEqual({ aiProviderRef: UNIVERSE_AI_REF, aiModel: null });
    expect(await prisma.botMcpServer.count({ where: { botId } })).toBe(0);
    expect(await prisma.brickMet.count({ where: { botId } })).toBe(0);
    expect(await activeMember(botId, sara.id)).toBeNull();
    expect((await dm(botId, sara))!.allowed).toBe(false);
    expect((await dm(botId, omar))!.allowed).toBe(true);
    expect(await activeMember(botId, lina.id)).toEqual({ part: 'uses' });
    const view = await peopleView(botId, omar.id);
    expect(view.people.map((one) => [one.name, one.part, one.holder])).toEqual([['omar', 'runs', true], ['lina', 'uses', false]]);
    as(omar);
    const list = await (await listBricks(call('GET', '/api/bricks'))).json();
    expect(list.bricks.map((one: { id: string }) => one.id)).toContain(botId);
  });

  it('is not handed on while it has a computer with the holder’s things on it', async () => {
    const botId = await newBrick();
    await join(botId, omar, 'runs');
    await prisma.brickComputer.create({ data: { botId } });
    await expect(leaveBrick(botId, sara.id)).rejects.toMatchObject({ code: 'has_computer', status: 409 });
    expect(await holderOf(botId)).toBe(sara.id);
    await prisma.brickComputer.delete({ where: { botId } });
  });

  it('lets only one of two leave when both leaving would leave nobody', async () => {
    const botId = await newBrick();
    await join(botId, omar, 'runs');
    const results = await Promise.allSettled([leaveBrick(botId, sara.id), leaveBrick(botId, omar.id)]);
    const holder = await holderOf(botId);
    // Whichever went first, somebody still holds it and is not listed as gone
    expect([sara.id, omar.id]).toContain(holder);
    expect(await prisma.brickMember.count({ where: { botId, userId: holder!, state: 'left' } })).toBe(0);
    expect(results.some((one) => one.status === 'fulfilled')).toBe(true);
  });

  describe('by asking', () => {
    const token = process.env.BOT_SERVICE_TOKEN;
    beforeAll(() => {
      process.env.BOT_SERVICE_TOKEN = `service-${tag}`;
    });
    afterAll(() => {
      process.env.BOT_SERVICE_TOKEN = token;
    });
    const service = (method: string, url: string, body?: unknown) =>
      new NextRequest(`http://localhost${url}`, {
        method,
        headers: { 'content-type': 'application/json', authorization: `Bearer service-${tag}` },
        ...(body === undefined ? {} : { body: JSON.stringify(body) }),
      });
    const change = async (viaBotId: string, person: Person, body: Record<string, unknown>) => {
      const response = await changeTeamRoute(service('POST', `/api/bots/${viaBotId}/team`, { userId: person.uuid, ...body }), ids(viaBotId));
      return { status: response.status, body: await response.json() };
    };

    it('makes a Brick and invites the people in one go, and nobody else gets in', async () => {
      const mine = await newBrick(`My own ${tag}`);
      const made = await change(mine, sara, {
        newBrick: { name: `Insta ${tag}`, chatInstructions: 'Drafts posts.' },
        invite: { people: [{ uuid: omar.uuid, part: 'runs' }, { uuid: lina.uuid, part: 'uses' }] },
      });
      expect(made.body.done).toEqual([{ step: 'make' }, { step: 'invite' }]);
      const rows = await prisma.brickMember.findMany({ where: { botId: made.body.brickId }, select: { userId: true, state: true, part: true } });
      expect(rows).toHaveLength(2);
      expect(rows.every((row) => row.state === 'invited')).toBe(true);
      // The same name again makes nothing and invites nobody
      const again = await change(mine, sara, { newBrick: { name: `Insta ${tag}` }, invite: { people: [{ uuid: omar.uuid, part: 'runs' }] } });
      expect(again.body).toMatchObject({ done: [], failed: [{ step: 'make', code: 'name_taken' }] });
    });

    it('checks the person asking on every step, whatever Brick they ask through', async () => {
      const botId = await newBrick();
      await join(botId, omar, 'uses');
      // Someone who only uses it, asking through their chat with it
      const tried = await change(botId, omar, {
        brickId: botId,
        settings: { name: 'Taken over' },
        invite: { people: [{ uuid: lina.uuid, part: 'runs' }] },
        remove: [sara.uuid],
      });
      expect(tried.body.done).toEqual([]);
      expect(tried.body.failed.map((one: { code: string }) => one.code)).toEqual(['not_allowed', 'not_allowed', 'not_allowed']);
      expect((await prisma.bot.findUniqueOrThrow({ where: { id: botId } })).name).toBe('Social Brick');
      // They may still take themselves out
      expect((await change(botId, omar, { brickId: botId, leave: {} })).body.done).toEqual([{ step: 'leave' }]);
      // And after that their chat with it can ask nothing
      expect((await change(botId, omar, { brickId: botId, leave: {} })).status).toBe(404);
      // A stranger's chat with someone's Brick is nothing to ask from
      expect((await change(botId, stranger, { brickId: botId, leave: {} })).status).toBe(404);
    });

    it('tells a runner who is in it and who can be added, and someone who uses it no instructions', async () => {
      const botId = await newBrick();
      await prisma.bot.update({ where: { id: botId }, data: { chatInstructions: 'Secret sauce' } });
      await join(botId, omar, 'uses');
      const read = async (person: Person, query: string) =>
        (await readTeamRoute(service('GET', `/api/bots/${botId}/team?userId=${person.uuid}${query}`), ids(botId))).json();
      const byRunner = await read(sara, `&brickId=${botId}&find=lin`);
      expect(byRunner.brick.chatInstructions).toBe('Secret sauce');
      expect(byRunner.found.people.map((one: { uuid: string }) => one.uuid)).toEqual([lina.uuid]);
      const byUser = await read(omar, `&brickId=${botId}&find=lin`);
      expect(byUser.brick.you).toBe('uses');
      expect(byUser.brick.chatInstructions).toBeNull();
      expect(byUser.found).toBeUndefined();
    });
  });
});
