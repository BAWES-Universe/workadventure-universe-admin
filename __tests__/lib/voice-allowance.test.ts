/**
 * Voice replies inside the Universe AI allowance (game #1669): of 30 replies in 5 hours a signed-in person may hear 25 and keeps
 * 5 for text; of 10 a guest may hear 3. A reply asked for again is counted once.
 */
import { NextRequest } from 'next/server';
import { prisma } from '@/lib/db';
import { checkVoiceAllowance, releaseVoiceReply, voiceRepliesLeft } from '@/lib/voice-allowance';
import { checkSpeechCap } from '@/lib/speech-cap';
import { speechReserved } from '@/lib/speech-reserved';

const speechCap = checkSpeechCap as jest.Mock;
const reserved = speechReserved as jest.Mock;
import { POST } from '@/app/api/bots/[id]/voice-allowance/route';
import { POST as RELEASE } from '@/app/api/bots/[id]/voice-allowance/release/route';
import { POST as LEFT } from '@/app/api/bots/[id]/voice-allowance/left/route';
import { countedSince } from '@/lib/usage-window';

jest.mock('@sentry/nextjs', () => ({ captureException: jest.fn() }));
jest.mock('@/lib/speech-cap', () => ({ checkSpeechCap: jest.fn() }));
// What admitted notes and replies hold is read from the database (the real figures are in __tests__/api/voice-notes-db.test.ts)
jest.mock('@/lib/speech-reserved', () => ({ ...jest.requireActual('@/lib/speech-reserved'), speechReserved: jest.fn() }));
// A super admin's reply exception for a person: the usual number unless a test says otherwise
jest.mock('@/lib/credit-replies', () => ({ repliesPerWindowFor: jest.fn(async (_personId: string, base: number) => base) }));
jest.mock('@/lib/db', () => ({
  prisma: {
    $queryRaw: jest.fn(),
    appSetting: { findUnique: jest.fn() },
    bot: { findUnique: jest.fn() },
    user: { findUnique: jest.fn() },
    botsAiUsage: { count: jest.fn() },
    replyWindow: { findUnique: jest.fn() },
    meterGrant: { findMany: jest.fn() },
    limitExtra: { aggregate: jest.fn() },
    voiceReplyUse: { findUnique: jest.fn(), create: jest.fn(), count: jest.fn(), deleteMany: jest.fn() },
    $executeRaw: jest.fn(),
    $transaction: jest.fn(),
  },
}));

const db = prisma as unknown as {
  $queryRaw: jest.Mock;
  appSetting: { findUnique: jest.Mock };
  bot: { findUnique: jest.Mock };
  user: { findUnique: jest.Mock };
  botsAiUsage: { count: jest.Mock };
  replyWindow: { findUnique: jest.Mock };
  meterGrant: { findMany: jest.Mock };
  limitExtra: { aggregate: jest.Mock };
  voiceReplyUse: { findUnique: jest.Mock; create: jest.Mock; count: jest.Mock; deleteMany: jest.Mock };
  $executeRaw: jest.Mock;
  $transaction: jest.Mock;
};

const HOUR_MS = 60 * 60 * 1000;
const NOW = new Date('2026-11-02T10:00:00Z');
const STARTED = new Date('2026-11-02T08:00:00Z');
import { repliesPerWindowFor } from '@/lib/credit-replies';
const exceptionFor = repliesPerWindowFor as unknown as jest.Mock;
const SARA = { userId: 'wa-sara', isGuest: false, turnId: 'bot-1-player-4-aaa' };
const GUEST = { userId: 'wa-guest', isGuest: true, turnId: 'bot-1-player-5-bbb' };

beforeEach(() => {
  // The month's speech stop lets everything through unless a test says so
  speechCap.mockReset().mockResolvedValue(null);
  reserved.mockReset().mockResolvedValue({ all: 0, mine: 0 });
  db.appSetting.findUnique.mockReset().mockResolvedValue(null);
  db.$queryRaw.mockReset().mockResolvedValue([{ started_at: STARTED }]);
  db.bot.findUnique.mockReset().mockResolvedValue({ id: 'bot-1' });
  db.user.findUnique.mockReset().mockImplementation(async ({ where }: { where: { uuid?: string } }) => (where.uuid === 'wa-sara' ? { id: 'u-sara', isGuest: false } : null));
  // The replies a person typed: none unless a test says so
  db.botsAiUsage.count.mockReset().mockResolvedValue(0);
  db.replyWindow.findUnique.mockReset().mockResolvedValue({ startedAt: STARTED });
  // Extra usage a super admin gave: none unless a test says so
  db.meterGrant.findMany.mockReset().mockResolvedValue([]);
  db.limitExtra.aggregate.mockReset().mockResolvedValue({ _sum: { amount: null } });
  db.voiceReplyUse.findUnique.mockReset().mockResolvedValue(null);
  db.voiceReplyUse.create.mockReset().mockResolvedValue({});
  db.voiceReplyUse.count.mockReset().mockResolvedValue(0);
  db.voiceReplyUse.deleteMany.mockReset().mockResolvedValue({ count: 1 });
  db.$executeRaw.mockReset().mockResolvedValue(0);
  // The transaction runs its steps against the same mocks, in order
  db.$transaction.mockReset().mockImplementation(async (steps: (tx: unknown) => Promise<unknown>) => steps(db));
});

describe('a super admin’s reply exception', () => {
  afterEach(() => exceptionFor.mockImplementation(async (_personId: string, base: number) => base));

  it('gives no spoken place to a person whose exception gives no replies, and counts spoken places from the number it sets', async () => {
    exceptionFor.mockResolvedValue(0);
    expect(await checkVoiceAllowance('bot-1', SARA, NOW)).toEqual({ allowed: false, resetsAt: '2026-11-02T13:00:00.000Z' });
    expect(await voiceRepliesLeft('bot-1', SARA, NOW)).toMatchObject({ left: 0 });
    // 10 replies a window keeps 2 for text and leaves 8 to hear
    exceptionFor.mockResolvedValue(10);
    db.voiceReplyUse.count.mockResolvedValue(7);
    expect(await checkVoiceAllowance('bot-1', { ...SARA, turnId: 'ten' }, NOW)).toMatchObject({ allowed: true, left: 0 });
    db.voiceReplyUse.count.mockResolvedValue(8);
    expect(await checkVoiceAllowance('bot-1', { ...SARA, turnId: 'ten-2' }, NOW)).toMatchObject({ allowed: false });
  });
});

describe('extra replies given on the People page', () => {
  it('are spoken as well as typed, for that signed-in person', async () => {
    // 30 a window gives 25 spoken; 30 more make it 60, with 10 kept for text
    db.voiceReplyUse.count.mockResolvedValue(30);
    expect(await checkVoiceAllowance('bot-1', SARA, NOW)).toMatchObject({ allowed: false });
    db.limitExtra.aggregate.mockResolvedValue({ _sum: { amount: BigInt(30) } });
    expect(await checkVoiceAllowance('bot-1', SARA, NOW)).toMatchObject({ allowed: true, left: 19 });
    expect(await voiceRepliesLeft('bot-1', SARA, NOW)).toMatchObject({ left: 20 });
  });

  it('fails the menu’s count when the given replies cannot be read, rather than saying none are left', async () => {
    db.limitExtra.aggregate.mockRejectedValue(new Error('down'));
    await expect(voiceRepliesLeft('bot-1', SARA, NOW)).rejects.toThrow('down');
  });
});

describe('the numbers', () => {
  it('give a signed-in person 25 of 30 and keep 5 for text', async () => {
    db.voiceReplyUse.count.mockResolvedValue(24);
    expect(await checkVoiceAllowance('bot-1', SARA, NOW)).toEqual({ allowed: true, left: 0, resetsAt: '2026-11-02T13:00:00.000Z' });
    db.voiceReplyUse.count.mockResolvedValue(25);
    expect(await checkVoiceAllowance('bot-1', { ...SARA, turnId: 'next' }, NOW)).toEqual({ allowed: false, resetsAt: '2026-11-02T13:00:00.000Z' });
  });

  it('give a guest 3, never more, however large the window is', async () => {
    db.voiceReplyUse.count.mockResolvedValue(2);
    expect(await checkVoiceAllowance('bot-1', GUEST, NOW)).toMatchObject({ allowed: true, left: 0 });
    db.voiceReplyUse.count.mockResolvedValue(3);
    expect(await checkVoiceAllowance('bot-1', { ...GUEST, turnId: 'next' }, NOW)).toMatchObject({ allowed: false });
  });

  it('are what a super admin saved: the reserve and the guest number', async () => {
    db.appSetting.findUnique.mockImplementation(async ({ where }: { where: { key: string } }) =>
      where.key === 'voice-limits' ? { value: { limits: { textReserveShare: 2, guestVoiceReplies: 1 } } } : where.key === 'bot-limits' ? { value: { fairUsage: { signedIn: 10, guest: 4 } } } : null);
    db.voiceReplyUse.count.mockResolvedValue(4);
    expect(await checkVoiceAllowance('bot-1', SARA, NOW)).toMatchObject({ allowed: true });
    db.voiceReplyUse.count.mockResolvedValue(5);
    expect(await checkVoiceAllowance('bot-1', { ...SARA, turnId: 'next' }, NOW)).toMatchObject({ allowed: false });
    db.voiceReplyUse.count.mockResolvedValue(1);
    expect(await checkVoiceAllowance('bot-1', GUEST, NOW)).toMatchObject({ allowed: false });
  });

  it('are the recommended ones when the saved limits cannot be read', async () => {
    db.appSetting.findUnique.mockRejectedValue(new Error('down'));
    const logged = jest.spyOn(console, 'error').mockImplementation(() => {});
    db.voiceReplyUse.count.mockResolvedValue(24);
    expect(await checkVoiceAllowance('bot-1', SARA, NOW)).toMatchObject({ allowed: true });
    logged.mockRestore();
  });
});

describe('counting', () => {
  it('counts a signed-in person by their account, in the same window as their Universe AI replies', async () => {
    await checkVoiceAllowance('bot-1', SARA, NOW);
    expect(db.$queryRaw.mock.calls[0][0].values).toEqual(expect.arrayContaining(['ua:person:u-sara']));
    expect(db.voiceReplyUse.create).toHaveBeenCalledWith({ data: { botId: 'bot-1', turnId: SARA.turnId, personKey: 'person:u-sara', seconds: 60, createdAt: NOW } });
    expect(db.voiceReplyUse.count).toHaveBeenCalledWith({ where: { personKey: 'person:u-sara', createdAt: { gte: STARTED } } });
  });

  it('counts a guest by their own id without looking them up', async () => {
    await checkVoiceAllowance('bot-1', GUEST, NOW);
    expect(db.voiceReplyUse.create).toHaveBeenCalledWith({ data: expect.objectContaining({ personKey: 'guest:wa-guest' }) });
    expect(db.user.findUnique).not.toHaveBeenCalled();
  });

  it('counts a reply once however often it is asked for', async () => {
    db.voiceReplyUse.findUnique.mockResolvedValue({ id: 'u1' });
    expect(await checkVoiceAllowance('bot-1', SARA, NOW)).toMatchObject({ allowed: true });
    expect(db.voiceReplyUse.create).not.toHaveBeenCalled();
  });

  it("settles one person's replies one at a time, so two asked for together can't both take the last place", async () => {
    await checkVoiceAllowance('bot-1', SARA, NOW);
    const lock = db.$executeRaw.mock.calls[0];
    expect(lock[0].join('?')).toContain('pg_advisory_xact_lock');
    expect(lock[1]).toBe('person:u-sara');
    // The lock comes before anything is read or written
    expect(db.$executeRaw.mock.invocationCallOrder[0]).toBeLessThan(db.voiceReplyUse.count.mock.invocationCallOrder[0]);
  });

  it('writes nothing for a reply it turns down, so there is nothing to take back', async () => {
    db.voiceReplyUse.count.mockResolvedValue(99);
    expect(await checkVoiceAllowance('bot-1', SARA, NOW)).toMatchObject({ allowed: false });
    expect(db.voiceReplyUse.create).not.toHaveBeenCalled();
  });

  it('never stops someone the bot cannot name yet', async () => {
    expect(await checkVoiceAllowance('bot-1', { turnId: 't1' }, NOW)).toEqual({ allowed: true });
    // Nobody's window counts it: the only row is the hold on the month's speech, under the bot
    expect(db.voiceReplyUse.count).not.toHaveBeenCalled();
    expect(db.voiceReplyUse.create).toHaveBeenCalledWith({ data: expect.objectContaining({ personKey: 'anon:bot-1' }) });
  });
});

describe('the month’s spending stop on speech', () => {
  const STOP = { stopped: 'month', resetsAt: '2026-12-01T00:00:00.000Z' };

  it('holds a reply back before it is spoken, asked with the longest a reply may be, for the person it is for, and counts nothing', async () => {
    speechCap.mockResolvedValue(STOP);
    expect(await checkVoiceAllowance('bot-1', SARA, NOW)).toEqual({ allowed: false, resetsAt: '2026-12-01T00:00:00.000Z' });
    expect(speechCap).toHaveBeenCalledWith({ personId: 'u-sara', seconds: 60, inFlight: { all: 0, mine: 0 } }, NOW, db);
    expect(db.voiceReplyUse.create).not.toHaveBeenCalled();
  });

  it('holds back a guest’s reply too, and a reply for someone the bot cannot name: the month for everyone together has its stop', async () => {
    speechCap.mockResolvedValue(STOP);
    expect(await checkVoiceAllowance('bot-1', GUEST, NOW)).toMatchObject({ allowed: false });
    expect(speechCap).toHaveBeenLastCalledWith({ personId: null, seconds: 60, inFlight: { all: 0, mine: 0 } }, NOW, db);
    expect(await checkVoiceAllowance('bot-1', { turnId: 't1' }, NOW)).toEqual({ allowed: false, resetsAt: '2026-12-01T00:00:00.000Z' });
    expect(speechCap).toHaveBeenLastCalledWith({ personId: null, seconds: 60, inFlight: { all: 0, mine: 0 } }, NOW, db);
    expect(db.voiceReplyUse.create).not.toHaveBeenCalled();
  });

  it('asks with what notes and replies already admitted hold, read under the lock every speech reservation is made under (a signed-in person, a guest, nobody)', async () => {
    reserved.mockResolvedValue({ all: 120, mine: 60 });
    await checkVoiceAllowance('bot-1', SARA, NOW);
    expect(reserved).toHaveBeenLastCalledWith(db, { personKey: 'person:u-sara', replySeconds: 60, now: NOW });
    expect(speechCap).toHaveBeenLastCalledWith({ personId: 'u-sara', seconds: 60, inFlight: { all: 120, mine: 60 } }, NOW, db);
    await checkVoiceAllowance('bot-1', { ...GUEST, turnId: 'g-1' }, NOW);
    expect(reserved).toHaveBeenLastCalledWith(db, { personKey: 'guest:wa-guest', replySeconds: 60, now: NOW });
    await checkVoiceAllowance('bot-1', { turnId: 'anon-1' }, NOW);
    expect(reserved).toHaveBeenLastCalledWith(db, { personKey: null, replySeconds: 60, now: NOW });
    expect(speechCap).toHaveBeenLastCalledWith({ personId: null, seconds: 60, inFlight: { all: 120, mine: 60 } }, NOW, db);
    // The lock was taken before each of the three reads
    expect(db.$executeRaw.mock.calls.length).toBeGreaterThanOrEqual(3);
  });

  it('holds the seconds of a reply for someone nobody could name, so the next reply sees them, and gives them back when released; asked again it is the same reply', async () => {
    expect(await checkVoiceAllowance('bot-1', { turnId: 'anon-1' }, NOW)).toEqual({ allowed: true });
    expect(db.voiceReplyUse.create).toHaveBeenCalledWith({ data: { botId: 'bot-1', turnId: 'anon-1', personKey: 'anon:bot-1', seconds: 60, createdAt: NOW } });
    db.voiceReplyUse.create.mockClear();
    speechCap.mockResolvedValue({ stopped: 'month', resetsAt: '2026-12-01T00:00:00.000Z' });
    db.voiceReplyUse.findUnique.mockResolvedValue({ id: 'x' });
    expect(await checkVoiceAllowance('bot-1', { turnId: 'anon-1' }, NOW)).toEqual({ allowed: true });
    expect(db.voiceReplyUse.create).not.toHaveBeenCalled();
  });

  it('never takes back a reply that was allowed: asked again, it is still counted as it was', async () => {
    db.voiceReplyUse.findUnique.mockResolvedValue({ id: 'x' });
    speechCap.mockResolvedValue(STOP);
    expect(await checkVoiceAllowance('bot-1', SARA, NOW)).toMatchObject({ allowed: true });
    expect(speechCap).not.toHaveBeenCalled();
  });

  it('is not asked for a reply the window already refuses', async () => {
    db.voiceReplyUse.count.mockResolvedValue(25);
    expect(await checkVoiceAllowance('bot-1', SARA, NOW)).toMatchObject({ allowed: false });
    expect(speechCap).not.toHaveBeenCalled();
  });
});

describe('POST /api/bots/:id/voice-allowance', () => {
  const ask = (body: unknown, token = 'svc') =>
    POST(
      new NextRequest('http://localhost:3333/api/bots/bot-1/voice-allowance', { method: 'POST', headers: { Authorization: `Bearer ${token}`, 'Content-Type': 'application/json' }, body: JSON.stringify(body) }),
      { params: Promise.resolve({ id: 'bot-1' }) },
    );
  beforeEach(() => {
    process.env.BOT_SERVICE_TOKEN = 'svc';
  });

  it('answers the bot server', async () => {
    const response = await ask(SARA);
    expect(response.status).toBe(200);
    expect(await response.json()).toEqual({ allowed: true, left: 24, resetsAt: '2026-11-02T13:00:00.000Z' });
  });

  it('refuses anyone without the service token', async () => {
    expect((await ask(SARA, 'nope')).status).toBe(401);
  });

  it('says what is wrong with a bad request', async () => {
    expect((await ask({ userId: 'wa-sara' })).status).toBe(400);
    expect((await ask({ ...SARA, turnId: 'x'.repeat(256) })).status).toBe(400);
    db.bot.findUnique.mockResolvedValue(null);
    expect((await ask(SARA)).status).toBe(404);
  });
});

describe('giving back a reply that was never played', () => {
  it('removes the counted reply under its turn, for its bot only, and says it did', async () => {
    expect(await releaseVoiceReply('bot-1', { turnId: SARA.turnId })).toEqual({ released: true });
    expect(db.voiceReplyUse.deleteMany).toHaveBeenCalledWith({ where: { botId: 'bot-1', turnId: SARA.turnId } });
  });

  it('releases nothing for a reply that was never counted, or was already given back, and is safe to ask twice', async () => {
    db.voiceReplyUse.deleteMany.mockResolvedValueOnce({ count: 1 }).mockResolvedValue({ count: 0 });
    expect(await releaseVoiceReply('bot-1', { turnId: SARA.turnId })).toEqual({ released: true });
    expect(await releaseVoiceReply('bot-1', { turnId: SARA.turnId })).toEqual({ released: false });
    expect(await releaseVoiceReply('bot-1', { turnId: 'never-counted' })).toEqual({ released: false });
  });

  it('frees the place, so the next reply is counted again', async () => {
    db.voiceReplyUse.count.mockResolvedValue(25);
    expect(await checkVoiceAllowance('bot-1', SARA, NOW)).toMatchObject({ allowed: false });
    db.voiceReplyUse.count.mockResolvedValue(24);
    expect(await checkVoiceAllowance('bot-1', SARA, NOW)).toMatchObject({ allowed: true });
  });

  it('refuses a request without a turn, or longer than 255 characters, and a bot it does not know', async () => {
    await expect(releaseVoiceReply('bot-1', {})).rejects.toMatchObject({ status: 400 });
    await expect(releaseVoiceReply('bot-1', { turnId: 'x'.repeat(256) })).rejects.toMatchObject({ status: 400 });
    db.bot.findUnique.mockResolvedValue(null);
    await expect(releaseVoiceReply('bot-1', { turnId: 't' })).rejects.toMatchObject({ status: 404 });
    expect(db.voiceReplyUse.deleteMany).not.toHaveBeenCalled();
  });
});

describe('POST /api/bots/:id/voice-allowance/release', () => {
  const release = (body: unknown, token = 'svc') =>
    RELEASE(
      new NextRequest('http://localhost:3333/api/bots/bot-1/voice-allowance/release', { method: 'POST', headers: { Authorization: `Bearer ${token}`, 'Content-Type': 'application/json' }, body: JSON.stringify(body) }),
      { params: Promise.resolve({ id: 'bot-1' }) },
    );
  beforeEach(() => {
    process.env.BOT_SERVICE_TOKEN = 'svc';
  });

  it('answers the bot server', async () => {
    const response = await release({ turnId: SARA.turnId });
    expect(response.status).toBe(200);
    expect(await response.json()).toEqual({ released: true });
  });

  it('refuses anyone without the service token, and releases nothing', async () => {
    expect((await release({ turnId: SARA.turnId }, 'nope')).status).toBe(401);
    expect(db.voiceReplyUse.deleteMany).not.toHaveBeenCalled();
  });

  it('says what is wrong with a bad request', async () => {
    expect((await release({})).status).toBe(400);
    expect((await release('text')).status).toBe(400);
    db.bot.findUnique.mockResolvedValue(null);
    expect((await release({ turnId: 't' })).status).toBe(404);
  });
});

describe('what is left', () => {
  it('says how many spoken replies are left after this one, and when the window ends', async () => {
    db.voiceReplyUse.count.mockResolvedValue(7);
    expect(await checkVoiceAllowance('bot-1', SARA, NOW)).toEqual({ allowed: true, left: 17, resetsAt: '2026-11-02T13:00:00.000Z' });
    db.voiceReplyUse.count.mockResolvedValue(24);
    expect(await checkVoiceAllowance('bot-1', { ...SARA, turnId: 'last' }, NOW)).toMatchObject({ allowed: true, left: 0 });
  });

  it('keeps the replies kept for text kept: typed replies take places from the same window', async () => {
    // 30 replies, 5 kept: with 22 replies in the window only 3 places are left, however few were spoken
    db.botsAiUsage.count.mockResolvedValue(22);
    db.voiceReplyUse.count.mockResolvedValue(2);
    expect(await checkVoiceAllowance('bot-1', SARA, NOW)).toMatchObject({ allowed: true, left: 3 });
    // 26 replies: only the kept ones are left, so no place is left for voice
    db.botsAiUsage.count.mockResolvedValue(26);
    expect(await checkVoiceAllowance('bot-1', { ...SARA, turnId: 'next' }, NOW)).toEqual({ allowed: false, resetsAt: '2026-11-02T13:00:00.000Z' });
    expect(db.voiceReplyUse.create).toHaveBeenCalledTimes(1);
  });

  it('does not count the reply being spoken twice: the 25th is allowed whether or not its text is in the window yet', async () => {
    db.voiceReplyUse.count.mockResolvedValue(24);
    // Its text is not counted yet: 24 replies are in the window
    db.botsAiUsage.count.mockResolvedValue(24);
    expect(await checkVoiceAllowance('bot-1', SARA, NOW)).toMatchObject({ allowed: true, left: 0 });
    // Its text is counted already: 25 replies are in the window, the 5 kept ones are untouched
    db.botsAiUsage.count.mockResolvedValue(25);
    expect(await checkVoiceAllowance('bot-1', { ...SARA, turnId: 'again' }, NOW)).toMatchObject({ allowed: true, left: 0 });
  });

  it('counts the replies a person got from any bot on Universe AI, never ones a personal key paid for or greetings', async () => {
    await checkVoiceAllowance('bot-1', SARA, NOW);
    expect(db.botsAiUsage.count).toHaveBeenCalledWith({ where: { talkedPersonId: 'u-sara', keyOwnerId: null, error: false, greeting: false, imageRead: false, ...countedSince(STARTED) } });
    await checkVoiceAllowance('bot-1', GUEST, NOW);
    expect(db.botsAiUsage.count).toHaveBeenLastCalledWith({ where: { talkedUserId: 'wa-guest', talkedGuest: true, keyOwnerId: null, error: false, greeting: false, imageRead: false, ...countedSince(STARTED) } });
  });

  it("counts the typed replies inside the person's transaction, on the transaction's own connection", async () => {
    const tx = {
      $executeRaw: jest.fn().mockResolvedValue(0),
      voiceReplyUse: { findUnique: jest.fn().mockResolvedValue(null), count: jest.fn().mockResolvedValue(0), create: jest.fn().mockResolvedValue({}) },
      botsAiUsage: { count: jest.fn().mockResolvedValue(0) },
    };
    db.$transaction.mockImplementation(async (steps: (tx: unknown) => Promise<unknown>) => steps(tx));
    db.botsAiUsage.count.mockClear();
    await checkVoiceAllowance('bot-1', SARA, NOW);
    expect(tx.botsAiUsage.count).toHaveBeenCalledTimes(1);
    expect(db.botsAiUsage.count).not.toHaveBeenCalled();
  });

  it("tells a signed-in person's count without counting anything", async () => {
    db.voiceReplyUse.count.mockResolvedValue(7);
    expect(await voiceRepliesLeft('bot-1', SARA, NOW)).toEqual({ left: 18, resetsAt: '2026-11-02T13:00:00.000Z' });
    expect(db.voiceReplyUse.create).not.toHaveBeenCalled();
    expect(db.$queryRaw).not.toHaveBeenCalled();
  });

  it('gives a guest at most 3, and takes the typed replies off', async () => {
    expect(await voiceRepliesLeft('bot-1', GUEST, NOW)).toEqual({ left: 3, resetsAt: '2026-11-02T13:00:00.000Z' });
    db.botsAiUsage.count.mockResolvedValue(8);
    // 10 replies, 2 kept: 8 typed leave none
    expect(await voiceRepliesLeft('bot-1', GUEST, NOW)).toMatchObject({ left: 0 });
  });

  it('gives the whole allowance and no end time while no window is running, without starting one', async () => {
    db.replyWindow.findUnique.mockResolvedValue(null);
    expect(await voiceRepliesLeft('bot-1', SARA, NOW)).toEqual({ left: 25, resetsAt: null });
    db.replyWindow.findUnique.mockResolvedValue({ startedAt: new Date('2026-11-01T01:00:00Z') });
    expect(await voiceRepliesLeft('bot-1', GUEST, NOW)).toEqual({ left: 3, resetsAt: null });
    expect(db.$queryRaw).not.toHaveBeenCalled();
    expect(db.voiceReplyUse.count).not.toHaveBeenCalled();
  });

  it('has no count for a person the bot cannot name, and a bot it does not know is a 404', async () => {
    expect(await voiceRepliesLeft('bot-1', {}, NOW)).toBeNull();
    db.bot.findUnique.mockResolvedValue(null);
    await expect(voiceRepliesLeft('bot-1', SARA, NOW)).rejects.toMatchObject({ status: 404 });
  });
});

describe('POST /api/bots/:id/voice-allowance/left', () => {
  const ask = (body: unknown, token = 'svc') =>
    LEFT(
      new NextRequest('http://localhost:3333/api/bots/bot-1/voice-allowance/left', { method: 'POST', headers: { Authorization: `Bearer ${token}`, 'Content-Type': 'application/json' }, body: JSON.stringify(body) }),
      { params: Promise.resolve({ id: 'bot-1' }) },
    );
  beforeEach(() => {
    process.env.BOT_SERVICE_TOKEN = 'svc';
  });

  it('answers the bot server', async () => {
    // The route asks at the real time, so the window is one that began an hour ago
    const startedAt = new Date(Date.now() - HOUR_MS);
    db.replyWindow.findUnique.mockResolvedValue({ startedAt });
    const response = await ask({ userId: SARA.userId, isGuest: false });
    expect(response.status).toBe(200);
    expect(await response.json()).toEqual({ left: 25, resetsAt: new Date(startedAt.getTime() + 5 * HOUR_MS).toISOString() });
    expect(await (await ask({})).json()).toEqual({ left: null, resetsAt: null });
  });

  it('refuses anyone without the service token, and a bad request', async () => {
    expect((await ask(SARA, 'nope')).status).toBe(401);
    expect(
      (await LEFT(new NextRequest('http://localhost:3333/x', { method: 'POST', headers: { Authorization: 'Bearer svc' }, body: 'no' }), { params: Promise.resolve({ id: 'bot-1' }) })).status,
    ).toBe(400);
  });
});

describe('with extra usage running (game #1999)', () => {
  const grant = (change: { multiplier?: number | null; noLimit?: boolean }) =>
    db.meterGrant.findMany.mockResolvedValue([{ grantKey: 'g-1', multiplier: change.multiplier ?? null, noLimit: change.noLimit ?? false, endsAt: new Date('2026-11-03T10:00:00Z') }]);
  const typed = (n: number) => db.botsAiUsage.count.mockResolvedValue(n);
  const spokenBefore = (n: number) => db.voiceReplyUse.count.mockResolvedValue(n);
  const again = (turnId: string) => ({ ...SARA, turnId });

  it('raises the voice limit with a multiple: 2x gives 50 spoken replies, not 25', async () => {
    grant({ multiplier: 2 });
    spokenBefore(25);
    expect(await checkVoiceAllowance('bot-1', SARA, NOW)).toMatchObject({ allowed: true, left: 24 });
    spokenBefore(49);
    expect(await checkVoiceAllowance('bot-1', again('b'), NOW)).toMatchObject({ allowed: true, left: 0 });
    spokenBefore(50);
    expect(await checkVoiceAllowance('bot-1', again('c'), NOW)).toMatchObject({ allowed: false });
  });

  it('works the reserve and the spoken places out from the window the person really has: a 1-reply exception with a 2x grant leaves one place, as the text limit does', async () => {
    exceptionFor.mockResolvedValue(1);
    grant({ multiplier: 2 });
    // The window is 2 replies; 1 is kept for text and 1 can be heard (the usual window's own 1 reply and its 1 kept, doubled, would leave none)
    expect(await checkVoiceAllowance('bot-1', SARA, NOW)).toMatchObject({ allowed: true, left: 0 });
    spokenBefore(1);
    expect(await checkVoiceAllowance('bot-1', again('b'), NOW)).toMatchObject({ allowed: false });
    exceptionFor.mockImplementation(async (_personId: string, base: number) => base);
  });

  it('raises the text side with a multiple too: typed replies past the usual 30 no longer refuse a spoken one', async () => {
    grant({ multiplier: 2 });
    // 31 typed is past the usual window (30), so before this fix byText went below zero and voice was refused outright
    typed(31);
    spokenBefore(3);
    expect(await checkVoiceAllowance('bot-1', SARA, NOW)).toMatchObject({ allowed: true });
    // 2x keeps 10 for text out of 60: at 50 typed the window leaves exactly 0 places for text, still allowed; 51 is not
    typed(50);
    expect(await checkVoiceAllowance('bot-1', again('b'), NOW)).toMatchObject({ allowed: true, left: 0 });
    typed(51);
    expect(await checkVoiceAllowance('bot-1', again('c'), NOW)).toMatchObject({ allowed: false });
  });

  it('without the grant the same typed replies still turn a spoken one down', async () => {
    typed(31);
    spokenBefore(3);
    expect(await checkVoiceAllowance('bot-1', SARA, NOW)).toMatchObject({ allowed: false });
  });

  it('stops nothing with no limit, on the voice side or the text side, and gives no count', async () => {
    grant({ noLimit: true });
    spokenBefore(500);
    typed(500);
    const answer = await checkVoiceAllowance('bot-1', SARA, NOW);
    expect(answer).toEqual({ allowed: true, resetsAt: '2026-11-02T13:00:00.000Z' });
    expect(db.voiceReplyUse.create).toHaveBeenCalled();
  });

  it('gives a reply asked for again the same count as the first time', async () => {
    grant({ multiplier: 2 });
    db.voiceReplyUse.findUnique.mockResolvedValue({ id: 'u1' });
    spokenBefore(30);
    expect(await checkVoiceAllowance('bot-1', SARA, NOW)).toMatchObject({ allowed: true, left: 20 });
    grant({ noLimit: true });
    expect(await checkVoiceAllowance('bot-1', SARA, NOW)).toEqual({ allowed: true, resetsAt: '2026-11-02T13:00:00.000Z' });
  });

  it('tells the Voice menu what is left: the multiple, and nothing to count with no limit', async () => {
    grant({ multiplier: 2 });
    db.voiceReplyUse.count.mockResolvedValue(10);
    expect(await voiceRepliesLeft('bot-1', { userId: 'wa-sara', isGuest: false }, NOW)).toEqual({ left: 40, resetsAt: '2026-11-02T13:00:00.000Z' });
    grant({ noLimit: true });
    // No limit says so: null alone is a person nobody could name
    expect(await voiceRepliesLeft('bot-1', { userId: 'wa-sara', isGuest: false }, NOW)).toEqual({ left: null, resetsAt: '2026-11-02T13:00:00.000Z', unlimited: true });
  });

  it('applies it before a window runs too: 2x gives 50, no limit gives no count', async () => {
    db.replyWindow.findUnique.mockResolvedValue(null);
    grant({ multiplier: 2 });
    expect(await voiceRepliesLeft('bot-1', { userId: 'wa-sara', isGuest: false }, NOW)).toEqual({ left: 50, resetsAt: null });
    grant({ noLimit: true });
    expect(await voiceRepliesLeft('bot-1', { userId: 'wa-sara', isGuest: false }, NOW)).toEqual({ left: null, resetsAt: null, unlimited: true });
    // A person nobody could name has no count and is not unlimited
    expect(await voiceRepliesLeft('bot-1', {}, NOW)).toBeNull();
  });

  it('looks up a signed-in person by their account and the moment now, and a guest not at all: a guest never has extra usage', async () => {
    grant({ noLimit: true });
    await checkVoiceAllowance('bot-1', SARA, NOW);
    expect(db.meterGrant.findMany).toHaveBeenCalledWith(expect.objectContaining({ where: { personId: 'u-sara', cancelledAt: null, startsAt: { lte: NOW }, endsAt: { gt: NOW } } }));
    db.meterGrant.findMany.mockClear();
    spokenBefore(3);
    expect(await checkVoiceAllowance('bot-1', GUEST, NOW)).toMatchObject({ allowed: false });
    expect(db.meterGrant.findMany).not.toHaveBeenCalled();
  });
});
