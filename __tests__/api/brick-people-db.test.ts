/**
 * A Brick a team shares, step 1, against a real database: who gets in, what they get, and what ends it. Somebody always
 * runs it; a hand-over takes the holder's things off first; a member is served like anyone who is not the holder. Runs only
 * with ROLES_DB_TEST=yes and a DATABASE_URL to a migrated throwaway database:
 *
 *   ROLES_DB_TEST=yes DATABASE_URL=postgres://... npx jest __tests__/api/brick-people-db.test.ts
 */
import { createHash, randomUUID } from 'node:crypto';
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
  changeSettings,
  instructionsNote,
  instructionsTold,
  readSettings,
  answerHandOver,
  candidates,
  changePart,
  invite,
  keepHolding,
  leaveBrick,
  peopleView,
  removePerson,
  setMyKey,
  sharedBricksToHandOn,
  removeTeam,
  sharedWithMe,
} from '@/lib/brick-members';
import { listAiKeys } from '@/lib/ai-keys';
import { gitHubJudgeFor } from '@/lib/github/judge';
import { grantToBrick } from '@/lib/app-connections';
import { allowMet, revokeMet } from '@/lib/brick-met';
import { GET as myMemory } from '@/app/api/bots/[id]/my-memory/route';
import { GET as listBricks } from '@/app/api/bricks/route';
import { PATCH as patchBrick, GET as getBrick, DELETE as deleteBrickRoute } from '@/app/api/bricks/[id]/route';
import { POST as addPeople } from '@/app/api/bricks/[id]/people/route';
import { POST as leaveRoute } from '@/app/api/bricks/[id]/leave/route';
import { GET as readTeamRoute, POST as changeTeamRoute } from '@/app/api/bots/[id]/team/route';
import { botHearing } from '@/lib/voice-note-hearing';
import { memberUsage } from '@/lib/meter-usage';
import { POST as healthRoute } from '@/app/api/bots/[id]/ai-health/route';
import { askForMore, openRequestFor } from '@/lib/meter-requests';
import { checkReplyAllowance } from '@/lib/reply-limits';
import { reserveVoiceNote } from '@/lib/voice-note-turns';
import { saveMeterSettings } from '@/lib/meter';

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
const seen = (text: string) => createHash('sha256').update(text).digest('hex');
const holderOf = async (botId: string) => (await prisma.bot.findUniqueOrThrow({ where: { id: botId }, select: { ownerId: true } })).ownerId;
/** `person` is asked by Sara and joins. */
const join = async (botId: string, person: Person, part: 'runs' | 'uses') => {
  await invite(botId, sara.id, { people: [{ uuid: person.uuid, part }] });
  await answerInvite(botId, person.id, true);
};

run('a Brick a team shares, in a real database', () => {
  beforeAll(async () => {
    process.env.ENCRYPTION_KEY ??= 'a'.repeat(64);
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

  it('puts no invitation from someone they blocked in front of a person, and tells nobody', async () => {
    const botId = await newBrick('Blocked');
    await invite(botId, sara.id, { people: [{ uuid: omar.uuid, part: 'uses' }], universeId });
    const invited = async (who: Person) => (await sharedWithMe(who.id)).invites.some((one) => one.id === botId);
    const [user1Id, user2Id] = sara.id < lina.id ? [sara.id, lina.id] : [lina.id, sara.id];
    try {
      expect(await invited(omar)).toBe(true);
      expect(await invited(lina)).toBe(true);
      // Omar blocked Sara from a card; Lina blocked them on the People list, after the Brick was shared
      await prisma.playerBlock.create({ data: { blockerId: omar.id, blockedId: sara.id, kind: 'requests' } });
      await prisma.friendship.create({ data: { user1Id, user2Id, requestedById: lina.id, status: 'blocked' } });
      expect(await invited(omar)).toBe(false);
      expect(await invited(lina)).toBe(false);
      // To Sara it still reads as asked
      expect((await peopleView(botId, sara.id)).people.find((one) => one.uuid === omar.uuid)).toMatchObject({ invited: true });
      await prisma.playerBlock.deleteMany({ where: { blockerId: omar.id } });
      expect(await invited(omar)).toBe(true);
    } finally {
      await prisma.playerBlock.deleteMany({ where: { blockerId: omar.id } });
      await prisma.friendship.deleteMany({ where: { user1Id, user2Id } });
    }
  });

  it('names who offered through the universe it shows, and keeps "Not now" for a newer offer too', async () => {
    const botId = await newBrick('Two offers');
    const second = await prisma.universe.create({
      data: { slug: `lab-${tag}`, name: 'Night Lab', ownerId: lina.id, members: { create: [{ userId: omar.id }, { userId: sara.id }] } },
    });
    const offered = async () => (await sharedWithMe(omar.id)).invites.filter((one) => one.id === botId).map((one) => [one.invitedBy, one.universe]);
    try {
      await join(botId, lina, 'runs');
      await invite(botId, sara.id, { people: [], universeId });
      expect(await offered()).toEqual([['sara', 'Sunset Studio']]);
      await answerInvite(botId, omar.id, false);
      expect(await offered()).toEqual([]);

      await invite(botId, lina.id, { people: [], universeId: second.id });
      expect(await offered()).toEqual([['lina', 'Night Lab']]);
      await answerInvite(botId, omar.id, false);
      expect(await offered()).toEqual([]);
      expect(await prisma.brickMember.findUniqueOrThrow({ where: { botId_userId: { botId, userId: omar.id } } })).toMatchObject({ state: 'declined', universeId: second.id, invitedById: lina.id });
      // The same answer again changes nothing
      await answerInvite(botId, omar.id, false);

      // Offered through both, with the older one from someone they blocked: the other one is the card, and the one joined
      await prisma.brickMember.delete({ where: { botId_userId: { botId, userId: omar.id } } });
      await prisma.playerBlock.create({ data: { blockerId: omar.id, blockedId: sara.id, kind: 'requests' } });
      expect(await offered()).toEqual([['lina', 'Night Lab']]);
      await answerInvite(botId, omar.id, true);
      expect(await prisma.brickMember.findUniqueOrThrow({ where: { botId_userId: { botId, userId: omar.id } } })).toMatchObject({ state: 'joined', universeId: second.id, invitedById: lina.id });
      // An old card's "Not now" does not take them out
      await expect(answerInvite(botId, omar.id, false)).rejects.toMatchObject({ code: 'not_found' });
      expect(await activeMember(botId, omar.id)).toBeTruthy();
    } finally {
      await prisma.playerBlock.deleteMany({ where: { blockerId: omar.id } });
      await prisma.universe.delete({ where: { id: second.id } });
      // Gone, so it does not count against how many Bricks Sara may make in an hour in the tests after this one
      await prisma.bot.delete({ where: { id: botId } });
    }
  });

  it('hears a teammate’s voice note on their own allowance while no key is lent for them, and checks their replies first', async () => {
    const botId = await newBrick('Ears');
    await join(botId, omar, 'uses');
    const listening = [{ id: 'stt', kind: 'recognition' }];
    const defaults = (await prisma.voiceProvider.findMany({ where: { ownerId: null, defaultRecognition: true }, select: { id: true } })).map((row) => row.id);
    await prisma.voiceProvider.updateMany({ where: { id: { in: defaults } }, data: { defaultRecognition: false } });
    // The month's speech Limits are wide open, so only the reply allowance can stop the note
    const meter = await prisma.appSetting.findUnique({ where: { key: 'meter' }, select: { value: true } });
    await saveMeterSettings({ speechCeilingSeconds: 1_000_000_000, speechMemberCeilingSeconds: 100_000_000 }, sara.id);
    const server = await prisma.voiceProvider.create({ data: { adapter: 'soniox', name: `Ears server ${tag}`, recognition: true, enabled: true, apiKeyEncrypted: 'iv:tag:ua', defaultRecognition: true, models: listening } });
    const hers = await prisma.voiceProvider.create({ data: { adapter: 'soniox', name: `Ears Sara ${tag}`, recognition: true, enabled: true, apiKeyEncrypted: 'iv:tag:sara', ownerId: sara.id, models: listening } });
    try {
      await prisma.botVoiceRevision.create({
        data: { botId, number: 1, profile: { recognition: { providerId: hers.id, model: 'stt' }, speech: { providerId: server.id, model: 'tts', voiceId: 'v' }, expression: 'natural', language: { mode: 'follow' } } },
      });
      await prisma.bot.update({ where: { id: botId }, data: { voiceRevision: 1 } });
      const adapters = new Set(['soniox']);
      expect((await botHearing(botId, adapters)).payer).toBe('owner');
      expect(await botHearing(botId, adapters, { others: { universeIds: [] } })).toMatchObject({ payer: 'universe-ai', provider: { id: server.id } });

      // The bot server asks as for the holder ("own-key"); the teammate's note is still Universe AI's, on their allowance
      const note = () => reserveVoiceNote({ scope: 'bot', botId, userId: omar.uuid, isGuest: false, clientTurnId: randomUUID(), contentHash: randomUUID(), seconds: 5, adapters: ['soniox'], source: 'own-key' });
      // Their ask for more is over once a note of theirs is taken
      await askForMore(omar.id, new Date(), 'replies');
      const first = await note();
      expect(first).toEqual(expect.objectContaining({ ok: true }));
      expect(await openRequestFor(omar.id, 'replies')).toBeNull();
      expect(await prisma.voiceNoteTurn.findFirstOrThrow({ where: { botId } })).toMatchObject({ payer: 'universe-ai', replySource: 'universe-ai', providerId: server.id });

      // With none of their replies left, the note is not heard at all
      await prisma.botsAiUsage.createMany({ data: Array.from({ length: 200 }, () => ({ botId, providerId: serverProviderId, talkedPersonId: omar.id, talkedUserId: omar.uuid })) });
      await askForMore(omar.id, new Date(), 'replies');
      expect(await note()).toMatchObject({ ok: false, reason: 'reply-limit' });
      // A refused note closes nothing
      expect(await openRequestFor(omar.id, 'replies')).not.toBeNull();
      expect(await prisma.voiceNoteTurn.count({ where: { botId, payer: 'owner' } })).toBe(0);

      // On a key of their own the allowance does not count: working, or down and set to stop (the reply then rests, never "Ask for more")
      await prisma.botsAiProvider.create({ data: { providerId: `key-omar-ears-${tag}`, name: 'Omar ears', type: 'openai', enabled: true, ownerId: omar.id, model: 'm' } });
      await setMyKey(botId, omar.id, `key-omar-ears-${tag}`);
      for (const down of [{}, { downSince: new Date(), healthCheckedAt: new Date(), ifDown: 'stop' }]) {
        await prisma.botsAiProvider.update({ where: { providerId: `key-omar-ears-${tag}` }, data: down });
        const heard = await note();
        expect(heard).toMatchObject({ ok: true });
        expect(await prisma.voiceNoteTurn.findFirstOrThrow({ where: { botId }, orderBy: { createdAt: 'desc' } })).toMatchObject({ replySource: 'own-key' });
      }
      // Down and set to let Universe AI stand in: their allowance counts again
      await prisma.botsAiProvider.update({ where: { providerId: `key-omar-ears-${tag}` }, data: { ifDown: 'universe-ai' } });
      expect(await note()).toMatchObject({ ok: false, reason: 'reply-limit' });
    } finally {
      await prisma.botsAiUsage.deleteMany({ where: { botId } });
      await prisma.voiceNoteTurn.deleteMany({ where: { botId } });
      await prisma.botsAiProvider.deleteMany({ where: { providerId: `key-omar-ears-${tag}` } });
      await prisma.voiceProvider.deleteMany({ where: { id: { in: [server.id, hers.id] } } });
      await prisma.voiceProvider.updateMany({ where: { id: { in: defaults } }, data: { defaultRecognition: true } });
      if (meter) await prisma.appSetting.update({ where: { key: 'meter' }, data: { value: meter.value as never } });
      else await prisma.appSetting.deleteMany({ where: { key: 'meter' } });
    }
  });

  it('tells the others once when someone changes what it is told to do, and the holder what changed', async () => {
    const botId = await newBrick('Told');
    await join(botId, omar, 'runs');
    await join(botId, lina, 'uses');
    expect(await instructionsNote(botId, lina.id)).toBeNull();
    await changeSettings(botId, omar.id, { chatInstructions: 'Talk like a pirate' });

    const note = (await instructionsNote(botId, lina.id))!;
    expect(note.line).toBe('omar changed my instructions since we last talked.');
    expect(await instructionsNote(botId, omar.id)).toBeNull(); // they did it
    expect((await checkBotAccess({ botId, action: 'dm', roomUrl: null, person: { signedIn: true, identifier: lina.email } }))!.note).toEqual(note);
    await instructionsTold(botId, lina.id, new Date(note.at));
    expect(await instructionsNote(botId, lina.id)).toBeNull();
    expect(await prisma.userNotice.findFirstOrThrow({ where: { userId: sara.id, kind: 'brick-instructions', dedupeKey: { contains: botId } } })).toMatchObject({
      title: 'omar changed what Told is told to do', body: 'Was: nothing\n\nNow: Talk like a pirate',
    });

    // Saving the same words again is no change
    await changeSettings(botId, omar.id, { chatInstructions: '  Talk like a pirate ' });
    expect(await instructionsNote(botId, lina.id)).toBeNull();
    // Longer than a Brick takes is refused, and nothing changes
    await expect(changeSettings(botId, omar.id, { chatInstructions: 'x'.repeat(4001) })).rejects.toMatchObject({ code: 'too_long' });
    expect((await readSettings(botId, sara.id)).chatInstructions).toBe('Talk like a pirate');
  });

  it('offers someone in it who ran out another way on, never the holder’s key', async () => {
    const botId = await newBrick('Ran out');
    await join(botId, omar, 'uses');
    await prisma.botsAiUsage.createMany({ data: Array.from({ length: 200 }, () => ({ botId, providerId: serverProviderId, talkedPersonId: omar.id, talkedUserId: omar.uuid })) });
    try {
      expect(await checkReplyAllowance(botId, { userId: omar.uuid, isGuest: false, source: 'universe-ai' })).toMatchObject({ allowed: false, who: 'member', team: true });
      await askForMore(omar.id, new Date(), 'replies');
    } finally {
      await prisma.botsAiUsage.deleteMany({ where: { botId } });
    }
    // Once they are answered again, the ask is over
    expect(await checkReplyAllowance(botId, { userId: omar.uuid, isGuest: false, source: 'universe-ai' })).toEqual({ allowed: true });
    expect(await openRequestFor(omar.id, 'replies')).toBeNull();
  });

  it('names the Bricks a holder has to hand on before their account could be deleted', async () => {
    const botId = await newBrick('Kept');
    const ids = async () => (await sharedBricksToHandOn(sara.id)).map((brick) => brick.id);
    expect(await ids()).not.toContain(botId);
    await join(botId, omar, 'uses');
    expect(await ids()).toContain(botId);
    await removePerson(botId, sara.id, omar.uuid);
    expect(await ids()).not.toContain(botId);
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

  it('sets the holder’s Apps to ask first when someone first joins, and leaves what the holder then chooses', async () => {
    const botId = await newBrick();
    const connection = await prisma.appConnection.create({ data: { ownerId: sara.id, name: 'Tracker', serverUrl: 'https://tracker.example/mcp' } });
    const grant = await prisma.botMcpServer.create({
      data: { botId, name: 'tracker', serverUrl: 'https://tracker.example/mcp', connectionId: connection.id, changeSetting: 'rightAway', deleteSendSetting: 'off', tools: { create: [{ name: 'edit', fingerprint: 'a', heading: 'changesThings', setting: 'rightAway' }, { name: 'read', fingerprint: 'b', heading: 'looksUp', setting: 'rightAway' }] } },
    });
    const now = async () => {
      const row = await prisma.botMcpServer.findUniqueOrThrow({ where: { id: grant.id }, include: { tools: { orderBy: { name: 'asc' } } } });
      return { change: row.changeSetting, send: row.deleteSendSetting, look: row.lookUpSetting, edit: row.tools[0].setting, read: row.tools[1].setting };
    };
    await join(botId, omar, 'runs');
    expect(await now()).toEqual({ change: 'asksFirst', send: 'off', look: 'rightAway', edit: 'asksFirst', read: 'rightAway' });
    // It is an ordinary setting: the holder sets it back, and someone else joining leaves it so
    await prisma.botMcpServer.update({ where: { id: grant.id }, data: { changeSetting: 'rightAway' } });
    await join(botId, lina, 'uses');
    expect((await now()).change).toBe('rightAway');
    await prisma.appConnection.delete({ where: { id: connection.id } });
  });

  it('ends access at once when someone is removed, and says why', async () => {
    const botId = await newBrick();
    await join(botId, omar, 'uses');
    await prisma.brickMet.create({ data: { botId, userId: omar.id, metAt: new Date(), lastMetAt: new Date() } });
    await removePerson(botId, sara.id, omar.uuid);
    expect(await activeMember(botId, omar.id)).toBeNull();
    expect(await dm(botId, omar)).toMatchObject({ allowed: false, reason: 'You can no longer use Social Brick. This chat is still yours to read.' });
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

  it('answers everyone it talks to on a lent key, members included, only where it is lent', async () => {
    const botId = await newBrick(`Homed ${tag}`);
    await prisma.bot.update({ where: { id: botId }, data: { aiProviderRef: keyId } });
    const owner = await prisma.universe.findUniqueOrThrow({ where: { id: universeId }, select: { slug: true } });
    const world = await prisma.world.create({ data: { universeId, slug: `w-${botId}`, name: 'World' } });
    const room = await prisma.room.create({ data: { worldId: world.id, slug: 'lobby', name: 'Lobby' } });
    const roomUrl = `http://play.example/@/${owner.slug}/${world.slug}/lobby`;
    const elsewhere = await prisma.universe.create({ data: { slug: `away-${botId}`, name: 'Away', ownerId: lina.id, isPublic: true } });
    const awayWorld = await prisma.world.create({ data: { universeId: elsewhere.id, slug: 'w', name: 'World', isPublic: true } });
    const awayRoom = await prisma.room.create({ data: { worldId: awayWorld.id, slug: 'hall', name: 'Hall', isPublic: true } });
    const awayUrl = `http://play.example/@/${elsewhere.slug}/w/hall`;
    const served = (asker: Person, where: { roomUrl?: string; nearby?: boolean } = {}) => credentialsForBot(botId, { asker: asker.uuid, ...where });
    const onKey = { status: 200, body: { source: 'own-key' } };
    const onOwn = { status: 200, body: { source: 'universe-ai' } };
    try {
      await prisma.brickHome.create({ data: { botId, roomId: room.id, placedById: sara.id } });
      await join(botId, omar, 'uses');
      // Nothing lent: their own allowance
      expect(await served(omar)).toMatchObject(onOwn);

      await prisma.aiKeyLend.create({ data: { providerId: keyId, universeId } });
      expect(await served(stranger)).toMatchObject(onKey);
      expect(await served(omar)).toMatchObject({ status: 200, body: { source: 'own-key', forOthers: true, member: { part: 'uses' } } });
      expect(await served(omar, { roomUrl, nearby: true })).toMatchObject(onKey);
      // Banned from that universe: still in the Brick, on their own allowance
      const ban = await prisma.ban.create({ data: { userId: omar.id, universeId } });
      expect(await served(omar)).toMatchObject(onOwn);
      expect(await served(omar, { roomUrl, nearby: true })).toMatchObject(onOwn);
      await prisma.ban.delete({ where: { id: ban.id } });
      // Said nearby with no room known: no lend can be judged
      expect(await served(omar, { nearby: true })).toMatchObject(onOwn);
      // Said in a room the Brick is not in: never taken as said where the key is lent
      expect(await served(omar, { roomUrl: awayUrl, nearby: true })).toMatchObject(onOwn);
      // A visitor is held to the same: no room known, or banned from that universe, and no lend answers them
      expect(await served(stranger, { roomUrl, nearby: true })).toMatchObject(onKey);
      expect(await served(stranger, { nearby: true })).toMatchObject(onOwn);
      const barred = await prisma.ban.create({ data: { userId: stranger.id, universeId } });
      expect(await served(stranger)).toMatchObject(onOwn);
      expect(await served(stranger, { roomUrl, nearby: true })).toMatchObject(onOwn);
      await prisma.ban.delete({ where: { id: barred.id } });
      // Met where the key is lent, then said nearby in a room the Brick is not in: the place they met it answers nothing
      await prisma.brickMet.create({ data: { botId, userId: stranger.id, roomId: room.id, metAt: new Date(), lastMetAt: new Date(), dmAt: new Date() } });
      expect(await served(stranger, { roomUrl: awayUrl, nearby: true })).toMatchObject(onOwn);
      await prisma.brickMet.deleteMany({ where: { botId } });

      // Walking with its holder in a universe the key is not lent to, still shared with everyone in the one it is lent to
      await prisma.brickHome.deleteMany({ where: { botId } });
      await prisma.brickTeam.create({ data: { botId, universeId } });
      await prisma.brickVisit.create({ data: { userId: sara.id, botId, roomId: awayRoom.id } });
      expect(await served(omar, { roomUrl: awayUrl, nearby: true })).toMatchObject(onOwn);
      // A direct message is not said in that room
      expect(await served(omar, { roomUrl: awayUrl })).toMatchObject(onKey);
      await prisma.brickVisit.deleteMany({ where: { botId } });

      // Neither living nor shared in the universe the key is lent to: nothing ties this chat to it
      await prisma.brickTeam.deleteMany({ where: { botId } });
      expect(await served(omar)).toMatchObject(onOwn);

      // A key that stops does what its owner set for it, for everyone on it: "Stop replying" rests, "Use Universe AI" carries on
      await prisma.brickHome.create({ data: { botId, roomId: room.id, placedById: sara.id } });
      await prisma.botsAiProvider.update({ where: { providerId: keyId }, data: { downSince: new Date(), healthCheckedAt: new Date(), ifDown: 'stop' } });
      expect(await served(stranger)).toMatchObject({ status: 200, body: { source: 'resting' } });
      expect(await served(omar)).toMatchObject({ status: 200, body: { source: 'resting' } });
      await prisma.botsAiProvider.update({ where: { providerId: keyId }, data: { ifDown: 'universe-ai' } });
      expect(await served(omar)).toMatchObject(onOwn);
    } finally {
      await prisma.botsAiProvider.update({ where: { providerId: keyId }, data: { downSince: null, healthCheckedAt: null, ifDown: 'universe-ai' } });
      await prisma.aiKeyLend.deleteMany({ where: { providerId: keyId } });
      await prisma.brickHome.deleteMany({ where: { botId } });
      await prisma.brickVisit.deleteMany({ where: { botId } });
      await prisma.universe.delete({ where: { id: elsewhere.id } });
      await prisma.world.delete({ where: { id: world.id } });
    }
  });

  it('answers a teammate on the lend that also covers the key picked for images', async () => {
    const botId = await newBrick(`Lent eyes ${tag}`);
    const eyes = `key-eyes-${tag}`;
    const club = await prisma.universe.create({ data: { slug: `club-${botId}`, name: 'Club', ownerId: lina.id, members: { create: [{ userId: omar.id }] } } });
    try {
      await prisma.botsAiProvider.create({ data: { providerId: eyes, name: 'Sara eyes', type: 'openai', enabled: true, ownerId: sara.id, model: 'gpt-4o', supportsVision: true } });
      await prisma.bot.update({ where: { id: botId }, data: { aiProviderRef: keyId, behaviorConfig: { vision: { choice: 'another', keyId: eyes, model: 'gpt-4o' } } } });
      await join(botId, omar, 'uses');
      // Shared with the first before the second
      await prisma.brickTeam.create({ data: { botId, universeId, createdAt: new Date(Date.now() - 60_000) } });
      await prisma.brickTeam.create({ data: { botId, universeId: club.id } });
      // The main key is lent to both; the image key only to the second
      await prisma.aiKeyLend.createMany({ data: [{ providerId: keyId, universeId }, { providerId: keyId, universeId: club.id }, { providerId: eyes, universeId: club.id }] });
      const served = () => credentialsForBot(botId, { asker: omar.uuid });
      expect(await served()).toMatchObject({ status: 200, body: { source: 'own-key', model: 'key-model', vision: { choice: 'another', credentials: { keyOwnerId: sara.id } } } });
      // Not where that would put their replies on a narrower model: the images go unread, the replies stay as they were
      await prisma.aiKeyLend.updateMany({ where: { providerId: keyId, universeId: club.id }, data: { models: ['small-model'] } });
      expect(await served()).toMatchObject({ status: 200, body: { source: 'own-key', model: 'key-model', vision: { choice: 'this', problem: 'key' } } });
    } finally {
      await prisma.aiKeyLend.deleteMany({ where: { providerId: { in: [keyId, eyes] } } });
      await prisma.botsAiProvider.deleteMany({ where: { providerId: eyes } });
      await prisma.universe.delete({ where: { id: club.id } });
    }
  });

  it('hears a teammate’s voice note on the holder’s voice key where it is lent, within that key’s own limits', async () => {
    const botId = await newBrick(`Lent ears ${tag}`);
    await join(botId, omar, 'uses');
    await prisma.brickTeam.create({ data: { botId, universeId } });
    const listening = [{ id: 'stt', kind: 'recognition' }];
    const defaults = (await prisma.voiceProvider.findMany({ where: { ownerId: null, defaultRecognition: true }, select: { id: true } })).map((row) => row.id);
    await prisma.voiceProvider.updateMany({ where: { id: { in: defaults } }, data: { defaultRecognition: false } });
    const meter = await prisma.appSetting.findUnique({ where: { key: 'meter' }, select: { value: true } });
    await saveMeterSettings({ speechCeilingSeconds: 1_000_000_000, speechMemberCeilingSeconds: 100_000_000 }, sara.id);
    const server = await prisma.voiceProvider.create({ data: { adapter: 'soniox', name: `Lent server ${tag}`, recognition: true, enabled: true, apiKeyEncrypted: 'iv:tag:ua', defaultRecognition: true, models: listening } });
    const hers = await prisma.voiceProvider.create({ data: { adapter: 'soniox', name: `Lent Sara ${tag}`, recognition: true, enabled: true, apiKeyEncrypted: 'iv:tag:sara', ownerId: sara.id, models: listening, voiceLimits: { listenMinutesPerDay: 1 } } });
    try {
      await prisma.botVoiceRevision.create({
        data: { botId, number: 1, profile: { recognition: { providerId: hers.id, model: 'stt' }, speech: { providerId: server.id, model: 'tts', voiceId: 'v' }, expression: 'natural', language: { mode: 'follow' } } },
      });
      await prisma.bot.update({ where: { id: botId }, data: { voiceRevision: 1 } });
      await prisma.voiceKeyLend.create({ data: { providerId: hers.id, universeId } });
      const adapters = new Set(['soniox']);
      expect(await botHearing(botId, adapters, { others: { universeIds: [universeId] } })).toMatchObject({ payer: 'owner', provider: { id: hers.id } });

      const note = () => reserveVoiceNote({ scope: 'bot', botId, userId: omar.uuid, isGuest: false, clientTurnId: randomUUID(), contentHash: randomUUID(), seconds: 5, adapters: ['soniox'], source: 'universe-ai' });
      expect(await note()).toMatchObject({ ok: true });
      expect(await prisma.voiceNoteTurn.findFirstOrThrow({ where: { botId } })).toMatchObject({ payer: 'owner', providerId: hers.id, universeKey: universeId });
      // A visitor's note is heard as it always was, on the voice key the holder gave the Brick
      expect(await reserveVoiceNote({ scope: 'bot', botId, userId: stranger.uuid, isGuest: false, clientTurnId: randomUUID(), contentHash: randomUUID(), seconds: 5, adapters: ['soniox'], source: 'own-key' })).toMatchObject({ ok: true });
      expect(await prisma.voiceNoteTurn.findFirstOrThrow({ where: { botId, personKey: `person:${stranger.id}` } })).toMatchObject({ payer: 'owner', providerId: hers.id });

      // The key's own day of listening is for everyone on it
      const today = new Date(new Date().toISOString().slice(0, 10));
      await prisma.voiceListenUse.update({ where: { botId_day: { botId, day: today } }, data: { seconds: 60 } });
      const next = await note();
      expect(next).toMatchObject({ ok: false, reason: 'note-minutes', limit: 'bot' });
    } finally {
      await prisma.voiceNoteTurn.deleteMany({ where: { botId } });
      await prisma.voiceListenUse.deleteMany({ where: { botId } });
      await prisma.voiceProvider.deleteMany({ where: { id: { in: [server.id, hers.id] } } });
      await prisma.voiceProvider.updateMany({ where: { id: { in: defaults } }, data: { defaultRecognition: true } });
      if (meter) await prisma.appSetting.update({ where: { key: 'meter' }, data: { value: meter.value as never } });
      else await prisma.appSetting.deleteMany({ where: { key: 'meter' } });
    }
  });

  it('runs a teammate’s chats on the AI key they choose, and never moves them back to the holder’s by itself', async () => {
    const botId = await newBrick(`Own keys ${tag}`);
    const theirs = `key-omar-${tag}`;
    const server = { status: 200, body: { source: 'universe-ai' } };
    const served = () => credentialsForBot(botId, { asker: omar.uuid });
    const listed = async () => (await peopleView(botId, omar.id)).myKey;
    try {
      await prisma.botsAiProvider.create({ data: { providerId: theirs, name: 'Omar key', type: 'openai', enabled: true, ownerId: omar.id, model: 'omar-model' } });
      await prisma.bot.update({ where: { id: botId }, data: { aiProviderRef: keyId } });
      await join(botId, omar, 'uses');
      await prisma.brickTeam.create({ data: { botId, universeId } });
      await prisma.aiKeyLend.create({ data: { providerId: keyId, universeId } });
      expect(await listed()).toEqual({ chosen: null, gone: false, options: [{ id: theirs, name: 'Omar key' }] });
      expect((await peopleView(botId, sara.id)).myKey).toBeNull();
      expect(await served()).toMatchObject({ body: { source: 'own-key', model: 'key-model', keyOwnerId: sara.id } });

      // Only a member, and only a key of their own
      await expect(setMyKey(botId, sara.id, null)).rejects.toMatchObject({ code: 'holder' });
      await expect(setMyKey(botId, lina.id, null)).rejects.toMatchObject({ code: 'not_found' });
      await expect(setMyKey(botId, omar.id, keyId)).rejects.toMatchObject({ code: 'unknown_key' });
      expect((await setMyKey(botId, omar.id, theirs)).myKey).toMatchObject({ chosen: theirs });
      expect(await served()).toMatchObject({ status: 200, body: { source: 'own-key', model: 'omar-model', keyOwnerId: omar.id, forOthers: true, member: { part: 'uses' } } });
      expect(await credentialsForBot(botId, { asker: sara.uuid })).toMatchObject({ body: { keyOwnerId: sara.id } });

      // A key that is down does what its owner set for it: stop, or their own allowance. Never the holder's key, lent or not
      await prisma.botsAiProvider.update({ where: { providerId: theirs }, data: { downSince: new Date(), healthCheckedAt: new Date(), ifDown: 'stop' } });
      expect(await served()).toMatchObject({ body: { source: 'resting', keyOwnerId: omar.id } });
      await prisma.botsAiProvider.update({ where: { providerId: theirs }, data: { ifDown: 'universe-ai' } });
      expect(await served()).toMatchObject({ body: { source: 'universe-ai', standingInFor: theirs } });
      await prisma.botsAiProvider.delete({ where: { providerId: theirs } });
      expect(await served()).toMatchObject({ body: { source: 'universe-ai', standingInFor: theirs } });
      expect(await listed()).toEqual({ chosen: theirs, gone: true, options: [] });
      await setMyKey(botId, omar.id, null);
      expect(await served()).toMatchObject({ body: { source: 'own-key', keyOwnerId: sara.id } });

      // Removed and asked back: the choice made before does not come back
      await prisma.botsAiProvider.create({ data: { providerId: theirs, name: 'Omar key', type: 'openai', enabled: true, ownerId: omar.id, model: 'omar-model' } });
      await setMyKey(botId, omar.id, theirs);
      await removeTeam(botId, sara.id, universeId);
      await removePerson(botId, sara.id, omar.uuid);
      expect(await served()).not.toMatchObject({ body: { keyOwnerId: omar.id } });
      await join(botId, omar, 'uses');
      expect(await listed()).toMatchObject({ chosen: null });
    } finally {
      await prisma.aiKeyLend.deleteMany({ where: { providerId: keyId } });
      await prisma.botsAiProvider.deleteMany({ where: { providerId: theirs } });
    }
    expect(await served()).toMatchObject(server);
    // Gone again: the hourly limit on new Bricks counts the ones still there
    await prisma.bot.delete({ where: { id: botId } });
  });

  it('shows each person their own replies on each shared Brick, by what paid for them', async () => {
    const botId = await newBrick(`Counted ${tag}`);
    await join(botId, omar, 'uses');
    const row = (talkedPersonId: string, keyOwnerId: string | null, extra: Record<string, unknown> = {}) => ({ botId, providerId: serverProviderId, talkedPersonId, keyOwnerId, ...extra });
    await prisma.botsAiUsage.createMany({
      data: [
        row(omar.id, null),
        row(omar.id, null),
        row(omar.id, sara.id),
        row(omar.id, omar.id),
        row(omar.id, null, { error: true }),
        row(omar.id, null, { timestamp: new Date(Date.now() - 31 * 86_400_000) }),
        row(sara.id, sara.id),
        row(omar.id, null, { channel: 'task' }),
      ],
    });
    const gone = `key-omar-gone-${tag}`;
    await prisma.botsAiProvider.create({ data: { providerId: gone, name: 'Removed later', type: 'openai', enabled: true, ownerId: omar.id, model: 'm' } });
    await prisma.botsAiUsage.create({ data: row(omar.id, omar.id, { providerId: gone }) });
    await prisma.botsAiProvider.delete({ where: { providerId: gone } });
    try {
      expect((await memberUsage(omar.id)).shared).toContainEqual({ id: botId, name: `Counted ${tag}`, replies: { allowance: 2, lent: 1, own: 2 } });
      expect((await memberUsage(sara.id)).shared).toContainEqual({ id: botId, name: `Counted ${tag}`, replies: { allowance: 0, lent: 0, own: 1 } });
      expect((await memberUsage(lina.id)).shared?.some((one) => one.id === botId) ?? false).toBe(false);
    } finally {
      await prisma.botsAiUsage.deleteMany({ where: { botId } });
      await prisma.bot.delete({ where: { id: botId } });
    }
  });

  it('tells a teammate who ran out about their own-key Bricks only when one answers on their key now', async () => {
    const botId = await newBrick(`Ran out ${tag}`);
    await join(botId, omar, 'uses');
    const mine = `key-omar-own-${tag}`;
    const ask = () => checkReplyAllowance(botId, { userId: omar.uuid, source: 'universe-ai' });
    try {
      await ask();
      await prisma.botsAiUsage.createMany({ data: Array.from({ length: 200 }, () => ({ botId, providerId: serverProviderId, talkedPersonId: omar.id, talkedUserId: omar.uuid })) });
      const without = await ask();
      expect(without).toMatchObject({ allowed: false, limit: 'universe-ai', team: true });
      expect(without).not.toHaveProperty('ownKey');
      // A key alone is not a Brick that answers on it
      await prisma.botsAiProvider.create({ data: { providerId: mine, name: 'Unused', type: 'openai', enabled: true, ownerId: omar.id, model: 'm' } });
      expect(await ask()).not.toHaveProperty('ownKey');
      await setMyKey(botId, omar.id, mine);
      expect(await ask()).toMatchObject({ allowed: false, team: true, ownKey: true });
      // On that key they are not stopped at all
      expect(await checkReplyAllowance(botId, { userId: omar.uuid, source: 'own-key' })).toMatchObject({ allowed: true });
      // Down, it answers nothing
      await prisma.botsAiProvider.update({ where: { providerId: mine }, data: { downSince: new Date() } });
      expect(await ask()).not.toHaveProperty('ownKey');
      // Nor does a choice on a Brick they are no longer in, though the row remembers it
      await prisma.botsAiProvider.update({ where: { providerId: mine }, data: { downSince: null } });
      const other = await newBrick(`Ran out other ${tag}`);
      await join(other, omar, 'uses');
      await setMyKey(other, omar.id, mine);
      await setMyKey(botId, omar.id, null);
      // (they came in through a universe the Brick is no longer shared with)
      await prisma.brickMember.update({ where: { botId_userId: { botId: other, userId: omar.id } }, data: { universeId } });
      expect(await ask()).not.toHaveProperty('ownKey');
      await prisma.bot.delete({ where: { id: other } });
    } finally {
      await prisma.botsAiUsage.deleteMany({ where: { botId } });
      await prisma.botsAiProvider.deleteMany({ where: { providerId: mine } });
      await prisma.bot.delete({ where: { id: botId } });
    }
  });

  it('forgets the chosen key when they leave, and offers none on a Brick set to a provider of its own', async () => {
    const botId = await newBrick(`Left ${tag}`);
    const mine = `key-omar-left-${tag}`;
    try {
      await prisma.botsAiProvider.create({ data: { providerId: mine, name: 'Omar key', type: 'openai', enabled: true, ownerId: omar.id, model: 'm' } });
      await join(botId, omar, 'uses');
      await setMyKey(botId, omar.id, mine);
      expect((await listAiKeys(omar.id)).find((key) => key.id === mine)?.yourChats).toEqual([`Left ${tag}`]);
      await leaveBrick(botId, omar.id);
      expect((await listAiKeys(omar.id)).find((key) => key.id === mine)?.yourChats).toEqual([]);
      await join(botId, omar, 'uses');
      expect((await peopleView(botId, omar.id)).myKey).toMatchObject({ chosen: null });
      // A choice made before the Brick was moved to a provider of its own stops counting everywhere, not only on the page
      await setMyKey(botId, omar.id, mine);
      await prisma.bot.update({ where: { id: botId }, data: { aiProviderRef: serverProviderId } });
      expect((await peopleView(botId, omar.id)).myKey).toBeNull();
      expect((await listAiKeys(omar.id)).find((key) => key.id === mine)?.yourChats).toEqual([]);
      expect(await credentialsForBot(botId, { asker: omar.uuid })).not.toMatchObject({ body: { keyOwnerId: omar.id } });
      await expect(setMyKey(botId, omar.id, mine)).rejects.toMatchObject({ code: 'fixed_provider', status: 409 });
    } finally {
      await prisma.botsAiProvider.deleteMany({ where: { providerId: mine } });
      await prisma.bot.delete({ where: { id: botId } });
    }
  });

  it('looks at images on their own key, with that key’s model that sees', async () => {
    const botId = await newBrick(`Eyes ${tag}`);
    const mine = `key-omar-eyes-${tag}`;
    try {
      await prisma.botsAiProvider.create({ data: { providerId: mine, name: 'Omar DeepSeek', type: 'openai', enabled: true, ownerId: omar.id, model: 'deepseek-v4-flash', endpoint: 'https://api.deepseek.com', apiKeyEncrypted: 'iv:tag:omar', settings: { kind: 'deepseek' } } });
      await join(botId, omar, 'uses');
      await setMyKey(botId, omar.id, mine);
      const served = await credentialsForBot(botId, { asker: omar.uuid });
      expect(served).toMatchObject({ status: 200 });
      expect((served as { body: unknown }).body).toMatchObject({ source: 'own-key', keyOwnerId: omar.id, vision: { choice: 'another', credentials: { keyOwnerId: omar.id, model: expect.stringContaining('vision') } } });
    } finally {
      await prisma.botsAiProvider.deleteMany({ where: { providerId: mine } });
      await prisma.bot.delete({ where: { id: botId } });
    }
  });

  it('keeps an old chat listed after someone is asked back, or the universe they came through is gone', async () => {
    const botId = await newBrick();
    const other = await prisma.universe.create({ data: { slug: `gone-${tag}`, name: 'Gone', ownerId: sara.id, members: { create: [{ userId: omar.id }] } } });
    await invite(botId, sara.id, { people: [], universeId: other.id });
    await answerInvite(botId, omar.id, true);
    await prisma.universe.delete({ where: { id: other.id } });
    expect(await activeMember(botId, omar.id)).toBeNull();
    expect((await sharedWithMe(omar.id)).former.map((one) => one.id)).toContain(botId);
    // Asked back and not yet answered: still shared, and their old chat is still listed
    await invite(botId, sara.id, { people: [{ uuid: omar.uuid, part: 'uses' }] });
    const asked = await sharedWithMe(omar.id);
    expect(asked.former.map((one) => one.id)).toContain(botId);
    expect(asked.invites.map((one) => one.id)).toContain(botId);
  });

  it('sets GitHub to ask first the same way, computer included, until the holder sets it back', async () => {
    const botId = await newBrick();
    const connection = await prisma.appConnection.create({ data: { ownerId: sara.id, name: 'GitHub', serverUrl: 'https://api.github.com', source: 'github' } });
    await prisma.botMcpServer.create({
      data: { botId, name: 'github', serverUrl: 'https://api.github.com', connectionId: connection.id, lookUpSetting: 'rightAway', makeSetting: 'rightAway', changeSetting: 'rightAway', deleteSendSetting: 'rightAway' },
    });
    const push = async () => (await gitHubJudgeFor(botId, connection.id))!.judge('github_write_files').setting;
    expect(await push()).toBe('rightAway');
    await join(botId, omar, 'uses');
    expect(await push()).toBe('asksFirst');
    expect((await gitHubJudgeFor(botId, connection.id))!.judge('github_read_file').setting).toBe('rightAway');
    await prisma.botMcpServer.updateMany({ where: { botId }, data: { changeSetting: 'rightAway' } });
    expect(await push()).toBe('rightAway');
    // Connected again after it was shared: it starts on asking first, like any other App
    await prisma.botMcpServer.deleteMany({ where: { botId } });
    expect(await grantToBrick(sara.id, connection.id, botId)).toMatchObject({ changeSetting: 'asksFirst', deleteSendSetting: 'asksFirst' });
    await prisma.appConnection.delete({ where: { id: connection.id } });
  });

  it('asks someone who only uses it before it is theirs, and the holder can take that back', async () => {
    const botId = await newBrick();
    await join(botId, omar, 'uses');
    await join(botId, lina, 'uses');
    expect(await leaveBrick(botId, sara.id, omar.uuid, true)).toEqual({ asked: 'omar' });
    expect(await holderOf(botId)).toBe(sara.id);
    expect((await sharedWithMe(omar.id)).invites.find((one) => one.id === botId)).toMatchObject({ handOver: true, invitedBy: 'sara' });
    expect((await peopleView(botId, lina.id)).people.every((one) => !one.askedToHold)).toBe(true);
    await keepHolding(botId, sara.id);
    await expect(answerHandOver(botId, omar.id, true)).rejects.toMatchObject({ code: 'changed' });
    // Asked again, one at a time: only the last one asked can take it
    await leaveBrick(botId, sara.id, omar.uuid);
    await leaveBrick(botId, sara.id, lina.uuid);
    await expect(answerHandOver(botId, omar.id, true)).rejects.toMatchObject({ code: 'changed' });
    await answerHandOver(botId, lina.id, false);
    await expect(answerHandOver(botId, lina.id, true)).rejects.toMatchObject({ code: 'changed' });
    await leaveBrick(botId, sara.id, omar.uuid);
    await answerHandOver(botId, omar.id, true);
    expect(await holderOf(botId)).toBe(omar.id);
    expect(await activeMember(botId, sara.id)).toBeNull();
    // A card made for someone who did not hold it does not hand it on for them now
    await expect(leaveBrick(botId, omar.id, lina.uuid, false)).rejects.toMatchObject({ code: 'changed' });
  });

  it('does what the card said about asking, whatever has changed since', async () => {
    const botId = await newBrick();
    await join(botId, omar, 'uses');
    // The card said they are asked: still asked after someone made them run it
    await changePart(botId, sara.id, omar.uuid, 'runs');
    expect(await leaveBrick(botId, sara.id, omar.uuid, true, true)).toEqual({ asked: 'omar' });
    expect(await holderOf(botId)).toBe(sara.id);
    // The card said it goes to them now: refused when they would have to be asked
    await changePart(botId, sara.id, omar.uuid, 'uses');
    await expect(leaveBrick(botId, sara.id, omar.uuid, true, false)).rejects.toMatchObject({ code: 'changed' });
    expect(await holderOf(botId)).toBe(sara.id);
  });

  it('never says kept, or turned down, once it has been taken over', async () => {
    for (let round = 0; round < 8; round++) {
      const botId = await newBrick(`Race ${round} ${tag}`);
      // These are not part of the hour's count of Bricks a person makes, which a later test reaches
      await prisma.bot.update({ where: { id: botId }, data: { createdAt: new Date(Date.now() - 2 * 3600_000) } });
      await join(botId, omar, 'uses');
      await leaveBrick(botId, sara.id, omar.uuid);
      const [took, kept] = await Promise.allSettled([answerHandOver(botId, omar.id, true), keepHolding(botId, sara.id)]);
      const holder = await holderOf(botId);
      // Exactly one of the two yeses is true
      expect(took.status === 'fulfilled').toBe(holder === omar.id);
      expect(kept.status === 'fulfilled').toBe(holder === sara.id);
    }
  });

  it('shows no invitation to someone the holder took off before they answered', async () => {
    const botId = await newBrick();
    await invite(botId, sara.id, { people: [{ uuid: omar.uuid, part: 'uses' }] });
    await revokeMet(botId, sara.id, null);
    expect((await sharedWithMe(omar.id)).invites.map((one) => one.id)).not.toContain(botId);
    await expect(peopleView(botId, omar.id)).rejects.toMatchObject({ code: 'not_found' });
    // Nor is it left standing for whoever holds it: not listed, not changeable, and they can be asked again
    expect((await peopleView(botId, sara.id)).people.map((one) => one.uuid)).toEqual([sara.uuid]);
    await expect(changePart(botId, sara.id, omar.uuid, 'runs')).rejects.toMatchObject({ code: 'not_found' });
    expect((await candidates(botId, sara.id, 'omar')).people.map((one) => one.uuid)).toContain(omar.uuid);
    await invite(botId, sara.id, { people: [{ uuid: omar.uuid, part: 'uses' }] });
    expect((await sharedWithMe(omar.id)).invites.map((one) => one.id)).toContain(botId);
  });

  it('refuses a Join for a part that is not the one shown, and a part change for a lapsed place', async () => {
    const botId = await newBrick();
    await invite(botId, sara.id, { people: [{ uuid: omar.uuid, part: 'uses' }] });
    await changePart(botId, sara.id, omar.uuid, 'runs');
    await expect(answerInvite(botId, omar.id, true, 'uses')).rejects.toMatchObject({ code: 'changed' });
    await answerInvite(botId, omar.id, true, 'runs');
    expect(await activeMember(botId, omar.id)).toEqual({ part: 'runs' });

    await invite(botId, sara.id, { people: [], universeId });
    await answerInvite(botId, lina.id, true, 'uses');
    await prisma.universeMember.delete({ where: { universeId_userId: { universeId, userId: lina.id } } });
    await expect(changePart(botId, sara.id, lina.uuid, 'runs')).rejects.toMatchObject({ code: 'not_found' });
    await prisma.universeMember.create({ data: { universeId, userId: lina.id } });
  });

  it('shuts out someone banned from Universe, and someone the holder took off', async () => {
    const botId = await newBrick();
    await join(botId, omar, 'runs');
    await join(botId, lina, 'runs');
    const ban = await prisma.ban.create({ data: { userId: omar.id } });
    expect((await dm(botId, omar))!.allowed).toBe(false);
    await prisma.ban.delete({ where: { id: ban.id } });
    expect(await dm(botId, omar)).toMatchObject({ allowed: true, member: true });

    await revokeMet(botId, sara.id, omar.id);
    expect((await dm(botId, omar))!.allowed).toBe(false);
    expect(await activeMember(botId, omar.id)).toBeNull();
    await expect(invite(botId, lina.id, { people: [{ uuid: omar.uuid, part: 'uses' }] })).rejects.toMatchObject({ code: 'taken_off' });
    // Asked again with the part picked now, never back in as they were
    await invite(botId, sara.id, { people: [{ uuid: omar.uuid, part: 'uses' }] });
    expect((await dm(botId, omar))!.allowed).toBe(false);
    await answerInvite(botId, omar.id, true, 'uses');
    expect(await activeMember(botId, omar.id)).toEqual({ part: 'uses' });

    await revokeMet(botId, sara.id, null);
    expect((await dm(botId, omar))!.allowed).toBe(false);
    expect((await dm(botId, lina))!.allowed).toBe(false);
    await allowMet(botId, sara.id, lina.id);
    expect((await dm(botId, lina))!.allowed).toBe(true);
  });

  it('lets a member write to a switched-off Brick, to hear it is resting', async () => {
    const botId = await newBrick();
    await join(botId, omar, 'uses');
    await prisma.bot.update({ where: { id: botId }, data: { enabled: false } });
    expect((await dm(botId, omar))!.allowed).toBe(true);
  });

  it('still shows someone who was removed what it remembers about them', async () => {
    const botId = await newBrick();
    await join(botId, omar, 'uses');
    await removePerson(botId, sara.id, omar.uuid);
    as(omar);
    expect((await myMemory(call('GET', `/api/bots/${botId}/my-memory`), ids(botId))).status).toBe(200);
    as(stranger);
    expect((await myMemory(call('GET', `/api/bots/${botId}/my-memory`), ids(botId))).status).toBe(404);
  });

  it('lists a person’s own Bricks when the shared ones cannot be read', async () => {
    const botId = await newBrick(`Still listed ${tag}`);
    const broken = jest.spyOn(prisma.brickMember, 'findMany').mockRejectedValueOnce(new Error('no'));
    const logged = jest.spyOn(console, 'error').mockImplementation(() => undefined);
    as(sara);
    const response = await listBricks(call('GET', '/api/bricks'));
    broken.mockRestore();
    logged.mockRestore();
    expect(response.status).toBe(200);
    const body = await response.json();
    expect(body.bricks.map((one: { id: string }) => one.id)).toContain(botId);
    expect(body.shared).toEqual([]);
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

    it('lets a teammate pick their own AI key by asking, and counts how its replies go on that key', async () => {
      const botId = await newBrick(`Asked key ${tag}`);
      const theirs = `key-omar-asked-${tag}`;
      try {
        await prisma.botsAiProvider.create({ data: { providerId: theirs, name: 'Omar key', type: 'openai', enabled: true, ownerId: omar.id, model: 'omar-model' } });
        await join(botId, omar, 'uses');
        const picked = await change(botId, omar, { brickId: botId, myKey: { keyId: theirs } });
        expect(picked.body).toMatchObject({ done: [{ step: 'myKey' }], failed: [] });
        const read = await (await readTeamRoute(service('GET', `/api/bots/${botId}/team?userId=${omar.uuid}&brickId=${botId}`), ids(botId))).json();
        expect(read.brick.myKey).toMatchObject({ chosen: theirs });
        expect((await change(botId, omar, { brickId: botId, myKey: { keyId: keyId } })).body.failed).toEqual([{ step: 'myKey', code: 'unknown_key' }]);
        // A refused reply on that key counts against it, though the Brick itself is on another
        const report = await healthRoute(service('POST', `/api/bots/${botId}/ai-health`, { ok: false, rejected: true, status: 401, providerId: theirs, model: 'omar-model' }), ids(botId));
        expect(report.status).toBe(204);
        await new Promise((resolve) => setTimeout(resolve, 300));
        expect((await prisma.botsAiProvider.findUniqueOrThrow({ where: { providerId: theirs } })).downSince).not.toBeNull();
        expect((await prisma.botsAiProvider.findUniqueOrThrow({ where: { providerId: keyId } })).downSince).toBeNull();
      } finally {
        await prisma.botsAiProvider.deleteMany({ where: { providerId: theirs } });
      }
    });

    it('never serves a teammate a model their provider refused, and says which key version a report is about', async () => {
      const botId = await newBrick(`Marked model ${tag}`);
      const theirs = `key-omar-marked-${tag}`;
      try {
        await prisma.botsAiProvider.create({ data: { providerId: theirs, name: 'Omar key', type: 'openai', enabled: true, ownerId: omar.id, model: 'omar-model' } });
        await join(botId, omar, 'uses');
        expect((await change(botId, omar, { brickId: botId, myKey: { keyId: theirs } })).body.failed).toEqual([]);
        const asked = async () => {
          const answer = await credentialsForBot(botId, { asker: omar.uuid });
          return answer.status === 200 ? answer.body : null;
        };
        expect(await asked()).toMatchObject({ source: 'own-key', providerId: theirs, model: 'omar-model', keyVersion: expect.any(String) });
        // Marked a moment ago, so it is not asked again during this test; with no other model the key can't answer
        await prisma.botsAiProvider.update({ where: { providerId: theirs }, data: { settings: { refusedModels: { 'omar-model': new Date().toISOString() } } } });
        expect(await asked()).not.toMatchObject({ providerId: theirs });
        await prisma.botsAiProvider.update({ where: { providerId: theirs }, data: { ifDown: 'stop' } });
        expect(await asked()).toMatchObject({ source: 'resting', keyOwnerId: omar.id });
      } finally {
        await prisma.botsAiProvider.deleteMany({ where: { providerId: theirs } });
      }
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

    it('tells a Brick someone else holds nothing of the asker’s other Bricks, and changes none through it', async () => {
      const shared = await newBrick(`Shared ${tag}`);
      await join(shared, omar, 'runs');
      const secret = (await createBrick({ ownerId: omar.id, name: `Private ${tag}` })).id;
      const read = await (await readTeamRoute(service('GET', `/api/bots/${shared}/team?userId=${omar.uuid}&brickId=${secret}`), ids(shared))).json();
      expect(read.bricks.map((one: { id: string }) => one.id)).toEqual([shared]);
      expect(read.brick).toBeUndefined();
      expect(JSON.stringify(read)).not.toContain(`Private ${tag}`);
      expect((await change(shared, omar, { brickId: secret, settings: { name: 'Through the side' } })).status).toBe(404);
    });

    it('does not replace instructions the card did not show, and keeps their lines', async () => {
      const botId = await newBrick();
      await prisma.bot.update({ where: { id: botId }, data: { chatInstructions: 'Line one\nLine two' } });
      const stale = await change(botId, sara, { brickId: botId, settings: { chatInstructions: 'New', instructionsSeen: seen('Line one') } });
      expect(stale.body.failed).toEqual([{ step: 'settings', code: 'changed' }]);
      const fresh = await change(botId, sara, { brickId: botId, settings: { chatInstructions: 'New one\nNew two', instructionsSeen: seen('Line one\nLine two') } });
      expect(fresh.body.done).toEqual([{ step: 'settings' }]);
      expect((await prisma.bot.findUniqueOrThrow({ where: { id: botId } })).chatInstructions).toBe('New one\nNew two');
    });

    it('asks the person named to take it over, and lets them say yes by talking', async () => {
      const botId = await newBrick();
      await join(botId, omar, 'uses');
      const asked = await change(botId, sara, { brickId: botId, leave: { handTo: omar.uuid, holder: true } });
      expect(asked.body.done).toEqual([{ step: 'leave', asked: 'omar' }]);
      const read = await (await readTeamRoute(service('GET', `/api/bots/${botId}/team?userId=${omar.uuid}&brickId=${botId}`), ids(botId))).json();
      expect(read.brick.people.find((one: { you: boolean }) => one.you).askedToHold).toBe(true);
      expect((await change(botId, omar, { brickId: botId, takeOver: true })).body.done).toEqual([{ step: 'takeOver' }]);
      expect(await holderOf(botId)).toBe(omar.id);
    });

    it('puts the closest names first and says when there are more like them', async () => {
      const botId = await newBrick();
      const names = ['Amal Lina', 'Lina', ...Array.from({ length: 31 }, (_, i) => `Lina ${String(i).padStart(2, '0')}`)];
      const many = await Promise.all(
        names.map((name, i) => prisma.user.create({ data: { uuid: `n${i}-${tag}`, email: `n${i}-${tag}@example.test`, name, universeMemberships: { create: { universeId } } } })),
      );
      const found = await candidates(botId, sara.id, 'Lina');
      expect(found.people.slice(0, 2).map((one) => one.name!.toLowerCase())).toEqual(['lina', 'lina']);
      expect(found.more).toBe(true);
      expect((await candidates(botId, sara.id, 'Amal')).more).toBe(false);
      await prisma.user.deleteMany({ where: { id: { in: many.map((user) => user.id) } } });
    });
  });
});
