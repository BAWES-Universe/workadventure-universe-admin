/**
 * @jest-environment node
 *
 * The People page: who a limit stopped, who waits, who has extra, and what "Give extra" and "Say no" do to each limit.
 * ROLES_DB_TEST=yes and a DATABASE_URL to a migrated throwaway database. It clears the meter's settings and books.
 */
import { randomUUID } from 'node:crypto';
import { prisma } from '@/lib/db';
import { appUseHasRoom } from '@/lib/app-use-cap';
import { checkSpeechCap } from '@/lib/speech-cap';
import { ExtraAlreadyRunning, extraFor, ExtraKeyUsed } from '@/lib/limit-extras';
import { recordLimitStop } from '@/lib/limit-stops';
import { listPeople, personDetail, sayNo } from '@/lib/people-overview';
import { endPersonExtra, GiveRefused, givePersonExtra, storedAmount } from '@/lib/people-extra';
import { holdCredit, settleHold } from '@/lib/credit-spend';
import { lockName, lockOfPerson } from '@/lib/credit-store';
import { lockRequests } from '@/lib/meter-requests';
import { createGiftFor, issuerFor } from '@/lib/grants-admin';
import { ensureIssued } from '@/lib/credit-issue';
import { budgetOf, getFundingAccount, platformAccount, PLATFORM_ACCOUNT_ID } from '@/lib/credit-funding';
import { LIMIT_RANGES } from '@/lib/bot-limit-values';
import { METER_RANGES } from '@/lib/meter-values';
import { saveMeterSettings } from '@/lib/meter';
import { repliesPerWindowFor } from '@/lib/credit-replies';
import { memberUsage } from '@/lib/meter-usage';
import { requestExtraUsage } from '@/lib/meter-ask';
import { checkReplyAllowance } from '@/lib/reply-limits';
import { goalsRoom } from '@/lib/brick-items';

// The person's own number per window, so one test can make it 0, as a super admin's exception does
jest.mock('@/lib/credit-replies', () => {
  const actual = jest.requireActual('@/lib/credit-replies');
  return { ...actual, repliesPerWindowFor: jest.fn(actual.repliesPerWindowFor) };
});

const run = process.env.ROLES_DB_TEST === 'yes' ? describe : describe.skip;

run('the People page', () => {
  const now = new Date();
  const soon = new Date(now.getTime() + 3 * 86_400_000).toISOString();
  const lina = `people-lina-${randomUUID()}`;
  const noor = `people-noor-${randomUUID()}`;
  const admin = { id: `people-admin-${randomUUID()}` };
  // Every person this run makes, so what they were given goes with them: a second run on the same database starts from nothing
  const made: string[] = [lina, noor, admin.id];
  const clear = async () => {
    await prisma.limitStop.deleteMany();
    await prisma.limitExtra.deleteMany();
    await prisma.meterRequest.deleteMany();
    await prisma.meterEvent.deleteMany({ where: { kind: { in: ['app_use', 'speech'] } } });
    await prisma.appSetting.deleteMany({ where: { key: 'meter' } });
  };

  beforeAll(async () => {
    for (const [id, name] of [[lina, 'Lina Test'], [noor, 'Noor Test'], [admin.id, 'Admin Test']]) {
      await prisma.user.create({ data: { id, uuid: id, name, email: `${id}@example.test`, isGuest: false } });
    }
  });
  beforeEach(async () => {
    jest.spyOn(console, 'warn').mockImplementation(() => undefined);
    await clear();
    await prisma.appSetting.create({ data: { key: 'meter', value: { appUseCeilingMicros: 1_000_000, appUseMemberCeilingMicros: 1_000, speechCeilingSeconds: 10_000, speechMemberCeilingSeconds: 60, rolloutBudgetMicros: 10_000_000_000 } } });
  });
  afterAll(async () => {
    await clear();
    const lots = (await prisma.creditLot.findMany({ where: { personId: { in: made } }, select: { id: true } })).map((lot) => lot.id);
    await prisma.creditAllocation.deleteMany({ where: { lotId: { in: lots } } });
    await prisma.creditHold.deleteMany({ where: { personId: { in: made } } });
    await prisma.creditLot.deleteMany({ where: { id: { in: lots } } });
    await prisma.grantProgram.deleteMany({ where: { rules: { some: { recipients: { some: { userId: { in: made } } } } } } });
    await prisma.user.deleteMany({ where: { id: { in: made } } });
    await prisma.$disconnect();
  });

  it('lists who was stopped this week, the one waiting first, and not an older stop', async () => {
    await recordLimitStop({ product: 'apps', personId: noor, botId: 'b', reason: 'person' }, now);
    await recordLimitStop({ product: 'speech', personId: admin.id, botId: 'b', reason: 'person' }, new Date(now.getTime() - 9 * 86_400_000));
    await recordLimitStop({ product: 'replies', personId: lina, botId: 'b', reason: 'person' }, new Date(now.getTime() - 3_600_000));
    await prisma.meterRequest.create({ data: { personId: lina, what: 'computer' } });

    const list = await listPeople('stopped', '', new Date());
    expect(list.people.map((person) => [person.name, person.stop?.kind, person.askedAt !== null])).toEqual([
      // While she waits, the row says what she asked for, not the newer thing that stopped her
      ['Lina Test', 'computer', true],
      ['Noor Test', 'apps', false],
    ]);
    expect(list.counts).toEqual({ stopped: 2, extra: 0, thisWeek: 2 });
    expect((await listPeople('everyone', 'noor te', new Date())).people.map((person) => person.id)).toEqual([noor]);
  });

  it('keeps an ask older than a week on the list and its tab, and leaves it out of this week’s count', async () => {
    await prisma.meterRequest.create({ data: { personId: lina, what: 'computer', createdAt: new Date(now.getTime() - 10 * 86_400_000) } });
    const list = await listPeople('stopped', '', new Date());
    expect(list.people.map((person) => person.id)).toEqual([lina]);
    expect(list.counts).toEqual({ stopped: 1, extra: 0, thisWeek: 0 });
    expect(list.more).toBe(false);
  });

  it('a voice limit everyone shares is not shown as the person’s own', async () => {
    const stop = async () => (await personDetail(noor, admin.id, new Date()))?.stop?.kind;
    await recordLimitStop({ product: 'speech', personId: noor, botId: 'b', reason: 'month' }, new Date(now.getTime() - 60_000));
    expect(await stop()).toBe('voice_shared');
    await recordLimitStop({ product: 'speech', personId: noor, botId: 'b', reason: 'person' }, now);
    expect(await stop()).toBe('voice');
  });

  it('a gift not in their name yet is said on their page, as the list counts it', async () => {
    const person = `people-coming-${randomUUID()}`;
    made.push(person);
    await prisma.user.create({ data: { id: person, uuid: person, name: 'Coming', email: `${person}@example.test`, isGuest: false } });
    await createGiftFor({ what: 'gift', audience: { kind: 'people', userIds: [person] }, scope: 'computers', amountMicros: 1_000_000, shared: false, endsAt: new Date(Date.now() + 86_400_000).toISOString(), settlement: 'gift', note: null, grantKey: randomUUID() }, issuerFor(admin, true), new Date());
    const given = async () => (await personDetail(person, admin.id, new Date()))!.given.map((row) => [row.words, row.endKey]);
    expect(await given()).toEqual([['$1 for computers', undefined]]);
    // In their name it is said once, not twice
    await ensureIssued(person, new Date());
    expect(await given()).toEqual([['$1 for computers', undefined]]);
    // Taken away again: the tests after this one count who has extra
    await prisma.creditLot.deleteMany({ where: { personId: person } });
    await prisma.grantProgram.deleteMany({ where: { rules: { some: { recipients: { some: { userId: person } } } } } });
  });

  it('lists someone whose goal is waiting for its share, and no longer once it goes on', async () => {
    const brick = await prisma.bot.create({ data: { name: 'People goal brick', ownerId: noor } });
    try {
      const goal = await prisma.brickItem.create({ data: { ownerId: noor, botId: brick.id, kind: 'goal', words: 'Test', cadence: { type: 'none' }, timeZone: 'UTC', heldSince: new Date(now.getTime() - 9 * 86_400_000) } });
      expect((await listPeople('stopped', '', new Date())).people.map((person) => [person.id, person.stop?.kind])).toEqual([[noor, 'tasks']]);
      expect((await personDetail(noor, admin.id, new Date()))?.stop?.kind).toBe('tasks');
      await prisma.brickItem.update({ where: { id: goal.id }, data: { heldSince: null } });
      expect((await listPeople('stopped', '', new Date())).people).toEqual([]);
    } finally {
      await prisma.bot.delete({ where: { id: brick.id } });
    }
  });

  it('lists someone whose running computer job was paused at their allowance', async () => {
    const brick = await prisma.bot.create({ data: { name: 'People pause brick', ownerId: admin.id } });
    try {
      const job = await prisma.computerJob.create({ data: { botId: brick.id, personId: noor, title: 'Test', writes: false, status: 'queued' } });
      await prisma.computerJobPause.create({ data: { jobId: job.id, n: 1, why: 'allowance', at: new Date(now.getTime() - 60_000) } });
      expect((await listPeople('stopped', '', new Date())).people.map((person) => [person.id, person.stop?.kind])).toEqual([[noor, 'computer']]);
      expect((await personDetail(noor, admin.id, new Date()))?.stop?.kind).toBe('computer');
    } finally {
      await prisma.bot.delete({ where: { id: brick.id } });
    }
  });

  it('computer time given from a person’s page answers their ask in the save that puts it in their name', async () => {
    const person = await someone('answered-on-issue');
    const ask = await prisma.meterRequest.create({ data: { personId: person, what: 'computer', createdAt: new Date(now.getTime() - 60_000) } });
    const key = `${person}:${randomUUID()}`;
    // The gift is saved and the credit issued, and nothing after that runs
    await createGiftFor({ what: 'gift', audience: { kind: 'people', userIds: [person] }, scope: 'computers', amountMicros: 1_000_000, shared: false, endsAt: soon, settlement: 'gift', note: null, grantKey: key }, issuerFor(admin, true), new Date(), undefined, { answerLater: true });
    await ensureIssued(person, new Date());
    expect(await prisma.meterRequest.findUniqueOrThrow({ where: { id: ask.id } })).toMatchObject({ grantKey: key, answeredAt: expect.any(Date) });
    // The gift runs on: ended, so the tests after this one see only their own extras
    const [lot] = await lotsOf(person);
    expect(await endPersonExtra(person, `lot:${lot.id}`, admin)).toBe(true);
  });

  it('an extra that can’t be read inside someone’s transaction leaves their work going', async () => {
    jest.spyOn(console, 'error').mockImplementation(() => undefined);
    await prisma.$transaction(async (tx) => {
      const broken = { limitExtra: { aggregate: () => tx.$queryRaw`SELECT 1/0` }, $executeRaw: tx.$executeRaw.bind(tx) };
      expect(await extraFor(lina, 'apps', new Date(), broken as never)).toBe(0);
      expect(await tx.user.count({ where: { id: lina } })).toBe(1);
    });
  });

  it('"Say no" closes what was asked and gives nothing', async () => {
    const ask = await prisma.meterRequest.create({ data: { personId: lina, what: 'computer' } });
    expect(await sayNo(lina, ask.id, new Date())).toBe(1);
    expect((await listPeople('stopped', '', new Date())).people).toEqual([]);
    expect(await prisma.limitExtra.count()).toBe(0);
  });

  it('two asks are answered one at a time, the older one shown first', async () => {
    const computer = await prisma.meterRequest.create({ data: { personId: lina, what: 'computer', createdAt: new Date(now.getTime() - 7_200_000) } });
    const apps = await prisma.meterRequest.create({ data: { personId: lina, what: 'apps', createdAt: new Date(now.getTime() - 3_600_000) } });
    const shown = async () => {
      const detail = await personDetail(lina, admin.id, new Date());
      return [detail?.stop?.kind, detail?.askId];
    };
    expect(await shown()).toEqual(['computer', computer.id]);
    // Someone else's page cannot answer it
    expect(await sayNo(noor, computer.id, new Date())).toBe(0);
    expect(await sayNo(lina, computer.id, new Date())).toBe(1);
    expect(await shown()).toEqual(['instant', apps.id]);
    expect((await listPeople('stopped', '', new Date())).people.map((person) => [person.stop?.kind, person.askedAt])).toEqual([['instant', apps.createdAt.toISOString()]]);
    // The same tap again closes nothing more
    expect(await sayNo(lina, computer.id, new Date())).toBe(0);
    expect((await prisma.meterRequest.findUniqueOrThrow({ where: { id: apps.id } })).answeredAt).toBeNull();
  });

  it('an ask for replies is shown as replies, and giving more replies answers it, not the computer ask', async () => {
    await prisma.meterRequest.create({ data: { personId: lina, what: 'replies', createdAt: new Date(now.getTime() - 7_200_000) } });
    await prisma.meterRequest.create({ data: { personId: lina, what: 'computer', createdAt: new Date(now.getTime() - 3_600_000) } });
    expect((await listPeople('stopped', '', new Date())).people.map((person) => [person.stop?.kind, person.askedAt !== null])).toEqual([['replies', true]]);
    await givePersonExtra({ grantKey: randomUUID(), personId: lina, what: 'replies', amount: '20', endsAt: soon }, admin, new Date());
    expect((await prisma.meterRequest.findMany({ where: { personId: lina, answeredAt: null } })).map((ask) => ask.what)).toEqual(['computer']);
    expect((await personDetail(lina, admin.id, new Date()))?.stop?.kind).toBe('computer');
  });

  it('with more waiting than the list shows, the ones who waited longest are the ones listed', async () => {
    const ids = Array.from({ length: 101 }, (_, index) => `people-queue-${String(index).padStart(3, '0')}-${randomUUID()}`);
    await prisma.user.createMany({ data: ids.map((id) => ({ id, uuid: id, name: 'Queue Test', email: `${id}@example.test`, isGuest: false })) });
    try {
      // The first asked longest ago
      await prisma.meterRequest.createMany({ data: ids.map((personId, index) => ({ personId, what: 'computer', createdAt: new Date(now.getTime() - (200 - index) * 60_000) })) });
      const list = await listPeople('stopped', '', new Date());
      expect(list.more).toBe(true);
      expect(list.people.map((person) => person.id)).toEqual(ids.slice(0, 100));
    } finally {
      await prisma.meterRequest.deleteMany({ where: { personId: { in: ids } } });
      await prisma.user.deleteMany({ where: { id: { in: ids } } });
    }
  });

  it('extra App uses and voice raise only that person’s limit, once per key, and end by themselves', async () => {
    const use = (personId: string) =>
      prisma.meterEvent.create({ data: { eventId: randomUUID(), kind: 'app_use', pool: 'chat', occurredAt: now, personKey: `person:${personId}`, personId, botId: 'b', payerKind: 'universe', route: 'app', quantity: 1, unit: 'use', costMicros: 1_000, basis: 'estimated' } });
    await use(lina);
    await use(noor);
    expect(await appUseHasRoom(lina, 500, now)).toBe(false);
    expect(await checkSpeechCap({ personId: lina, seconds: 90 }, now)).toMatchObject({ stopped: 'person' });

    const apps = { grantKey: 'k1', personId: lina, what: 'apps' as const, amount: '1', endsAt: soon };
    await givePersonExtra(apps, admin, new Date());
    await givePersonExtra(apps, admin, new Date());
    await givePersonExtra({ grantKey: 'k2', personId: lina, what: 'voice', amount: '2', endsAt: soon }, admin, new Date());

    expect(await extraFor(lina, 'apps', new Date())).toBe(1_000_000);
    expect(await appUseHasRoom(lina, 500, new Date())).toBe(true);
    expect(await appUseHasRoom(noor, 500, new Date())).toBe(false);
    expect(await checkSpeechCap({ personId: lina, seconds: 90 }, new Date())).toBeNull();
    // After the day it ends, the usual limit is back
    const later = new Date(new Date(soon).getTime() + 1);
    expect(await extraFor(lina, 'apps', later)).toBe(0);
    await expect(givePersonExtra({ ...apps, amount: '2' }, admin, new Date())).rejects.toBeInstanceOf(ExtraKeyUsed);
    expect((await listPeople('extra', '', new Date())).people.map((person) => person.id)).toEqual([lina]);
    expect((await personDetail(lina, admin.id, new Date()))?.given.map((row) => row.words).sort()).toEqual(['$1 more for App uses', '2 more voice minutes']);
  });

  it('validates counted extras against the existing per-person ranges in their stored units', () => {
    const replies = LIMIT_RANGES.fairUsage.signedIn.max;
    const apps = METER_RANGES.appUseMemberCeilingMicros.max;
    const minutes = Math.floor(METER_RANGES.speechMemberCeilingSeconds.max / 60);
    expect(storedAmount('replies', String(replies))).toBe(replies);
    expect(storedAmount('replies', String(replies + 1))).toBeNull();
    expect(storedAmount('apps', String(apps / 1_000_000))).toBe(apps);
    expect(storedAmount('apps', String(apps / 1_000_000 + 1))).toBeNull();
    expect(storedAmount('voice', String(minutes))).toBe(minutes * 60);
    expect(storedAmount('voice', String(minutes + 1))).toBeNull();
  });

  it('refuses an amount or a day that cannot be given', async () => {
    const give = (amount: string, endsAt: string) => givePersonExtra({ grantKey: 'k3', personId: lina, what: 'replies', amount, endsAt }, admin, new Date());
    await expect(give('0', soon)).rejects.toBeInstanceOf(GiveRefused);
    await expect(give('2.5', soon)).rejects.toBeInstanceOf(GiveRefused);
    await expect(give('1000001', soon)).rejects.toBeInstanceOf(GiveRefused);
    await expect(give('5', new Date(now.getTime() - 1000).toISOString())).rejects.toBeInstanceOf(GiveRefused);
    expect(await prisma.limitExtra.count()).toBe(0);
  });

  it('the same extra is not added twice under another key, and "End it now" takes it back', async () => {
    const give = (grantKey: string, amount = '50') => givePersonExtra({ grantKey, personId: lina, what: 'replies', amount, endsAt: soon }, admin, new Date());
    const both = await Promise.allSettled([give('a1'), give('a2')]);
    expect(both.map((result) => result.status).sort()).toEqual(['fulfilled', 'rejected']);
    await expect(give('a3')).rejects.toBeInstanceOf(ExtraAlreadyRunning);
    expect(await extraFor(lina, 'replies', new Date())).toBe(50);

    const [row] = (await personDetail(lina, admin.id, new Date()))!.given.filter((extra) => extra.endKey);
    expect(await endPersonExtra(noor, row.endKey!, admin)).toBe(false);
    expect(await endPersonExtra(lina, row.endKey!, admin)).toBe(true);
    expect(await endPersonExtra(lina, row.endKey!, admin)).toBe(false);
    // Their Brick is told once, with what they can do next
    expect(await prisma.brickTelling.findMany({ where: { userId: lina, key: `extra-ended:${row.endKey}` }, select: { text: true, card: true } })).toEqual([
      { text: 'Your extra usage ended early. You don’t owe anything for what you used.', card: { buttons: [{ label: 'See usage', href: '#usage' }, { label: 'Ask for more', href: '#ask-more=replies' }] } },
    ]);
    // Who ended it is kept, with the day it was to end
    expect(await prisma.limitExtra.findUnique({ where: { grantKey: row.endKey! }, select: { endedById: true, endsAt: true } })).toEqual({ endedById: admin.id, endsAt: new Date(soon) });
    expect(await extraFor(lina, 'replies', new Date())).toBe(0);
    expect((await personDetail(lina, admin.id, new Date()))!.given.some((extra) => extra.endKey)).toBe(false);
    // Ended, so the right figure can be given
    await give('a4', '5');
    expect(await extraFor(lina, 'replies', new Date())).toBe(5);
  });

  it('replies given to someone whose own number is 0 show as theirs, with nothing to ask for until they are used', async () => {
    const own = jest.mocked(repliesPerWindowFor);
    const usual = own.getMockImplementation()!;
    own.mockResolvedValue(0);
    try {
      expect((await memberUsage(lina)).chat).toMatchObject({ words: 'out', canAskForMore: true });
      await givePersonExtra({ grantKey: 'zero', personId: lina, what: 'replies', amount: '5', endsAt: soon }, admin, new Date());
      const chat = async () => (await memberUsage(lina)).chat;
      const brick = await prisma.bot.create({ data: { ownerId: lina, name: 'Nora', createdById: lina, behaviorConfig: {} } });
      const providerId = `p-${brick.id}`.slice(0, 50);
      await prisma.botsAiProvider.create({ data: { providerId, name: `Server ${brick.id}`, type: 'openai', enabled: true } });
      const asked = { userId: lina, isGuest: false, source: 'universe-ai' };
      const open = () => prisma.meterRequest.count({ where: { personId: lina, answeredAt: null } });
      try {
        // With no window yet, then with one that has ended: five show, a stale screen's ask is turned away, and the first reply is allowed
        for (const ended of [false, true]) {
          await prisma.replyWindow.deleteMany({ where: { key: `ua:person:${lina}` } });
          if (ended) await prisma.replyWindow.create({ data: { key: `ua:person:${lina}`, startedAt: new Date(Date.now() - 30 * 3_600_000) } });
          expect(await chat()).toMatchObject({ left: 1, words: 'plenty', replies: { available: 5, total: 5, running: false } });
          expect((await chat()).canAskForMore).toBeUndefined();
          expect(await requestExtraUsage(lina, 'replies')).toEqual({ status: 'not_used_up' });
          expect(await open()).toBe(0);
          expect(await checkReplyAllowance(brick.id, asked)).toEqual({ allowed: true });
          // Goals and tasks count the same five, so they are not held while chat still has room
          expect(await goalsRoom(lina)).toEqual({ ok: true });
        }
        // All five used: the screen and the replies check agree, and the ask is taken once
        await prisma.botsAiUsage.createMany({ data: Array.from({ length: 5 }, () => ({ botId: brick.id, providerId, talkedUserId: lina, talkedPersonId: lina, talkedGuest: false, keyOwnerId: null })) });
        expect(await checkReplyAllowance(brick.id, asked)).toMatchObject({ allowed: false, limit: 'universe-ai' });
        expect(await goalsRoom(lina)).toMatchObject({ ok: false });
        expect(await chat()).toMatchObject({ words: 'out', canAskForMore: true, replies: { available: 0, total: 5, running: true } });
        expect(await requestExtraUsage(lina, 'replies')).toMatchObject({ status: 'asked', created: true });
        expect(await requestExtraUsage(lina, 'replies')).toMatchObject({ status: 'asked', created: false });
        expect(await open()).toBe(1);
      } finally {
        await prisma.botsAiUsage.deleteMany({ where: { botId: brick.id } });
        await prisma.botReplyLimitHit.deleteMany({ where: { botId: brick.id } });
        await prisma.botsAiProvider.deleteMany({ where: { providerId } });
        await prisma.bot.delete({ where: { id: brick.id } });
      }
    } finally {
      await prisma.replyWindow.deleteMany({ where: { key: `ua:person:${lina}` } });
      own.mockImplementation(usual);
    }
  });

  it('replies too few to get them past what they used leave their ask waiting, and enough answer it', async () => {
    const own = jest.mocked(repliesPerWindowFor);
    const usual = own.getMockImplementation()!;
    own.mockResolvedValue(2);
    const brick = await prisma.bot.create({ data: { ownerId: lina, name: 'Short brick', createdById: lina, behaviorConfig: {} } });
    const providerId = `p-${brick.id}`.slice(0, 50);
    try {
      await prisma.botsAiProvider.create({ data: { providerId, name: `Server ${brick.id}`, type: 'openai', enabled: true } });
      await prisma.replyWindow.create({ data: { key: `ua:person:${lina}`, startedAt: new Date(Date.now() - 3_600_000) } });
      await prisma.botsAiUsage.createMany({ data: Array.from({ length: 4 }, () => ({ botId: brick.id, providerId, talkedUserId: lina, talkedPersonId: lina, talkedGuest: false, keyOwnerId: null })) });
      await prisma.meterRequest.create({ data: { personId: lina, what: 'replies', createdAt: new Date(now.getTime() - 60_000) } });
      const open = () => prisma.meterRequest.count({ where: { personId: lina, answeredAt: null } });
      // Two of their own and one given is three, and four are used
      await givePersonExtra({ grantKey: randomUUID(), personId: lina, what: 'replies', amount: '1', endsAt: soon }, admin, new Date());
      expect(await open()).toBe(1);
      await givePersonExtra({ grantKey: randomUUID(), personId: lina, what: 'replies', amount: '5', endsAt: soon }, admin, new Date());
      expect(await open()).toBe(0);
    } finally {
      own.mockImplementation(usual);
      await prisma.replyWindow.deleteMany({ where: { key: `ua:person:${lina}` } });
      await prisma.botsAiUsage.deleteMany({ where: { botId: brick.id } });
      await prisma.botsAiProvider.deleteMany({ where: { providerId } });
      await prisma.bot.delete({ where: { id: brick.id } });
    }
  });

  it('a person with no limit has a full bar whatever else can’t be read', async () => {
    await prisma.meterGrant.create({ data: { grantKey: randomUUID(), personId: lina, noLimit: true, startsAt: new Date(Date.now() - 1_000), endsAt: new Date(Date.now() + 86_400_000), givenById: admin.id, settlement: 'gift' } });
    const broken = jest.spyOn(prisma.limitExtra, 'aggregate').mockRejectedValue(new Error('down'));
    try {
      expect((await memberUsage(lina)).chat).toMatchObject({ words: 'plenty' });
      expect((await memberUsage(lina)).chat.unavailable).toBeUndefined();
    } finally {
      broken.mockRestore();
      await prisma.meterGrant.deleteMany({ where: { personId: lina } });
    }
  });

  it.each([
    ['a picked pair', false],
    ['a universe’s members', true],
  ])('shared gift money for %s is said on each of their pages, before and after it starts', async (_who, ofUniverse) => {
    const [one, two] = ['one', 'two'].map((name) => `people-shared-${name}-${randomUUID()}`);
    made.push(one, two);
    for (const id of [one, two]) await prisma.user.create({ data: { id, uuid: id, name: 'Shared', email: `${id}@example.test`, isGuest: false } });
    const universe = await prisma.universe.create({ data: { slug: `people-${randomUUID()}`, name: 'Shared universe', ownerId: admin.id } });
    await prisma.universeMember.createMany({ data: [one, two].map((userId) => ({ universeId: universe.id, userId })) });
    try {
      const audience = ofUniverse ? { kind: 'universe' as const, universeId: universe.id, mode: 'snapshot' as const } : { kind: 'people' as const, userIds: [one, two] };
      await createGiftFor({ what: 'gift', audience, scope: 'computers', amountMicros: 3_000_000, shared: true, endsAt: soon, settlement: 'gift', note: null, grantKey: randomUUID() }, issuerFor(admin, true), new Date());
      const words = async (id: string) => (await personDetail(id, admin.id, new Date()))!.given.map((row) => [row.words, row.endKey]);
      const extra = async () => (await listPeople('extra', 'Shared', new Date())).people.map((person) => person.id).sort();
      expect(await words(two)).toEqual([['$3 for computers, shared with others', undefined]]);
      expect(await extra()).toEqual([one, two].sort());
      // One of them starts it: there is now a pool in nobody's name
      await ensureIssued(one, new Date());
      expect(await prisma.creditLot.count({ where: { subjectKey: { startsWith: 'pool:' }, personId: null } })).toBeGreaterThan(0);
      for (const id of [one, two]) expect(await words(id)).toEqual([['$3 for computers, shared with others', undefined]]);
      expect(await extra()).toEqual([one, two].sort());
    } finally {
      const programs = (await prisma.grantProgram.findMany({ where: { createdById: admin.id, rules: { some: { share: 'shared' } } }, select: { id: true } })).map((program) => program.id);
      await prisma.creditLot.deleteMany({ where: { programId: { in: programs } } });
      await prisma.grantProgram.deleteMany({ where: { id: { in: programs } } });
      await prisma.universe.delete({ where: { id: universe.id } });
    }
  });

  it('money that cannot be put in their name is not given, keeps their ask open, and never arrives later', async () => {
    const meter = (rolloutBudgetMicros?: number) => ({ appUseCeilingMicros: 1_000_000, ...(rolloutBudgetMicros !== undefined && { rolloutBudgetMicros }) });
    await prisma.appSetting.update({ where: { key: 'meter' }, data: { value: meter() } });
    await prisma.meterRequest.create({ data: { personId: lina, what: 'computer' } });
    const give = { grantKey: randomUUID(), personId: lina, what: 'computer' as const, amount: '7', endsAt: soon };
    await expect(givePersonExtra(give, admin, new Date())).rejects.toThrow('Set “Gifts and extra” on the Limits page first');
    expect(await prisma.meterRequest.count({ where: { personId: lina, answeredAt: null } })).toBe(1);

    await prisma.appSetting.update({ where: { key: 'meter' }, data: { value: meter(100_000_000) } });
    await ensureIssued(lina, new Date());
    expect(await prisma.creditLot.count({ where: { personId: lina, amountMicros: BigInt(7_000_000) } })).toBe(0);
    // The same form tried again stays refused; a new one gives it
    await expect(givePersonExtra(give, admin, new Date())).rejects.toBeInstanceOf(GiveRefused);
    await givePersonExtra({ ...give, grantKey: randomUUID() }, admin, new Date());
    await expect(givePersonExtra({ ...give, grantKey: randomUUID() }, admin, new Date())).rejects.toBeInstanceOf(ExtraAlreadyRunning);
    expect(await prisma.creditLot.count({ where: { personId: lina, amountMicros: BigInt(7_000_000) } })).toBe(1);
    expect(await prisma.meterRequest.count({ where: { personId: lina, answeredAt: null } })).toBe(0);
  });

  it('Instant Apps money that cannot be given leaves their ask open, though the gift’s own save had answered it', async () => {
    const person = `people-instant-${randomUUID()}`;
    made.push(person);
    await prisma.user.create({ data: { id: person, uuid: person, name: 'Instant Test', email: `${person}@example.test`, isGuest: false } });
    await prisma.appSetting.update({ where: { key: 'meter' }, data: { value: { appUseCeilingMicros: 1_000_000 } } });
    await prisma.meterRequest.create({ data: { personId: person, what: 'apps' } });
    await expect(givePersonExtra({ grantKey: randomUUID(), personId: person, what: 'instant', amount: '3', endsAt: soon }, admin, new Date())).rejects.toBeInstanceOf(GiveRefused);
    expect(await prisma.meterRequest.count({ where: { personId: person, answeredAt: null } })).toBe(1);
  });

  it('saving “Gifts and extra” keeps the platform funding account’s own budget in force', async () => {
    const before = await platformAccount();
    const where = { id: PLATFORM_ACCOUNT_ID };
    try {
      await prisma.fundingAccount.update({ where, data: { budgetMicros: BigInt(5_000_000) } });
      await saveMeterSettings({ speechCeilingSeconds: 9_000 }, admin.id);
      expect((await getFundingAccount(PLATFORM_ACCOUNT_ID))?.budgetMicros).toBe(5_000_000);
      const settings = await saveMeterSettings({ rolloutBudgetMicros: 9_000_000 }, admin.id);
      expect(settings.rolloutBudgetMicros).toBe(9_000_000);
      const account = (await getFundingAccount(PLATFORM_ACCOUNT_ID))!;
      expect(account.budgetMicros).toBe(5_000_000);
      expect(budgetOf(account, settings)).toBe(5_000_000);
    } finally {
      await prisma.fundingAccount.update({ where, data: { budgetMicros: before.budgetMicros === null ? null : BigInt(before.budgetMicros) } });
    }
  });

  it('computer money is a gift to that person, and answers their ask', async () => {
    await prisma.meterRequest.create({ data: { personId: noor, what: 'computer' } });
    await givePersonExtra({ grantKey: randomUUID(), personId: noor, what: 'computer', amount: '3', endsAt: soon }, admin, new Date());
    const lots = await prisma.creditLot.findMany({ where: { personId: noor, source: 'gift' }, select: { amountMicros: true, covers: true } });
    expect(lots).toEqual([{ amountMicros: BigInt(3_000_000), covers: ['computers'] }]);
    expect(await prisma.meterRequest.count({ where: { personId: noor, answeredAt: null } })).toBe(0);
    expect((await personDetail(noor, admin.id, new Date()))?.given.map((row) => row.words)).toEqual(['$3 for computers']);
  });

  const someone = async (name: string) => {
    const id = `people-${name}-${randomUUID()}`;
    made.push(id);
    await prisma.user.create({ data: { id, uuid: id, name, email: `${id}@example.test`, isGuest: false } });
    return id;
  };
  const money = (personId: string, amount: string, more: { grantKey?: string; again?: boolean } = {}) =>
    givePersonExtra({ grantKey: randomUUID(), personId, what: 'computer', amount, endsAt: soon, ...more }, admin, new Date());
  // A hold draws the credit that ends first, so near a month's end it would take the month's own computer credit instead of the gift
  const givenOnly = (lot: { source: string }) => lot.source === 'gift';
  const lotsOf = (personId: string) => prisma.creditLot.findMany({ where: { personId, source: 'gift' } });

  it('many gifts given at the same moment all arrive, and the same one given ten times arrives once', async () => {
    const people = await Promise.all(Array.from({ length: 12 }, (_, index) => someone(`many${index}`)));
    await Promise.all(people.map((person) => money(person, '1')));
    expect(await prisma.creditLot.count({ where: { personId: { in: people }, source: 'gift' } })).toBe(12);

    const one = await someone('ten');
    const all = await Promise.allSettled(Array.from({ length: 10 }, () => money(one, '2')));
    expect(all.filter((result) => result.status === 'fulfilled')).toHaveLength(1);
    expect(all.filter((result) => result.status === 'rejected').map((result) => (result as PromiseRejectedResult).reason)).toEqual(Array.from({ length: 9 }, () => expect.any(ExtraAlreadyRunning)));
    expect(await lotsOf(one)).toHaveLength(1);
    expect(await prisma.grantProgram.count({ where: { requestKey: { startsWith: `${one}:` } } })).toBe(1);
  }, 60_000);

  it('a gift whose issuing breaks is ended, so it neither arrives later nor stops the next try', async () => {
    const person = await someone('breaks');
    jest.spyOn(console, 'error').mockImplementation(() => undefined);
    await prisma.$executeRawUnsafe(`CREATE FUNCTION people_test_break() RETURNS trigger AS $$ BEGIN IF NEW.person_id = '${person}' THEN RAISE EXCEPTION 'test: issuing breaks'; END IF; RETURN NEW; END $$ LANGUAGE plpgsql`);
    await prisma.$executeRawUnsafe('CREATE TRIGGER people_test_break BEFORE INSERT ON credit_lots FOR EACH ROW EXECUTE FUNCTION people_test_break()');
    try {
      await expect(money(person, '7')).rejects.toThrow('Not given. The money couldn’t be added. Nothing changed.');
    } finally {
      await prisma.$executeRawUnsafe('DROP TRIGGER people_test_break ON credit_lots');
      await prisma.$executeRawUnsafe('DROP FUNCTION people_test_break()');
    }
    await ensureIssued(person, new Date());
    expect(await lotsOf(person)).toHaveLength(0);
    await money(person, '7');
    expect(await lotsOf(person)).toHaveLength(1);
  });

  it('a second one of the same is given when the admin says they mean it', async () => {
    const person = await someone('again');
    await money(person, '4');
    await expect(money(person, '4')).rejects.toBeInstanceOf(ExtraAlreadyRunning);
    await money(person, '4', { again: true });
    expect(await lotsOf(person)).toHaveLength(2);

    const replies = (again?: boolean) => givePersonExtra({ grantKey: randomUUID(), personId: person, what: 'replies', amount: '9', endsAt: soon, again }, admin, new Date());
    await replies();
    await expect(replies()).rejects.toBeInstanceOf(ExtraAlreadyRunning);
    await replies(true);
    expect(await extraFor(person, 'replies', new Date())).toBe(18);
  });

  it('"End it now" takes back money given here that is unused; what was used stays used', async () => {
    const person = await someone('takeback');
    await money(person, '5');
    expect(await holdCredit({ holdKey: `h-${person}`, personId: person, category: 'computers', amountMicros: 2_000_000, chargeClass: 'computer_job', lotFilter: givenOnly }, new Date())).toMatchObject({ ok: true });
    await settleHold({ holdKey: `h-${person}`, customerMicros: 2_000_000 }, new Date());

    const [row] = (await personDetail(person, admin.id, new Date()))!.given;
    expect(row.endKey).toMatch(/^lot:/);
    expect(await endPersonExtra(noor, row.endKey!, admin)).toBe(false);
    expect(await endPersonExtra(person, row.endKey!, admin)).toBe(true);
    expect(await endPersonExtra(person, row.endKey!, admin)).toBe(false);
    expect((await prisma.brickTelling.findFirstOrThrow({ where: { userId: person, key: `extra-ended:${row.endKey}` } })).card).toMatchObject({ buttons: [{ href: '#usage' }, { href: '#ask-more=computer' }] });
    expect(await holdCredit({ holdKey: `h2-${person}`, personId: person, category: 'computers', amountMicros: 1_000_000, chargeClass: 'computer_job', lotFilter: givenOnly }, new Date())).toMatchObject({ ok: false });
    const [lot] = await lotsOf(person);
    expect(lot.note).toContain(admin.id);
    expect((await personDetail(person, admin.id, new Date()))!.given.some((extra) => extra.endKey)).toBe(false);
    // Ended, so the right figure can be given
    await money(person, '5');
    expect(await lotsOf(person)).toHaveLength(2);
  });

  it('a step that waited while their extra was taken back takes nothing from it', async () => {
    const person = await someone('waited');
    await money(person, '5');
    const [lot] = await lotsOf(person);
    let waiting: ReturnType<typeof holdCredit> | undefined;
    await prisma.$transaction(
      async (tx) => {
        await lockName(tx, lockOfPerson(person));
        // The step asks now, and can only look at the credit once this lets the lock go
        waiting = holdCredit({ holdKey: `h-${person}`, personId: person, category: 'computers', amountMicros: 1_000_000, chargeClass: 'computer_job', lotFilter: givenOnly }, new Date());
        await new Promise((resolve) => setTimeout(resolve, 1_000));
        await tx.creditLot.update({ where: { id: lot.id }, data: { expiresAt: new Date() } });
      },
      { timeout: 10_000 }
    );
    expect(await waiting).toMatchObject({ ok: false });
  });

  it('an ask saved while more replies were being given is answered by them', async () => {
    const person = await someone('asked-meanwhile');
    let giving: ReturnType<typeof givePersonExtra> | undefined;
    await prisma.$transaction(
      async (tx) => {
        await lockRequests(tx, person, 'replies');
        // The gift sets off now, and can only answer once the ask being saved lets the lock go
        giving = givePersonExtra({ grantKey: randomUUID(), personId: person, what: 'replies', amount: '9', endsAt: soon }, admin, new Date());
        await new Promise((resolve) => setTimeout(resolve, 1_000));
        await tx.meterRequest.create({ data: { personId: person, what: 'replies', createdAt: new Date() } });
      },
      { timeout: 10_000 }
    );
    await giving;
    expect(await prisma.meterRequest.count({ where: { personId: person, answeredAt: null } })).toBe(0);
  });

  it('gift money all spent is no longer “Has extra”', async () => {
    const person = await someone('spent');
    await money(person, '2');
    const has = async () => (await listPeople('extra', '', new Date())).people.some((row) => row.id === person);
    expect(await has()).toBe(true);
    await holdCredit({ holdKey: `spent-${person}`, personId: person, category: 'computers', amountMicros: 2_000_000, chargeClass: 'computer_job', lotFilter: givenOnly }, new Date());
    await settleHold({ holdKey: `spent-${person}`, customerMicros: 2_000_000 }, new Date());
    expect(await has()).toBe(false);
  });

  it('the same money form sent again answers nothing asked since the gift', async () => {
    const person = await someone('again');
    const give = { grantKey: randomUUID(), personId: person, what: 'computer' as const, amount: '3', endsAt: soon };
    await givePersonExtra(give, admin, new Date());
    await prisma.meterRequest.create({ data: { personId: person, what: 'computer', createdAt: new Date(Date.now() + 1_000) } });
    await new Promise((resolve) => setTimeout(resolve, 1_100));
    await givePersonExtra(give, admin, new Date());
    expect(await prisma.meterRequest.count({ where: { personId: person, answeredAt: null } })).toBe(1);
  });

  it('finds and counts someone waiting behind two hundred others', async () => {
    const many = Array.from({ length: 201 }, (_, index) => `people-wait${index}-${randomUUID()}`);
    await prisma.user.createMany({ data: many.map((id, index) => ({ id, uuid: id, name: `Waiter ${index}`, email: `${id}@example.test`, isGuest: false })) });
    await prisma.meterRequest.createMany({ data: many.map((personId, index) => ({ personId, what: 'computer', createdAt: new Date(Date.now() - (300 - index) * 1_000) })) });
    try {
      const last = many[200];
      const found = await listPeople('stopped', `${last}@example.test`, new Date());
      expect(found.people.map((row) => row.id)).toEqual([last]);
      expect(found.counts.stopped).toBeGreaterThanOrEqual(201);
    } finally {
      await prisma.meterRequest.deleteMany({ where: { personId: { in: many } } });
      await prisma.user.deleteMany({ where: { id: { in: many } } });
    }
  });

  it('an allowance of nothing shows as all used, not as no limit', async () => {
    const person = await someone('none');
    await prisma.appSetting.update({ where: { key: 'meter' }, data: { value: { appUseCeilingMicros: 1_000_000, appUseMemberCeilingMicros: 0 } } });
    expect((await personDetail(person, admin.id, new Date()))!.used.apps).toBe(1);
  });

  it('money given from the Grants screen is not ended from here', async () => {
    const person = await someone('grants');
    const ask = await prisma.meterRequest.create({ data: { personId: person, what: 'computer' } });
    await createGiftFor({ what: 'gift', audience: { kind: 'people', userIds: [person] }, scope: 'computers', amountMicros: 1_000_000, shared: false, endsAt: soon, settlement: 'gift', note: null, grantKey: randomUUID() }, issuerFor(admin, true), new Date());
    await ensureIssued(person, new Date());
    expect((await prisma.meterRequest.findUniqueOrThrow({ where: { id: ask.id } })).answeredAt).toBeNull();
    const [row] = (await personDetail(person, admin.id, new Date()))!.given;
    expect(row.words).toBe('$1 for computers');
    expect(row.endKey).toBeUndefined();
  });

  it('a gift made under their name that reaches others too is not ended from their page', async () => {
    const [person, other] = [await someone('shared'), await someone('other')];
    const ask = await prisma.meterRequest.create({ data: { personId: person, what: 'computer' } });
    await createGiftFor({ what: 'gift', audience: { kind: 'people', userIds: [person, other] }, scope: 'computers', amountMicros: 1_000_000, shared: false, endsAt: soon, settlement: 'gift', note: null, grantKey: `${person}:${randomUUID()}` }, issuerFor(admin, true), new Date());
    await ensureIssued(person, new Date());
    expect((await prisma.meterRequest.findUniqueOrThrow({ where: { id: ask.id } })).answeredAt).toBeNull();
    const [row] = (await personDetail(person, admin.id, new Date()))!.given;
    expect(row.endKey).toBeUndefined();
    const [lot] = await lotsOf(person);
    expect(await endPersonExtra(person, `lot:${lot.id}`, admin)).toBe(false);
    await ensureIssued(other, new Date());
    expect(await lotsOf(other)).toHaveLength(1);
  });

  it('the same money form with another day is refused, not taken as given', async () => {
    const person = await someone('dates');
    const give = { grantKey: randomUUID(), personId: person, what: 'computer' as const, amount: '3', endsAt: soon };
    await givePersonExtra(give, admin, new Date());
    const later = new Date(new Date(soon).getTime() + 86_400_000).toISOString();
    await expect(givePersonExtra({ ...give, endsAt: later }, admin, new Date())).rejects.toBeInstanceOf(GiveRefused);
    expect(await lotsOf(person)).toHaveLength(1);
  });

  it('money saved but never put in their name stops being on its way after a few minutes', async () => {
    const person = await someone('stopped-half-way');
    await money(person, '6');
    const rule = await prisma.grantRule.findFirstOrThrow({ where: { recipients: { some: { userId: person } } }, select: { claimEndsAt: true, lotExpiresAt: true } });
    expect(rule.claimEndsAt!.getTime() - Date.now()).toBeLessThanOrEqual(5 * 60 * 1000);
    expect(rule.lotExpiresAt).toEqual(new Date(soon));
    // As if Orbit had stopped between saving the gift and putting it in their name, a few minutes ago
    await prisma.creditLot.deleteMany({ where: { personId: person, source: 'gift' } });
    await prisma.grantRule.updateMany({ where: { recipients: { some: { userId: person } } }, data: { claimStartsAt: new Date(Date.now() - 600_000), claimEndsAt: new Date(Date.now() - 1_000) } });
    await ensureIssued(person, new Date());
    expect(await lotsOf(person)).toHaveLength(0);
    expect((await listPeople('extra', '', new Date())).people.some((row) => row.id === person)).toBe(false);
    // Nothing is on its way, so the same figure can be given
    await money(person, '6');
    expect(await lotsOf(person)).toHaveLength(1);
  });
});
