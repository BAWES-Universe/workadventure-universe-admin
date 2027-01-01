/** Migrated throwaway PostgreSQL. Only the last hop to the push service is simulated. */
import { randomUUID } from 'node:crypto';
import webpush from 'web-push';
import { prisma } from '@/lib/db';
import { sendNextJobNotice } from '@/lib/job-notices/worker';
import { recordActivity } from '@/lib/push-activity';
import { updatePushSettings } from '@/lib/push-settings';
import { sendPush } from '@/lib/push';

jest.mock('web-push', () => ({
  __esModule: true, default: { sendNotification: jest.fn() }, WebPushError: class extends Error {},
}));
jest.mock('@/lib/push', () => {
  const actual = jest.requireActual('@/lib/push');
  return { ...actual, sendPush: jest.fn(actual.sendPush) };
});

const send = webpush.sendNotification as jest.Mock;
const db = process.env.ROLES_DB_TEST === 'yes' ? describe : describe.skip;
const personId = randomUUID();
const botId = randomUUID();
const past = (seconds: number) => new Date(Date.now() - seconds * 1000);
const clock = () => new Date(Date.now() + 1000);
const next = () => sendNextJobNotice(clock);
const payloads = () => send.mock.calls.map(call => JSON.parse(call[1]));
const job = (age = 120) => prisma.computerJob.create({
  data: {
    botId, personId, status: 'running', startedAt: past(age), writes: false, title: 'internal-7.pdf',
    stepDone: 4, stepTotal: 10, stepLabel: 'private-8.pdf', originKind: 'dm', originRef: '!chat:example.test',
  },
});
const device = (label = 'Chrome on Android') => prisma.pushDevice.create({
  data: {
    userId: personId, label, endpoint: `https://fcm.googleapis.com/test/${randomUUID()}`, p256dh: 'test', auth: 'test',
  },
});

db('long job changes', () => {
  const env = { ...process.env };
  beforeAll(async () => {
    process.env.VAPID_PUBLIC_KEY = 'B' + 'x'.repeat(86);
    process.env.VAPID_PRIVATE_KEY = 'test-only';
    process.env.VAPID_SUBJECT = 'https://example.test';
    await prisma.user.create({ data: { id: personId, uuid: randomUUID() } });
    await prisma.bot.create({ data: { id: botId, ownerId: personId, name: 'Cobalt' } });
  });
  beforeEach(async () => {
    send.mockReset().mockResolvedValue({ statusCode: 201 });
    await device();
  });
  afterEach(async () => {
    jest.restoreAllMocks();
    await prisma.computerJob.deleteMany({ where: { personId } });
    await prisma.brickItem.deleteMany({ where: { ownerId: personId } });
    await prisma.pushDevice.deleteMany({ where: { userId: personId } });
    await prisma.pushActivity.deleteMany({ where: { userId: personId } });
    await prisma.userPreference.deleteMany({ where: { userId: personId } });
  });
  afterAll(async () => {
    process.env = env;
    await prisma.user.delete({ where: { id: personId } });
    await prisma.$disconnect();
  });

  it('claims once across workers, keeps two jobs separate and never sends title or step labels', async () => {
    const first = await job();
    const claimed = await Promise.all([next(), next()]);
    expect(claimed.sort()).toEqual([false, true]);
    expect(send).toHaveBeenCalledTimes(1);
    expect(payloads()[0]).toEqual({
      title: 'Brick', body: 'Working on your task. 4 of 10 done.', tag: `job:${first.id}`,
      job: { state: 'working', sequence: 1, brickId: botId, chatRoomId: '!chat:example.test' },
    });
    expect(send.mock.calls[0][2]).toMatchObject({ TTL: 0, urgency: 'normal' });
    const second = await job();
    await next();
    expect(payloads()[1].tag).toBe(`job:${second.id}`);
    expect(send.mock.calls[0][2].topic).not.toBe(send.mock.calls[1][2].topic);
  });

  it('coalesces progress, never replays it over a wait or completion and suppresses iPhone progress', async () => {
    await device('Universe app on iPhone');
    const { id } = await job();
    await prisma.computerJob.update({ where: { id }, data: { stepDone: 5 } });
    await next();
    await prisma.computerJob.update({ where: { id }, data: { status: 'waiting', waitingFor: 'answer', handoverSeq: 1 } });
    await next();
    await prisma.computerJob.update({ where: { id }, data: { stepDone: 6 } });
    expect(await next()).toBe(false);
    await prisma.computerJob.update({ where: { id }, data: { status: 'running', waitingFor: null } });
    expect(await next()).toBe(false);
    await prisma.computerJob.update({ where: { id }, data: { status: 'done', endedAt: new Date() } });
    await next();
    await prisma.computerJob.update({ where: { id }, data: { stepDone: 7 } });
    expect(await next()).toBe(false);
    expect(payloads().map(card => [card.job.sequence, card.job.state])).toEqual([
      [2, 'working'], [3, 'needsYou'], [3, 'needsYou'], [4, 'done'], [4, 'done'],
    ]);
    expect(new Set(send.mock.calls.map(call => call[2].topic)).size).toBe(1);
  });

  it('delays progress until the minute has elapsed, then drops short completions and cancelled work', async () => {
    const { id, startedAt } = await job(10);
    await next();
    expect(send).not.toHaveBeenCalled();
    expect(await sendNextJobNotice(() => new Date(startedAt!.getTime() + 60_000))).toBe(false);
    await sendNextJobNotice(() => new Date(startedAt!.getTime() + 60_001));
    expect(send).toHaveBeenCalledTimes(1);
    const short = await job(10);
    await prisma.computerJob.update({ where: { id: short.id }, data: { status: 'done', endedAt: new Date() } });
    await next();
    await prisma.computerJob.update({ where: { id }, data: { status: 'stopped', endedAt: new Date() } });
    expect(await next()).toBe(false);
    expect(send).toHaveBeenCalledTimes(1);
  });

  it('discards changes during quiet hours, while in front on any device, or switched off', async () => {
    const hh = (offset: number) => past(offset * 3600).toISOString().slice(11, 16);
    await updatePushSettings(personId, { quietHours: { start: hh(1), end: hh(-1), timeZone: 'UTC' } });
    await job();
    await next();
    await updatePushSettings(personId, { quietHours: null });
    await recordActivity(personId, { tabId: 'foreground', front: true, chatRoomId: null });
    await job();
    await next();
    await recordActivity(personId, { tabId: 'foreground', front: false, chatRoomId: null });
    await updatePushSettings(personId, { longJobs: false });
    await job();
    await next();
    await updatePushSettings(personId, { longJobs: true });
    expect(await next()).toBe(false);
    expect(send).not.toHaveBeenCalled();
  });

  it('retries only the failed device, and a more recent state takes the place of the retry', async () => {
    await device('Chrome on Windows');
    jest.spyOn(console, 'error').mockImplementation(() => {});
    send.mockRejectedValueOnce(new Error('offline'));
    const { id } = await job();
    await next();
    expect(send).toHaveBeenCalledTimes(2);
    send.mockRejectedValueOnce(new Error('offline'));
    await sendNextJobNotice(() => new Date(Date.now() + 65_000));
    expect(send).toHaveBeenCalledTimes(3);
    expect(send.mock.calls[2][0].endpoint).toBe(send.mock.calls[0][0].endpoint);
    await prisma.computerJob.update({ where: { id }, data: { status: 'done', endedAt: new Date() } });
    await next();
    expect(payloads().slice(3).map(card => card.job.state)).toEqual(['done', 'done']);
    expect(await sendNextJobNotice(() => new Date(Date.now() + 130_000))).toBe(false);
  });

  const afterLease = () => sendNextJobNotice(() => new Date(Date.now() + 65_000));
  const interruptAfterSend = () => {
    const actual: typeof sendPush = jest.requireActual('@/lib/push').sendPush;
    jest.mocked(sendPush).mockImplementationOnce(async (...args) => {
      await actual(...args);
      throw new Error('worker stopped before release');
    });
  };

  it('reclaims an interrupted claim once, after the lease ends', async () => {
    const { id } = await job();
    jest.mocked(sendPush).mockRejectedValueOnce(new Error('worker stopped before send'));
    await expect(next()).rejects.toThrow('worker stopped before send');
    expect(await next()).toBe(false);
    expect(send).not.toHaveBeenCalled();
    expect((await Promise.all([afterLease(), afterLease()])).sort()).toEqual([false, true]);
    expect(payloads()).toEqual([expect.objectContaining({ tag: `job:${id}`, job: expect.objectContaining({ sequence: 1 }) })]);
    expect(await afterLease()).toBe(false);
  });

  it('retains only outstanding deliveries after an interrupted send to two devices', async () => {
    await device('Chrome on Windows');
    jest.spyOn(console, 'error').mockImplementation(() => {});
    send.mockRejectedValueOnce(new Error('offline'));
    const { id } = await job();
    interruptAfterSend();
    await expect(next()).rejects.toThrow('worker stopped before release');
    const saved = () => prisma.jobNotice.findUniqueOrThrow({ where: { source_id: { source: 'computer_jobs', id } } });
    expect((await saved()).acceptedBy).toHaveLength(1);
    expect(send).toHaveBeenCalledTimes(2);
    expect(await next()).toBe(false);
    expect(await afterLease()).toBe(true);
    expect(send).toHaveBeenCalledTimes(3);
    expect(send.mock.calls[2][0].endpoint).toBe(send.mock.calls[0][0].endpoint);
    expect(payloads()[2]).toEqual(payloads()[0]);
    expect(await saved()).toMatchObject({ claim: null, dueAt: null, acceptedBy: [], retryOnly: [] });
  });

  it('does not resend a completed delivery after losing its final acknowledgement', async () => {
    const { id } = await job();
    await prisma.computerJob.update({ where: { id }, data: { status: 'done', endedAt: new Date() } });
    interruptAfterSend();
    await expect(next()).rejects.toThrow('worker stopped before release');
    expect(await afterLease()).toBe(true);
    expect(await afterLease()).toBe(false);
    expect(send).toHaveBeenCalledTimes(1);
    expect(payloads()[0].job).toMatchObject({ state: 'done', sequence: 2 });
  });

  it('keeps the same card identity if Web Push accepts but the receipt cannot be saved', async () => {
    const { id } = await job();
    await prisma.computerJob.update({ where: { id }, data: { status: 'done', endedAt: new Date() } });
    const actual: typeof sendPush = jest.requireActual('@/lib/push').sendPush;
    jest.mocked(sendPush).mockImplementationOnce(async (user, kind, message, options) => {
      if (!options?.job) throw new Error('expected a job');
      return actual(user, kind, message, {
        ...options,
        job: { ...options.job, accepted: async () => { throw new Error('receipt unavailable'); } },
      });
    });
    await next();
    expect(await next()).toBe(false);
    expect(await afterLease()).toBe(true);
    expect(await afterLease()).toBe(false);
    expect(send).toHaveBeenCalledTimes(2);
    expect(payloads()[0]).toMatchObject({ tag: `job:${id}`, job: { state: 'done', sequence: 2 } });
    expect(payloads()[1]).toEqual(payloads()[0]);
    expect(send.mock.calls[1][2].topic).toBe(send.mock.calls[0][2].topic);
    expect(send.mock.calls[1][2].TTL).toBeLessThan(send.mock.calls[0][2].TTL);
  });

  it('keeps a newer result after a crash and ignores a redundant progress write', async () => {
    const { id } = await job();
    interruptAfterSend();
    await expect(next()).rejects.toThrow('worker stopped before release');
    await prisma.computerJob.update({ where: { id }, data: { stepDone: 4, stepTotal: 10 } });
    await prisma.computerJob.update({ where: { id }, data: { status: 'done', endedAt: new Date() } });
    expect(await next()).toBe(false);
    expect(await afterLease()).toBe(true);
    expect(await afterLease()).toBe(false);
    expect(payloads().map(card => [card.job.sequence, card.job.state])).toEqual([[1, 'working'], [2, 'done']]);
  });

  it('keeps a completion queued when the previous send is still running', async () => {
    const { id } = await job();
    let otherWorker: boolean | undefined;
    send.mockImplementationOnce(async () => {
      await prisma.computerJob.update({ where: { id }, data: { status: 'done', endedAt: new Date() } });
      otherWorker = await next();
    });
    await next();
    expect(otherWorker).toBe(false);
    await next();
    expect(payloads().map(card => card.job.state)).toEqual(['working', 'done']);
  });

  it('drops progress overtaken by completion during the last device lookup', async () => {
    const { id } = await job();
    const actual: typeof sendPush = jest.requireActual('@/lib/push').sendPush;
    jest.mocked(sendPush).mockImplementationOnce(async (...args) => {
      await prisma.computerJob.update({ where: { id }, data: { status: 'done', endedAt: new Date() } });
      return actual(...args);
    });
    await next();
    expect(send).not.toHaveBeenCalled();
    await next();
    expect(payloads().map(card => card.job.state)).toEqual(['done']);
  });

  it('only a current long goal wait notifies, with the Brick as the chat fallback', async () => {
    const now = new Date();
    await prisma.userPreference.create({ data: { userId: personId, key: 'language', value: 'ar-SA' } });
    for (const [kind, outcome, age, revision] of [
      ['reminder', 'waiting', 120, 1], ['watch', 'waiting', 120, 1], ['goal', 'quiet', 120, 1],
      ['goal', 'waiting', 15, 1], ['goal', 'waiting', 120, 2], ['goal', 'waiting', 120, 1],
    ] as const) {
      const item = await prisma.brickItem.create({
        data: { ownerId: personId, botId, kind, words: 'private-3.xlsx', cadence: {}, timeZone: 'UTC', lastRunAt: now, revision },
      });
      await prisma.brickItemRun.create({
        data: { itemId: item.id, dueAt: past(age), claimedAt: past(age), finishedAt: now, leaseUntil: now, state: 'done', outcome, revision: 1 },
      });
      await next();
    }
    expect(send).toHaveBeenCalledTimes(1);
    expect(payloads()[0]).toMatchObject({ body: 'أحتاج إلى مساعدتك في هدفك.', job: { brickId: botId, state: 'needsYou' } });
    expect(payloads()[0].job.chatRoomId).toBeUndefined();
  });
});
