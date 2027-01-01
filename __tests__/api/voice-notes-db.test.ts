/**
 * Voice notes for every bot against a real database (game: every bot hears voice notes): what only the database can show. A
 * note is reserved before anything is paid, once however often it is asked, never past a limit however many come at once; each
 * paid stage is run by one bot server, a late one is fenced out and an expired lease is never a free retry; hearing that was done
 * stays counted; a lost answer comes back once and is deleted when the device has it; and the provider's copies are deleted until
 * it confirms. Runs only with ROLES_DB_TEST=yes and a DATABASE_URL to a migrated throwaway database:
 *
 *   ROLES_DB_TEST=yes DATABASE_URL=postgres://... npx jest __tests__/api/voice-notes-db.test.ts
 */
import { randomUUID } from 'node:crypto';

jest.mock('@sentry/nextjs', () => ({ captureException: jest.fn(), captureMessage: jest.fn() }));
// Bots named here hear with their owner's key (the key row given); every other bot as the real code says
const ownerKeyBots = new Map<string, string>();
// Bots whose hearing can't be read the next time it is asked (the database away a moment)
const hearingDown = new Set<string>();
// Runs while Universe AI's hearing is looked up, to make something happen in the middle of a lease
let duringHearing: (() => Promise<void>) | null = null;
// Runs at every look-up of a hearing until it is cleared
let atEveryHearing: (() => Promise<void>) | null = null;
// Runs right after who sent a note is first looked up, to make something happen in the middle of a reservation
let afterWho: (() => Promise<void>) | null = null;
// How many lookups pass before afterWho runs (0: right after the first)
let afterWhoSkip = 0;
jest.mock('@/lib/usage-person', () => {
  const actual = jest.requireActual('@/lib/usage-person');
  return {
    ...actual,
    resolveUsagePerson: async (...args: unknown[]) => {
      const found = await actual.resolveUsagePerson(...args);
      if (afterWho && afterWhoSkip > 0) {
        afterWhoSkip -= 1;
        return found;
      }
      const run = afterWho;
      afterWho = null;
      if (run) await run();
      return found;
    },
  };
});
// Set to make the next write of a heard note to the books fail (the database away a moment)
let booksDown = false;
jest.mock('@/lib/meter-speech', () => {
  const actual = jest.requireActual('@/lib/meter-speech');
  return {
    ...actual,
    recordSpeechHeard: async (...args: unknown[]) => {
      if (booksDown) {
        booksDown = false;
        throw new Error('books away');
      }
      return actual.recordSpeechHeard(...args);
    },
  };
});
jest.mock('@/lib/voice-note-hearing', () => {
  const actual = jest.requireActual('@/lib/voice-note-hearing');
  return {
    ...actual,
    universeAiHearing: async (adapters: Set<string>) => {
      if (atEveryHearing) await atEveryHearing();
      const run = duringHearing;
      duringHearing = null;
      if (run) await run();
      return actual.universeAiHearing(adapters);
    },
    botHearing: async (id: string, adapters: Set<string>, options?: { noStandIn?: boolean }) => {
      if (hearingDown.delete(id)) throw new Error('database away');
      if (atEveryHearing) await atEveryHearing();
      const key = ownerKeyBots.get(id);
      if (!key) return actual.botHearing(id, adapters, options);
      const row = await jest.requireActual('@/lib/db').prisma.voiceProvider.findUniqueOrThrow({ where: { id: key } });
      return { v: 1, route: 'owner-key', reason: null, payer: 'owner', provider: { id: row.id, adapter: row.adapter, name: row.name, endpoint: null, region: null, apiKeyEncrypted: 'x' }, model: 'stt', language: null };
    },
  };
});

jest.mock('@/lib/service-tokens', () => ({ requireServiceToken: jest.fn() }));

import * as Sentry from '@sentry/nextjs';
import { Prisma } from '@prisma/client';
import { prisma } from '@/lib/db';
import { saveVoiceLimits } from '@/lib/voice-limits';
import { saveMeterSettings } from '@/lib/meter';
import { leaseVoiceNoteStage, recordVoiceNote, reserveVoiceNote, sweepStaleReservations, type Reservation } from '@/lib/voice-note-turns';
import { saveServerLimits } from '@/lib/bot-limits';
import { checkVoiceAllowance, releaseVoiceReply } from '@/lib/voice-allowance';
import { checkReplyAllowance } from '@/lib/reply-limits';
import { givePlacesBack } from '@/lib/reply-places';
import { lockSpeech, speechReserved, SPEECH_LOCK } from '@/lib/speech-reserved';
import { POST as trackUsage } from '@/app/api/bots/ai-usage/route';
import { NextRequest } from 'next/server';
import { addVoiceNoteCleanup, claimVoiceNoteCleanups, settleVoiceNoteCleanup } from '@/lib/voice-note-cleanups';
import { waitUntilBlockedOnLock } from '../helpers/db-blocked';

const run = process.env.ROLES_DB_TEST === 'yes' ? describe : describe.skip;

const tag = randomUUID().slice(0, 8);
const people: string[] = [];
const universes: string[] = [];
const providers: string[] = [];
let makerId = '';
let meterBefore: { value: unknown } | null = null;
let botId = '';
let roomUrl = '';
let settingBefore: { value: unknown } | null = null;
let defaultsBefore: string[] = [];

const ADAPTERS = ['soniox'];
const turnId = () => `turn-${randomUUID()}`;
const reserveFor = (botForTurn: string, userId: string, changes: Record<string, unknown> = {}, now?: Date) =>
  reserveVoiceNote({ scope: 'bot', botId: botForTurn, userId, isGuest: true, clientTurnId: turnId(), contentHash: randomUUID(), seconds: 60, adapters: ADAPTERS, source: 'own-key', ...changes }, now);
const reserve = (userId: string, changes: Record<string, unknown> = {}) => reserveFor(botId, userId, changes);
const guestBrick = (guestId: string, changes: Record<string, unknown> = {}, now?: Date) =>
  reserveVoiceNote({ scope: 'guest-brick', roomUrl, userId: guestId, clientTurnId: turnId(), contentHash: randomUUID(), seconds: 60, adapters: ADAPTERS, ...changes }, now);
const turnOf = (reservation: Reservation) => {
  if (!reservation.ok) throw new Error(`not reserved: ${JSON.stringify(reservation)}`);
  return reservation.turn;
};
const today = () => new Date(new Date().toISOString().slice(0, 10));
const botDay = async (id = botId) => (await prisma.voiceListenUse.findUnique({ where: { botId_day: { botId: id, day: today() } } }))?.seconds ?? 0;

// What the month's speech Limits must still hold: notes not heard yet (a note stays held after its lease runs out, until it is heard or given
// back) and replies admitted a moment ago. The Limits in the cases below are set above what is held, so each case counts only its own
const monthStartNow = () => new Date(Date.UTC(new Date().getUTCFullYear(), new Date().getUTCMonth(), 1));
const inFlightSeconds = async () => {
  const now = new Date();
  const notes = await prisma.voiceNoteTurn.aggregate({
    _sum: { seconds: true },
    where: {
      payer: 'universe-ai',
      released: false,
      heardSeconds: null,
      createdAt: { gte: monthStartNow() },
      OR: [{ state: 'reserved', createdAt: { gt: new Date(now.getTime() - 120_000) } }, { state: { in: ['hearing', 'uncertain', 'failed'] } }],
    },
  });
  const replies = await prisma.voiceReplyUse.aggregate({ _sum: { seconds: true }, _count: { _all: true }, where: { createdAt: { gt: new Date(now.getTime() - 10 * 60_000), gte: monthStartNow() } } });
  const unkept = await prisma.voiceReplyUse.count({ where: { createdAt: { gt: new Date(now.getTime() - 10 * 60_000), gte: monthStartNow() }, seconds: null } });
  return (notes._sum.seconds ?? 0) + (replies._sum.seconds ?? 0) + unkept * 60;
};
const spentSeconds = async () =>
  Number((await prisma.meterEvent.aggregate({ where: { kind: 'speech', payerKind: 'universe', occurredAt: { gte: monthStartNow() } }, _sum: { quantity: true } }))._sum.quantity ?? 0);

/** The Brick's reply window began then: a note backdated in a test was asked inside it. */
const windowBegan = (capped: string, startedAt: Date) => prisma.replyWindow.updateMany({ where: { key: { contains: capped } }, data: { startedAt } });

async function newBot(name: string) {
  const roomId = (await prisma.room.findFirstOrThrow({ where: { world: { universeId: universes[0] } }, select: { id: true } })).id;
  return (await prisma.bot.create({ data: { roomId, name, createdById: makerId } })).id;
}

run('voice notes for every bot, in a real database', () => {
  beforeAll(async () => {
    process.env.ENCRYPTION_KEY ??= 'a'.repeat(64);
    jest.spyOn(console, 'error').mockImplementation(() => undefined);
    const maker = await prisma.user.create({ data: { uuid: `maker-${tag}`, email: `maker-${tag}@example.test`, name: 'Maker' } });
    people.push(maker.id);
    makerId = maker.id;
    const universe = await prisma.universe.create({ data: { slug: `notes-${tag}`, name: 'Notes', ownerId: makerId } });
    universes.push(universe.id);
    const world = await prisma.world.create({ data: { universeId: universe.id, slug: 'hq', name: 'HQ' } });
    await prisma.room.create({ data: { worldId: world.id, slug: 'lobby', name: 'Lobby' } });
    roomUrl = `https://play.example.test/@/${universe.slug}/hq/lobby`;
    // Universe AI's listening; any other default is set aside for these tests and put back after
    defaultsBefore = (await prisma.voiceProvider.findMany({ where: { ownerId: null, defaultRecognition: true }, select: { id: true } })).map((row) => row.id);
    await prisma.voiceProvider.updateMany({ where: { id: { in: defaultsBefore } }, data: { defaultRecognition: false } });
    const soniox = await prisma.voiceProvider.create({
      data: { adapter: 'soniox', name: `Soniox ${tag}`, recognition: true, enabled: true, apiKeyEncrypted: 'iv:tag:ua', defaultRecognition: true, models: [{ id: 'stt-rt-v3', kind: 'recognition' }] },
    });
    providers.push(soniox.id);
    botId = await newBot('Nora');
    settingBefore = await prisma.appSetting.findUnique({ where: { key: 'voice-limits' }, select: { value: true } });
    // Small numbers, so each case can fill them. Minutes: 3 for a person, 3 for a bot's day, 2 for a guest, 3 for a universe
    await saveVoiceLimits({ noteMinutesPerPerson: 3, listenMinutesPerDay: 60, guestNoteMinutesPerGuest: 2, guestNoteMinutesPerUniverse: 3, notesAtOnce: 1_000, noteMinutesPerHour: 100_000 }, makerId);
    // The month's speech Limits are wide open, so only the per-person and per-bot numbers above stop a note; the case on the speech Limits sets its own
    meterBefore = await prisma.appSetting.findUnique({ where: { key: 'meter' }, select: { value: true } });
    await saveMeterSettings({ speechCeilingSeconds: 1_000_000_000, speechMemberCeilingSeconds: 100_000_000 }, makerId);
  });

  afterAll(async () => {
    if (meterBefore) await prisma.appSetting.update({ where: { key: 'meter' }, data: { value: meterBefore.value as never } });
    else await prisma.appSetting.deleteMany({ where: { key: 'meter' } });
    if (settingBefore) await prisma.appSetting.update({ where: { key: 'voice-limits' }, data: { value: settingBefore.value as never } });
    else await prisma.appSetting.deleteMany({ where: { key: 'voice-limits' } });
    const bots = (await prisma.bot.findMany({ where: { createdById: makerId }, select: { id: true } })).map((row) => row.id);
    await prisma.voiceNoteTurn.deleteMany({ where: { OR: [{ botId: { in: bots } }, { universeKey: { in: universes } }] } });
    if (defaultsBefore.length) await prisma.voiceProvider.updateMany({ where: { id: { in: defaultsBefore } }, data: { defaultRecognition: true } });
    await prisma.voiceNoteCleanup.deleteMany({ where: { providerId: { in: providers } } });
    await prisma.voiceProvider.deleteMany({ where: { id: { in: providers } } });
    if (universes.length) await prisma.universe.deleteMany({ where: { id: { in: universes } } });
    await prisma.user.deleteMany({ where: { id: { in: people } } });
    await prisma.$disconnect();
  });

  describe('reserving', () => {
    it('keeps a device turn’s words only until it is answered, a chat note’s beside its answer', async () => {
      const answeredWords = async (changes: Record<string, unknown>) => {
        const clientTurnId = (changes.clientTurnId as string | undefined) ?? turnId();
        const ask = { clientTurnId, contentHash: randomUUID(), ...changes };
        const user = `kept-${randomUUID()}`;
        const turn = turnOf(await reserve(user, ask));
        const hearing = await leaseVoiceNoteStage(turn.id, { stage: 'hearing', adapters: ADAPTERS });
        if (!hearing.granted) throw new Error('not heard');
        await recordVoiceNote(turn.id, { event: 'heard', generation: hearing.generation, transcript: 'what was said' });
        const answering = await leaseVoiceNoteStage(turn.id, { stage: 'answer', adapters: ADAPTERS });
        if (!answering.granted) throw new Error('not answered');
        expect(answering.transcript).toBe('what was said');
        await recordVoiceNote(turn.id, { event: 'answered', generation: answering.generation, answer: 'the answer' });
        const again = await reserve(user, ask);
        return again.ok && 'answer' in again ? again.answer : null;
      };
      expect(await answeredWords({})).toEqual({ transcript: 'what was said', answer: 'the answer' });
      expect(await answeredWords({ deviceId: 'device-1', clientTurnId: `dev:device-1:seat:${randomUUID()}` })).toEqual({ transcript: '', answer: 'the answer' });
    });

    it('a device turn is not handed to Universe AI when the owner’s choice changes before it is heard', async () => {
      const spoken = await newBot('Device listener');
      const user = `strict-${randomUUID()}`;
      const device = turnOf(await reserveFor(spoken, user, { deviceId: 'device-2', clientTurnId: `dev:device-2:seat:${randomUUID()}` }));
      const note = turnOf(await reserveFor(spoken, user));
      expect([device.payer, note.payer]).toEqual(['universe-ai', 'universe-ai']);
      // Now the Brick names a listening key that is gone
      const profile = { recognition: { providerId: `gone-${tag}`, model: 'stt-rt-v3' }, speech: { providerId: `gone-${tag}`, model: 'v4', voiceId: 'nora' }, expression: 'natural', language: { mode: 'follow' } };
      await prisma.botVoiceRevision.create({ data: { botId: spoken, number: 1, profile } });
      await prisma.bot.update({ where: { id: spoken }, data: { voiceRevision: 1 } });

      expect(await leaseVoiceNoteStage(device.id, { stage: 'hearing', adapters: ADAPTERS })).toEqual({ granted: false, reason: 'no-hearing' });
      // A chat note is still heard by Universe AI in its place, as before
      expect(await leaseVoiceNoteStage(note.id, { stage: 'hearing', adapters: ADAPTERS })).toMatchObject({ granted: true });
    });

    it('counts a person\'s Universe AI note minutes and the bot\'s day, and says when it carries on', async () => {
      const sara = `sara-${randomUUID()}`;
      for (let n = 0; n < 3; n += 1) expect(await reserve(sara)).toMatchObject({ ok: true, replay: false, turn: { state: 'reserved', payer: 'universe-ai', seconds: 60 } });
      const refused = await reserve(sara);
      expect(refused).toMatchObject({ ok: false, reason: 'note-minutes', limit: 'person' });
      expect(new Date((refused as { resetsAt: string }).resetsAt).getTime()).toBeGreaterThan(Date.now());
      // Another person still has theirs
      expect(await reserve(`omar-${randomUUID()}`)).toMatchObject({ ok: true });
    });

    it('holds a note back whole, before it is heard, when the month\'s speech Universe AI pays for would pass a Limit (seconds, all people and one person)', async () => {
      const before = await prisma.appSetting.findUnique({ where: { key: 'meter' } });
      const monthStart = new Date(Date.UTC(new Date().getUTCFullYear(), new Date().getUTCMonth(), 1));
      const spent = Number((await prisma.meterEvent.aggregate({ where: { kind: 'speech', payerKind: 'universe', occurredAt: { gte: monthStart } }, _sum: { quantity: true } }))._sum.quantity ?? 0);
      const waiting = await inFlightSeconds();
      const speech = (id: string, seconds: number, personId: string | null) =>
        prisma.meterEvent.create({
          data: { eventId: `speech:test:${id}`, kind: 'speech', pool: 'chat', occurredAt: new Date(), personKey: personId ? `person:${personId}` : 'unknown', personId, payerKind: 'universe', quantity: BigInt(seconds), unit: 'second', basis: 'unknown', brick: true },
        });
      try {
        // Room for one more 60 s note in the month, everyone together
        await saveMeterSettings({ speechCeilingSeconds: spent + waiting + 100, speechMemberCeilingSeconds: 1_000_000 }, makerId);
        const first = await reserve(`sam-${randomUUID()}`);
        expect(first).toMatchObject({ ok: true });
        await speech(randomUUID(), 60, null);
        const turnedAway = async (reason: string) => Number((await prisma.limitStop.aggregate({ where: { product: 'speech', reason }, _sum: { times: true } }))._sum.times ?? 0);
        const before = { month: await turnedAway('month'), notSet: await turnedAway('not_set') };
        const held = await reserve(`sam-${randomUUID()}`);
        expect(held).toMatchObject({ ok: false, reason: 'note-minutes', limit: 'universe' });
        // Kept, so the Limits page can say speech was turned away
        expect(await turnedAway('month')).toBe(before.month + 1);
        expect(new Date((held as { resetsAt: string }).resetsAt).getTime()).toBe(Date.UTC(new Date().getUTCFullYear(), new Date().getUTCMonth() + 1, 1));
        // Empty stops it, 0 pauses it
        await saveMeterSettings({ speechCeilingSeconds: null }, makerId);
        expect(await reserve(`sam-${randomUUID()}`)).toMatchObject({ ok: false, reason: 'note-minutes' });
        expect(await turnedAway('not_set')).toBe(before.notSet + 1);
        await saveMeterSettings({ speechCeilingSeconds: 0 }, makerId);
        expect(await reserve(`sam-${randomUUID()}`)).toMatchObject({ ok: false, reason: 'note-minutes' });
      } finally {
        await prisma.meterEvent.deleteMany({ where: { eventId: { startsWith: 'speech:test:' } } });
        if (before) await prisma.appSetting.update({ where: { key: 'meter' }, data: { value: before.value as never } });
        else await prisma.appSetting.deleteMany({ where: { key: 'meter' } });
      }
    });

    it('counts the notes reserved and not heard yet against the month\'s speech Limits, so the last minutes are never given to two notes (all people, and one person)', async () => {
      const before = await prisma.appSetting.findUnique({ where: { key: 'meter' } });
      const monthStart = new Date(Date.UTC(new Date().getUTCFullYear(), new Date().getUTCMonth(), 1));
      const spent = Number((await prisma.meterEvent.aggregate({ where: { kind: 'speech', payerKind: 'universe', occurredAt: { gte: monthStart } }, _sum: { quantity: true } }))._sum.quantity ?? 0);
      try {
        // Room for one 60 s note and a little more, everyone together: the second note, reserved right after the first with nothing heard between, does not fit
        const waiting = await inFlightSeconds();
        await saveMeterSettings({ speechCeilingSeconds: spent + waiting + 100, speechMemberCeilingSeconds: 1_000_000 }, makerId);
        expect(await reserve(`tia-${randomUUID()}`)).toMatchObject({ ok: true });
        expect(await reserve(`tom-${randomUUID()}`)).toMatchObject({ ok: false, reason: 'note-minutes', limit: 'universe' });
        // The same for one person: room for one note of theirs only
        await saveMeterSettings({ speechCeilingSeconds: 1_000_000_000, speechMemberCeilingSeconds: 100 }, makerId);
        const sol = `sol-${randomUUID()}`;
        await prisma.user.create({ data: { uuid: sol, email: `${sol}@example.test`, name: 'Sol' } });
        expect(await reserve(sol, { isGuest: false })).toMatchObject({ ok: true });
        expect(await reserve(sol, { isGuest: false })).toMatchObject({ ok: false, reason: 'note-minutes', limit: 'person' });
        // Someone else still has theirs
        const ula = `ula-${randomUUID()}`;
        await prisma.user.create({ data: { uuid: ula, email: `${ula}@example.test`, name: 'Ula' } });
        expect(await reserve(ula, { isGuest: false })).toMatchObject({ ok: true });
      } finally {
        if (before) await prisma.appSetting.update({ where: { key: 'meter' }, data: { value: before.value as never } });
        else await prisma.appSetting.deleteMany({ where: { key: 'meter' } });
      }
    });

    describe('the month\'s speech Limits, notes and replies together (audit review)', () => {
      // Runs `body` with a month's Limit that leaves room for `room` more seconds than everything already spent or held; puts the settings back
      const withRoom = async (room: number, body: () => Promise<void>) => {
        const before = await prisma.appSetting.findUnique({ where: { key: 'meter' } });
        try {
          const base = (await spentSeconds()) + (await inFlightSeconds());
          await saveMeterSettings({ speechCeilingSeconds: base + room, speechMemberCeilingSeconds: 1_000_000 }, makerId);
          await body();
        } finally {
          if (before) await prisma.appSetting.update({ where: { key: 'meter' }, data: { value: before.value as never } });
          else await prisma.appSetting.deleteMany({ where: { key: 'meter' } });
        }
      };
      const reply = (turn: string = `reply-${randomUUID()}`, who: string | null = `rep-${randomUUID()}`) => ({ ...(who ? { userId: who, isGuest: true } : {}), turnId: turn });
      const heldBack = { ok: false, reason: 'note-minutes', limit: 'universe' };

      it('keeps a note\'s seconds held after its lease runs out, until it is heard or given back: a late hearing is still accepted, so another note never takes its place', async () => {
        await withRoom(100, async () => {
          const a = turnOf(await reserve(`lea-${randomUUID()}`));
          await leaseVoiceNoteStage(a.id, { stage: 'hearing', adapters: ADAPTERS });
          await prisma.voiceNoteTurn.update({ where: { id: a.id }, data: { leaseUntil: new Date(Date.now() - 1_000), providerRefs: { transcription: 't-1' } } });
          expect(await reserve(`leb-${randomUUID()}`)).toMatchObject(heldBack);
          // The late hearing still ends well, and is in the books once
          await recordVoiceNote(a.id, { event: 'heard', generation: 1, transcript: 'late', seconds: 60 });
          expect(await prisma.meterEvent.count({ where: { eventId: `speech:note:${a.id}` } })).toBe(1);
          expect(await reserve(`lec-${randomUUID()}`)).toMatchObject(heldBack);
        });
      });

      it('keeps the seconds of a hearing that failed with a charge or was lost, and gives back one that was never charged', async () => {
        await withRoom(100, async () => {
          const charged = turnOf(await reserve(`chg-${randomUUID()}`));
          await leaseVoiceNoteStage(charged.id, { stage: 'hearing', adapters: ADAPTERS });
          await recordVoiceNote(charged.id, { event: 'hearing-failed', generation: 1, charged: 'unknown' });
          expect(await reserve(`chh-${randomUUID()}`)).toMatchObject(heldBack);
        });
        await withRoom(100, async () => {
          const free = turnOf(await reserve(`fre-${randomUUID()}`));
          await leaseVoiceNoteStage(free.id, { stage: 'hearing', adapters: ADAPTERS });
          expect(await reserve(`frf-${randomUUID()}`)).toMatchObject(heldBack);
          await recordVoiceNote(free.id, { event: 'hearing-failed', generation: 1, charged: 'no' });
          expect(await reserve(`frg-${randomUUID()}`)).toMatchObject({ ok: true });
        });
      });

      it('counts a note once as it moves from waiting to heard: it holds its seconds, then its event does, never both', async () => {
        await withRoom(130, async () => {
          const a = turnOf(await reserve(`one-${randomUUID()}`));
          await leaseVoiceNoteStage(a.id, { stage: 'hearing', adapters: ADAPTERS });
          await recordVoiceNote(a.id, { event: 'heard', generation: 1, transcript: 'x', seconds: 60 });
          // 60 in the books, none waiting: another 60 fits (counted twice it would not)
          expect(await reserve(`two-${randomUUID()}`)).toMatchObject({ ok: true });
          expect(await reserve(`tri-${randomUUID()}`)).toMatchObject(heldBack);
        });
      });

      it('moves a note to heard and writes its event as one step: if the books can\'t be written the note is still being heard, and the same report is sent again', async () => {
        const a = turnOf(await reserve(`bk-${randomUUID()}`));
        await leaseVoiceNoteStage(a.id, { stage: 'hearing', adapters: ADAPTERS });
        booksDown = true;
        await expect(recordVoiceNote(a.id, { event: 'heard', generation: 1, transcript: 'x', seconds: 30 })).rejects.toThrow('books away');
        expect(await prisma.voiceNoteTurn.findUniqueOrThrow({ where: { id: a.id } })).toMatchObject({ state: 'hearing', heardSeconds: null, buffer: null });
        expect(await prisma.meterEvent.count({ where: { eventId: `speech:note:${a.id}` } })).toBe(0);
        expect(await recordVoiceNote(a.id, { event: 'heard', generation: 1, transcript: 'x', seconds: 30 })).toMatchObject({ state: 'heard' });
        expect(await prisma.meterEvent.findUniqueOrThrow({ where: { eventId: `speech:note:${a.id}` } })).toMatchObject({ quantity: BigInt(30) });
      });

      it('holds the seconds of a spoken reply when it is let through, so replies asked for one after the other never all pass the last seconds (a person, a guest, nobody)', async () => {
        const made: string[] = [];
        try {
          await withRoom(100, async () => {
            const first = reply();
            made.push(first.turnId);
            expect(await checkVoiceAllowance(botId, first)).toMatchObject({ allowed: true });
            const second = reply();
            made.push(second.turnId);
            expect(await checkVoiceAllowance(botId, second)).toMatchObject({ allowed: false });
            // Asked again, the first is still the reply it was
            expect(await checkVoiceAllowance(botId, first)).toMatchObject({ allowed: true });
            // Given back, its seconds are free: a reply for nobody in particular takes them, and holds them too
            await releaseVoiceReply(botId, { turnId: first.turnId });
            const nobody = reply(undefined, null);
            made.push(nobody.turnId);
            expect(await checkVoiceAllowance(botId, nobody)).toEqual({ allowed: true });
            expect(await checkVoiceAllowance(botId, reply(undefined, null))).toMatchObject({ allowed: false });
            expect(await checkVoiceAllowance(botId, nobody)).toEqual({ allowed: true });
          });
        } finally {
          await prisma.voiceReplyUse.deleteMany({ where: { botId, turnId: { in: made } } });
        }
      });

      it('holds each admitted reply for the seconds it was admitted for, whatever the setting says later', async () => {
        const key = `person:held-${randomUUID()}`;
        const made: string[] = [];
        try {
          for (const [seconds, label] of [[60, 'a'], [60, 'b'], [null, 'old']] as const) {
            const turnId = `held-${label}-${randomUUID()}`;
            made.push(turnId);
            await prisma.voiceReplyUse.create({ data: { botId, turnId, personKey: key, seconds } });
          }
          // The setting is 30 now: the two replies admitted at 60 still hold 60 each, and the one from before the seconds were kept holds the setting as it is
          expect((await speechReserved(prisma, { personKey: key, replySeconds: 30, now: new Date() })).mine).toBe(60 + 60 + 30);
          // And a reply let through now keeps what the setting was then
          const fresh = reply(undefined, null);
          made.push(fresh.turnId);
          expect(await checkVoiceAllowance(botId, fresh)).toMatchObject({ allowed: true });
          expect((await prisma.voiceReplyUse.findUniqueOrThrow({ where: { botId_turnId: { botId, turnId: fresh.turnId } } })).seconds).toBeGreaterThan(0);
        } finally {
          await prisma.voiceReplyUse.deleteMany({ where: { botId, turnId: { in: made } } });
        }
      });

      it('sees notes still being heard when it lets a reply through, and a reply\'s seconds when it reserves a note', async () => {
        const made: string[] = [];
        try {
          await withRoom(100, async () => {
            turnOf(await reserve(`mix-${randomUUID()}`));
            const blocked = reply();
            made.push(blocked.turnId);
            expect(await checkVoiceAllowance(botId, blocked)).toMatchObject({ allowed: false });
          });
          await withRoom(100, async () => {
            const spoken = reply();
            made.push(spoken.turnId);
            expect(await checkVoiceAllowance(botId, spoken)).toMatchObject({ allowed: true });
            expect(await reserve(`mix-${randomUUID()}`)).toMatchObject(heldBack);
          });
        } finally {
          await prisma.voiceReplyUse.deleteMany({ where: { botId, turnId: { in: made } } });
        }
      });

      it('lets only as many replies and notes through as there is room for when they all come at the same moment', async () => {
        const made: string[] = [];
        try {
          await withRoom(130, async () => {
            const asks = [
              ...Array.from({ length: 4 }, () => {
                const ask = reply();
                made.push(ask.turnId);
                return checkVoiceAllowance(botId, ask).then((answer) => answer.allowed);
              }),
              ...Array.from({ length: 4 }, () => reserve(`rush-${randomUUID()}`).then((answer) => answer.ok)),
            ];
            const passed = (await Promise.all(asks)).filter(Boolean);
            // Room for two 60 s uses and not three
            expect(passed).toHaveLength(2);
          });
        } finally {
          await prisma.voiceReplyUse.deleteMany({ where: { botId, turnId: { in: made } } });
        }
      });
    });

    it('never passes a person\'s minutes when many notes come at the same moment', async () => {
      const omar = `omar-${randomUUID()}`;
      const answers = await Promise.all(Array.from({ length: 10 }, () => reserve(omar)));
      expect(answers.filter((answer) => answer.ok)).toHaveLength(3);
      expect(await prisma.voiceNoteTurn.aggregate({ _sum: { seconds: true }, where: { personKey: `guest:${omar}` } })).toMatchObject({ _sum: { seconds: 180 } });
    });

    it('is the same turn when asked again, never reserved twice, and refuses the same id with other contents', async () => {
      const lina = `lina-${randomUUID()}`;
      const clientTurnId = turnId();
      const first = turnOf(await reserve(lina, { clientTurnId, contentHash: 'note-a' }));
      const before = await botDay();
      expect(await reserve(lina, { clientTurnId, contentHash: 'note-a' })).toMatchObject({ ok: true, replay: true, turn: { id: first.id } });
      expect(await botDay()).toBe(before);
      await expect(reserve(lina, { clientTurnId, contentHash: 'note-b' })).rejects.toMatchObject({ status: 409 });
    });

    it('never stops a Universe AI note at the bot\'s live listening, even set to "Never", and leaves that day alone', async () => {
      const quiet = await newBot('Quiet');
      await prisma.voiceListenUse.create({ data: { botId: quiet, day: today(), seconds: 3_600 } });
      await saveVoiceLimits({ listenMinutesPerDay: 0 }, makerId);
      try {
        expect(await reserveFor(quiet, `noor-${randomUUID()}`)).toMatchObject({ ok: true, turn: { payer: 'universe-ai' } });
        expect(await botDay(quiet)).toBe(3_600);
      } finally {
        await saveVoiceLimits({ listenMinutesPerDay: 60 }, makerId);
      }
    });

    it('stops an owner\'s key at the day the owner set on it, taking only a note that fits whole', async () => {
      const key = await prisma.voiceProvider.create({
        data: { adapter: 'soniox', name: `Own ${tag}`, ownerId: makerId, recognition: true, enabled: true, apiKeyEncrypted: 'iv:tag:own', voiceLimits: { listenMinutesPerDay: 10 } },
      });
      providers.push(key.id);
      const owned = await newBot('Owned');
      ownerKeyBots.set(owned, key.id);
      await prisma.voiceListenUse.create({ data: { botId: owned, day: today(), seconds: 590 } });
      const ask = (seconds: number) => reserveFor(owned, `k-${randomUUID()}`, { seconds });
      // 600 seconds a day, 590 used: a 30-second note would run over, a 10-second one fits
      expect(await ask(30)).toMatchObject({ ok: false, reason: 'note-minutes', limit: 'bot' });
      expect(await ask(10)).toMatchObject({ ok: true, turn: { payer: 'owner', seconds: 10 } });
      expect(await botDay(owned)).toBe(600);
      // The day used up exactly: no note at all
      expect(await ask(1)).toMatchObject({ ok: false, reason: 'note-minutes', limit: 'bot' });

      // A key with no day of its own is not stopped by the server's live listening, and still counts its notes on the day
      const open = await prisma.voiceProvider.create({ data: { adapter: 'soniox', name: `Open ${tag}`, ownerId: makerId, recognition: true, enabled: true, apiKeyEncrypted: 'iv:tag:open' } });
      providers.push(open.id);
      const free = await newBot('Free');
      ownerKeyBots.set(free, open.id);
      await prisma.voiceListenUse.create({ data: { botId: free, day: today(), seconds: 99_000 } });
      expect(await reserveFor(free, `k-${randomUUID()}`, { seconds: 20 })).toMatchObject({ ok: true, turn: { payer: 'owner' } });
      expect(await botDay(free)).toBe(99_020);
    });

    it('gives back a reservation never started, once, and leaves fresh and started ones alone', async () => {
      const key = await prisma.voiceProvider.create({ data: { adapter: 'soniox', name: `Sweep ${tag}`, ownerId: makerId, recognition: true, enabled: true, apiKeyEncrypted: 'iv:tag:sweep' } });
      providers.push(key.id);
      const swept = await newBot('Swept');
      ownerKeyBots.set(swept, key.id);
      // One clock for the whole case, at least 5 minutes into today, so the turns made 3 minutes before it are on today's row too
      const now = new Date(Math.max(Date.now(), today().getTime() + 5 * 60_000));
      const old = new Date(now.getTime() - 3 * 60_000);
      expect(old.toISOString().slice(0, 10)).toBe(today().toISOString().slice(0, 10));
      const reserveHere = async (at: Date) => turnOf(await reserveFor(swept, `s-${randomUUID()}`, { seconds: 30 }, at));
      const stale = await reserveHere(old);
      const started = await reserveHere(old);
      const fresh = await reserveHere(now);
      await leaseVoiceNoteStage(started.id, { stage: 'hearing', adapters: ADAPTERS }, old);
      expect(await botDay(swept)).toBe(90);

      await sweepStaleReservations(now);
      expect(await prisma.voiceNoteTurn.findUniqueOrThrow({ where: { id: stale.id } })).toMatchObject({ state: 'failed', released: true });
      expect(await prisma.voiceNoteTurn.findUniqueOrThrow({ where: { id: started.id } })).toMatchObject({ state: 'hearing', released: false });
      expect(await prisma.voiceNoteTurn.findUniqueOrThrow({ where: { id: fresh.id } })).toMatchObject({ state: 'reserved', released: false });
      expect(await botDay(swept)).toBe(60);
      // Run again: nothing more is given back
      await sweepStaleReservations(now);
      expect(await botDay(swept)).toBe(60);
    });

    it('never starts a reservation too old to count as being heard, and gives it back', async () => {
      const key = await prisma.voiceProvider.create({ data: { adapter: 'soniox', name: `Late ${tag}`, ownerId: makerId, recognition: true, enabled: true, apiKeyEncrypted: 'iv:tag:late' } });
      providers.push(key.id);
      const late = await newBot('Late');
      ownerKeyBots.set(late, key.id);
      const now = new Date(Math.max(Date.now(), today().getTime() + 5 * 60_000));
      const turn = turnOf(await reserveFor(late, `l-${randomUUID()}`, { seconds: 30 }, new Date(now.getTime() - 3 * 60_000)));
      expect(await leaseVoiceNoteStage(turn.id, { stage: 'hearing', adapters: ADAPTERS }, now)).toEqual({ granted: false, reason: 'expired' });
      expect(await prisma.voiceNoteTurn.findUniqueOrThrow({ where: { id: turn.id } })).toMatchObject({ state: 'failed', released: true });
      expect(await botDay(late)).toBe(0);
    });

    it('keeps a reservation when its hearing can\'t be read just now, to be asked again', async () => {
      const key = await prisma.voiceProvider.create({ data: { adapter: 'soniox', name: `Away ${tag}`, ownerId: makerId, recognition: true, enabled: true, apiKeyEncrypted: 'iv:tag:away' } });
      providers.push(key.id);
      const away = await newBot('Away');
      ownerKeyBots.set(away, key.id);
      const turn = turnOf(await reserveFor(away, `a-${randomUUID()}`, { seconds: 30 }));
      hearingDown.add(away);
      await expect(leaseVoiceNoteStage(turn.id, { stage: 'hearing', adapters: ADAPTERS })).rejects.toThrow('database away');
      expect(await prisma.voiceNoteTurn.findUniqueOrThrow({ where: { id: turn.id } })).toMatchObject({ state: 'reserved', released: false });
      expect(await leaseVoiceNoteStage(turn.id, { stage: 'hearing', adapters: ADAPTERS })).toMatchObject({ granted: true });
    });

    it('hears only with the key a note was reserved with: a key swapped since gives the reservation back', async () => {
      const first = await prisma.voiceProvider.create({ data: { adapter: 'soniox', name: `First ${tag}`, ownerId: makerId, recognition: true, enabled: true, apiKeyEncrypted: 'iv:tag:first' } });
      const second = await prisma.voiceProvider.create({ data: { adapter: 'soniox', name: `Second ${tag}`, ownerId: makerId, recognition: true, enabled: true, apiKeyEncrypted: 'iv:tag:second' } });
      providers.push(first.id, second.id);
      const swapped = await newBot('Swapped');
      ownerKeyBots.set(swapped, first.id);
      const turn = turnOf(await reserveFor(swapped, `w-${randomUUID()}`, { seconds: 30 }));
      ownerKeyBots.set(swapped, second.id);
      expect(await leaseVoiceNoteStage(turn.id, { stage: 'hearing', adapters: ADAPTERS })).toEqual({ granted: false, reason: 'no-hearing' });
      expect(await prisma.voiceNoteTurn.findUniqueOrThrow({ where: { id: turn.id } })).toMatchObject({ state: 'failed', released: true });
      expect(await botDay(swapped)).toBe(0);
    });

    it('never looks a hearing up while it holds the reservations\' lock, which would take a second connection for every lease that waits', async () => {
      const turn = turnOf(await guestBrick(`nl-${randomUUID()}`));
      const lockWasFree: boolean[] = [];
      atEveryHearing = async () => {
        // A look-up made while this lease holds the lock cannot take it itself
        lockWasFree.push(await prisma.$transaction(async (tx) => (await tx.$queryRaw<{ got: boolean }[]>(Prisma.sql`SELECT pg_try_advisory_xact_lock(hashtext('voice-note-reserve')) AS got`))[0].got));
      };
      try {
        expect(await leaseVoiceNoteStage(turn.id, { stage: 'hearing', adapters: ADAPTERS })).toMatchObject({ granted: true });
      } finally {
        atEveryHearing = null;
      }
      expect(lockWasFree.length).toBeGreaterThanOrEqual(2);
      expect(lockWasFree.every(Boolean)).toBe(true);
      await prisma.voiceNoteTurn.update({ where: { id: turn.id }, data: { state: 'failed', released: true, leaseUntil: null } });
    });

    it('gives the note back, before anything is sent, when its key was taken back while the lease waited for the lock', async () => {
      const first = await prisma.voiceProvider.create({ data: { adapter: 'soniox', name: `Held first ${tag}`, ownerId: makerId, recognition: true, enabled: true, apiKeyEncrypted: 'iv:tag:hf' } });
      const second = await prisma.voiceProvider.create({ data: { adapter: 'soniox', name: `Held second ${tag}`, ownerId: makerId, recognition: true, enabled: true, apiKeyEncrypted: 'iv:tag:hs' } });
      providers.push(first.id, second.id);
      const held = await newBot('Held lock');
      ownerKeyBots.set(held, first.id);
      const turn = turnOf(await reserveFor(held, `hl-${randomUUID()}`, { seconds: 30 }));
      let letGo!: () => void;
      let locked!: () => void;
      const gate = new Promise<void>((resolve) => (letGo = resolve));
      const taken = new Promise<void>((resolve) => (locked = resolve));
      const holder = prisma.$transaction(
        async (tx) => {
          await tx.$executeRaw(Prisma.sql`SELECT pg_advisory_xact_lock(hashtext('voice-note-reserve'))`);
          locked();
          await gate;
        },
        { timeout: 20_000, maxWait: 5_000 }
      );
      await taken;
      const lease = leaseVoiceNoteStage(turn.id, { stage: 'hearing', adapters: ADAPTERS });
      await new Promise((resolve) => setTimeout(resolve, 1_200));
      // The owner takes the key back (the bot now names another) while the lease waits
      ownerKeyBots.set(held, second.id);
      letGo();
      await holder;
      expect(await lease).toEqual({ granted: false, reason: 'no-hearing' });
      expect(await prisma.voiceNoteTurn.findUniqueOrThrow({ where: { id: turn.id } })).toMatchObject({ state: 'failed', released: true });
      expect(await botDay(held)).toBe(0);
    });

    it('puts a note back as it was when its hearing can\'t be read after the lock, so it can be asked again', async () => {
      const key = await prisma.voiceProvider.create({ data: { adapter: 'soniox', name: `After ${tag}`, ownerId: makerId, recognition: true, enabled: true, apiKeyEncrypted: 'iv:tag:af' } });
      providers.push(key.id);
      const after = await newBot('After lock');
      ownerKeyBots.set(after, key.id);
      const turn = turnOf(await reserveFor(after, `af-${randomUUID()}`, { seconds: 30 }));
      let looked = 0;
      atEveryHearing = async () => {
        looked += 1;
        if (looked === 2) throw new Error('database away');
      };
      try {
        await expect(leaseVoiceNoteStage(turn.id, { stage: 'hearing', adapters: ADAPTERS })).rejects.toThrow('database away');
      } finally {
        atEveryHearing = null;
      }
      expect(await prisma.voiceNoteTurn.findUniqueOrThrow({ where: { id: turn.id } })).toMatchObject({ state: 'reserved', released: false });
      expect(await leaseVoiceNoteStage(turn.id, { stage: 'hearing', adapters: ADAPTERS })).toMatchObject({ granted: true });
    });

    it('never starts a reservation that grew too old while its hearing was being looked up, once another took its place', async () => {
      await saveVoiceLimits({ notesAtOnce: 1 }, makerId);
      const later = new Date(Date.now() + 3 * 24 * 60 * 60_000);
      try {
        const first = turnOf(await guestBrick(`r1-${randomUUID()}`, {}, later));
        const realNow = Date.now.bind(Date);
        let second: Reservation | null = null;
        // While the first lease looks the hearing up, the clock passes the first note's start-by time and a second note is reserved
        duringHearing = async () => {
          jest.spyOn(Date, 'now').mockImplementation(() => realNow() + 5_000);
          second = await guestBrick(`r2-${randomUUID()}`, {}, new Date(later.getTime() + 2 * 60_000 + 1));
        };
        let lease;
        try {
          lease = await leaseVoiceNoteStage(first.id, { stage: 'hearing', adapters: ADAPTERS }, new Date(later.getTime() + 2 * 60_000 - 1_000));
        } finally {
          jest.restoreAllMocks();
          jest.spyOn(console, 'error').mockImplementation(() => undefined);
        }
        expect(second).toMatchObject({ ok: true });
        expect(lease).toEqual({ granted: false, reason: 'expired' });
        expect(await prisma.voiceNoteTurn.findUniqueOrThrow({ where: { id: first.id } })).toMatchObject({ state: 'failed', released: true });
        // The second one is the only one heard
        const next = turnOf(second!);
        expect(await leaseVoiceNoteStage(next.id, { stage: 'hearing', adapters: ADAPTERS }, new Date(later.getTime() + 2 * 60_000 + 2))).toMatchObject({ granted: true });
        await prisma.voiceNoteTurn.update({ where: { id: next.id }, data: { state: 'failed', released: true, leaseUntil: null } });
      } finally {
        await saveVoiceLimits({ notesAtOnce: 1_000 }, makerId);
      }
    });

    it('is the same turn for a signed-in person whose account Orbit only learns of between two asks', async () => {
      const uuid = `late-${randomUUID()}`;
      const clientTurnId = turnId();
      // No account yet: counted as a guest
      const first = turnOf(await reserve(uuid, { isGuest: false, clientTurnId, contentHash: 'same' }));
      const person = await prisma.user.create({ data: { uuid, email: `${uuid}@example.test`, name: 'Late' } });
      people.push(person.id);
      expect(await reserve(uuid, { isGuest: false, clientTurnId, contentHash: 'same' })).toMatchObject({ ok: true, replay: true, turn: { id: first.id } });
      expect(await prisma.voiceNoteTurn.count({ where: { clientTurnId } })).toBe(1);
    });

    it('is one turn when the ask that found the account reserves first, and the ask from before it comes after', async () => {
      const uuid = `race-${randomUUID()}`;
      const clientTurnId = turnId();
      let second: Reservation | null = null;
      // The first ask finds no account; before it reserves, the account appears and a second ask reserves under it
      afterWho = async () => {
        const person = await prisma.user.create({ data: { uuid, email: `${uuid}@example.test`, name: 'Race' } });
        people.push(person.id);
        second = await reserve(uuid, { isGuest: false, clientTurnId, contentHash: 'same' });
      };
      const first = await reserve(uuid, { isGuest: false, clientTurnId, contentHash: 'same' });
      expect(second).toMatchObject({ ok: true, replay: false });
      expect(first).toMatchObject({ ok: true, replay: true, turn: { id: turnOf(second!).id } });
      expect(await prisma.voiceNoteTurn.count({ where: { clientTurnId } })).toBe(1);
    });

    it('takes an email as a signed-in person even when the bot server says guest: one turn whichever ask reserves first', async () => {
      const email = `mail-${randomUUID()}@example.test`;
      const clientTurnId = turnId();
      let second: Reservation | null = null;
      afterWho = async () => {
        const person = await prisma.user.create({ data: { uuid: `u-${randomUUID()}`, email, name: 'Mail' } });
        people.push(person.id);
        second = await reserve(email, { isGuest: true, clientTurnId, contentHash: 'same' });
      };
      const first = await reserve(email, { isGuest: true, clientTurnId, contentHash: 'same' });
      expect(second).toMatchObject({ ok: true, replay: false });
      expect(first).toMatchObject({ ok: true, replay: true, turn: { id: turnOf(second!).id } });
      expect(await prisma.voiceNoteTurn.count({ where: { clientTurnId } })).toBe(1);

      // Its lookup failing is a "try again", never a guest's turn
      const lookup = jest.spyOn(prisma.user, 'findUnique').mockRejectedValueOnce(new Error('database away'));
      try {
        await expect(reserve(`other-${randomUUID()}@example.test`, { isGuest: true })).rejects.toMatchObject({ status: 503 });
      } finally {
        lookup.mockRestore();
      }
    });

    it('refuses a signed-in person it can\'t look up just now, rather than file their note as a guest\'s', async () => {
      const lookup = jest.spyOn(prisma.user, 'findUnique').mockRejectedValueOnce(new Error('database away'));
      try {
        await expect(reserve(`signed-${randomUUID()}`, { isGuest: false })).rejects.toMatchObject({ status: 503 });
      } finally {
        lookup.mockRestore();
      }
    });

    it('stops a note at the bot\'s own daily reply cap, on its owner\'s key too', async () => {
      const capped = await newBot('Capped');
      await prisma.bot.update({ where: { id: capped }, data: { dailyReplyCap: 1 } });
      const person = `c-${randomUUID()}`;
      await prisma.botsAiProvider.upsert({ where: { providerId: 'universe-ai' }, create: { providerId: 'universe-ai', name: 'Universe AI', type: 'universe-ai', enabled: true }, update: {} });
      // The first note opens the day's window; its answer is the one reply the bot gives this person today
      expect(await reserveFor(capped, person, { source: 'own-key', seconds: 10 })).toMatchObject({ ok: true });
      await prisma.botsAiUsage.create({ data: { botId: capped, providerId: 'universe-ai', talkedUserId: person, talkedGuest: true } });
      expect(await reserveFor(capped, person, { source: 'own-key', seconds: 10 })).toMatchObject({ ok: false, reason: 'reply-limit', allowance: { allowed: false, limit: 'bot' } });
    });

    it('says a note may wait when only replies being made are in the way, and writes nothing down', async () => {
      const capped = await newBot('Capped, typing');
      await prisma.bot.update({ where: { id: capped }, data: { dailyReplyCap: 2 } });
      const person = `typing-${randomUUID()}`;
      await prisma.botsAiProvider.upsert({ where: { providerId: 'universe-ai' }, create: { providerId: 'universe-ai', name: 'Universe AI', type: 'universe-ai', enabled: true }, update: {} });
      const hits = () => prisma.botReplyLimitHit.count({ where: { botId: capped } });
      const note = () => reserveFor(capped, person, { source: 'own-key', seconds: 10 });
      // One reply made, and one typed message being answered
      expect((await checkReplyAllowance(capped, { userId: person, isGuest: true, source: 'own-key', replyId: '$made' })).allowed).toBe(true);
      await prisma.botsAiUsage.create({ data: { botId: capped, providerId: 'universe-ai', talkedUserId: person, talkedGuest: true } });
      await prisma.replyPlace.deleteMany({ where: { botId: capped } });
      expect((await checkReplyAllowance(capped, { userId: person, isGuest: true, source: 'own-key', replyId: '$typed' })).allowed).toBe(true);
      expect(await note()).toMatchObject({ ok: false, reason: 'reply-limit', allowance: { allowed: false, limit: 'bot', waiting: true } });
      expect(await hits()).toBe(0);
      // It is answered: now the replies are used up
      await prisma.botsAiUsage.create({ data: { botId: capped, providerId: 'universe-ai', talkedUserId: person, talkedGuest: true } });
      await prisma.replyPlace.deleteMany({ where: { botId: capped } });
      const after = await note();
      expect(after).toMatchObject({ ok: false, reason: 'reply-limit', allowance: { allowed: false, limit: 'bot' } });
      expect(after).not.toHaveProperty('allowance.waiting');
      expect(await hits()).toBe(1);
    });

    it('notes that a signed-in person ran out of replies when their note is refused for it, under the lock too', async () => {
      const before = await prisma.appSetting.findUnique({ where: { key: 'bot-limits' }, select: { value: true } });
      await prisma.botsAiProvider.upsert({ where: { providerId: 'universe-ai' }, create: { providerId: 'universe-ai', name: 'Universe AI', type: 'universe-ai', enabled: true }, update: {} });
      const signed = await prisma.user.create({ data: { uuid: `out-${randomUUID()}`, email: `out-${randomUUID()}@example.test`, name: 'Out' } });
      people.push(signed.id);
      const stops = () => prisma.limitStop.count({ where: { product: 'replies', personId: signed.id, reason: 'person' } });
      await saveServerLimits({ fairUsage: { signedIn: 1 } }, makerId);
      try {
        const bot = await newBot('Out of replies');
        const ask = () => reserveFor(bot, signed.uuid, { isGuest: false, source: 'universe-ai', seconds: 10 });
        // Two at once for the one reply: the other may still get it, so they have not run out
        const results = await Promise.all([ask(), ask()]);
        expect(results.filter((result) => result.ok)).toHaveLength(1);
        expect(results.find((result) => !result.ok)).toMatchObject({ reason: 'reply-limit', allowance: { limit: 'universe-ai', waiting: true } });
        expect(await stops()).toBe(0);
        // The reply is made between the first check and the reservation: refused under the lock, and that is noted
        await prisma.voiceNoteTurn.deleteMany({ where: { botId: bot } });
        afterWho = async () => {
          await prisma.botsAiUsage.create({ data: { botId: bot, providerId: 'universe-ai', talkedPersonId: signed.id } });
        };
        const refused = await ask();
        expect(refused).toMatchObject({ ok: false, reason: 'reply-limit' });
        expect(refused).not.toHaveProperty('allowance.waiting');
        expect(await stops()).toBe(1);
      } finally {
        afterWho = null;
        if (before) await prisma.appSetting.update({ where: { key: 'bot-limits' }, data: { value: before.value as never } });
        else await prisma.appSetting.deleteMany({ where: { key: 'bot-limits' } });
      }
    });

    it('takes the last reply under the reservation lock: two notes at the same instant never both get it', async () => {
      const capped = await newBot('Capped at once');
      await prisma.bot.update({ where: { id: capped }, data: { dailyReplyCap: 1 } });
      const person = `race-${randomUUID()}`;
      const results = await Promise.all([reserveFor(capped, person, { seconds: 10 }), reserveFor(capped, person, { seconds: 10 })]);
      expect(results.filter((result) => result.ok)).toHaveLength(1);
      expect(results.find((result) => !result.ok)).toMatchObject({ reason: 'reply-limit', allowance: { allowed: false, limit: 'bot', waiting: true } });
    });

    it('counts a note on its way as a reply, but not one already answered (its usage row is counted instead)', async () => {
      const capped = await newBot('Capped two');
      await prisma.bot.update({ where: { id: capped }, data: { dailyReplyCap: 2 } });
      const person = `way-${randomUUID()}`;
      // One reply already given: its usage row, and its note answered
      const first = turnOf(await reserveFor(capped, person, { seconds: 10 }));
      await prisma.voiceNoteTurn.update({ where: { id: first.id }, data: { state: 'answered' } });
      await prisma.botsAiUsage.create({ data: { botId: capped, providerId: 'universe-ai', talkedUserId: person, talkedGuest: true } });
      // The next note takes the second reply; one more is refused while it is on its way
      expect(await reserveFor(capped, person, { seconds: 10 })).toMatchObject({ ok: true });
      expect(await reserveFor(capped, person, { seconds: 10 })).toMatchObject({ ok: false, reason: 'reply-limit' });
      // Another person is not counted against it
      expect(await reserveFor(capped, `other-${randomUUID()}`, { seconds: 10 })).toMatchObject({ ok: true });
    });

    it('counts a person whose account turned up after the reply limits were read under the account, not under the guest they were filed as', async () => {
      const capped = await newBot('Capped late account');
      await prisma.bot.update({ where: { id: capped }, data: { dailyReplyCap: 1 } });
      const uuid = `late-cap-${randomUUID()}`;
      // The first lookup (the reservation's) and the second (the reply limits') both find no account; it appears right after, with its one reply
      // already given today: the guest this person was filed as has none
      afterWhoSkip = 1;
      afterWho = async () => {
        const person = await prisma.user.create({ data: { uuid, email: `${uuid}@example.test`, name: 'Late cap' } });
        people.push(person.id);
        await prisma.botsAiUsage.create({ data: { botId: capped, providerId: 'universe-ai', talkedUserId: uuid, talkedPersonId: person.id, talkedGuest: false } });
      };
      const result = await reserveFor(capped, uuid, { isGuest: false, source: 'own-key', seconds: 10 });
      afterWhoSkip = 0;
      expect(result).toMatchObject({ ok: false, reason: 'reply-limit', allowance: { allowed: false, limit: 'bot' } });
      expect(await prisma.voiceNoteTurn.count({ where: { botId: capped } })).toBe(0);
    });

    it('counts a heard note as on its way until its text stops being kept, not only for 15 minutes', async () => {
      const capped = await newBot('Capped heard');
      await prisma.bot.update({ where: { id: capped }, data: { dailyReplyCap: 1 } });
      const person = `heard-${randomUUID()}`;
      const heard = turnOf(await reserveFor(capped, person, { seconds: 10 }));
      const long = new Date(Date.now() - 40 * 60_000);
      await windowBegan(capped, long);
      // Heard 40 minutes ago, its text kept for another hour: the person can still be answered, so the reply is spoken for
      await prisma.voiceNoteTurn.update({ where: { id: heard.id }, data: { state: 'heard', createdAt: long, bufferUntil: new Date(Date.now() + 60 * 60_000) } });
      expect(await reserveFor(capped, person, { seconds: 10 })).toMatchObject({ ok: false, reason: 'reply-limit' });
      // Once its text is no longer kept, it is not
      await prisma.voiceNoteTurn.update({ where: { id: heard.id }, data: { bufferUntil: new Date(Date.now() - 60_000) } });
      expect(await reserveFor(capped, person, { seconds: 10 })).toMatchObject({ ok: true });
    });

    it('counts a heard note for as long as its words are kept, not for a time from when it was reserved', async () => {
      const capped = await newBot('Capped seven');
      await prisma.bot.update({ where: { id: capped }, data: { dailyReplyCap: 1 } });
      const person = `heard-${randomUUID()}`;
      const first = turnOf(await reserveFor(capped, person, { seconds: 10 }));
      // Reserved a quarter of an hour ago, heard a minute later: its words are kept until 12 minutes from now, so its answer can still be made
      const reservedAt = new Date(Date.now() - 15 * 60_000 - 5_000);
      await windowBegan(capped, reservedAt);
      await prisma.voiceNoteTurn.update({ where: { id: first.id }, data: { state: 'heard', createdAt: reservedAt, bufferUntil: new Date(Date.now() + 12 * 60_000) } });
      expect(await reserveFor(capped, person, { seconds: 10 })).toMatchObject({ ok: false, reason: 'reply-limit' });
      // Once its words are no longer kept it can never be answered: it holds no place
      await prisma.voiceNoteTurn.update({ where: { id: first.id }, data: { bufferUntil: new Date(Date.now() - 1_000) } });
      expect(await reserveFor(capped, person, { seconds: 10 })).toMatchObject({ ok: true });
    });

    it('counts a note whose answer is being made once when its reply is already reported: the reported reply is a row, and the note is not counted on top of it while its lease is live', async () => {
      const capped = await newBot('Capped five');
      await prisma.bot.update({ where: { id: capped }, data: { dailyReplyCap: 2 } });
      const person = `dup-${randomUUID()}`;
      const live = turnOf(await reserveFor(capped, person, { seconds: 10 }));
      await prisma.voiceNoteTurn.update({ where: { id: live.id }, data: { state: 'answering', generation: 3, leaseUntil: new Date(Date.now() + 60_000) } });
      // Its reply is reported (a usage row) and its lease is still live: one reply is used, none is on its way, so one more is allowed
      await prisma.botsAiUsage.create({ data: { botId: capped, providerId: 'universe-ai', talkedUserId: person, talkedGuest: true } });
      expect(await reserveFor(capped, person, { seconds: 10 })).toMatchObject({ ok: true });
      // That one is on its way: the two places are taken
      expect(await reserveFor(capped, person, { seconds: 10 })).toMatchObject({ ok: false, reason: 'reply-limit' });
    });

    it('counts a note whose answer is being made only while its lease is live: one a bot server dropped after its reply was reported is not counted twice', async () => {
      const capped = await newBot('Capped three');
      await prisma.bot.update({ where: { id: capped }, data: { dailyReplyCap: 2 } });
      const person = `ans-${randomUUID()}`;
      // A note whose answer is being made, with the bot server still holding it: it is one reply on its way
      const live = turnOf(await reserveFor(capped, person, { seconds: 10 }));
      await prisma.voiceNoteTurn.update({ where: { id: live.id }, data: { state: 'answering', generation: 3, leaseUntil: new Date(Date.now() + 60_000) } });
      expect(await reserveFor(capped, person, { seconds: 10 })).toMatchObject({ ok: true });
      expect(await reserveFor(capped, person, { seconds: 10 })).toMatchObject({ ok: false, reason: 'reply-limit' });
      // The bot server reported the reply (its usage row) and stopped before it recorded the answer: the lease runs out, and the turn is
      // not counted on top of its row. One reply is used and one is on its way, so one is left
      await prisma.botsAiUsage.create({ data: { botId: capped, providerId: 'universe-ai', talkedUserId: person, talkedGuest: true } });
      await prisma.voiceNoteTurn.updateMany({ where: { botId: capped, personKey: { not: '' }, id: { not: live.id } }, data: { state: 'answered' } });
      await prisma.voiceNoteTurn.update({ where: { id: live.id }, data: { leaseUntil: new Date(Date.now() - 1_000) } });
      expect(await reserveFor(capped, person, { seconds: 10 })).toMatchObject({ ok: true });
    });

    it('counts a note whose answer is being made while its lease is live, however long ago it was reserved (a heard note takes its answer lease late)', async () => {
      const capped = await newBot('Capped late');
      await prisma.bot.update({ where: { id: capped }, data: { dailyReplyCap: 1 } });
      const person = `late-${randomUUID()}`;
      const first = turnOf(await reserveFor(capped, person, { seconds: 10 }));
      // Reserved 40 minutes ago, heard soon after, its answer lease taken only now: a live lease with no reply reported yet is one reply on its way
      const longAgo = new Date(Date.now() - 40 * 60_000);
      await windowBegan(capped, longAgo);
      await prisma.voiceNoteTurn.update({ where: { id: first.id }, data: { state: 'answering', generation: 2, createdAt: longAgo, leaseUntil: new Date(Date.now() + 2 * 60_000) } });
      expect(await reserveFor(capped, person, { seconds: 10 })).toMatchObject({ ok: false, reason: 'reply-limit' });
      // The lease runs out with nothing reported: it holds no place
      await prisma.voiceNoteTurn.update({ where: { id: first.id }, data: { leaseUntil: new Date(Date.now() - 1_000) } });
      expect(await reserveFor(capped, person, { seconds: 10 })).toMatchObject({ ok: true });
    });

    it('counts a typed reply that is being made, and counts a note once after its reply has taken a place', async () => {
      const capped = await newBot('Capped typed');
      await prisma.bot.update({ where: { id: capped }, data: { dailyReplyCap: 2 } });
      const person = `typed-${randomUUID()}`;
      const ask = (replyId: string) => checkReplyAllowance(capped, { userId: person, isGuest: true, source: 'own-key', replyId });
      expect(await ask('$typed')).toEqual({ allowed: true });
      const clientTurnId = turnId();
      turnOf(await reserveFor(capped, person, { seconds: 10, clientTurnId }));
      expect(await reserveFor(capped, person, { seconds: 10 })).toMatchObject({ ok: false, reason: 'reply-limit' });
      // The note's reply takes over the note's own place: it is not counted as a second one
      expect(await ask(clientTurnId)).toEqual({ allowed: true });
      expect(await ask('$other')).toMatchObject({ allowed: false, limit: 'bot' });
      // The typed reply ends with no usage: its place is free
      await givePlacesBack([{ botId: capped, replyId: '$typed' }]);
      expect(await ask('$other')).toEqual({ allowed: true });
    });

    it('leaves a note from before the window turned out of the new window', async () => {
      const capped = await newBot('Capped turn');
      await prisma.bot.update({ where: { id: capped }, data: { dailyReplyCap: 1 } });
      const person = `turned-${randomUUID()}`;
      const first = turnOf(await reserveFor(capped, person, { seconds: 10 }));
      await prisma.voiceNoteTurn.update({ where: { id: first.id }, data: { state: 'heard', bufferUntil: new Date(Date.now() + 10 * 60_000) } });
      const { createdAt } = await prisma.voiceNoteTurn.findUniqueOrThrow({ where: { id: first.id } });
      // The window turns after that note was asked
      await prisma.replyWindow.updateMany({ where: { key: { contains: capped } }, data: { startedAt: new Date(createdAt.getTime() + 1) } });
      expect(await reserveFor(capped, person, { seconds: 10 })).toMatchObject({ ok: true });
    });

    it('counts both of two notes that begin a window together', async () => {
      const capped = await newBot('Capped together');
      await prisma.bot.update({ where: { id: capped }, data: { dailyReplyCap: 2 } });
      const person = `together-${randomUUID()}`;
      const start = Date.now();
      turnOf(await reserveFor(capped, person, { seconds: 10 }, new Date(start + 5)));
      // Asked a few milliseconds earlier, taken second
      turnOf(await reserveFor(capped, person, { seconds: 10 }, new Date(start)));
      expect(await reserveFor(capped, person, { seconds: 10 }, new Date(start + 10))).toMatchObject({ ok: false, reason: 'reply-limit' });
    });

    it('pairs each reported reply with one note being answered: two notes, one reply reported, leaves one on the way', async () => {
      const capped = await newBot('Capped six');
      await prisma.bot.update({ where: { id: capped }, data: { dailyReplyCap: 3 } });
      const person = `pair-${randomUUID()}`;
      for (let n = 0; n < 2; n += 1) {
        const turn = turnOf(await reserveFor(capped, person, { seconds: 10 }));
        await prisma.voiceNoteTurn.update({ where: { id: turn.id }, data: { state: 'answering', generation: 2, leaseUntil: new Date(Date.now() + 60_000) } });
      }
      await prisma.botsAiUsage.create({ data: { botId: capped, providerId: 'universe-ai', talkedUserId: person, talkedGuest: true } });
      // One used + one on its way = 2 of 3: one more is allowed, and then it is full
      expect(await reserveFor(capped, person, { seconds: 10 })).toMatchObject({ ok: true });
      expect(await reserveFor(capped, person, { seconds: 10 })).toMatchObject({ ok: false, reason: 'reply-limit' });
    });

    it('writes a reply\'s usage row under the lock a reservation counts under, so a row never lands between its two counts (an error row is not held)', async () => {
      const counted = await newBot('Usage lock');
      const providerId = `usage-lock-${tag}`;
      await prisma.botsAiProvider.upsert({ where: { providerId }, create: { providerId, name: 'Usage lock', type: 'openai', enabled: true }, update: {} });
      const report = (extra: Record<string, unknown>) =>
        trackUsage(new NextRequest('http://localhost:3333/api/bots/ai-usage', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ botId: counted, providerId, userId: `u-${randomUUID()}`, isGuest: true, ...extra }) }));
      const rows = () => prisma.botsAiUsage.count({ where: { botId: counted } });
      const until = async (check: () => Promise<boolean>) => {
        for (let wait = 0; wait < 200 && !(await check()); wait++) await new Promise((resolve) => setTimeout(resolve, 25));
        expect(await check()).toBe(true);
      };
      let release: () => void = () => undefined;
      const held = new Promise<void>((resolve) => (release = resolve));
      let locked: () => void = () => undefined;
      const taken = new Promise<void>((resolve) => (locked = resolve));
      // A reservation is in the middle of counting
      const reservation = prisma.$transaction(
        async (tx) => {
          await lockSpeech(tx);
          locked();
          await held;
        },
        SPEECH_LOCK,
      );
      await taken;
      try {
        expect(await (await report({})).json()).toEqual({ status: 'tracked' });
        await waitUntilBlockedOnLock();
        expect(await rows()).toBe(0);
        // An error is no reply: it is written at once, the lock or not
        await report({ error: true });
        await until(async () => (await rows()) === 1);
        expect(await prisma.botsAiUsage.count({ where: { botId: counted, error: false } })).toBe(0);
      } finally {
        release();
        await reservation;
      }
      await until(async () => (await rows()) === 2);
    });

    it('counts a note answered a moment ago as on its way until its reply row has had time to land, and not for the whole time its answer is kept', async () => {
      const capped = await newBot('Capped answered');
      await prisma.bot.update({ where: { id: capped }, data: { dailyReplyCap: 1 } });
      const person = `ans-${randomUUID()}`;
      const first = turnOf(await reserveFor(capped, person, { seconds: 10 }));
      // Answered 30 seconds ago: its answer is kept for 15 minutes from then, and its usage row is not there yet
      await prisma.voiceNoteTurn.update({ where: { id: first.id }, data: { state: 'answered', bufferUntil: new Date(Date.now() + 15 * 60_000 - 30_000) } });
      expect(await reserveFor(capped, person, { seconds: 10 })).toMatchObject({ ok: false, reason: 'reply-limit' });
      // Answered five minutes ago the row has long landed (or never will): the note holds nothing, and the rows decide
      await prisma.voiceNoteTurn.update({ where: { id: first.id }, data: { bufferUntil: new Date(Date.now() + 15 * 60_000 - 5 * 60_000) } });
      expect(await reserveFor(capped, person, { seconds: 10 })).toMatchObject({ ok: true });
    });

    it('keeps a note that was delivered a moment after it was answered counted as on its way for the same short while', async () => {
      const capped = await newBot('Capped delivered');
      await prisma.bot.update({ where: { id: capped }, data: { dailyReplyCap: 1 } });
      const person = `del-${randomUUID()}`;
      const first = turnOf(await reserveFor(capped, person, { seconds: 10 }));
      // Answered 20 seconds ago, then delivered at once: the usage row has not landed
      await prisma.voiceNoteTurn.update({ where: { id: first.id }, data: { state: 'answered', generation: 1, buffer: null, bufferUntil: new Date(Date.now() + 15 * 60_000 - 20_000) } });
      await recordVoiceNote(first.id, { event: 'delivered' });
      const delivered = await prisma.voiceNoteTurn.findUniqueOrThrow({ where: { id: first.id } });
      expect(delivered.state).toBe('delivered');
      expect(delivered.bufferUntil).not.toBeNull();
      expect(await reserveFor(capped, person, { seconds: 10 })).toMatchObject({ ok: false, reason: 'reply-limit' });
      // Delivered long after it was answered it holds nothing
      await prisma.voiceNoteTurn.update({ where: { id: first.id }, data: { bufferUntil: new Date(Date.now() + 15 * 60_000 - 10 * 60_000) } });
      expect(await reserveFor(capped, person, { seconds: 10 })).toMatchObject({ ok: true });
    });

    it('never lets a second note through while the first is being completed at the same moment: its row and its answer land under the lock the reservation counts under', async () => {
      const providerId = `completing-${tag}`;
      await prisma.botsAiProvider.upsert({ where: { providerId }, create: { providerId, name: 'Completing', type: 'openai', enabled: true }, update: {} });
      for (let round = 0; round < 6; round++) {
        const capped = await newBot(`Completing ${round}`);
        await prisma.bot.update({ where: { id: capped }, data: { dailyReplyCap: 1 } });
        const person = `done-${randomUUID()}`;
        const first = turnOf(await reserveFor(capped, person, { seconds: 10 }));
        // Being answered by a bot server that holds it
        await prisma.voiceNoteTurn.update({ where: { id: first.id }, data: { state: 'answering', generation: 1, leaseUntil: new Date(Date.now() + 60_000) } });
        const complete = async () => {
          // The reply's usage row, then the answer, as the bot server reports them
          await trackUsage(new NextRequest('http://localhost:3333/api/bots/ai-usage', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ botId: capped, providerId, userId: person, isGuest: true }) }));
          for (let wait = 0; wait < 200 && (await prisma.botsAiUsage.count({ where: { botId: capped } })) === 0; wait++) await new Promise((resolve) => setTimeout(resolve, 10));
          await recordVoiceNote(first.id, { event: 'answered', generation: 1, answer: 'done' });
        };
        const [, second] = await Promise.all([complete(), reserveFor(capped, person, { seconds: 10 })]);
        expect(second).toMatchObject({ ok: false, reason: 'reply-limit' });
      }
    });

    it('stops at the hour\'s minutes and the notes heard at once, for everyone, with "busy"', async () => {
      await saveVoiceLimits({ notesAtOnce: 1 }, makerId);
      try {
        // A note reserved a moment ago is still starting, and takes the one place
        await prisma.voiceNoteTurn.create({
          data: { scope: 'bot', personKey: `guest:o-${randomUUID()}`, target: botId, botId, clientTurnId: turnId(), fingerprint: randomUUID(), payer: 'universe-ai', providerId: providers[0], seconds: 10, state: 'reserved' },
        });
        expect(await reserve(`a-${randomUUID()}`)).toMatchObject({ ok: false, reason: 'busy' });
      } finally {
        await saveVoiceLimits({ notesAtOnce: 1_000 }, makerId);
      }
    });

    it('counts the Brick for guests on a guest\'s own minutes and their universe\'s', async () => {
      const g1 = `g1-${randomUUID()}`;
      expect(await guestBrick(g1)).toMatchObject({ ok: true, turn: { payer: 'universe-ai' } });
      expect(await guestBrick(g1)).toMatchObject({ ok: true });
      expect(await guestBrick(g1)).toMatchObject({ ok: false, reason: 'note-minutes', limit: 'person' });
      expect(await guestBrick(`g2-${randomUUID()}`)).toMatchObject({ ok: true });
      expect(await guestBrick(`g3-${randomUUID()}`)).toMatchObject({ ok: false, reason: 'note-minutes', limit: 'universe' });
    });

    it('refuses a note longer than the longest voice note, read live from the Limits page, and a length nobody measured', async () => {
      // Room in the person's and the bot's minutes, so only the length decides
      const quiet = await newBot('Long');
      const ask = (seconds: unknown) => reserveFor(quiet, `x-${randomUUID()}`, { seconds });
      await saveVoiceLimits({ noteMinutesPerPerson: 60 }, makerId);
      try {
        // 5 minutes by default, with the second the measurement may run over
        expect(await ask(301)).toMatchObject({ ok: true });
        expect(await ask(302)).toEqual({ ok: false, reason: 'too-long', longestSeconds: 300 });
        await saveVoiceLimits({ longestNoteSeconds: 60 }, makerId);
        expect(await ask(62)).toEqual({ ok: false, reason: 'too-long', longestSeconds: 60 });
        expect(await ask(61)).toMatchObject({ ok: true });
      } finally {
        await saveVoiceLimits({ longestNoteSeconds: 300, noteMinutesPerPerson: 3 }, makerId);
      }
      await expect(reserve(`x-${randomUUID()}`, { seconds: '60' })).rejects.toMatchObject({ status: 400 });
      await expect(reserve(`x-${randomUUID()}`, { seconds: 0 })).rejects.toMatchObject({ status: 400 });
    });
  });

  describe('running a turn', () => {
    const fresh = async () => turnOf(await reserve(`p-${randomUUID()}`));

    it('hears once, answers once, keeps the answer for a lost reply and deletes it when the device has it', async () => {
      const person = `p-${randomUUID()}`;
      const clientTurnId = turnId();
      const turn = turnOf(await reserve(person, { clientTurnId, contentHash: 'h' }));
      const hearing = await leaseVoiceNoteStage(turn.id, { stage: 'hearing', adapters: ADAPTERS });
      expect(hearing).toMatchObject({ granted: true, generation: 1, hearing: { route: 'universe-ai', provider: { adapter: 'soniox' } } });
      // A second bot server at the same moment gets nothing
      expect(await leaseVoiceNoteStage(turn.id, { stage: 'hearing', adapters: ADAPTERS })).toEqual({ granted: false, reason: 'held' });
      await recordVoiceNote(turn.id, { event: 'submitted', generation: 1, refs: { file: 'f-1', transcription: 't-1' } });
      await recordVoiceNote(turn.id, { event: 'heard', generation: 1, transcript: 'Where is the coffee?', seconds: 58 });

      const answer = await leaseVoiceNoteStage(turn.id, { stage: 'answer' });
      expect(answer).toMatchObject({ granted: true, generation: 2, transcript: 'Where is the coffee?' });
      await recordVoiceNote(turn.id, { event: 'answered', generation: 2, answer: 'Second row.' });

      // The reply got lost: the same turn gives the same answer, with nothing run again
      expect(await reserve(person, { clientTurnId, contentHash: 'h' })).toMatchObject({ ok: true, replay: true, answer: { transcript: 'Where is the coffee?', answer: 'Second row.' } });
      const row = await prisma.voiceNoteTurn.findUniqueOrThrow({ where: { id: turn.id } });
      expect(row.buffer).not.toContain('coffee');
      expect(row).toMatchObject({ heardSeconds: 58, seconds: 60 });

      await recordVoiceNote(turn.id, { event: 'delivered' });
      expect(await prisma.voiceNoteTurn.findUniqueOrThrow({ where: { id: turn.id } })).toMatchObject({ state: 'delivered', buffer: null });
      expect(await reserve(person, { clientTurnId, contentHash: 'h' })).toMatchObject({ ok: true, turn: { state: 'delivered' } });
    });

    it('writes what was heard to the books once, paid by Universe AI, and never as 0 when the cost is not known (audit F4)', async () => {
      const turn = await fresh();
      await leaseVoiceNoteStage(turn.id, { stage: 'hearing', adapters: ADAPTERS });
      await recordVoiceNote(turn.id, { event: 'heard', generation: 1, transcript: 'Hello', seconds: 12 });
      // The same event again (a retry that gets past the fence) adds nothing
      await prisma.voiceNoteTurn.update({ where: { id: turn.id }, data: { state: 'hearing' } });
      await recordVoiceNote(turn.id, { event: 'heard', generation: 1, transcript: 'Hello', seconds: 12 }).catch(() => undefined);
      const events = await prisma.meterEvent.findMany({ where: { kind: 'speech', eventId: `speech:note:${turn.id}` } });
      expect(events).toHaveLength(1);
      expect(events[0]).toMatchObject({ kind: 'speech', pool: 'chat', unit: 'second', quantity: BigInt(12), payerKind: 'universe', costMicros: null, basis: 'unknown', sourceRef: `voice_note_turns:${turn.id}` });
      const priced = await fresh();
      await leaseVoiceNoteStage(priced.id, { stage: 'hearing', adapters: ADAPTERS });
      await recordVoiceNote(priced.id, { event: 'heard', generation: 1, transcript: 'Hi', seconds: 5, costMicros: 450 });
      expect(await prisma.meterEvent.findUniqueOrThrow({ where: { eventId: `speech:note:${priced.id}` } })).toMatchObject({ costMicros: BigInt(450), basis: 'estimated', quantity: BigInt(5) });
    });

    it('a recovery that read an expired lease does not take the turn over once the bot server has renewed it', async () => {
      const turn = await fresh();
      await leaseVoiceNoteStage(turn.id, { stage: 'hearing', adapters: ADAPTERS });
      await recordVoiceNote(turn.id, { event: 'submitted', generation: 1, refs: { file: 'f-1', transcription: 't-1' } });
      await prisma.voiceNoteTurn.update({ where: { id: turn.id }, data: { leaseUntil: new Date(Date.now() - 5_000) } });
      const real = prisma.voiceNoteTurn.findUnique.bind(prisma.voiceNoteTurn);
      const spy = jest.spyOn(prisma.voiceNoteTurn, 'findUnique').mockImplementationOnce(((args: never) =>
        real(args).then(async (row) => {
          // The first bot server reports its progress now, which renews the lease without a new generation
          await prisma.voiceNoteTurn.update({ where: { id: turn.id }, data: { leaseUntil: new Date(Date.now() + 60_000) } });
          return row;
        })) as never);
      expect(await leaseVoiceNoteStage(turn.id, { stage: 'hearing', adapters: ADAPTERS })).toEqual({ granted: false, reason: 'held' });
      spy.mockRestore();
      expect(await prisma.voiceNoteTurn.findUniqueOrThrow({ where: { id: turn.id } })).toMatchObject({ state: 'hearing', generation: 1 });
    });

    it('fences out a bot server whose lease was taken over', async () => {
      const turn = await fresh();
      await leaseVoiceNoteStage(turn.id, { stage: 'hearing', adapters: ADAPTERS });
      await prisma.voiceNoteTurn.update({ where: { id: turn.id }, data: { leaseUntil: new Date(Date.now() - 1_000), providerRefs: { transcription: 't-9' } } });
      // Another picks it up: its provider ids are known, so it looks the hearing up instead of sending the note again
      expect(await leaseVoiceNoteStage(turn.id, { stage: 'hearing', adapters: ADAPTERS })).toMatchObject({ granted: true, generation: 2, reconcile: { transcription: 't-9' } });
      await expect(recordVoiceNote(turn.id, { event: 'heard', generation: 1, transcript: 'late' })).rejects.toMatchObject({ status: 409 });
      await recordVoiceNote(turn.id, { event: 'heard', generation: 2, transcript: 'on time' });
    });

    it('never sends a note again when nobody knows whether the provider got it', async () => {
      const turn = await fresh();
      await leaseVoiceNoteStage(turn.id, { stage: 'hearing', adapters: ADAPTERS });
      await prisma.voiceNoteTurn.update({ where: { id: turn.id }, data: { leaseUntil: new Date(Date.now() - 1_000) } });
      expect(await leaseVoiceNoteStage(turn.id, { stage: 'hearing', adapters: ADAPTERS })).toEqual({ granted: false, reason: 'uncertain' });
      expect(await prisma.voiceNoteTurn.findUniqueOrThrow({ where: { id: turn.id } })).toMatchObject({ state: 'uncertain', released: false });
    });

    it('gives back a reservation the provider never charged for, and keeps one it may have', async () => {
      const turn = await fresh();
      const before = await botDay();
      await leaseVoiceNoteStage(turn.id, { stage: 'hearing', adapters: ADAPTERS });
      await recordVoiceNote(turn.id, { event: 'hearing-failed', generation: 1, charged: 'no' });
      expect(await prisma.voiceNoteTurn.findUniqueOrThrow({ where: { id: turn.id } })).toMatchObject({ state: 'failed', released: true });
      // A Universe AI note never counted on the bot's live listening day, so nothing comes off it
      expect(await botDay()).toBe(before);

      const timedOut = await fresh();
      await leaseVoiceNoteStage(timedOut.id, { stage: 'hearing', adapters: ADAPTERS });
      await recordVoiceNote(timedOut.id, { event: 'hearing-failed', generation: 1, charged: 'unknown' });
      expect(await prisma.voiceNoteTurn.findUniqueOrThrow({ where: { id: timedOut.id } })).toMatchObject({ state: 'failed', released: false });
    });

    it('writes a charged hearing that gave no words into the books once, with the note\'s seconds, and nothing for one that only may have been charged', async () => {
      const event = (id: string) => prisma.meterEvent.findUnique({ where: { eventId: `speech:note:${id}` } });
      const charged = await fresh();
      await leaseVoiceNoteStage(charged.id, { stage: 'hearing', adapters: ADAPTERS });
      await recordVoiceNote(charged.id, { event: 'hearing-failed', generation: 1, charged: 'yes' });
      expect(await event(charged.id)).toMatchObject({ kind: 'speech', quantity: BigInt(charged.seconds), payerKind: 'universe', costMicros: null, basis: 'unknown' });
      // In the books, so no longer also held as waiting
      expect(await prisma.voiceNoteTurn.findUniqueOrThrow({ where: { id: charged.id } })).toMatchObject({ state: 'failed', released: false, heardSeconds: charged.seconds });

      const unsure = await fresh();
      await leaseVoiceNoteStage(unsure.id, { stage: 'hearing', adapters: ADAPTERS });
      await recordVoiceNote(unsure.id, { event: 'hearing-failed', generation: 1, charged: 'unknown' });
      expect(await event(unsure.id)).toBeNull();
    });

    it('tries the answer again from the words heard, never hearing the note again, and keeps the hearing counted', async () => {
      const turn = await fresh();
      await leaseVoiceNoteStage(turn.id, { stage: 'hearing', adapters: ADAPTERS });
      await recordVoiceNote(turn.id, { event: 'heard', generation: 1, transcript: 'Hello' });
      await leaseVoiceNoteStage(turn.id, { stage: 'answer' });
      await recordVoiceNote(turn.id, { event: 'answer-failed', generation: 2 });
      expect(await leaseVoiceNoteStage(turn.id, { stage: 'hearing', adapters: ADAPTERS })).toEqual({ granted: false, reason: 'heard' });
      expect(await leaseVoiceNoteStage(turn.id, { stage: 'answer' })).toMatchObject({ granted: true, generation: 3, transcript: 'Hello' });
      expect(await prisma.voiceNoteTurn.findUniqueOrThrow({ where: { id: turn.id } })).toMatchObject({ released: false });
    });

    it('says an answer is no longer kept after its 15 minutes', async () => {
      const person = `p-${randomUUID()}`;
      const clientTurnId = turnId();
      const turn = turnOf(await reserve(person, { clientTurnId, contentHash: 'h' }));
      await leaseVoiceNoteStage(turn.id, { stage: 'hearing', adapters: ADAPTERS });
      await recordVoiceNote(turn.id, { event: 'heard', generation: 1, transcript: 'Hi' });
      await leaseVoiceNoteStage(turn.id, { stage: 'answer' });
      await recordVoiceNote(turn.id, { event: 'answered', generation: 2, answer: 'Hello!' });
      await prisma.voiceNoteTurn.update({ where: { id: turn.id }, data: { bufferUntil: new Date(Date.now() - 1_000) } });
      expect(await reserve(person, { clientTurnId, contentHash: 'h' })).toEqual({ ok: false, reason: 'expired' });
    });

    it('keeps room for the answer: a long note in a three-byte language is cut to half of what a turn keeps, so a long answer still fits', async () => {
      const person = `p-${randomUUID()}`;
      const turn = turnOf(await reserve(person, { clientTurnId: turnId(), contentHash: 'h' }));
      await leaseVoiceNoteStage(turn.id, { stage: 'hearing', adapters: ADAPTERS });
      await recordVoiceNote(turn.id, { event: 'heard', generation: 1, transcript: '字'.repeat(20_000) });
      const lease = await leaseVoiceNoteStage(turn.id, { stage: 'answer' });
      expect(lease).toMatchObject({ granted: true });
      await expect(recordVoiceNote(turn.id, { event: 'answered', generation: 2, answer: '答'.repeat(5_000) })).resolves.toMatchObject({ state: 'answered' });
    });

    it('keeps an answer that is the empty text as an answer, and reads a provider name the way discovery does', async () => {
      const person = `p-${randomUUID()}`;
      const clientTurnId = turnId();
      const turn = turnOf(await reserve(person, { clientTurnId, contentHash: 'h' }));
      // Not trimmed, not lower-case: it is still the provider the bot server can send a file to
      expect(await leaseVoiceNoteStage(turn.id, { stage: 'hearing', adapters: [' Soniox '] })).toMatchObject({ granted: true });
      await recordVoiceNote(turn.id, { event: 'heard', generation: 1, transcript: 'Hi' });
      await leaseVoiceNoteStage(turn.id, { stage: 'answer' });
      await recordVoiceNote(turn.id, { event: 'answered', generation: 2, answer: '' });
      expect(await reserve(person, { clientTurnId, contentHash: 'h' })).toMatchObject({ ok: true, replay: true, answer: { answer: '' } });
    });

    it('looks the hearing up again once it holds the reservations’ lock: a hearing taken away while it waited is not used', async () => {
      const turn = await fresh();
      let release: () => void = () => undefined;
      const held = new Promise<void>((resolve) => { release = resolve; });
      let locked: () => void = () => undefined;
      const lockTaken = new Promise<void>((resolve) => { locked = resolve; });
      const other = prisma.$transaction(async (tx) => {
        await tx.$executeRaw`SELECT pg_advisory_xact_lock(hashtext('voice-note-reserve'))`;
        locked();
        await held;
      });
      await lockTaken;
      const leasing = leaseVoiceNoteStage(turn.id, { stage: 'hearing', adapters: ADAPTERS });
      // The lease has reached the database and is waiting on the lock the other transaction holds
      await waitUntilBlockedOnLock();
      await prisma.voiceProvider.update({ where: { id: providers[0] }, data: { enabled: false } });
      try {
        release();
        await other;
        expect(await leasing).toEqual({ granted: false, reason: 'no-hearing' });
        expect(await prisma.voiceNoteTurn.findUniqueOrThrow({ where: { id: turn.id } })).toMatchObject({ state: 'failed', released: true });
      } finally {
        await prisma.voiceProvider.update({ where: { id: providers[0] }, data: { enabled: true } });
      }
    });

    it('never hears with Universe AI once it is turned off after the reservation, and gives the reservation back', async () => {
      const turn = await fresh();
      await prisma.voiceProvider.update({ where: { id: providers[0] }, data: { enabled: false } });
      try {
        expect(await leaseVoiceNoteStage(turn.id, { stage: 'hearing', adapters: ADAPTERS })).toEqual({ granted: false, reason: 'no-hearing' });
        expect(await prisma.voiceNoteTurn.findUniqueOrThrow({ where: { id: turn.id } })).toMatchObject({ state: 'failed', released: true });
      } finally {
        await prisma.voiceProvider.update({ where: { id: providers[0] }, data: { enabled: true } });
      }
    });
  });

  describe('deleting what the provider still holds', () => {
    it('hands each job to one bot server once, and is done on a 2xx or 404', async () => {
      const object = randomUUID();
      const file = await addVoiceNoteCleanup({ providerId: providers[0], kind: 'file', objectId: `f-${object}` });
      const transcription = await addVoiceNoteCleanup({ providerId: providers[0], kind: 'transcription', objectId: `t-${object}` });
      expect(await addVoiceNoteCleanup({ providerId: providers[0], kind: 'file', objectId: `f-${object}` })).toEqual(file);
      const [first, second] = await Promise.all([claimVoiceNoteCleanups({ limit: 50 }), claimVoiceNoteCleanups({ limit: 50 })]);
      const handed = [...first, ...second].filter((job) => job.id === file.id || job.id === transcription.id);
      expect(handed.map((job) => job.id).sort()).toEqual([file.id, transcription.id].sort());
      expect(handed[0].provider).toMatchObject({ adapter: 'soniox', apiKeyEncrypted: 'iv:tag:ua' });
      const leaseOf = (id: string) => handed.find((job) => job.id === id)!.lease;
      expect(await settleVoiceNoteCleanup(transcription.id, { status: 204, lease: leaseOf(transcription.id) })).toMatchObject({ state: 'done' });
      expect(await settleVoiceNoteCleanup(file.id, { status: 404, lease: leaseOf(file.id) })).toMatchObject({ state: 'done' });
    });

    it('takes an answer only from the bot server holding the job now, and never hands out a job before its time', async () => {
      const job = await addVoiceNoteCleanup({ providerId: providers[0], kind: 'file', objectId: `f-${randomUUID()}` });
      const now = new Date();
      const late = (await claimVoiceNoteCleanups({ limit: 50 }, now)).find((handed) => handed.id === job.id)!;
      // Its hold ran out and another bot server took it
      const later = new Date(now.getTime() + 3 * 60_000);
      await prisma.voiceNoteCleanup.update({ where: { id: job.id }, data: { leaseUntil: new Date(now.getTime() - 1) } });
      const current = (await claimVoiceNoteCleanups({ limit: 50 }, later)).find((handed) => handed.id === job.id)!;
      expect(current.lease).not.toBe(late.lease);
      await expect(settleVoiceNoteCleanup(job.id, { failed: true, lease: late.lease }, later)).rejects.toMatchObject({ status: 409 });
      await expect(settleVoiceNoteCleanup(job.id, { status: 204, lease: late.lease }, later)).rejects.toMatchObject({ status: 409 });
      await expect(settleVoiceNoteCleanup(job.id, { failed: true }, later)).rejects.toMatchObject({ status: 400 });
      const waiting = await settleVoiceNoteCleanup(job.id, { status: 500, lease: current.lease }, later);
      expect(waiting).toMatchObject({ state: 'pending' });
      // Waits for its new time, however soon another bot server asks
      expect((await claimVoiceNoteCleanups({ limit: 50 }, later)).some((handed) => handed.id === job.id)).toBe(false);
    });

    it('never takes a job settled by another bot server between reading the due jobs and taking it', async () => {
      const job = await addVoiceNoteCleanup({ providerId: providers[0], kind: 'file', objectId: `f-${randomUUID()}` });
      const now = new Date();
      const read = prisma.voiceNoteCleanup.findMany.bind(prisma.voiceNoteCleanup);
      // Another bot server settles it with a failure right after this one read it as due
      const between = jest.spyOn(prisma.voiceNoteCleanup, 'findMany').mockImplementationOnce((async (args: Parameters<typeof read>[0]) => {
        const due = await read(args);
        await prisma.voiceNoteCleanup.update({ where: { id: job.id }, data: { nextAt: new Date(now.getTime() + 60_000), leaseUntil: null, attempts: 1 } });
        return due;
      }) as never);
      try {
        const handed = await claimVoiceNoteCleanups({ limit: 50 }, now);
        expect(between).toHaveBeenCalled();
        expect(handed.some((taken) => taken.id === job.id)).toBe(false);
        expect(await prisma.voiceNoteCleanup.findUniqueOrThrow({ where: { id: job.id } })).toMatchObject({ leaseUntil: null });
      } finally {
        between.mockRestore();
      }
    });

    it('tries a 409 again in 30 seconds and anything else later each time, and tells the engineers once after a day', async () => {
      const job = await addVoiceNoteCleanup({ providerId: providers[0], kind: 'transcription', objectId: `t-${randomUUID()}` });
      const now = new Date();
      // Held by this bot server for each answer, as a claim does
      const hold = async () => {
        const lease = new Date(now.getTime() + 60_000 + Math.floor(Math.random() * 60_000));
        await prisma.voiceNoteCleanup.update({ where: { id: job.id }, data: { leaseUntil: lease } });
        return lease.toISOString();
      };
      const busy = await settleVoiceNoteCleanup(job.id, { status: 409, lease: await hold() }, now);
      expect(new Date(busy.nextAt!).getTime() - now.getTime()).toBe(30_000);
      const first = await settleVoiceNoteCleanup(job.id, { status: 500, lease: await hold() }, now);
      const second = await settleVoiceNoteCleanup(job.id, { failed: true, lease: await hold() }, now);
      expect(new Date(second.nextAt!).getTime() - now.getTime()).toBeGreaterThan(new Date(first.nextAt!).getTime() - now.getTime());
      const later = new Date(now.getTime() + 25 * 60 * 60_000);
      await settleVoiceNoteCleanup(job.id, { status: 429, lease: await hold() }, later);
      await settleVoiceNoteCleanup(job.id, { status: 429, lease: await hold() }, later);
      expect(Sentry.captureMessage).toHaveBeenCalledTimes(1);
    });

    it('does not set aside a job that another bot server took after it was read', async () => {
      const gone = await prisma.voiceProvider.create({ data: { adapter: 'soniox', name: `Gone2 ${tag}`, recognition: true, enabled: true, models: [] } });
      providers.push(gone.id);
      const job = await addVoiceNoteCleanup({ providerId: gone.id, kind: 'file', objectId: `f-${randomUUID()}` });
      const real = prisma.voiceNoteCleanup.findMany.bind(prisma.voiceNoteCleanup);
      const spy = jest.spyOn(prisma.voiceNoteCleanup, 'findMany').mockImplementationOnce(((args: never) =>
        real(args).then(async (rows) => {
          await prisma.voiceNoteCleanup.update({ where: { id: job.id }, data: { leaseUntil: new Date(Date.now() + 120_000) } });
          return rows;
        })) as never);
      await claimVoiceNoteCleanups({ limit: 50 });
      spy.mockRestore();
      expect(await prisma.voiceNoteCleanup.findUniqueOrThrow({ where: { id: job.id } })).toMatchObject({ state: 'pending' });
    });

    it('sets aside a job whose provider is gone', async () => {
      const gone = await prisma.voiceProvider.create({ data: { adapter: 'soniox', name: `Gone ${tag}`, recognition: true, enabled: true, models: [] } });
      providers.push(gone.id);
      const job = await addVoiceNoteCleanup({ providerId: gone.id, kind: 'file', objectId: `f-${randomUUID()}` });
      const jobs = await claimVoiceNoteCleanups({ limit: 50 });
      expect(jobs.some((handed) => handed.id === job.id)).toBe(false);
      expect(await prisma.voiceNoteCleanup.findUniqueOrThrow({ where: { id: job.id } })).toMatchObject({ state: 'orphaned' });
    });
  });
});
