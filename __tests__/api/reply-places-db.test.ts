/**
 * A reply holds its place in the limits while it is being made, against a real database. Runs only with ROLES_DB_TEST=yes and a
 * DATABASE_URL to a migrated throwaway database:
 *
 *   ROLES_DB_TEST=yes DATABASE_URL=postgres://... npx jest __tests__/api/reply-places-db.test.ts
 */
import { randomUUID } from 'node:crypto';
import { NextRequest } from 'next/server';

jest.mock('@sentry/nextjs', () => ({ captureException: jest.fn(), captureMessage: jest.fn() }));
jest.mock('@/lib/auth-session', () => ({ getSessionUser: jest.fn(async () => null) }));
jest.mock('@/lib/tool-signin', () => ({ syncToolSignInNotices: jest.fn(async () => undefined) }));
jest.mock('@/lib/service-tokens', () => ({ requireServiceToken: jest.fn() }));
// A report with no id of its own is answered before its row is written; the books are told once it is, which is what the tests wait for
let written: (() => void) | null = null;
jest.mock('@/lib/meter', () => {
  const actual = jest.requireActual('@/lib/meter');
  return {
    ...actual,
    recordModelCall: jest.fn(async (...args: unknown[]) => {
      const receipt = await actual.recordModelCall(...args);
      written?.();
      return receipt;
    }),
  };
});

import { prisma } from '@/lib/db';
import { POST as trackUsage } from '@/app/api/bots/ai-usage/route';
import { POST as placesRoute } from '@/app/api/bots/reply-places/route';
import { ensureDefaultBrick } from '@/lib/brick-default';
import { NORMAL_LOOK, changeItem, checkRun, claimWork, createItem, finishRun, goalsRoom, markHeldTold } from '@/lib/brick-items';
import { recordGrant } from '@/lib/meter-grants';
import { checkReplyAllowance, replyRoomNow } from '@/lib/reply-limits';
import { givePlacesBack, lockReplies, renewPlaces } from '@/lib/reply-places';
import { countedSince } from '@/lib/usage-window';
import { waitUntilBlockedOnLock } from '../helpers/db-blocked';

const run = process.env.ROLES_DB_TEST === 'yes' ? describe : describe.skip;

const tag = randomUUID().slice(0, 8);
const people: string[] = [];
const bots: string[] = [];
const SEC = 1000;
const MIN = 60 * SEC;
const HOUR = 60 * MIN;
// Thursday 12 Nov 2026, 9:00 in Kuwait. Every window below starts here and lasts 5 hours
const NOW = new Date('2026-11-12T06:00:00Z');
const at = (ms: number) => new Date(NOW.getTime() + ms);

async function person(name: string) {
  const user = await prisma.user.create({ data: { uuid: `${name}-${tag}`, email: `${name}-${tag}@example.test`, name } });
  people.push(user.id);
  await prisma.userPreference.create({ data: { userId: user.id, key: 'timeZone', value: 'Asia/Kuwait' } });
  const { brick } = await ensureDefaultBrick(user.id);
  bots.push(brick!.id);
  await prisma.replyWindow.create({ data: { key: `ua:person:${user.id}`, startedAt: NOW } });
  return { id: user.id, uuid: user.uuid, brickId: brick!.id };
}
type Person = Awaited<ReturnType<typeof person>>;

/** Replies already finished in the window. */
async function used(who: Person, count: number, channel: 'dm' | 'task' = 'dm', when = MIN) {
  await prisma.botsAiUsage.createMany({ data: Array.from({ length: count }, () => ({ botId: who.brickId, providerId: 'universe-ai', talkedPersonId: who.id, channel, timestamp: at(when) })) });
}

const ask = (who: Person, replyId: string | undefined, now = at(2 * MIN)) => checkReplyAllowance(who.brickId, { userId: who.uuid, isGuest: false, source: 'universe-ai', replyId }, now);
const allowed = async (who: Person, replyId: string | undefined, now?: Date) => (await ask(who, replyId, now)).allowed;

const send = (who: Person, body: Record<string, unknown>) =>
  trackUsage(
    new NextRequest('http://orbit/api/bots/ai-usage', { method: 'POST', body: JSON.stringify({ botId: who.brickId, providerId: 'universe-ai', userId: who.uuid, isGuest: false, channel: 'dm', tokensUsed: 10, apiCalls: 1, latency: 5, timestamp: at(3 * MIN).toISOString(), ...body }) }),
  );

async function report(who: Person, body: Record<string, unknown>) {
  const saved = new Promise<void>((resolve) => (written = resolve));
  const response = await send(who, body);
  expect(response.status).toBeLessThan(300);
  await saved;
}

const counted = (who: Person, since = NOW) => prisma.botsAiUsage.count({ where: { talkedPersonId: who.id, error: false, greeting: false, imageRead: false, ...countedSince(since) } });
const livePlacesOf = (who: Person) => prisma.replyPlace.count({ where: { personKey: `person:${who.id}`, endedAt: null } });

run('a reply holds its place while it is being made', () => {
  beforeAll(async () => {
    await prisma.appSetting.deleteMany({ where: { key: 'server-limits' } }).catch(() => undefined);
    await prisma.botsAiProvider.upsert({ where: { providerId: 'universe-ai' }, create: { providerId: 'universe-ai', name: 'Universe AI', type: 'universe-ai', enabled: true }, update: {} });
  });
  afterAll(async () => {
    await prisma.replyPlace.deleteMany({ where: { botId: { in: bots } } });
    await prisma.user.deleteMany({ where: { id: { in: people } } });
    await prisma.$disconnect();
  });

  it('gives the last place to one of eight messages asked at once', async () => {
    const who = await person('rpeight');
    await used(who, 29);
    const answers = await Promise.all(Array.from({ length: 8 }, (_, index) => ask(who, `$m${index}`)));
    expect(answers.filter((one) => one.allowed)).toHaveLength(1);
    expect(answers.filter((one) => !one.allowed)).toEqual(Array.from({ length: 7 }, () => expect.objectContaining({ limit: 'universe-ai', resetsAt: at(5 * HOUR).toISOString() })));
    expect(await livePlacesOf(who)).toBe(1);
  });

  it('says a reply may wait when only replies being made are in the way, and writes nothing down', async () => {
    const who = await person('rpwait');
    await used(who, 29);
    const ranOut = () => prisma.botReplyLimitHit.count({ where: { botId: who.brickId } });
    expect(await allowed(who, '$first')).toBe(true);
    expect(await ask(who, '$second')).toMatchObject({ allowed: false, limit: 'universe-ai', resetsAt: at(5 * HOUR).toISOString(), waiting: true });
    expect(await ranOut()).toBe(0);
    // The first one finishes: now it is used up, with nothing to wait for
    await report(who, { replyId: '$first' });
    const after = await ask(who, '$second');
    expect(after).toMatchObject({ allowed: false, limit: 'universe-ai' });
    expect(after).not.toHaveProperty('waiting');
    expect(await ranOut()).toBe(1);
  });

  it('counts a reply by when it was asked for when working out whether there is room now', async () => {
    const who = await person('rproom');
    const limits = { signedIn: 1, windowHours: 5 };
    // Finished inside this window, asked for before it began
    await prisma.botsAiUsage.create({ data: { botId: who.brickId, providerId: 'universe-ai', talkedPersonId: who.id, channel: 'dm', timestamp: at(MIN), countedAt: at(-MIN) } });
    expect(await replyRoomNow(prisma, who.id, limits, at(2 * MIN))).toBe(true);
    await used(who, 1);
    expect(await replyRoomNow(prisma, who.id, limits, at(2 * MIN))).toBe(false);
  });

  it('gives the last place of what a Brick’s guests share to one of them', async () => {
    const owner = await person('rpguests');
    const guest = (index: number) => ({ userId: `guest-${tag}-${index}`, isGuest: true, source: 'universe-ai' as const });
    await prisma.replyWindow.create({ data: { key: `ua:guests:${owner.brickId}`, startedAt: NOW } });
    await prisma.botsAiUsage.createMany({ data: Array.from({ length: 199 }, (_, index) => ({ botId: owner.brickId, providerId: 'universe-ai', talkedUserId: `earlier-${index}`, talkedGuest: true, timestamp: at(MIN) })) });
    const answers = await Promise.all(Array.from({ length: 8 }, (_, index) => checkReplyAllowance(owner.brickId, { ...guest(index), replyId: `$g${index}` }, at(2 * MIN))));
    expect(answers.filter((one) => one.allowed)).toHaveLength(1);
  });

  it('gives the last place under a Brick’s own number to one reply, on the maker’s own key too', async () => {
    const owner = await person('rpcap');
    const talker = await person('rpcaptalker');
    await prisma.bot.update({ where: { id: owner.brickId }, data: { dailyReplyCap: 1 } });
    const answers = await Promise.all(Array.from({ length: 8 }, (_, index) => checkReplyAllowance(owner.brickId, { userId: talker.uuid, isGuest: false, source: 'own-key', replyId: `$c${index}` }, at(2 * MIN))));
    expect(answers.filter((one) => one.allowed)).toHaveLength(1);
  });

  it('counts one place and then one reply for a reply asked and reported twice', async () => {
    const who = await person('rptwice');
    await used(who, 28);
    expect(await allowed(who, '$same')).toBe(true);
    expect(await allowed(who, '$same')).toBe(true);
    expect(await livePlacesOf(who)).toBe(1);
    expect(await allowed(who, '$other')).toBe(true);
    expect(await allowed(who, '$third')).toBe(false);
    const first = randomUUID();
    await report(who, { replyId: '$same', reportId: first });
    await report(who, { replyId: '$same', reportId: first });
    expect(await counted(who)).toBe(29);
    // A further model call of the same reply is kept for its cost and is not a second reply
    await report(who, { replyId: '$same', reportId: randomUUID(), tokensUsed: 20, timestamp: at(4 * MIN).toISOString() });
    expect(await counted(who)).toBe(29);
    expect(await prisma.botsAiUsage.count({ where: { talkedPersonId: who.id, replyId: '$same' } })).toBe(2);
    expect(await livePlacesOf(who)).toBe(1);
  });

  /** Someone with no window running yet, so the first ask begins it. */
  async function newcomer(name: string) {
    const who = await person(name);
    await prisma.replyWindow.delete({ where: { key: `ua:person:${who.id}` } });
    return who;
  }
  const windowOf = async (who: Person) => (await prisma.replyWindow.findUniqueOrThrow({ where: { key: `ua:person:${who.id}` } })).startedAt;

  it('counts a reply asked a moment before another one began the window', async () => {
    const who = await newcomer('rpmoment');
    expect(await allowed(who, '$later', at(2 * MIN + 5))).toBe(true);
    expect(await allowed(who, '$earlier', at(2 * MIN))).toBe(true);
    await report(who, { replyId: '$later' });
    await report(who, { replyId: '$earlier' });
    expect(await counted(who, await windowOf(who))).toBe(2);
  });

  it('lets no more than the limit in of forty messages that begin a window together', async () => {
    const who = await newcomer('rpforty');
    const answers = await Promise.all(Array.from({ length: 40 }, (_, index) => ask(who, `$f${index}`, at(2 * MIN + 40 - index))));
    const letIn = answers.flatMap((one, index) => (one.allowed ? [`$f${index}`] : []));
    expect(letIn).toHaveLength(30);
    for (const replyId of letIn) await report(who, { replyId });
    expect(await counted(who, await windowOf(who))).toBe(30);
  });

  it('keeps the place of a reply whose first try failed, for the next try', async () => {
    const who = await person('rpsecondtry');
    await used(who, 29);
    expect(await allowed(who, '$retried')).toBe(true);
    await report(who, { replyId: '$retried', error: true });
    expect(await allowed(who, '$other')).toBe(false);
    await report(who, { replyId: '$retried' });
    expect(await allowed(who, '$other')).toBe(false);
    expect(await counted(who)).toBe(30);
  });

  it('gives a place back once when a reply fails, is given up, or its server is gone', async () => {
    const who = await person('rpback');
    await used(who, 29);
    expect(await allowed(who, '$fails')).toBe(true);
    // The turn ends with nothing made: the failed report, then its bot server gives the place back
    await report(who, { replyId: '$fails', error: true });
    await givePlacesBack([{ botId: who.brickId, replyId: '$fails' }]);
    expect(await allowed(who, '$stops')).toBe(true);
    const ended = await placesRoute(new NextRequest('http://orbit/api/bots/reply-places', { method: 'POST', body: JSON.stringify({ ended: [{ botId: who.brickId, replyId: '$stops' }] }) }));
    expect(ended.status).toBe(200);
    await givePlacesBack([{ botId: who.brickId, replyId: '$stops' }]);
    // Nobody renews this one: it holds for two minutes
    expect(await allowed(who, '$quiet')).toBe(true);
    expect(await allowed(who, '$next', at(3 * MIN))).toBe(false);
    expect(await allowed(who, '$next', at(4 * MIN + SEC))).toBe(true);
    expect(await allowed(who, '$another', at(4 * MIN + 2 * SEC))).toBe(false);
    expect(await counted(who)).toBe(29);
  });

  it('holds the place of a reply for as long as it is renewed', async () => {
    const who = await person('rplong');
    await used(who, 29);
    expect(await allowed(who, '$long')).toBe(true);
    for (let minute = 3; minute <= 22; minute += 1) await renewPlaces([{ botId: who.brickId, replyId: '$long' }], at(minute * MIN));
    expect(await allowed(who, '$next', at(23 * MIN))).toBe(false);
  });

  it('keeps one place and one count when another server takes up the same message', async () => {
    const who = await person('rptakeover');
    await used(who, 29);
    expect(await allowed(who, '$taken')).toBe(true);
    // The first server is gone, and the second takes the message up later
    expect(await allowed(who, '$taken', at(10 * MIN))).toBe(true);
    expect(await livePlacesOf(who)).toBe(1);
    expect(await allowed(who, '$next', at(10 * MIN + SEC))).toBe(false);
    await report(who, { replyId: '$taken', timestamp: at(11 * MIN).toISOString() });
    expect(await counted(who)).toBe(30);
    expect(await livePlacesOf(who)).toBe(0);
  });

  it('counts a report that arrives after its place ended, once', async () => {
    const who = await person('rplate');
    await used(who, 29);
    expect(await allowed(who, '$slow')).toBe(true);
    await givePlacesBack([{ botId: who.brickId, replyId: '$slow' }]);
    expect(await allowed(who, '$quick', at(3 * MIN))).toBe(true);
    await report(who, { replyId: '$quick' });
    const slow = randomUUID();
    await report(who, { replyId: '$slow', reportId: slow });
    await report(who, { replyId: '$slow', reportId: slow });
    expect(await counted(who)).toBe(31);
  });

  it('answers a note it has room for, though the note itself holds that place', async () => {
    const who = await person('rpnote');
    await used(who, 29);
    await prisma.voiceNoteTurn.create({ data: { scope: 'bot', botId: who.brickId, personKey: `person:${who.id}`, clientTurnId: '$note', state: 'heard', seconds: 5, target: who.brickId, fingerprint: 'x', payer: 'universe-ai', replySource: 'universe-ai', createdAt: at(MIN), bufferUntil: at(20 * MIN) } });
    // Another message finds no room, and the note's own reply takes the place the note holds
    expect(await allowed(who, '$typed')).toBe(false);
    expect(await allowed(who, '$note')).toBe(true);
    expect(await allowed(who, '$typed')).toBe(false);
    await report(who, { replyId: '$note' });
    expect(await counted(who)).toBe(30);
  });

  const heardNote = (who: Person, clientTurnId: string, createdAt: Date, until: Date) =>
    prisma.voiceNoteTurn.create({ data: { scope: 'bot', botId: who.brickId, personKey: `person:${who.id}`, clientTurnId, state: 'heard', seconds: 5, target: who.brickId, fingerprint: 'x', payer: 'universe-ai', replySource: 'universe-ai', createdAt, bufferUntil: until } });

  it('counts a note answered late in the window it was sent in', async () => {
    const who = await person('rpoldnote');
    await used(who, 5);
    await heardNote(who, '$late-note', at(5 * HOUR - MIN), at(6 * HOUR));
    expect(await allowed(who, '$late-note', at(5 * HOUR + 20 * MIN))).toBe(true);
    await report(who, { replyId: '$late-note', timestamp: at(5 * HOUR + 21 * MIN).toISOString() });
    expect(await counted(who, await windowOf(who))).toBe(0);
    expect(await counted(who)).toBe(6);
  });

  it('keeps a note’s place after a try of its reply failed with no place of its own', async () => {
    const who = await person('rpfailednote');
    await used(who, 29);
    await heardNote(who, '$failed-note', at(MIN), at(20 * MIN));
    await report(who, { replyId: '$failed-note', error: true });
    expect(await allowed(who, '$typed')).toBe(false);
  });

  it('still counts a reply by when it was asked, and once, when its place could not be locked', async () => {
    const who = await person('rpfallback');
    await used(who, 28);
    expect(await allowed(who, '$fell')).toBe(true);
    const down = jest.spyOn(prisma, '$transaction').mockRejectedValueOnce(new Error('busy') as never).mockRejectedValueOnce(new Error('busy') as never);
    const quiet = jest.spyOn(console, 'error').mockImplementation(() => undefined);
    await report(who, { replyId: '$fell' });
    down.mockRestore();
    quiet.mockRestore();
    expect(await livePlacesOf(who)).toBe(0);
    await report(who, { replyId: '$fell', tokensUsed: 11 });
    const rows = await prisma.botsAiUsage.findMany({ where: { botId: who.brickId, replyId: '$fell' }, orderBy: { id: 'asc' }, select: { countedAt: true, again: true } });
    expect(rows).toEqual([{ countedAt: at(2 * MIN), again: false }, { countedAt: at(2 * MIN), again: true }]);
  });

  describe('a report with an id of its own, sent until it is saved', () => {
    const rowsOf = (who: Person) => prisma.botsAiUsage.findMany({ where: { botId: who.brickId }, orderBy: { id: 'asc' }, select: { id: true } });
    const booksOf = async (who: Person) => prisma.meterEvent.count({ where: { sourceRef: { in: (await rowsOf(who)).map((row) => `bots_ai_usage:${row.id}`) } } });
    const answerOf = async (response: Promise<Response>) => {
      const one = await response;
      return { status: one.status, said: ((await one.json()) as { status?: string }).status };
    };
    const TRACKED = { status: 200, said: 'tracked' };
    const quietly = () => jest.spyOn(console, 'error').mockImplementation(() => undefined);

    it.each([
      ['a reply', { replyId: '$once' }],
      ['a try that failed', { replyId: '$once', error: true }],
      ['a greeting', { greeting: true }],
      ['a look at an image', { imageRead: true, greeting: true }],
    ])('is one row and one line in the books, however often and however close together: %s', async (kind, body) => {
      const who = await person(`rpid${kind.replace(/\W/g, '')}`);
      const sent = { ...body, reportId: randomUUID() };
      expect(await Promise.all([answerOf(send(who, sent)), answerOf(send(who, sent))])).toEqual([TRACKED, TRACKED]);
      // Saved by the time it says so: nothing is waited for here
      expect(await rowsOf(who)).toHaveLength(1);
      expect(await booksOf(who)).toBe(1);
      expect(await answerOf(send(who, sent))).toEqual(TRACKED);
      expect(await rowsOf(who)).toHaveLength(1);
      expect(await booksOf(who)).toBe(1);
      expect(await counted(who)).toBe(kind === 'a reply' ? 1 : 0);
    });

    it('is not called tracked when it could not be saved, and is saved once when sent again', async () => {
      const who = await person('rpunsaved');
      const sent = { replyId: '$unsaved', reportId: randomUUID() };
      expect(await allowed(who, '$unsaved')).toBe(true);
      const down = [
        jest.spyOn(prisma, '$transaction').mockRejectedValue(new Error('away') as never),
        jest.spyOn(prisma.botsAiUsage, 'createMany').mockRejectedValue(new Error('away') as never),
        quietly(),
      ];
      const answer = await answerOf(send(who, sent));
      down.forEach((one) => one.mockRestore());
      expect(answer).toEqual({ status: 503, said: undefined });
      expect(await rowsOf(who)).toHaveLength(0);
      expect(await livePlacesOf(who)).toBe(1);

      expect(await answerOf(send(who, sent))).toEqual(TRACKED);
      expect(await rowsOf(who)).toHaveLength(1);
      expect(await livePlacesOf(who)).toBe(0);
      expect(await counted(who)).toBe(1);
    });

    it('names the saved row’s own provider in the books, whatever the report sent again resolves to', async () => {
      const who = await person('rpprovider');
      const other = `rp-other-${tag}`;
      const sent = { replyId: '$provider', reportId: randomUUID() };
      const down = [jest.spyOn(prisma.meterEvent, 'createMany').mockRejectedValue(new Error('away') as never), quietly()];
      expect((await send(who, sent)).status).toBe(503);
      down.forEach((one) => one.mockRestore());

      // Added only now: in a database with no Default yet, the first report would already be taken as this one's
      await prisma.botsAiProvider.create({ data: { providerId: other, name: 'Other', type: 'universe-ai', enabled: true } });
      expect(await answerOf(send(who, { ...sent, providerId: other }))).toEqual(TRACKED);
      const [row] = await rowsOf(who);
      const line = await prisma.meterEvent.findFirstOrThrow({ where: { sourceRef: `bots_ai_usage:${row.id}` }, select: { detail: true } });
      const saved = await prisma.botsAiUsage.findUniqueOrThrow({ where: { id: row.id }, select: { providerId: true } });
      expect(saved.providerId).not.toBe(other);
      expect((line.detail as { providerId?: string }).providerId).toBe(saved.providerId);
      await prisma.botsAiProvider.delete({ where: { providerId: other } });
    });

    it('is not called tracked while the books lack it, and reaches them when sent again with no second row', async () => {
      const who = await person('rpnobooks');
      const sent = { replyId: '$nobooks', reportId: randomUUID() };
      const down = [jest.spyOn(prisma.meterEvent, 'createMany').mockRejectedValue(new Error('away') as never), quietly()];
      const answer = await answerOf(send(who, sent));
      down.forEach((one) => one.mockRestore());
      expect(answer).toEqual({ status: 503, said: undefined });
      expect(await rowsOf(who)).toHaveLength(1);
      expect(await booksOf(who)).toBe(0);

      expect(await answerOf(send(who, sent))).toEqual(TRACKED);
      expect(await rowsOf(who)).toHaveLength(1);
      expect(await booksOf(who)).toBe(1);
      expect(await counted(who)).toBe(1);
    });

    it('is not called tracked when the provider could not be read', async () => {
      const who = await person('rpnoprovider');
      const down = [jest.spyOn(prisma.botsAiProvider, 'findUnique').mockRejectedValue(new Error('away') as never), quietly()];
      const answer = await answerOf(send(who, { providerId: 'some-provider', reportId: randomUUID() }));
      down.forEach((one) => one.mockRestore());
      expect(answer).toEqual({ status: 503, said: undefined });
    });

    it('counts once, in the window the reply was asked in, when it comes long after the window turned', async () => {
      const who = await person('rpverylate');
      expect(await allowed(who, '$verylate', at(5 * HOUR - MIN))).toBe(true);
      expect(await allowed(who, '$nextwindow', at(5 * HOUR + 9 * MIN))).toBe(true);
      const window = await windowOf(who);
      const sent = { replyId: '$verylate', reportId: randomUUID(), timestamp: at(5 * HOUR - 30 * SEC).toISOString() };
      expect(await answerOf(send(who, sent))).toEqual(TRACKED);
      expect(await answerOf(send(who, sent))).toEqual(TRACKED);
      expect(await counted(who)).toBe(1);
      expect(await counted(who, window)).toBe(0);
    });

    it('keeps the cost of each call of one reply and counts the reply once, even when two calls look alike', async () => {
      const who = await person('rptwocalls');
      expect(await allowed(who, '$two')).toBe(true);
      expect(await answerOf(send(who, { replyId: '$two', reportId: randomUUID() }))).toEqual(TRACKED);
      expect(await answerOf(send(who, { replyId: '$two', reportId: randomUUID() }))).toEqual(TRACKED);
      expect(await rowsOf(who)).toHaveLength(2);
      expect(await booksOf(who)).toBe(2);
      expect(await counted(who)).toBe(1);
    });

    const savedFor = (who: Person) => prisma.botsAiUsage.findMany({ where: { botId: who.brickId }, orderBy: { id: 'asc' }, select: { talkedPersonId: true, countedAt: true, again: true } });

    it('waits to be sent again when who talked could not be looked up, and is then saved under them', async () => {
      const who = await person('rpnowho');
      const sent = { replyId: '$nowho', reportId: randomUUID() };
      expect(await allowed(who, '$nowho')).toBe(true);
      const down = [jest.spyOn(prisma.user, 'findUnique').mockRejectedValueOnce(new Error('away') as never), quietly()];
      const answer = await answerOf(send(who, sent));
      down.forEach((one) => one.mockRestore());
      expect(answer).toEqual({ status: 503, said: undefined });
      expect(await rowsOf(who)).toHaveLength(0);
      expect(await livePlacesOf(who)).toBe(1);

      expect(await answerOf(send(who, sent))).toEqual(TRACKED);
      expect(await savedFor(who)).toEqual([{ talkedPersonId: who.id, countedAt: at(2 * MIN), again: false }]);
      expect(await booksOf(who)).toBe(1);
      expect(await counted(who)).toBe(1);
    });

    it('waits to be sent again when the place of its reply could not be read', async () => {
      const who = await person('rpnoplace');
      expect(await allowed(who, '$bare')).toBe(true);
      expect(await answerOf(send(who, { replyId: '$bare', reportId: randomUUID() }))).toEqual(TRACKED);
      // A second call of the same reply, with the place unreadable just before it is written
      const second = { replyId: '$bare', reportId: randomUUID(), tokensUsed: 20 };
      const down = [jest.spyOn(prisma.replyPlace, 'findUnique').mockRejectedValueOnce(new Error('away') as never), quietly()];
      const answer = await answerOf(send(who, second));
      down.forEach((one) => one.mockRestore());
      expect(answer).toEqual({ status: 503, said: undefined });
      expect(await rowsOf(who)).toHaveLength(1);

      expect(await answerOf(send(who, second))).toEqual(TRACKED);
      expect(await savedFor(who)).toEqual([
        { talkedPersonId: who.id, countedAt: at(2 * MIN), again: false },
        { talkedPersonId: who.id, countedAt: at(2 * MIN), again: true },
      ]);
      expect(await booksOf(who)).toBe(2);
      expect(await counted(who)).toBe(1);
    });

    it('waits to be sent again, both calls of one reply, when neither could be written under the lock', async () => {
      const who = await person('rpunlocked');
      expect(await allowed(who, '$pair')).toBe(true);
      const calls = [{ replyId: '$pair', reportId: randomUUID() }, { replyId: '$pair', reportId: randomUUID(), tokensUsed: 20 }];
      const down = [jest.spyOn(prisma, '$transaction').mockRejectedValue(new Error('busy') as never), quietly()];
      const answers = await Promise.all(calls.map((call) => answerOf(send(who, call))));
      down.forEach((one) => one.mockRestore());
      expect(answers).toEqual([{ status: 503, said: undefined }, { status: 503, said: undefined }]);
      expect(await rowsOf(who)).toHaveLength(0);

      expect(await Promise.all(calls.map((call) => answerOf(send(who, call))))).toEqual([TRACKED, TRACKED]);
      expect(await rowsOf(who)).toHaveLength(2);
      expect(await booksOf(who)).toBe(2);
      expect(await counted(who)).toBe(1);
      expect(await livePlacesOf(who)).toBe(0);
    });

    it('answers as before for a bot server that sends no id', async () => {
      const who = await person('rpnoid');
      const down = [
        jest.spyOn(prisma, '$transaction').mockRejectedValue(new Error('away') as never),
        jest.spyOn(prisma.botsAiUsage, 'create').mockRejectedValue(new Error('away') as never),
        quietly(),
      ];
      const answer = await answerOf(send(who, { greeting: true }));
      await new Promise((resolve) => setTimeout(resolve, 100));
      down.forEach((one) => one.mockRestore());
      expect(answer).toEqual(TRACKED);
    });
  });

  it('checks the limits again for a reply asked again on Universe AI after it held a place on the person’s own key', async () => {
    const who = await person('rpsource');
    await prisma.bot.update({ where: { id: who.brickId }, data: { dailyReplyCap: 100 } });
    const own = (replyId: string, when: Date) => checkReplyAllowance(who.brickId, { userId: who.uuid, isGuest: false, source: 'own-key', replyId }, when);
    const placeOf = (replyId: string) => prisma.replyPlace.findUniqueOrThrow({ where: { botId_replyId: { botId: who.brickId, replyId } }, select: { source: true, askedAt: true, renewedAt: true } });
    expect((await own('$full', at(2 * MIN))).allowed).toBe(true);
    expect((await own('$room', at(2 * MIN))).allowed).toBe(true);
    await used(who, 30);
    const before = await placeOf('$full');
    expect(await allowed(who, '$full', at(3 * MIN))).toBe(false);
    expect(await placeOf('$full')).toEqual(before);
    await prisma.botsAiUsage.deleteMany({ where: { id: (await prisma.botsAiUsage.findFirstOrThrow({ where: { talkedPersonId: who.id } })).id } });
    expect(await allowed(who, '$room', at(3 * MIN))).toBe(true);
    // It counts as a Universe AI reply from here on, asked when it was first asked
    expect(await placeOf('$room')).toEqual({ source: 'universe-ai', askedAt: at(2 * MIN), renewedAt: at(3 * MIN) });
    expect(await allowed(who, '$next', at(4 * MIN))).toBe(false);
  });

  it('keeps the place of a reply asked again on another source in the window it is checked in', async () => {
    const who = await person('rpsourcewindow');
    await prisma.bot.update({ where: { id: who.brickId }, data: { dailyReplyCap: 100 } });
    expect((await checkReplyAllowance(who.brickId, { userId: who.uuid, isGuest: false, source: 'own-key', replyId: '$long' }, at(5 * HOUR - MIN))).allowed).toBe(true);
    await renewPlaces([{ botId: who.brickId, replyId: '$long' }], at(5 * HOUR + 30 * SEC));
    // Another message begins the next window before this one is asked again
    expect(await allowed(who, '$begins', at(5 * HOUR + MIN))).toBe(true);
    expect(await allowed(who, '$long', at(5 * HOUR + 2 * MIN))).toBe(true);
    expect(await prisma.replyPlace.findUniqueOrThrow({ where: { botId_replyId: { botId: who.brickId, replyId: '$long' } }, select: { askedAt: true } })).toEqual({ askedAt: at(5 * HOUR + MIN) });
  });

  it('works as before for a bot server that names no reply', async () => {
    const who = await person('rpold');
    await used(who, 29);
    expect(await allowed(who, undefined)).toBe(true);
    expect(await allowed(who, undefined)).toBe(true);
    expect(await livePlacesOf(who)).toBe(0);
    await report(who, {});
    expect(await counted(who)).toBe(30);
    expect(await allowed(who, undefined)).toBe(false);
  });

  it('lets a second reply go on where extra usage gives room for it', async () => {
    const who = await person('rpextra');
    await recordGrant({ personId: who.id, settlement: 'gift', startsAt: at(0), endsAt: at(4 * HOUR), givenById: who.id, grantKey: `rpextra-${randomUUID()}`, multiplier: 2 });
    await used(who, 29);
    expect(await allowed(who, '$one')).toBe(true);
    expect(await allowed(who, '$two')).toBe(true);
    await report(who, { replyId: '$one' });
    await report(who, { replyId: '$two' });
    expect(await counted(who)).toBe(31);
  });

  it('counts a reply in the window it was asked in', async () => {
    const who = await person('rpturn');
    await used(who, 5);
    expect(await allowed(who, '$before', at(5 * HOUR - MIN))).toBe(true);
    await renewPlaces([{ botId: who.brickId, replyId: '$before' }], at(5 * HOUR + 30 * SEC));
    expect(await allowed(who, '$after', at(5 * HOUR + MIN))).toBe(true);
    await report(who, { replyId: '$before', timestamp: at(5 * HOUR + 2 * MIN).toISOString() });
    await report(who, { replyId: '$after', timestamp: at(5 * HOUR + 2 * MIN).toISOString() });
    const window = await prisma.replyWindow.findUniqueOrThrow({ where: { key: `ua:person:${who.id}` } });
    expect(window.startedAt).toEqual(at(5 * HOUR + MIN));
    expect(await counted(who, window.startedAt)).toBe(1);
    expect(await counted(who)).toBe(7);
  });

  describe('goals and tasks', () => {
    async function watch(who: Person, words: string) {
      const answer = await createItem(who.brickId, { userId: who.uuid, kind: 'watch', words, condition: 'It drops', cadence: { type: 'every', minutes: 60 } }, NOW);
      if (!answer.ok) throw new Error(answer.error);
      return answer.item.id;
    }
    const claim = async (when: Date, ...items: string[]) => {
      const work = await claimWork(when);
      return { runs: work.runs.filter((one) => items.includes(one.itemId)), held: work.held.filter((one) => items.includes(one.itemId)) };
    };
    let call = 0;
    const step = (who: Person, runId: string, when: Date) => report(who, { channel: 'task', runId, eventId: `$step-${(call += 1)}`, timestamp: when.toISOString() });
    const done = (work: { runId: string; attempt: number }, when: Date) => finishRun(work.runId, { attempt: work.attempt, state: 'done', outcome: 'quiet' }, when);

    const linesOf = async (who: Person) => {
      const rows = await prisma.botsAiUsage.findMany({ where: { botId: who.brickId }, select: { id: true, talkedPersonId: true } });
      const lines = await prisma.meterEvent.findMany({ where: { sourceRef: { in: rows.map((row) => `bots_ai_usage:${row.id}`) } }, select: { detail: true } });
      return { rows: rows.map((row) => row.talkedPersonId), runs: lines.map((line) => (line.detail as { runId?: string }).runId) };
    };

    it.each([
      ['whose goal or task it was', 0],
      ['which run it was for', 1],
    ])('waits to be sent again when %s could not be looked up', async (_what, readsBefore) => {
      const who = await person(`rpnorun${readsBefore}`);
      const other = await person(`rpnorunother${readsBefore}`);
      const item = await watch(who, 'Price');
      const [look] = (await claim(at(HOUR), item)).runs;
      const reportId = randomUUID();
      const read = prisma.brickItemRun.findFirst.bind(prisma.brickItemRun);
      const spy = jest.spyOn(prisma.brickItemRun, 'findFirst');
      for (let index = 0; index < readsBefore; index += 1) spy.mockImplementationOnce(read as never);
      spy.mockRejectedValueOnce(new Error('away') as never);
      const quiet = jest.spyOn(console, 'error').mockImplementation(() => undefined);
      const body = { channel: 'task', runId: look.runId, eventId: `$again-${readsBefore}`, reportId, userId: other.uuid, timestamp: at(HOUR + MIN).toISOString() };
      const answer = await send(who, body);
      spy.mockRestore();
      expect(answer.status).toBe(503);
      // Nothing is written under the wrong name; a run that could not be checked may leave its row, never one without its person
      expect((await linesOf(who)).rows).toEqual(readsBefore ? [who.id] : []);

      expect((await send(who, body)).status).toBe(200);
      quiet.mockRestore();
      expect(await linesOf(who)).toEqual({ rows: [who.id], runs: [look.runId] });
      expect(await counted(who)).toBe(1);
    });

    it('lets a person’s own message go first when the look has not begun, and then holds the look without saying anything twice', async () => {
      const who = await person('rpfirst');
      await used(who, 30 - NORMAL_LOOK);
      const item = await watch(who, 'Flight');
      const [look] = (await claim(at(HOUR + MIN), item)).runs;
      expect(look).toBeDefined();
      // Their own messages are not held up by a look that has paid for nothing
      const own = Array.from({ length: NORMAL_LOOK }, (_, index) => `$own${index}`);
      for (const id of own) expect(await allowed(who, id, at(HOUR + 2 * MIN))).toBe(true);
      expect(await checkRun(look.runId, look.attempt, at(HOUR + 2 * MIN + SEC), 'universe')).toEqual({ ok: false, reason: 'no_room' });
      // Only replies on their way fill it: nothing is held and nothing is said
      await renewPlaces(own.map((replyId) => ({ botId: who.brickId, replyId })), at(HOUR + 7 * MIN));
      expect(await claim(at(HOUR + 8 * MIN), item)).toEqual({ runs: [], held: [] });
      expect(await prisma.brickItem.findUniqueOrThrow({ where: { id: item } })).toMatchObject({ heldSince: null });
      // They are finished: now the usage is used up, and that is said as for any other wait
      for (const replyId of own) await report(who, { replyId, timestamp: at(HOUR + 9 * MIN).toISOString() });
      expect((await claim(at(HOUR + 10 * MIN), item)).held).toHaveLength(1);
    });

    it('lets a look that has begun finish, and turns down the reply after it', async () => {
      const who = await person('rpbegun');
      await used(who, 30 - NORMAL_LOOK);
      const item = await watch(who, 'Flight');
      const [look] = (await claim(at(HOUR + MIN), item)).runs;
      expect(await checkRun(look.runId, look.attempt, at(HOUR + 2 * MIN), 'universe')).toEqual({ ok: true });
      await step(who, look.runId, at(HOUR + 2 * MIN));
      await used(who, NORMAL_LOOK - 1, 'dm', HOUR + 2 * MIN);
      expect(await checkRun(look.runId, look.attempt, at(HOUR + 3 * MIN), 'universe')).toEqual({ ok: true });
      await step(who, look.runId, at(HOUR + 3 * MIN));
      expect(await allowed(who, '$next', at(HOUR + 4 * MIN))).toBe(false);
    });

    it('begins one of two looks where there is room for one, and the other after it, with no message', async () => {
      const who = await person('rppair');
      await used(who, 30 - NORMAL_LOOK);
      const items = [await watch(who, 'One'), await watch(who, 'Two')];
      const first = await claim(at(HOUR + MIN), ...items);
      expect(first.runs).toHaveLength(1);
      expect(first.held).toEqual([]);
      await step(who, first.runs[0].runId, at(HOUR + 2 * MIN));
      await done(first.runs[0], at(HOUR + 3 * MIN));
      // One more is used by now than the second look has room for, and none is on its way any more
      await prisma.botsAiUsage.deleteMany({ where: { id: (await prisma.botsAiUsage.findFirstOrThrow({ where: { talkedPersonId: who.id, channel: 'dm' } })).id } });
      const second = await claim(at(HOUR + 4 * MIN), ...items);
      expect(second.runs.map((one) => one.itemId)).toEqual(items.filter((id) => id !== first.runs[0].itemId));
    });

    it('holds a look whose first try ran out of time before paying for a step, and says so once', async () => {
      const who = await person('rplapsed');
      const item = await watch(who, 'Flight');
      expect((await claim(at(HOUR + MIN), item)).runs).toHaveLength(1);
      await used(who, 28, 'dm', HOUR + 2 * MIN);
      // Its server stops: the try runs out, and the asks that follow hand out nothing
      const first = await claim(at(HOUR + 20 * MIN), item);
      expect(first.held).toHaveLength(1);
      // The bot server says it told them, so nothing more is said of this wait
      await markHeldTold(item, first.held[0].waitId);
      const later = [await claim(at(HOUR + 26 * MIN), item), await claim(at(HOUR + 32 * MIN), item)];
      expect([first, ...later].flatMap((work) => work.runs)).toEqual([]);
      expect(later.flatMap((work) => work.held)).toEqual([]);
      expect(await prisma.brickItem.findUniqueOrThrow({ where: { id: item } })).toMatchObject({ heldSince: expect.any(Date) });
    });

    it('hands a look that had paid for a step out again where there is room for one more', async () => {
      const who = await person('rppaid');
      const item = await watch(who, 'Flight');
      const [first] = (await claim(at(HOUR + MIN), item)).runs;
      expect(await checkRun(first.runId, first.attempt, at(HOUR + 2 * MIN), 'universe')).toEqual({ ok: true });
      await step(who, first.runId, at(HOUR + 2 * MIN));
      await used(who, 27, 'dm', HOUR + 2 * MIN);
      const [second] = (await claim(at(HOUR + 20 * MIN), item)).runs;
      expect(second).toMatchObject({ runId: first.runId, attempt: 2 });
      expect(await checkRun(second.runId, second.attempt, at(HOUR + 21 * MIN), 'universe')).toEqual({ ok: true });
    });

    // The voted rule, so nobody takes it for a mistake later
    it('answers a person’s own messages beside a look that has begun, and turns down what comes after it', async () => {
      const who = await person('rpbeside');
      await used(who, 27);
      const item = await watch(who, 'Flight');
      const [look] = (await claim(at(HOUR + MIN), item)).runs;
      expect(await checkRun(look.runId, look.attempt, at(HOUR + 2 * MIN), 'universe')).toEqual({ ok: true });
      for (const replyId of ['$own1', '$own2', '$own3']) {
        expect(await allowed(who, replyId, at(HOUR + 3 * MIN))).toBe(true);
        await report(who, { replyId, timestamp: at(HOUR + 3 * MIN).toISOString() });
      }
      for (let index = 0; index < 3; index += 1) await step(who, look.runId, at(HOUR + 4 * MIN + index * SEC));
      await done(look, at(HOUR + 5 * MIN));
      expect(await counted(who)).toBe(33);
      expect(await allowed(who, '$next', at(HOUR + 6 * MIN))).toBe(false);
    });

    it('ends a wait not yet said when there is room again but for replies on their way', async () => {
      const who = await person('rproomagain');
      await used(who, 30);
      const item = await watch(who, 'Flight');
      expect((await claim(at(HOUR + MIN), item)).held).toHaveLength(1);
      const waitingFor = () => prisma.brickItem.findUniqueOrThrow({ where: { id: item }, select: { heldSince: true } });
      // There is usage again (three taken back), and a reply being made takes what a look needs
      const back = await prisma.botsAiUsage.findMany({ where: { talkedPersonId: who.id }, take: 3, select: { id: true } });
      await prisma.botsAiUsage.deleteMany({ where: { id: { in: back.map((row) => row.id) } } });
      expect(await allowed(who, '$taking', at(HOUR + 2 * MIN))).toBe(true);
      expect(await claim(at(HOUR + 3 * MIN), item)).toEqual({ runs: [], held: [] });
      expect((await waitingFor()).heldSince).toBeNull();
    });

    it('hands out a run someone else asked for behind runs that only wait', async () => {
      const busy = await person('rpqueuebusy');
      const free = await person('rpqueuefree');
      const ran = async (who: Person, words: string, when: Date) => {
        const item = await watch(who, words);
        const answer = await changeItem(who.brickId, item, { userId: who.uuid, action: 'run' }, when);
        if (!answer.ok) throw new Error(answer.error);
        return item;
      };
      await used(busy, 27);
      const waiting = [await ran(busy, 'One', at(HOUR)), await ran(busy, 'Two', at(HOUR + SEC))];
      const other = await ran(free, 'Three', at(HOUR + 2 * SEC));
      expect(await allowed(busy, '$taking', at(HOUR + 3 * SEC))).toBe(true);
      await claimWork(at(HOUR + 4 * SEC), 2);
      const askedFor = (items: string[]) => prisma.brickItemRun.findMany({ where: { itemId: { in: items }, manual: true }, select: { state: true } });
      expect(await askedFor(waiting)).toEqual([{ state: 'queued' }, { state: 'queued' }]);
      expect(await askedFor([other])).toEqual([{ state: 'claimed' }]);
    });

    it('hands out no more than its batch in one ask, however many waiting runs lie between', async () => {
      // Runs left over by other cases are not part of this one
      await prisma.brickItemRun.updateMany({ where: { state: { in: ['queued', 'claimed'] } }, data: { state: 'dropped', finishedAt: at(HOUR) } });
      const busy = await person('rpbatchbusy');
      await used(busy, 27);
      const others: Person[] = [];
      for (let index = 0; index < 6; index += 1) others.push(await person(`rpbatch${index}`));
      const asked: string[] = [];
      const order = [busy, others[0], others[1], others[2], busy, others[3], others[4], others[5]];
      for (const [index, who] of order.entries()) {
        const item = await watch(who, `Run ${index}`);
        const answer = await changeItem(who.brickId, item, { userId: who.uuid, action: 'run' }, at(HOUR + index * SEC));
        if (!answer.ok) throw new Error(answer.error);
        asked.push(item);
      }
      expect(await allowed(busy, '$taking', at(HOUR + 30 * SEC))).toBe(true);
      await claimWork(at(HOUR + MIN), 4);
      expect(await prisma.brickItemRun.count({ where: { itemId: { in: asked }, manual: true, state: 'claimed' } })).toBe(4);
    });

    /** A look the owner asked for, handed out, then met by their own message before its first paid step. */
    async function askedThenCrowded(name: string) {
      await prisma.brickItemRun.updateMany({ where: { state: { in: ['queued', 'claimed'] } }, data: { state: 'dropped', finishedAt: at(HOUR) } });
      const who = await person(name);
      await used(who, 27);
      const item = await watch(who, 'Now');
      const asked = await changeItem(who.brickId, item, { userId: who.uuid, action: 'run' }, at(HOUR));
      if (!asked.ok) throw new Error(asked.error);
      const [look] = (await claim(at(HOUR + SEC), item)).runs;
      expect(await allowed(who, '$taking', at(HOUR + MIN))).toBe(true);
      expect(await checkRun(look.runId, look.attempt, at(HOUR + MIN + SEC), 'universe')).toEqual({ ok: false, reason: 'no_room' });
      const row = () => prisma.brickItemRun.findUniqueOrThrow({ where: { id: look.runId } });
      return { who, item, look, row };
    }

    it('keeps a run that was asked for waiting when only a reply on its way is in front of it', async () => {
      const { item, look, row } = await askedThenCrowded('rpasked');
      // Waiting, from the moment of the tap, and not one of the runs a day while it does
      expect(await row()).toMatchObject({ state: 'queued', attempts: 1, claimedAt: at(HOUR), universeAi: false, checkedAttempt: null, countedAt: null });
      expect(await done(look, at(HOUR + MIN + 2 * SEC))).toMatchObject({ ok: false, status: 409 });
      expect((await claim(at(HOUR + 2 * MIN), item)).runs).toEqual([]);
      // The reply's place is gone: it is handed out as a newer try, and the old one can do nothing
      const [again] = (await claim(at(HOUR + 5 * MIN), item)).runs;
      expect(again).toMatchObject({ runId: look.runId, attempt: 2 });
      expect(await checkRun(look.runId, look.attempt, at(HOUR + 5 * MIN + SEC), 'universe')).toEqual({ ok: false, reason: 'stale' });
      expect(await checkRun(again.runId, again.attempt, at(HOUR + 5 * MIN + SEC), 'universe')).toEqual({ ok: true });
    });

    it('drops a run that was asked for and still waits too long after the tap', async () => {
      const { item, row } = await askedThenCrowded('rpaskedlate');
      expect((await claim(at(HOUR + 16 * MIN), item)).runs).toEqual([]);
      expect(await row()).toMatchObject({ state: 'dropped', error: 'It was not taken up in time' });
    });

    it('drops a run that was asked for when the usage is really used up', async () => {
      await prisma.brickItemRun.updateMany({ where: { state: { in: ['queued', 'claimed'] } }, data: { state: 'dropped', finishedAt: at(HOUR) } });
      const who = await person('rpaskedspent');
      await used(who, 27);
      const item = await watch(who, 'Now');
      const asked = await changeItem(who.brickId, item, { userId: who.uuid, action: 'run' }, at(HOUR));
      if (!asked.ok) throw new Error(asked.error);
      const [look] = (await claim(at(HOUR + SEC), item)).runs;
      await used(who, 3, 'dm', HOUR + MIN);
      expect(await checkRun(look.runId, look.attempt, at(HOUR + MIN + SEC), 'universe')).toEqual({ ok: false, reason: 'no_room' });
      expect(await prisma.brickItemRun.findUniqueOrThrow({ where: { id: look.runId } })).toMatchObject({ state: 'dropped' });
    });

    /** Nothing left over from other cases is handed out or falls due. */
    async function quiet() {
      await prisma.brickItemRun.updateMany({ where: { state: { in: ['queued', 'claimed'] } }, data: { state: 'dropped', finishedAt: at(HOUR) } });
      await prisma.brickItem.updateMany({ where: { state: 'on' }, data: { state: 'paused', nextDueAt: null, snoozedUntil: null, regularDueAt: null } });
    }

    it('reaches a run that ran out of time behind one that has to wait', async () => {
      await quiet();
      const busy = await person('rpexpiredbusy');
      const free = await person('rpexpiredfree');
      await used(busy, 27);
      const first = await watch(busy, 'Waits');
      expect((await claim(at(HOUR + MIN), first)).runs).toHaveLength(1);
      const second = await watch(free, 'Goes on');
      expect((await claim(at(HOUR + 2 * MIN), second)).runs).toHaveLength(1);
      expect(await allowed(busy, '$taking', at(HOUR + 29 * MIN))).toBe(true);
      const work = await claimWork(at(HOUR + 30 * MIN), 1);
      expect(work.runs).toEqual([expect.objectContaining({ itemId: second, attempt: 2 })]);
      expect(await prisma.brickItemRun.findFirstOrThrow({ where: { itemId: first } })).toMatchObject({ state: 'claimed', attempts: 1 });
    });

    it('reaches the same person’s run that needs one reply behind one that needs a whole look', async () => {
      await quiet();
      const who = await person('rpexpiredone');
      const whole = await watch(who, 'Not begun');
      expect((await claim(at(HOUR + MIN), whole)).runs).toHaveLength(1);
      const begun = await watch(who, 'Begun');
      const [look] = (await claim(at(HOUR + 2 * MIN), begun)).runs;
      expect(await checkRun(look.runId, look.attempt, at(HOUR + 3 * MIN), 'universe')).toEqual({ ok: true });
      await step(who, look.runId, at(HOUR + 3 * MIN));
      await used(who, 25, 'dm', HOUR + 4 * MIN);
      for (const replyId of ['$one', '$two']) expect(await allowed(who, replyId, at(HOUR + 29 * MIN))).toBe(true);
      const work = await claimWork(at(HOUR + 30 * MIN), 1);
      expect(work.runs).toEqual([expect.objectContaining({ itemId: begun, runId: look.runId, attempt: 2 })]);
    });

    /** Two looks of one person that have begun, one with more steps than the other, beside a third that is going on: only their share is full. */
    async function twoBehindTheShare(name: string) {
      await quiet();
      const who = await person(name);
      const items: string[] = [];
      const looks: { runId: string; attempt: number }[] = [];
      for (const words of ['Few steps', 'Many steps', 'Going on']) {
        items.push(await watch(who, words));
        looks.push((await claim(at(HOUR + items.length * MIN), items[items.length - 1])).runs[0]);
      }
      await prisma.brickItemRun.update({ where: { id: looks[2].runId }, data: { leaseUntil: at(3 * HOUR) } });
      await step(who, looks[0].runId, at(HOUR + 4 * MIN));
      for (let index = 0; index < 6; index += 1) await step(who, looks[1].runId, at(HOUR + 4 * MIN));
      return { items, looks };
    }

    it('reaches the same person’s expired run that fits their share behind one that does not', async () => {
      const { items } = await twoBehindTheShare('rpexpiredshare');
      const work = await claimWork(at(HOUR + 30 * MIN), 2);
      expect(work.runs).toEqual([expect.objectContaining({ itemId: items[1], attempt: 2 })]);
    });

    it('reaches the same person’s put-back run that fits their share behind one that does not', async () => {
      const { items, looks } = await twoBehindTheShare('rpbackshare');
      for (const index of [0, 1]) {
        await prisma.brickItemRun.update({ where: { id: looks[index].runId }, data: { state: 'dropped', error: 'There was no room in the usage for goals and tasks', leaseUntil: at(HOUR + 10 * MIN), finishedAt: at(HOUR + 11 * MIN) } });
        await prisma.brickItem.update({ where: { id: items[index] }, data: { nextDueAt: at(HOUR + (20 + index) * MIN) } });
      }
      const work = await claimWork(at(HOUR + 30 * MIN), 1);
      expect(work.runs).toEqual([expect.objectContaining({ itemId: items[1], runId: looks[1].runId })]);
    });

    it('counts a look let in a moment before the window was begun in that window', async () => {
      const who = await person('rpearlylook');
      const item = await watch(who, 'Flight');
      const key = `ua:person:${who.id}`;
      const countedAt = async (runId: string) => (await prisma.brickItemRun.findUniqueOrThrow({ where: { id: runId } })).countedAt!.getTime();
      // A message that came a few milliseconds later has already begun the window
      await prisma.replyWindow.update({ where: { key }, data: { startedAt: at(HOUR + MIN + 5) } });
      const [look] = (await claim(at(HOUR + MIN), item)).runs;
      expect(await countedAt(look.runId)).toBeGreaterThanOrEqual(at(HOUR + MIN + 5).getTime());
      await prisma.replyWindow.update({ where: { key }, data: { startedAt: at(HOUR + 2 * MIN + 5) } });
      expect(await checkRun(look.runId, look.attempt, at(HOUR + 2 * MIN), 'universe')).toEqual({ ok: true });
      expect(await countedAt(look.runId)).toBeGreaterThanOrEqual(at(HOUR + 2 * MIN + 5).getTime());
    });

    it('counts every step of a look in the window the look was let in, and holds nothing in the new one', async () => {
      const who = await person('rpcross');
      const item = await watch(who, 'Flight');
      await used(who, 1);
      await prisma.replyWindow.update({ where: { key: `ua:person:${who.id}` }, data: { startedAt: at(0) } });
      const [look] = (await claim(at(5 * HOUR - MIN), item)).runs;
      await step(who, look.runId, at(5 * HOUR - 30 * SEC));
      // The window has turned: a message starts the new one
      expect(await allowed(who, '$new', at(5 * HOUR + MIN))).toBe(true);
      await step(who, look.runId, at(5 * HOUR + 2 * MIN));
      await step(who, look.runId, at(5 * HOUR + 3 * MIN));
      expect(await counted(who, at(5 * HOUR + MIN))).toBe(0);
      expect(await counted(who)).toBe(4);
    });

    it('counts a late step of an earlier try by its own time, not in the window of the next try', async () => {
      const who = await person('rplatestep');
      const item = await watch(who, 'Flight');
      const [first] = (await claim(at(5 * HOUR - MIN), item)).runs;
      expect(await allowed(who, '$new', at(5 * HOUR + MIN))).toBe(true);
      const [second] = (await claim(at(5 * HOUR + 20 * MIN), item)).runs;
      expect(second).toMatchObject({ runId: first.runId, attempt: 2 });
      // The report of the first try only arrives now
      await report(who, { channel: 'task', runId: first.runId, eventId: '1.1', timestamp: at(5 * HOUR - 30 * SEC).toISOString() });
      expect(await counted(who, at(5 * HOUR + MIN))).toBe(0);
      await report(who, { channel: 'task', runId: first.runId, eventId: '2.1', timestamp: at(5 * HOUR + 21 * MIN).toISOString() });
      expect(await counted(who, at(5 * HOUR + MIN))).toBe(1);
      expect(await counted(who)).toBe(2);
    });

    it('waits for a reply being taken before it reads the window', async () => {
      const who = await person('rproomlock');
      const key = `ua:person:${who.id}`;
      // The window is over
      await prisma.replyWindow.update({ where: { key }, data: { startedAt: at(-6 * HOUR) } });
      let locked!: () => void;
      let release!: () => void;
      const taken = new Promise<void>((resolve) => (locked = resolve));
      const gate = new Promise<void>((resolve) => (release = resolve));
      // A typed reply under the lock: it begins a new window and fills it
      const typed = prisma.$transaction(
        async (tx) => {
          await lockReplies(tx, `person:${who.id}`);
          locked();
          await gate;
          await tx.replyWindow.update({ where: { key }, data: { startedAt: at(MIN) } });
          await tx.botsAiUsage.createMany({ data: Array.from({ length: 30 }, () => ({ botId: who.brickId, providerId: 'universe-ai', talkedPersonId: who.id, channel: 'dm', timestamp: at(MIN) })) });
        },
        { timeout: 20_000 },
      );
      await taken;
      const asked = prisma.$transaction((tx) => goalsRoom(who.id, at(2 * MIN), tx, undefined, '', NORMAL_LOOK), { timeout: 20_000 });
      await Promise.race([asked, waitUntilBlockedOnLock()]);
      release();
      await typed;
      expect(await asked).toMatchObject({ ok: false, spent: true });
    });

    it('goes on with a look that has begun on a later page, where there is room for one more and none for a new look', async () => {
      // Runs left over by other cases are not part of this one
      await prisma.brickItemRun.updateMany({ where: { state: { in: ['queued', 'claimed'] } }, data: { state: 'dropped', finishedAt: at(HOUR) } });
      await prisma.brickItem.updateMany({ where: { state: 'on' }, data: { state: 'paused', nextDueAt: null } });
      const who = await person('rpnextpage');
      const begun = await watch(who, 'Begun');
      const [look] = (await claim(at(HOUR + MIN), begun)).runs;
      expect(await checkRun(look.runId, look.attempt, at(HOUR + 2 * MIN), 'universe')).toEqual({ ok: true });
      await step(who, look.runId, at(HOUR + 2 * MIN));
      // It was put down for room, and is due again: it is taken back as the same run
      await prisma.brickItemRun.update({ where: { id: look.runId }, data: { state: 'dropped', error: 'There was no room in the usage for goals and tasks', finishedAt: at(2 * HOUR), leaseUntil: at(HOUR + 10 * MIN) } });
      await prisma.brickItem.update({ where: { id: begun }, data: { nextDueAt: at(10 * HOUR) } });
      // Another look is on its way (three places held), and four steps are counted: the share of nine has room for one more, not for three
      const other = await watch(who, 'Other');
      expect((await claim(at(2 * HOUR + MIN), other)).runs).toHaveLength(1);
      await used(who, 4, 'task', 2 * HOUR + MIN);
      const fresh = await watch(who, 'Fresh');
      await prisma.brickItem.update({ where: { id: fresh }, data: { nextDueAt: at(2 * HOUR) } });
      await prisma.brickItem.update({ where: { id: begun }, data: { nextDueAt: at(2 * HOUR + SEC), heldSince: null } });
      // One place in the batch: the new look is on the first page, the begun one on the next
      const work = await claimWork(at(2 * HOUR + 2 * MIN), 1);
      expect(work.runs).toEqual([expect.objectContaining({ itemId: begun, runId: look.runId, attempt: 2 })]);
    });

    it('counts the steps of a look tried again in the new window', async () => {
      const who = await person('rpretry');
      const item = await watch(who, 'Flight');
      const [first] = (await claim(at(5 * HOUR - MIN), item)).runs;
      // Its server stops: nothing is reported, and it is handed out again once its time is up
      expect(await allowed(who, '$new', at(5 * HOUR + MIN))).toBe(true);
      const [second] = (await claim(at(5 * HOUR + 20 * MIN), item)).runs;
      expect(second).toMatchObject({ runId: first.runId, attempt: 2 });
      await step(who, second.runId, at(5 * HOUR + 21 * MIN));
      expect(await counted(who, at(5 * HOUR + MIN))).toBe(1);
    });

    it('counts a look that is the first thing of a new window in that window', async () => {
      const who = await person('rpopens');
      const item = await watch(who, 'Flight');
      const [look] = (await claim(at(6 * HOUR), item)).runs;
      await step(who, look.runId, at(6 * HOUR + MIN));
      const window = await prisma.replyWindow.findUniqueOrThrow({ where: { key: `ua:person:${who.id}` } });
      expect(window.startedAt).toEqual(at(6 * HOUR));
      expect(await counted(who, window.startedAt)).toBe(1);
    });
  });
});
