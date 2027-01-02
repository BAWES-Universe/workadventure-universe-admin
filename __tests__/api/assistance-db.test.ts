/**
 * @jest-environment node
 *
 * "Request assistance" from the tap to the answer in chat, and what a person is told when "Ask for more" gets a no.
 * ROLES_DB_TEST=yes and a DATABASE_URL to a migrated throwaway database.
 */
import { randomUUID } from 'node:crypto';
import { NextRequest } from 'next/server';
import { prisma } from '@/lib/db';
import { AlreadyAnswered, MESSAGES_A_DAY, MESSAGE_MOST, OVERDUE_MS, answerAssistance, messageAboutAsk, myRequests, remindUnanswered, requestAssistance, writeBack } from '@/lib/assistance';
import { listPeople, personDetail, sayNo } from '@/lib/people-overview';
import { tellingsToSay } from '@/lib/brick-tell';
import { givePersonExtra } from '@/lib/people-extra';
import { getSessionUser } from '@/lib/auth-session';
import { GET as mineGet, POST as assistPost } from '@/app/api/me/usage/request-assistance/route';

jest.mock('@/lib/auth-session', () => ({ getSessionUser: jest.fn() }));

const session = getSessionUser as jest.Mock;
const run = process.env.ROLES_DB_TEST === 'yes' ? describe : describe.skip;

run('request assistance', () => {
  const now = new Date('2026-12-27T13:10:00.000Z');
  const later = (ms: number) => new Date(now.getTime() + ms);
  const tag = randomUUID().slice(0, 8);
  const [omar, lina, admin, other] = ['omar', 'lina', 'sara', 'huda'].map((name) => `assist-${name}-${tag}`);
  const brick = `assist-brick-${tag}`;
  const environment = { ...process.env };

  const clear = async () => {
    await prisma.assistanceRequest.deleteMany();
    await prisma.brickTelling.deleteMany();
    await prisma.meterRequest.deleteMany();
    await prisma.meterGrant.deleteMany({ where: { personId: { in: [omar, lina] } } });
    await prisma.limitStop.deleteMany();
    await prisma.appSetting.deleteMany({ where: { key: 'meter' } });
  };
  const appLimits = (all: number, each: number) => prisma.appSetting.upsert({ where: { key: 'meter' }, create: { key: 'meter', value: { appUseCeilingMicros: all, appUseMemberCeilingMicros: each } }, update: { value: { appUseCeilingMicros: all, appUseMemberCeilingMicros: each } } });
  const told = () => prisma.brickTelling.findMany({ orderBy: { createdAt: 'asc' } });
  const call = (body: unknown) => assistPost(new NextRequest('http://localhost:3333/api/me/usage/request-assistance', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body) }));

  beforeAll(async () => {
    for (const [id, name] of [[omar, 'Omar Test'], [lina, 'Lina Test'], [admin, 'Sara Admin'], [other, 'Huda Admin']]) {
      await prisma.user.create({ data: { id, uuid: id, name, email: `${id}@example.test`, isGuest: false, matrixChatId: `@${id}:chat.test` } });
    }
    await prisma.bot.create({ data: { id: brick, name: 'Scout', ownerId: omar } });
  });
  beforeEach(async () => {
    process.env.SUPER_ADMINS = `${admin}@example.test`;
    process.env.NEXT_PUBLIC_API_URL = 'https://orbit.example.test';
    jest.spyOn(console, 'warn').mockImplementation(() => undefined);
    session.mockResolvedValue({ id: omar, email: `${omar}@example.test` });
    await clear();
    await appLimits(1_000_000, 1_000);
  });
  afterAll(async () => {
    process.env = environment;
    await clear();
    await prisma.bot.deleteMany({ where: { id: brick } });
    await prisma.user.deleteMany({ where: { id: { in: [omar, lina, admin, other] } } });
    await prisma.$disconnect();
  });

  const ask = () => requestAssistance(omar, { about: 'apps', botId: brick, app: 'Gmail' }, now);
  /** What an admin who opens the person's page now is looking at. */
  const seen = async (personId: string) => (await personDetail(personId, admin, later(30_000)))!.help[0].seen;

  it('sends what stopped in words Orbit writes, once however often it is tapped', async () => {
    const first = await ask();
    expect(first).toMatchObject({ status: 'sent', created: true, askedAt: now.toISOString() });
    const [second, third] = await Promise.all([ask(), ask()]);
    expect([second, third]).toEqual([{ ...first, created: false }, { ...first, created: false }]);
    expect(await prisma.assistanceRequest.findMany()).toEqual([expect.objectContaining({ about: 'apps', ref: '2026-12', title: 'App use for December is used up', line: 'Scout can’t use Gmail until 1 January', botId: brick })]);
    // Nothing is said to anyone by the asking itself
    expect(await told()).toEqual([]);
  });

  it.each([
    ['one person', 1_000_000, 0],
    ['everyone', 0, 1_000],
  ])('says App use is off, with no day it is back, when the Limit for %s is nothing', async (_who, all, each) => {
    await appLimits(all, each);
    await ask();
    expect(await prisma.assistanceRequest.findMany()).toEqual([expect.objectContaining({ title: 'Apps that Universe pays for are off right now', line: 'Scout can’t use Gmail' })]);
  });

  it('lands on the People page beside the asks for more, longest waiting first', async () => {
    await ask();
    await prisma.meterRequest.create({ data: { personId: lina, what: 'replies', createdAt: later(3_600_000) } });
    const list = await listPeople('stopped', '', later(7_200_000));
    expect(list.people.map((person) => [person.name, person.help?.words ?? null, person.askedAt])).toEqual([
      ['Omar Test', 'Request assistance · Gmail', now.toISOString()],
      ['Lina Test', null, later(3_600_000).toISOString()],
    ]);
    const detail = await personDetail(omar, admin, later(7_200_000));
    expect(detail?.help).toEqual([expect.objectContaining({ title: 'App use for December is used up', waitingSince: now.toISOString(), answeredBy: null, messages: [] })]);
    // "Say no" is for asks for more, not for this
    expect(detail?.askId).toBeNull();
  });

  it('says the answer in the chat it was asked in, with "Write back", and shows who answered', async () => {
    const sent = await ask();
    const id = sent.status === 'sent' ? sent.id : '';
    const looked = await seen(omar);
    expect(await answerAssistance(omar, id, 'We added more for December.', looked, admin, later(60_000))).toBe(true);
    expect(await told()).toEqual([expect.objectContaining({ userId: omar, botId: brick, text: '**The Universe team answered:**\n\nWe added more for December.', card: { buttons: [{ label: 'Write back', href: `#reply=${id}` }] } })]);
    expect((await tellingsToSay(later(60_000)))[0].botIds[0]).toBe(brick);
    const [row] = (await listPeople('stopped', '', later(120_000))).people;
    expect([row.askedAt, row.help]).toEqual([null, { words: 'Request assistance · Gmail', wordsAr: 'طلب مساعدة · Gmail', answeredBy: 'Sara Admin' }]);
    // A second admin who was still looking at the wait sends nothing
    await expect(answerAssistance(omar, id, 'Me too', looked, other, later(90_000))).rejects.toThrow(AlreadyAnswered);
    await expect(answerAssistance(omar, id, 'Me too', looked, other, later(90_000))).rejects.toThrow('Sara Admin already answered. Nothing was sent.');
    expect(await told()).toHaveLength(1);
    // Someone else's request is not found under this person
    expect(await answerAssistance(lina, id, 'Hello', looked, admin, later(90_000))).toBe(false);
  });

  it('lets one of two admins add to a request that is already answered', async () => {
    const sent = await ask();
    const id = sent.status === 'sent' ? sent.id : '';
    await answerAssistance(omar, id, 'Done.', await seen(omar), admin, later(1_000));
    // Both open the page now, with nobody waiting
    const looked = await seen(omar);
    expect(await answerAssistance(omar, id, 'One more thing.', looked, admin, later(2_000))).toBe(true);
    await expect(answerAssistance(omar, id, 'Me too', looked, other, later(3_000))).rejects.toThrow(AlreadyAnswered);
    expect((await told()).map((telling) => telling.text)).toHaveLength(2);
  });

  it(`refuses a message over ${MESSAGE_MOST} characters instead of cutting it`, async () => {
    const refusal = { error: `Say what stopped; a message is at most ${MESSAGE_MOST} characters` };
    const long = await call({ about: 'apps', botId: brick, note: 'x'.repeat(MESSAGE_MOST + 1) });
    expect([long.status, await long.json()]).toEqual([400, refusal]);
    expect(await prisma.assistanceRequest.count()).toBe(0);
    // The length is the words', not the space around them
    const fits = await call({ about: 'apps', botId: brick, note: `  ${'x'.repeat(MESSAGE_MOST)}  ` });
    expect(fits.status).toBe(201);
    const { id } = await fits.json();
    const back = await call({ about: 'reply', id, note: 'y'.repeat(MESSAGE_MOST + 1) });
    expect([back.status, await back.json()]).toEqual([400, refusal]);
    expect((await prisma.assistanceMessage.findMany()).map((message) => message.text.length)).toEqual([MESSAGE_MOST]);
  });

  it('never marks a new wait as reminded because of an old one', async () => {
    const sent = await ask();
    const id = sent.status === 'sent' ? sent.id : '';
    // While the reminder for the first wait is being said, it is answered and they write back
    const create = prisma.brickTelling.createMany.bind(prisma.brickTelling);
    const spy = jest.spyOn(prisma.brickTelling, 'createMany').mockImplementationOnce(((args: Parameters<typeof create>[0]) =>
      (async () => {
        const made = await create(args);
        await prisma.assistanceRequest.update({ where: { id }, data: { waitingSince: later(OVERDUE_MS), remindedAt: null } });
        return made;
      })()) as unknown as typeof prisma.brickTelling.createMany);
    await remindUnanswered(later(OVERDUE_MS));
    spy.mockRestore();
    expect((await prisma.assistanceRequest.findUniqueOrThrow({ where: { id } })).remindedAt).toBeNull();
    await remindUnanswered(later(2 * OVERDUE_MS));
    expect((await told()).filter((telling) => telling.userId === admin)).toHaveLength(2);
  });

  it('lists everyone who waits, however many there are', async () => {
    await prisma.assistanceRequest.createMany({
      data: Array.from({ length: 200 }, (_, index) => ({ personId: lina, about: 'replies', ref: `day-${index}`, title: 'Universe AI replies are used up', createdAt: now, waitingSince: now })),
    });
    await requestAssistance(omar, { about: 'apps' }, later(60_000));
    const list = await listPeople('stopped', '', later(120_000));
    expect(list.people.map((person) => person.name)).toEqual(['Lina Test', 'Omar Test']);
  });

  it('can say the answer through the Brick they asked in, when they have none of their own', async () => {
    const sent = await requestAssistance(lina, { about: 'apps', botId: brick }, now);
    const id = sent.status === 'sent' ? sent.id : '';
    await answerAssistance(lina, id, 'Done.', await seen(lina), admin, later(1_000));
    expect((await tellingsToSay(later(2_000))).map((telling) => telling.botIds)).toEqual([[brick]]);
    // A Brick that is off, or gone, says nothing: the answer waits
    await prisma.bot.update({ where: { id: brick }, data: { enabled: false } });
    expect(await tellingsToSay(later(3_000))).toEqual([]);
    await prisma.bot.update({ where: { id: brick }, data: { enabled: false, deletedAt: now, goneAt: now } });
    expect(await tellingsToSay(later(4_000))).toEqual([]);
    await prisma.bot.update({ where: { id: brick }, data: { enabled: true, deletedAt: null, goneAt: null } });
  });

  it('takes a note written back, only from its own person, and waits again', async () => {
    const sent = await ask();
    const id = sent.status === 'sent' ? sent.id : '';
    await answerAssistance(omar, id, 'Done.', await seen(omar), admin, later(1_000));
    expect(await writeBack(lina, id, 'not mine', later(2_000))).toEqual({ status: 'not_found' });
    expect(await writeBack(omar, id, '  Gmail still says no.  ', later(3_000))).toMatchObject({ status: 'sent', created: true, askedAt: later(3_000).toISOString() });
    // Sent again after a lost answer: still one message
    expect(await writeBack(omar, id, 'Gmail still says no.', later(3_500))).toMatchObject({ status: 'sent', created: false });
    const [help] = (await personDetail(omar, admin, later(4_000)))!.help;
    expect([help.waitingSince, help.answeredBy, help.messages.map((message) => [message.fromTeam, message.text])]).toEqual([later(3_000).toISOString(), null, [[true, 'Done.'], [false, 'Gmail still says no.']]]);
  });

  it(`stops at ${MESSAGES_A_DAY} messages a day`, async () => {
    const sent = await ask();
    const id = sent.status === 'sent' ? sent.id : '';
    for (let index = 0; index < MESSAGES_A_DAY; index += 1) await writeBack(omar, id, `${index}`, later(index));
    expect(await writeBack(omar, id, 'one more', later(1_000))).toEqual({ status: 'too_many' });
    expect(await writeBack(omar, id, 'tomorrow', later(25 * 3_600_000))).toMatchObject({ status: 'sent' });
  });

  it('takes a question only about their own billed extra', async () => {
    const give = (personId: string, settlement: string) => prisma.meterGrant.create({ data: { personId, grantKey: randomUUID(), settlement, multiplier: 2, startsAt: now, endsAt: new Date('2026-12-31T00:00:00.000Z'), givenById: admin } });
    const billed = await give(omar, 'to_bill');
    const free = await give(omar, 'gift');
    const theirs = await give(lina, 'to_bill');
    expect((await call({ about: 'bill', grantKey: free.grantKey, note: 'wrong' })).status).toBe(404);
    expect((await call({ about: 'bill', grantKey: theirs.grantKey, note: 'wrong' })).status).toBe(404);
    expect((await call({ about: 'bill', lotId: 'nothing', note: 'wrong' })).status).toBe(404);
    const response = await call({ about: 'bill', grantKey: billed.grantKey, note: 'That bill isn’t right' });
    expect(response.status).toBe(201);
    const [help] = (await personDetail(omar, admin, new Date()))!.help;
    expect([help.title, help.line, help.messages.map((message) => message.text)]).toEqual(['A question about a bill', 'Extra until 31 December · Billed', ['That bill isn’t right']]);
  });

  it('answers the person only about their own requests, and only when signed in', async () => {
    expect((await call({ about: 'apps', botId: brick })).status).toBe(201);
    expect((await call({ about: 'apps', botId: brick })).status).toBe(200);
    expect((await call({ about: 'something' })).status).toBe(400);
    expect((await call({ about: 'apps', extra: 'x' })).status).toBe(400);
    const mine = await (await mineGet(new NextRequest('http://localhost:3333/api/me/usage/request-assistance'))).json();
    expect(mine.requests).toEqual([expect.objectContaining({ about: 'apps', answeredAt: null, overdue: false })]);
    session.mockResolvedValue({ id: lina, email: `${lina}@example.test` });
    expect((await (await mineGet(new NextRequest('http://localhost:3333/api/me/usage/request-assistance'))).json()).requests).toEqual([]);
    session.mockResolvedValue(null);
    expect((await call({ about: 'apps' })).status).toBe(401);
  });

  it('says so after some days unanswered, and reminds the admins once', async () => {
    await ask();
    await remindUnanswered(later(OVERDUE_MS - 1_000));
    expect(await told()).toEqual([]);
    expect((await myRequests(omar, later(OVERDUE_MS)))[0].overdue).toBe(true);
    await remindUnanswered(later(OVERDUE_MS));
    await remindUnanswered(later(2 * OVERDUE_MS));
    expect(await told()).toEqual([expect.objectContaining({ userId: admin, text: 'Omar Test has waited 3 days for an answer to Request assistance.', card: { buttons: [{ label: 'Open People', href: 'https://orbit.example.test/admin/people' }] } })]);
  });

  describe('"Say no"', () => {
    const asked = (what: string, extra: object = {}) => prisma.meterRequest.create({ data: { personId: omar, what, ...extra } });
    const said = async (what: string, extra: object = {}) => {
      const row = await asked(what, extra);
      expect(await sayNo(omar, row.id, now)).toBe(1);
      expect(await sayNo(omar, row.id, now)).toBe(0);
      const all = await told();
      expect(all).toHaveLength(1);
      return all[0];
    };

    it('tells them once, in the chat they asked in, with their own AI account as a way on for replies', async () => {
      const telling = await said('replies', { chatBotId: brick });
      expect(telling).toMatchObject({ userId: omar, botId: brick, text: 'No extra this time.', card: { buttons: [{ label: 'Use my own AI account', href: 'https://orbit.example.test/admin/you/ai-keys' }] } });
    });

    it('names the first of next month for computer time, and offers no AI account there', async () => {
      expect(await said('computer')).toMatchObject({ text: 'No extra this time. I can use the computer again on 1 January. You can still chat with me.', card: null });
    });

    it('promises no day for Instant Apps credit', async () => {
      expect(await said('apps')).toMatchObject({ text: 'No extra this time. You can still chat with me.', card: null });
    });

    it('says nothing about Apps to an ask for more Drive space', async () => {
      expect(await said('storage')).toMatchObject({ text: 'No extra this time. You can still chat with me.', card: null });
    });

    it('says nothing about Apps to an ask for more replies for goals and tasks', async () => {
      expect(await said('tasks')).toMatchObject({ text: 'No extra this time. You can still chat with me.', card: null });
    });
  });

  it.each([
    ['storage', 'Wrote back · Drive space'],
    ['tasks', 'Wrote back · Goals and tasks'],
  ])('"Message" about a %s ask is named for what it is when they reply', async (what, words) => {
    const row = await prisma.meterRequest.create({ data: { personId: omar, what } });
    expect(await messageAboutAsk(omar, row.id, 'How much do you need?', admin, now)).toBe(true);
    await writeBack(omar, (await prisma.assistanceRequest.findFirstOrThrow()).id, 'A little more.', later(1_000));
    expect((await personDetail(omar, admin, later(2_000)))?.help.map((help) => help.words)).toEqual([words]);
  });

  it('"Message" never closes what they wrote back meanwhile', async () => {
    const row = await prisma.meterRequest.create({ data: { personId: omar, what: 'replies', chatBotId: brick } });
    await messageAboutAsk(omar, row.id, 'What do you need them for?', admin, now);
    await writeBack(omar, (await prisma.assistanceRequest.findFirstOrThrow()).id, 'For my week.', later(1_000));
    // Typed before their reply arrived, sent after it
    expect(await messageAboutAsk(omar, row.id, 'Are you there?', admin, later(2_000))).toBe(true);
    const [help] = (await personDetail(omar, admin, later(3_000)))!.help;
    expect([help.waitingSince, help.messages.map((message) => message.text)]).toEqual([later(1_000).toISOString(), ['What do you need them for?', 'For my week.', 'Are you there?']]);
  });

  describe('a note written back on an ask for more', () => {
    const wroteBack = async () => {
      const row = await prisma.meterRequest.create({ data: { personId: omar, what: 'replies', chatBotId: brick, createdAt: now } });
      await messageAboutAsk(omar, row.id, 'What do you need them for?', admin, later(1_000));
      await writeBack(omar, (await prisma.assistanceRequest.findFirstOrThrow()).id, 'For my week.', later(2_000));
      return row;
    };
    const waiting = async () => (await prisma.assistanceRequest.findFirstOrThrow()).waitingSince;
    const nothingWaits = async () => {
      expect(await waiting()).toBeNull();
      const detail = (await personDetail(omar, admin, later(10_000)))!;
      expect([detail.askedAt, detail.help.filter((help) => help.waitingSince)]).toEqual([null, []]);
      await remindUnanswered(later(2 * OVERDUE_MS));
      expect((await told()).filter((telling) => telling.userId === admin)).toEqual([]);
    };
    const giveReplies = () => givePersonExtra({ grantKey: randomUUID(), personId: omar, what: 'replies', amount: '20', endsAt: '2026-12-31T00:00:00.000Z' }, { id: admin }, later(5_000));

    afterEach(() => prisma.limitExtra.deleteMany({ where: { personId: omar } }));

    it('no longer waits once the ask is answered with "Give extra"', async () => {
      await wroteBack();
      await giveReplies();
      await nothingWaits();
    });

    it('no longer waits once the ask is answered with "Say no"', async () => {
      const row = await wroteBack();
      expect(await sayNo(omar, row.id, later(5_000))).toBe(1);
      await nothingWaits();
    });

    it('still waits when it was written after the answer', async () => {
      const row = await wroteBack();
      await sayNo(omar, row.id, later(5_000));
      await writeBack(omar, (await prisma.assistanceRequest.findFirstOrThrow()).id, 'Please?', later(6_000));
      // A later gift of the same kind answers nothing here: the note is newer than the answer
      await giveReplies();
      expect(await waiting()).toEqual(later(6_000));
    });

    // As when their credit or replies come back: the ask closes with nobody having read what they wrote on it
    const closedByItself = (id: string) => prisma.meterRequest.update({ where: { id }, data: { answeredAt: later(3_000), grantKey: `lot:${randomUUID()}` } });

    it('goes on waiting on an ask that closed by itself, when something else is given or refused later', async () => {
      const first = await wroteBack();
      await closedByItself(first.id);
      const second = await prisma.meterRequest.create({ data: { personId: omar, what: 'replies', chatBotId: brick, createdAt: later(4_000) } });
      await giveReplies();
      expect(await waiting()).toEqual(later(2_000));
      const third = await prisma.meterRequest.create({ data: { personId: omar, what: 'computer', chatBotId: brick, createdAt: later(6_000) } });
      expect(await sayNo(omar, third.id, later(7_000))).toBe(1);
      expect(await waiting()).toEqual(later(2_000));
      expect((await prisma.meterRequest.findUniqueOrThrow({ where: { id: second.id } })).answeredAt).not.toBeNull();
    });

    it('no longer waits once an ask for Instant Apps is answered with "Give extra"', async () => {
      const row = await prisma.meterRequest.create({ data: { personId: omar, what: 'apps', chatBotId: brick, createdAt: now } });
      await messageAboutAsk(omar, row.id, 'What do you need it for?', admin, later(1_000));
      await writeBack(omar, (await prisma.assistanceRequest.findFirstOrThrow()).id, 'For my week.', later(2_000));
      // "Gifts and extra" has an amount, as money is given from it
      await prisma.appSetting.update({ where: { key: 'meter' }, data: { value: { appUseCeilingMicros: 1_000_000, rolloutBudgetMicros: 100_000_000 } } });
      try {
        await givePersonExtra({ grantKey: randomUUID(), personId: omar, what: 'instant', amount: '1', endsAt: new Date(Date.now() + 3 * 86_400_000).toISOString() }, { id: admin }, new Date());
        expect((await prisma.meterRequest.findUniqueOrThrow({ where: { id: row.id } })).answeredAt).not.toBeNull();
        expect(await waiting()).toBeNull();
      } finally {
        const lots = (await prisma.creditLot.findMany({ where: { personId: omar }, select: { id: true } })).map((lot) => lot.id);
        await prisma.creditAllocation.deleteMany({ where: { lotId: { in: lots } } });
        await prisma.creditLot.deleteMany({ where: { id: { in: lots } } });
        await prisma.grantProgram.deleteMany({ where: { rules: { some: { recipients: { some: { userId: omar } } } } } });
      }
    });

    it('still waits when it was being saved while the answer was given', async () => {
      const row = await wroteBack();
      const id = (await prisma.assistanceRequest.findFirstOrThrow()).id;
      // The second note is written and not yet kept while "Say no" runs
      let saved!: () => void;
      let keep!: () => void;
      const written = new Promise<void>((resolve) => { saved = resolve; });
      const held = new Promise<void>((resolve) => { keep = resolve; });
      const transaction = prisma.$transaction.bind(prisma) as (work: (tx: unknown) => Promise<unknown>) => Promise<unknown>;
      const spy = jest.spyOn(prisma, '$transaction').mockImplementationOnce(((work: (tx: unknown) => Promise<unknown>) =>
        transaction(async (tx) => {
          const result = await work(tx);
          saved();
          await held;
          return result;
        })) as never);
      const writing = writeBack(omar, id, 'And one more thing.', later(3_000));
      await written;
      const refusing = sayNo(omar, row.id, later(5_000));
      // Until the answer is waiting on the row the note holds
      for (let tries = 0; tries < 200; tries += 1) {
        const [{ waiting: blocked }] = await prisma.$queryRaw<{ waiting: number }[]>`SELECT count(*)::int AS waiting FROM pg_stat_activity WHERE datname = current_database() AND wait_event_type = 'Lock'`;
        if (blocked) break;
        await new Promise((resolve) => { setTimeout(resolve, 10); });
      }
      keep();
      expect([(await writing).status, await refusing]).toEqual(['sent', 1]);
      spy.mockRestore();
      expect(await waiting()).toEqual(later(2_000));
    });
  });

  it('"Message" writes to them about an ask for more, which stays waiting', async () => {
    const row = await prisma.meterRequest.create({ data: { personId: omar, what: 'replies', chatBotId: brick } });
    expect(await messageAboutAsk(lina, row.id, 'Hello', admin, now)).toBe(false);
    expect(await messageAboutAsk(omar, row.id, 'What do you need them for?', admin, now)).toBe(true);
    expect((await told()).map((telling) => [telling.botId, telling.text])).toEqual([[brick, '**The Universe team answered:**\n\nWhat do you need them for?']]);
    expect((await prisma.meterRequest.findUnique({ where: { id: row.id } }))?.answeredAt).toBeNull();
    const detail = await personDetail(omar, admin, later(1_000));
    expect(detail?.askId).toBe(row.id);
    // Their reply shows up as waiting
    await writeBack(omar, (await prisma.assistanceRequest.findFirstOrThrow()).id, 'For my week.', later(2_000));
    const [listed] = (await listPeople('stopped', '', later(3_000))).people;
    expect(listed.askedAt).not.toBeNull();
  });
});
