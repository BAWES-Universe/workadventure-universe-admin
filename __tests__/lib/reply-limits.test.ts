/**
 * Reply limits (game #1159): 30 Universe AI replies per 5 hours signed in, 10 for a guest, 200 shared by a bot's guests,
 * and a bot's own limit per person over 24 hours. A bot on its maker's own key never counts toward Universe AI.
 */
import { NextRequest } from 'next/server';
import { prisma } from '@/lib/db';
import { checkReplyAllowance } from '@/lib/reply-limits';
import { POST } from '@/app/api/bots/[id]/reply-allowance/route';

jest.mock('@/lib/credit-replies', () => {
  const actual = jest.requireActual('@/lib/credit-replies');
  return { ...actual, repliesPerWindowFor: jest.fn(actual.repliesPerWindowFor) };
});
jest.mock('@sentry/nextjs', () => ({ captureException: jest.fn() }));
jest.mock('@/lib/db', () => ({
  prisma: {
    $queryRaw: jest.fn(),
    appSetting: { findUnique: jest.fn() },
    bot: { findUnique: jest.fn() },
    user: { findUnique: jest.fn() },
    botsAiUsage: { count: jest.fn() },
    botReplyLimitHit: { createMany: jest.fn() },
    meterGrant: { findMany: jest.fn() },
    meterRequest: { updateMany: jest.fn().mockResolvedValue({ count: 0 }) },
    grantRule: { findMany: jest.fn().mockResolvedValue([]) },
  },
}));
import { repliesPerWindowFor } from '@/lib/credit-replies';
import { extraFor } from '@/lib/limit-extras';
jest.mock('@/lib/limit-extras', () => {
  const actual = jest.requireActual('@/lib/limit-extras');
  return { ...actual, extraFor: jest.fn(actual.extraFor) };
});

const db = prisma as unknown as {
  $queryRaw: jest.Mock;
  appSetting: { findUnique: jest.Mock };
  bot: { findUnique: jest.Mock };
  user: { findUnique: jest.Mock };
  botsAiUsage: { count: jest.Mock };
  botReplyLimitHit: { createMany: jest.Mock };
  meterGrant: { findMany: jest.Mock };
};

const NOW = new Date('2026-10-27T15:20:00Z');
const STARTED = new Date('2026-10-27T13:20:00Z');
const BOT = { id: 'bot-1', dailyReplyCap: null as number | null, createdById: 'u-maker' };
const SARA = { userId: 'wa-sara', isGuest: false };
const GUEST = { userId: 'wa-guest', isGuest: true };

/** Every window started at 13:20; `used` says how many replies each count finds, in the order they are counted. */
function counts(...used: number[]) {
  for (const n of used) db.botsAiUsage.count.mockResolvedValueOnce(n);
}

beforeEach(() => {
  db.appSetting.findUnique.mockReset().mockResolvedValue(null);
  db.$queryRaw.mockReset().mockResolvedValue([{ started_at: STARTED }]);
  db.bot.findUnique.mockReset().mockResolvedValue({ ...BOT });
  db.user.findUnique.mockReset().mockImplementation(async ({ where }: { where: { uuid?: string } }) =>
    where.uuid === 'wa-sara' ? { id: 'u-sara', isGuest: false } : where.uuid === 'wa-maker' ? { id: 'u-maker', isGuest: false } : null,
  );
  db.botsAiUsage.count.mockReset().mockResolvedValue(0);
  db.botReplyLimitHit.createMany.mockReset().mockResolvedValue({ count: 1 });
  db.meterGrant.findMany.mockReset().mockResolvedValue([]);
});

describe('extra usage a super admin gave (game #1999)', () => {
  const ask = (person: typeof SARA) => checkReplyAllowance('bot-1', { ...person, source: 'universe-ai' }, NOW);
  const grant = (over: object = {}) => ({ grantKey: 'g', multiplier: 2, noLimit: false, endsAt: new Date('2026-10-30T00:00:00Z'), ...over });

  it('raises a signed-in person’s limit by its multiple while it runs', async () => {
    db.meterGrant.findMany.mockResolvedValue([grant({ multiplier: 2 })]);
    counts(59);
    expect(await ask(SARA)).toEqual({ allowed: true });
    counts(60);
    expect(await ask(SARA)).toMatchObject({ allowed: false, limit: 'universe-ai' });
  });

  it('uses the largest one that runs, never a multiple of a multiple', async () => {
    db.meterGrant.findMany.mockResolvedValue([grant({ grantKey: 'a', multiplier: 2 }), grant({ grantKey: 'b', multiplier: 5 })]);
    counts(149);
    expect(await ask(SARA)).toEqual({ allowed: true });
    counts(150);
    expect(await ask(SARA)).toMatchObject({ allowed: false });
  });

  it('does not count at all with no limit, and asks only for what is running now', async () => {
    db.meterGrant.findMany.mockResolvedValue([grant({ multiplier: null, noLimit: true })]);
    counts(9_999);
    expect(await ask(SARA)).toEqual({ allowed: true });
    const where = db.meterGrant.findMany.mock.calls[0][0].where;
    expect(where).toMatchObject({ personId: 'u-sara', startsAt: { lte: NOW }, endsAt: { gt: NOW } });
  });

  it('keeps the person’s window running with no limit, so the replies given in it count when the extra ends', async () => {
    db.meterGrant.findMany.mockResolvedValue([grant({ multiplier: null, noLimit: true })]);
    db.$queryRaw.mockClear();
    expect(await ask(SARA)).toEqual({ allowed: true });
    expect(db.$queryRaw).toHaveBeenCalledTimes(1);
    expect(db.botsAiUsage.count).not.toHaveBeenCalled();
  });

  it('takes the replies kept for a voice bot’s greeting off the window the person really has, after its multiple', async () => {
    db.appSetting.findUnique.mockImplementation(async ({ where }: { where: { key: string } }) => (where.key === 'voice-limits' ? { value: { limits: { textReserveShare: 4 } } } : null));
    db.meterGrant.findMany.mockResolvedValue([grant({ multiplier: 2 })]);
    // 30 doubled is 60, and a quarter of that is kept for text (15): 45 places, where taking 8 off 30 first would leave 44
    counts(44);
    expect(await checkReplyAllowance('bot-1', { ...SARA, source: 'universe-ai', greeting: true }, NOW)).toEqual({ allowed: true });
    counts(45);
    expect(await checkReplyAllowance('bot-1', { ...SARA, source: 'universe-ai', greeting: true }, NOW)).toMatchObject({ allowed: false });
  });

  it('is never read for a guest, whose limit nothing lifts', async () => {
    db.meterGrant.findMany.mockResolvedValue([grant({ multiplier: null, noLimit: true })]);
    counts(10);
    expect(await ask(GUEST)).toMatchObject({ allowed: false, limit: 'guest' });
    expect(db.meterGrant.findMany).not.toHaveBeenCalled();
  });

  it('is nothing at all when none was given: the usual limit stands', async () => {
    counts(30);
    expect(await ask(SARA)).toMatchObject({ allowed: false });
  });
});

describe('the numbers', () => {
  const ask = (person: typeof SARA) => checkReplyAllowance('bot-1', { ...person, source: 'universe-ai' }, NOW);

  it('are what a super admin saved on the Universe AI page', async () => {
    db.appSetting.findUnique.mockResolvedValue({ key: 'bot-limits', value: { fairUsage: { signedIn: 5, guest: 2 } } });
    counts(4);
    expect(await ask(SARA)).toEqual({ allowed: true });
    counts(5);
    expect(await ask(SARA)).toMatchObject({ allowed: false, limit: 'universe-ai' });
    counts(2);
    expect(await ask(GUEST)).toMatchObject({ allowed: false, limit: 'guest' });
  });

  it('are 30 and 10 when nothing is saved or the saved limits cannot be read', async () => {
    counts(29);
    expect(await ask(SARA)).toEqual({ allowed: true });
    db.appSetting.findUnique.mockRejectedValue(new Error('down'));
    const logged = jest.spyOn(console, 'error').mockImplementation(() => {});
    counts(30);
    expect(await ask(SARA)).toMatchObject({ allowed: false, limit: 'universe-ai' });
    counts(9);
    expect(await ask(GUEST)).toEqual({ allowed: true });
    logged.mockRestore();
  });
});

describe('Universe AI, per person', () => {
  it('answers the 30th reply and stops the 31st, with the end of the window', async () => {
    counts(29);
    expect(await checkReplyAllowance('bot-1', { ...SARA, source: 'universe-ai' }, NOW)).toEqual({ allowed: true });
    counts(30);
    expect(await checkReplyAllowance('bot-1', { ...SARA, source: 'universe-ai' }, NOW)).toEqual({
      allowed: false, limit: 'universe-ai', resetsAt: '2026-10-27T18:20:00.000Z', who: 'member',
    });
  });

  it('says there is no time when the person has no Universe AI replies at all, and only then', async () => {
    jest.mocked(repliesPerWindowFor).mockResolvedValueOnce(0);
    expect(await checkReplyAllowance('bot-1', { ...SARA, source: 'universe-ai' }, NOW)).toMatchObject({ allowed: false, limit: 'universe-ai', noTime: true });
    counts(30);
    expect(await checkReplyAllowance('bot-1', { ...SARA, source: 'universe-ai' }, NOW)).not.toHaveProperty('noTime');
  });

  it('keeps the ordinary reset when extra replies make a zero base usable', async () => {
    jest.mocked(repliesPerWindowFor).mockResolvedValueOnce(0);
    jest.mocked(extraFor).mockResolvedValueOnce(2);
    counts(2);
    const answer = await checkReplyAllowance('bot-1', { ...SARA, source: 'universe-ai' }, NOW);
    expect(answer).toMatchObject({ allowed: false, limit: 'universe-ai', who: 'member' });
    expect(answer).not.toHaveProperty('noTime');
  });

  it('still has a time when the one reply a person has is kept from a greeting', async () => {
    jest.mocked(repliesPerWindowFor).mockResolvedValueOnce(1);
    const answer = await checkReplyAllowance('bot-1', { ...SARA, source: 'universe-ai', greeting: true }, NOW);
    expect(answer).toMatchObject({ allowed: false, limit: 'universe-ai' });
    expect(answer).not.toHaveProperty('noTime');
  });

  it('counts a signed-in person by their account across every Universe AI bot, and never key-paid replies', async () => {
    counts(0);
    await checkReplyAllowance('bot-1', { ...SARA, source: 'universe-ai' }, NOW);
    expect(db.botsAiUsage.count).toHaveBeenCalledWith({ where: { talkedPersonId: 'u-sara', keyOwnerId: null, error: false, greeting: false, imageRead: false, timestamp: { gte: STARTED } } });
    expect(db.$queryRaw.mock.calls[0][0].values).toEqual(expect.arrayContaining(['ua:person:u-sara']));
  });

  it('gives a guest 10, counted by their own id, then the Sign in card', async () => {
    counts(10);
    expect(await checkReplyAllowance('bot-1', { ...GUEST, source: 'universe-ai' }, NOW)).toMatchObject({ allowed: false, limit: 'guest', who: 'guest' });
    expect(db.botsAiUsage.count).toHaveBeenCalledWith({ where: { talkedUserId: 'wa-guest', talkedGuest: true, keyOwnerId: null, error: false, greeting: false, imageRead: false, timestamp: { gte: STARTED } } });
    expect(db.user.findUnique).not.toHaveBeenCalled();
  });

  it('treats a bot on a server provider the same as Universe AI', async () => {
    counts(30);
    expect(await checkReplyAllowance('bot-1', { ...SARA, source: 'provider' }, NOW)).toMatchObject({ allowed: false, limit: 'universe-ai' });
  });

  it("never counts or stops anyone on the maker's own key", async () => {
    expect(await checkReplyAllowance('bot-1', { ...SARA, source: 'own-key' }, NOW)).toEqual({ allowed: true });
    expect(db.botsAiUsage.count).not.toHaveBeenCalled();
  });

  it('tells the maker apart, for the Use my AI key button', async () => {
    counts(30);
    expect(await checkReplyAllowance('bot-1', { userId: 'wa-maker', isGuest: false, source: 'universe-ai' }, NOW)).toMatchObject({ who: 'maker' });
  });
});

describe("a bot's guests share 200", () => {
  it('stops a guest with replies of their own left once the bot\'s guests used 200', async () => {
    counts(3, 200);
    expect(await checkReplyAllowance('bot-1', { ...GUEST, source: 'universe-ai' }, NOW)).toMatchObject({ allowed: false, limit: 'guests', who: 'guest' });
    expect(db.botsAiUsage.count).toHaveBeenLastCalledWith({ where: { botId: 'bot-1', talkedGuest: true, keyOwnerId: null, error: false, greeting: false, imageRead: false, timestamp: { gte: STARTED } } });
  });

  it('never touches a signed-in person', async () => {
    counts(3);
    expect(await checkReplyAllowance('bot-1', { ...SARA, source: 'universe-ai' }, NOW)).toEqual({ allowed: true });
    expect(db.botsAiUsage.count).toHaveBeenCalledTimes(1);
  });
});

describe("the bot's own limit", () => {
  beforeEach(() => db.bot.findUnique.mockResolvedValue({ ...BOT, dailyReplyCap: 20 }));

  it('stops at the number its managers set, over 24 hours, whatever it runs on', async () => {
    counts(20);
    expect(await checkReplyAllowance('bot-1', { ...SARA, source: 'own-key' }, NOW)).toEqual({
      allowed: false, limit: 'bot', resetsAt: '2026-10-28T13:20:00.000Z', who: 'member',
    });
    expect(db.botsAiUsage.count).toHaveBeenCalledWith({ where: { talkedPersonId: 'u-sara', botId: 'bot-1', error: false, greeting: false, imageRead: false, timestamp: { gte: STARTED } } });
  });

  it('is checked after Universe AI, which has the earlier end', async () => {
    counts(5, 19);
    expect(await checkReplyAllowance('bot-1', { ...SARA, source: 'universe-ai' }, NOW)).toEqual({ allowed: true });
    expect(db.botsAiUsage.count).toHaveBeenCalledTimes(2);
  });
});

describe('windows and reached limits', () => {
  it('asks for the window with when the last one ended, so a finished window starts again now', async () => {
    await checkReplyAllowance('bot-1', { ...SARA, source: 'universe-ai' }, NOW);
    expect(db.$queryRaw.mock.calls[0][0].values).toEqual(['ua:person:u-sara', NOW, new Date('2026-10-27T10:20:00Z')]);
  });

  it('remembers a reached limit once per person and window', async () => {
    counts(30);
    await checkReplyAllowance('bot-1', { ...SARA, source: 'universe-ai' }, NOW);
    expect(db.botReplyLimitHit.createMany).toHaveBeenCalledWith({
      data: [{ botId: 'bot-1', kind: 'universe-ai', talkedUserId: 'wa-sara', windowEndsAt: new Date('2026-10-27T18:20:00Z') }],
      skipDuplicates: true,
    });
  });

  it('still stops the reply when remembering fails', async () => {
    counts(30);
    db.botReplyLimitHit.createMany.mockRejectedValue(new Error('db'));
    jest.spyOn(console, 'error').mockImplementation(() => undefined);
    expect(await checkReplyAllowance('bot-1', { ...SARA, source: 'universe-ai' }, NOW)).toMatchObject({ allowed: false });
  });

  it('never stops someone the bot cannot name yet', async () => {
    expect(await checkReplyAllowance('bot-1', { source: 'universe-ai' }, NOW)).toEqual({ allowed: true });
    expect(db.$queryRaw).not.toHaveBeenCalled();
  });
});

describe('a greeting a voice bot makes on its own (game #1669)', () => {
  const greet = (person: typeof SARA, source: 'universe-ai' | 'own-key' = 'universe-ai') => checkReplyAllowance('bot-1', { ...person, source, greeting: true }, NOW);

  it('stops once only the 5 replies kept for text are left, and is a reply like any other before that', async () => {
    counts(24);
    expect(await greet(SARA)).toEqual({ allowed: true });
    counts(25);
    expect(await greet(SARA)).toMatchObject({ allowed: false, limit: 'universe-ai', resetsAt: '2026-10-27T18:20:00.000Z' });
  });

  it('keeps 2 of a guest\'s 10', async () => {
    counts(7);
    expect(await greet(GUEST)).toEqual({ allowed: true });
    counts(8);
    expect(await greet(GUEST)).toMatchObject({ allowed: false, limit: 'guest' });
  });

  it('follows the saved text reserve', async () => {
    db.appSetting.findUnique.mockImplementation(async ({ where }: { where: { key: string } }) =>
      where.key === 'voice-limits' ? { value: { limits: { textReserveShare: 3 } } } : null);
    counts(19);
    expect(await greet(SARA)).toEqual({ allowed: true });
    counts(20);
    expect(await greet(SARA)).toMatchObject({ allowed: false });
  });

  it('is not someone running out: nothing is remembered for the bot page', async () => {
    counts(25);
    await greet(SARA);
    expect(db.botReplyLimitHit.createMany).not.toHaveBeenCalled();
  });

  it('never stops anyone on the maker\'s own key, and a reply that is asked for is still allowed up to the full 30', async () => {
    expect(await greet(SARA, 'own-key')).toEqual({ allowed: true });
    counts(29);
    expect(await checkReplyAllowance('bot-1', { ...SARA, source: 'universe-ai' }, NOW)).toEqual({ allowed: true });
  });
});

describe('POST /api/bots/:id/reply-allowance', () => {
  const ask = (body: unknown, token = 'svc') =>
    POST(
      new NextRequest('http://localhost:3333/api/bots/bot-1/reply-allowance', { method: 'POST', headers: { Authorization: `Bearer ${token}`, 'Content-Type': 'application/json' }, body: JSON.stringify(body) }),
      { params: Promise.resolve({ id: 'bot-1' }) },
    );
  beforeEach(() => {
    process.env.BOT_SERVICE_TOKEN = 'svc';
  });

  it('answers the bot server', async () => {
    counts(30);
    const response = await ask({ ...SARA, source: 'universe-ai' });
    expect(response.status).toBe(200);
    expect(await response.json()).toMatchObject({ allowed: false, limit: 'universe-ai' });
  });

  it('refuses anyone without the service token', async () => {
    expect((await ask({ ...SARA, source: 'universe-ai' }, 'nope')).status).toBe(401);
  });

  it('says what is wrong with a bad request', async () => {
    expect((await ask({ ...SARA, source: 'somewhere' })).status).toBe(400);
    db.bot.findUnique.mockResolvedValue(null);
    expect((await ask({ ...SARA, source: 'universe-ai' })).status).toBe(404);
  });
});
