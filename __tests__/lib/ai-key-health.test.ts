import { Prisma } from '@prisma/client';
import { prisma } from '@/lib/db';
import { addNotice, clearNotices } from '@/lib/notices';
import { probeChat, probeModels } from '@/lib/ai-key-models';
import { moveBotOffGoneModel } from '@/lib/ai-key-model-gone';
import { keyVersionOf } from '@/lib/ai-key-refusals';
import { checkAndRecord, checkKey, clearBrickRefusals, readRefusedBricks, isModelRefusal, judgeFailedReply, markDown, markWorking, recheckIfDue, recordReply, CHECK_WAIT_MS, RECHECK_MS, KEY_CHANGED_WHILE_CHECKED, REFUSED_IN_A_ROW_TO_DOWN, type KeyRow } from '@/lib/ai-key-health';
import { servedModel } from '@/lib/ai-key-model-list';

jest.mock('@/lib/db', () => ({ prisma: { botsAiProvider: { findFirst: jest.fn(), findUnique: jest.fn(), update: jest.fn(), updateMany: jest.fn() }, bot: { findUnique: jest.fn(), findFirst: jest.fn(), findMany: jest.fn() }, aiKeyLend: { findMany: jest.fn(async () => []) }, botAccessRule: { findMany: jest.fn(async () => []) }, $queryRaw: jest.fn(), $executeRaw: jest.fn(), $transaction: jest.fn() } }));
jest.mock('@/lib/notices', () => ({ addNotice: jest.fn(), clearNotices: jest.fn() }));
jest.mock('@/lib/ai-key-models', () => ({ ...jest.requireActual('@/lib/ai-key-models'), probeModels: jest.fn(), probeChat: jest.fn() }));
// Kept in the key's row by writes of its own, tested against a real database (key-refusals-db.test.ts)
jest.mock('@/lib/ai-key-answered', () => ({ noteAnswered: jest.fn() }));
jest.mock('@/lib/ai-key-model-gone', () => ({ moveBotOffGoneModel: jest.fn() }));
jest.mock('@/lib/encryption', () => ({ decryptApiKey: jest.fn((value: string) => value.replace('enc:', '')) }));

const db = prisma.botsAiProvider as unknown as Record<'findFirst' | 'findUnique' | 'update' | 'updateMany', jest.Mock>;
const notice = addNotice as jest.Mock;
const clear = clearNotices as jest.Mock;
const probe = probeModels as jest.Mock;
const chat = probeChat as jest.Mock;

const hosted: KeyRow = {
  providerId: 'key-1', name: 'My DeepSeek', ownerId: 'owner', endpoint: 'https://api.deepseek.com', apiKeyEncrypted: 'enc:sk-secret',
  settings: { kind: 'deepseek' }, downSince: null, ifDown: 'universe-ai', healthCheckedAt: null,
};
const own: KeyRow = { ...hosted, providerId: 'key-2', name: 'My LM Studio', endpoint: 'https://lm.example.com', apiKeyEncrypted: null, settings: { kind: 'lmstudio' } };
/** What a write on the key as it was checked is limited to: its row, and the address, secret and kind it was checked with */
const checked = (key: KeyRow) => ({ providerId: key.providerId, endpoint: key.endpoint, apiKeyEncrypted: key.apiKeyEncrypted, settings: { path: ['kind'], equals: (key.settings as { kind: string }).kind } });
/** The one write of a reply that works: it ends the runs of the key as it was read, and matches nothing when there are none */
const endsRuns = () => ({ where: { ...checked(hosted), downSince: null, OR: [{ failedReplies: { gt: 0 } }, { refusedInARow: { gt: 0 } }, { checkClaim: { not: null } }] }, data: { failedReplies: 0, refusedInARow: 0, checkClaim: null } });
const downNow = (key: KeyRow, over: Partial<KeyRow> = {}): KeyRow => ({ ...key, downSince: new Date('2026-10-19T12:00:00Z'), ...over });

beforeEach(() => {
  for (const fn of [...Object.values(db), notice, clear, probe, chat]) fn.mockReset();
  db.updateMany.mockResolvedValue({ count: 1 });
  (prisma.$transaction as jest.Mock).mockReset().mockImplementation(async (work: (tx: unknown) => unknown) => work(prisma));
  (prisma.$executeRaw as jest.Mock).mockClear();
  // The key as it is saved now: the one each test checked, unless a test says it was edited meanwhile
  db.findUnique.mockImplementation(async ({ where }: { where: { providerId: string } }) => {
    const now = where.providerId === own.providerId ? own : hosted;
    return { endpoint: now.endpoint, apiKeyEncrypted: now.apiKeyEncrypted, settings: now.settings, checkClaim: 'run-1' };
  });
  notice.mockResolvedValue(true);
  // No Brick of the owner's is on the key, unless a test says so
  (prisma.bot.findMany as jest.Mock).mockReset().mockResolvedValue([]);
  // The Brick a report names is its key owner's own, so it may be served on the key
  (prisma.bot.findUnique as jest.Mock).mockReset().mockResolvedValue({ id: 'bot-1', createdById: 'owner', roomId: null, ownerId: 'owner', deletedAt: null, aiProviderRef: 'key-1' });
});

/** What the database answers for the owner's own Bricks on a key, one for each model. */
const ownBricks = (...models: string[]) => models.map((aiModel) => ({ id: `brick-${aiModel}`, createdById: 'owner', roomId: null, ownerId: 'owner', deletedAt: null, aiModel }));

describe('markDown', () => {
  it('flips a Working key once and tells its owner once, in the hosted wording', async () => {
    const at = new Date('2026-10-19T12:00:00Z');
    expect(await markDown(hosted, 'stopped', at)).toBe(true);
    expect(db.updateMany).toHaveBeenCalledWith({ where: { ...checked(hosted), ownerId: { not: null }, downSince: null }, data: expect.objectContaining({ downSince: at, downReason: 'stopped' }) });
    expect(notice).toHaveBeenCalledTimes(1);
    expect(notice.mock.calls[0][0]).toMatchObject({ userId: 'owner', kind: 'ai-key-down', dedupeKey: `down:key-1:${at.toISOString()}`, title: 'My DeepSeek is down', badge: 'Down', href: '/admin/you/ai-keys' });
    expect(notice.mock.calls[0][0].body).toBe('DeepSeek stopped answering. Bricks on it reply on Universe AI until it’s back. Universe checks again, at most every 5 minutes, whenever a Brick needs it, and switches back as soon as the key answers.');
  });

  it('uses the own-computer wording that says conversations leave the computer', async () => {
    await markDown(own, 'stopped');
    expect(notice.mock.calls[0][0].body).toContain('so their conversations leave your computer meanwhile');
  });

  it('says the bots are resting when the owner chose Stop replying', async () => {
    await markDown({ ...own, ifDown: 'stop' }, 'stopped');
    expect(notice.mock.calls[0][0].body).toContain('Bricks on it are resting until it’s back.');
    expect(notice.mock.calls[0][0].body).not.toContain('leave your computer');
  });

  it('says a rejected key was rejected', async () => {
    await markDown(hosted, 'rejected');
    expect(notice.mock.calls[0][0].body).toMatch(/^DeepSeek stopped accepting this key\./);
  });

  it('says plainly when the key is out of credit, or the provider no longer has its model', async () => {
    await markDown(hosted, 'credit');
    expect(notice.mock.calls[0][0].body).toMatch(/^DeepSeek says this key is out of credit\./);
    notice.mockClear();
    db.updateMany.mockResolvedValue({ count: 1 });
    await markDown(hosted, 'model');
    expect(notice.mock.calls[0][0].body).toMatch(/^DeepSeek no longer has the model this key uses\./);
  });

  it('does nothing, and tells nobody, when another request already marked it Down', async () => {
    db.updateMany.mockResolvedValue({ count: 0 });
    expect(await markDown(hosted, 'stopped')).toBe(false);
    expect(notice).not.toHaveBeenCalled();
  });

  it('never touches a server provider: only rows with an owner are matched', async () => {
    await markDown(hosted, 'stopped');
    expect(db.updateMany.mock.calls[0][0].where.ownerId).toEqual({ not: null });
  });
});

describe('markWorking', () => {
  it('brings a Down key back and clears the outage notice', async () => {
    expect(await markWorking(hosted)).toBe(true);
    expect(db.updateMany.mock.calls[0][0]).toMatchObject({ where: { providerId: 'key-1', downSince: { not: null } }, data: { downSince: null, downReason: null, failedReplies: 0 } });
    expect(clear).toHaveBeenCalledWith('owner', 'ai-key-down', 'down:key-1:');
  });

  it('clears nothing when the key was not Down', async () => {
    db.updateMany.mockResolvedValue({ count: 0 });
    expect(await markWorking(hosted)).toBe(false);
    expect(clear).not.toHaveBeenCalled();
  });
});

describe('recordReply: a missing model is about one bot (#575)', () => {
  beforeEach(() => (moveBotOffGoneModel as jest.Mock).mockReset());
  it('moves that bot and leaves the key Working when the provider still lists other models', async () => {
    db.findFirst.mockResolvedValue({ ...hosted, model: 'deepseek-v4-flash', failedReplies: 0 });
    (moveBotOffGoneModel as jest.Mock).mockResolvedValue(true);
    await recordReply('key-1', { ok: false, status: 404 }, 'b1');
    expect(moveBotOffGoneModel).toHaveBeenCalledWith(expect.objectContaining({ providerId: 'key-1' }), 'b1', undefined, undefined);
    expect(db.updateMany).not.toHaveBeenCalled();
    expect(notice).not.toHaveBeenCalled();
  });

  it('hands the report’s number of the Brick’s choice to the decision, so a move is made only on that choice (CodeRabbit on #1129)', async () => {
    db.findFirst.mockResolvedValue({ ...hosted, model: 'deepseek-v4-flash', failedReplies: 0 });
    (moveBotOffGoneModel as jest.Mock).mockResolvedValue(true);
    await recordReply('key-1', { ok: false, status: 404 }, 'b1', 'deepseek-v4-flash', 5);
    expect(moveBotOffGoneModel).toHaveBeenCalledWith(expect.objectContaining({ providerId: 'key-1' }), 'b1', 5, 'deepseek-v4-flash');
  });

  it('marks the key Down for its model as before when that can’t be decided', async () => {
    db.findFirst.mockResolvedValue({ ...hosted, model: 'deepseek-v4-flash', failedReplies: 0 });
    (moveBotOffGoneModel as jest.Mock).mockResolvedValue(false);
    probe.mockResolvedValue({ ok: false, reason: 'unreachable', message: 'No answer.' });
    await recordReply('key-1', { ok: false, status: 404 }, 'b1');
    expect(db.updateMany).toHaveBeenCalledWith(expect.objectContaining({ data: expect.objectContaining({ downReason: 'model' }) }));
  });

  it('marks the key Down for what asking again showed: refused or out of credit', async () => {
    db.findFirst.mockResolvedValue({ ...hosted, model: 'deepseek-v4-flash', failedReplies: 0 });
    (moveBotOffGoneModel as jest.Mock).mockResolvedValue('credit');
    await recordReply('key-1', { ok: false, status: 404 }, 'b1');
    expect(db.updateMany).toHaveBeenCalledWith(expect.objectContaining({ data: expect.objectContaining({ downReason: 'credit' }) }));
  });

  it('counts the failure as any other when the bot’s model answers when asked again, so failing real replies still mark the key Down', async () => {
    db.findFirst.mockResolvedValue({ ...hosted, model: 'deepseek-v4-flash', failedReplies: 1 });
    (moveBotOffGoneModel as jest.Mock).mockResolvedValue('count');
    db.update.mockResolvedValue({ failedReplies: 2 });
    await recordReply('key-1', { ok: false, status: 404 }, 'b1');
    expect(db.update).toHaveBeenCalledWith(expect.objectContaining({ data: { failedReplies: { increment: 1 } } }));
    expect(db.updateMany).toHaveBeenCalledWith(expect.objectContaining({ data: expect.objectContaining({ downReason: 'errors' }) }));
  });

  it('never asks about another failure', async () => {
    db.findFirst.mockResolvedValue({ ...hosted, model: 'deepseek-v4-flash', failedReplies: 0 });
    await recordReply('key-1', { ok: false, status: 401 }, 'b1');
    expect(moveBotOffGoneModel).not.toHaveBeenCalled();
  });
});

describe('checkAndRecord: a new check model (#575)', () => {
  const followers = prisma.bot.findMany as jest.Mock;
  /** The Bricks that follow the check model, for the save that moves them; the check's own look for models in use finds none. */
  const followersOfCheckModel = (...bricks: { id: string }[]) => followers.mockImplementation(async ({ select }: { select: { aiAssignmentRev?: boolean } }) => (select.aiAssignmentRev ? bricks : []));
  const rawRun = jest.fn();
  const followersRev = jest.fn();
  beforeEach(() => {
    followersRev.mockReset();
    followers.mockReset();
    followers.mockResolvedValue([]);
    rawRun.mockReset();
    (prisma.$transaction as jest.Mock).mockReset();
    (prisma.$transaction as jest.Mock).mockImplementation(async (work: (tx: unknown) => unknown) => work({ botsAiProvider: db, bot: { findMany: followers, updateMany: followersRev }, $executeRaw: rawRun }));
  });

  it('clears the refusal runs of Bricks that follow the owner’s model when the check model is replaced, in the same transaction, and no others', async () => {
    probe.mockResolvedValue({ ok: true, models: ['deepseek-chat'], facts: {} });
    chat.mockResolvedValueOnce({ ok: false, reason: 'gone', message: 'gone' });
    chat.mockResolvedValueOnce({ ok: true });
    followersOfCheckModel({ id: 'b1' }, { id: 'b2' });
    await checkAndRecord({ ...hosted, model: 'deepseek-v4-flash' });
    expect(followers).toHaveBeenCalledWith({ where: { aiProviderRef: 'key-1', roomId: null, aiModel: null, deletedAt: null, ownerId: 'owner' }, select: { id: true, aiAssignmentRev: true } });
    expect(rawRun).toHaveBeenCalledTimes(1);
    expect(rawRun.mock.calls[0].slice(1)).toEqual([['b1', 'b2', 'run:b1', 'run:b2'], 'key-1', ['b1', 'b2']]);
    // Same transaction: the followers' assignment revision moves with the new check model, so a late report of the old one is dropped
    expect(followersRev).toHaveBeenCalledWith({ where: { id: { in: ['b1', 'b2'] } }, data: { aiAssignmentRev: { increment: 1 } } });
    // Nothing ran outside the transaction
    expect((prisma.$executeRaw as jest.Mock)).not.toHaveBeenCalled();
  });

  it('clears nothing when the save did not take (the model was changed meanwhile)', async () => {
    probe.mockResolvedValue({ ok: true, models: ['deepseek-chat'], facts: {} });
    chat.mockResolvedValueOnce({ ok: false, reason: 'gone', message: 'gone' });
    chat.mockResolvedValueOnce({ ok: true });
    db.updateMany.mockResolvedValue({ count: 0 });
    db.findUnique.mockResolvedValue({ endpoint: hosted.endpoint, apiKeyEncrypted: hosted.apiKeyEncrypted, settings: hosted.settings });
    followersOfCheckModel({ id: 'b1' });
    await checkAndRecord({ ...hosted, model: 'deepseek-v4-flash' });
    expect(rawRun).not.toHaveBeenCalled();
    expect(followersRev).not.toHaveBeenCalled();
    // With no row to hold, nothing of the older copy is written
    expect(db.updateMany.mock.calls.some(([args]) => args.data.model)).toBe(false);
  });

  // Opus on d655e699 (Low): a check of an OLD address that ends after Edit key saved a working new one must not mark the new one Down (or Working) either
  describe('a check that ends after the key was edited', () => {
    const edited = (over: Record<string, unknown>) => db.findUnique.mockResolvedValue({ endpoint: hosted.endpoint, apiKeyEncrypted: hosted.apiKeyEncrypted, settings: hosted.settings, ...over });

    it.each([
      ['address', { endpoint: 'https://new.example.com' }],
      ['secret', { apiKeyEncrypted: 'enc:sk-new' }],
      ['kind', { settings: { kind: 'openai' } }],
    ])('a failed check of the old %s marks nothing Down and tells the owner nothing', async (_what, over) => {
      probe.mockResolvedValue({ ok: false, reason: 'unreachable', message: 'DeepSeek didn’t answer.' });
      edited(over);
      expect(await checkAndRecord(hosted)).toEqual({ ok: false, busy: true, message: KEY_CHANGED_WHILE_CHECKED });
      expect(db.updateMany).not.toHaveBeenCalled();
      expect(notice).not.toHaveBeenCalled();
    });

    it('a passing check of the old address does not bring the new one Working, and clears no notice', async () => {
      probe.mockResolvedValue({ ok: true, models: ['deepseek-v4-flash'], facts: {} });
      chat.mockResolvedValue({ ok: true });
      edited({ endpoint: 'https://new.example.com' });
      expect(await checkAndRecord(downNow(hosted, { model: 'deepseek-v4-flash' }))).toEqual({ ok: false, busy: true, message: KEY_CHANGED_WHILE_CHECKED });
      expect(db.updateMany).not.toHaveBeenCalled();
      expect(clear).not.toHaveBeenCalled();
    });

    it('a busy answer of the old address does not even move the new one’s check time', async () => {
      probe.mockResolvedValue({ ok: false, reason: 'busy', message: 'busy' });
      await checkAndRecord(hosted);
      expect(db.updateMany).toHaveBeenCalledWith({ where: checked(hosted), data: { healthCheckedAt: expect.any(Date) } });
    });

    it('the writes themselves are limited to the key as it was checked, for an edit that lands after the read', async () => {
      probe.mockResolvedValue({ ok: false, reason: 'unreachable', message: 'DeepSeek didn’t answer.' });
      await checkAndRecord(hosted);
      expect(db.updateMany.mock.calls[0][0].where).toEqual({ ...checked(hosted), ownerId: { not: null }, downSince: null });
      db.updateMany.mockClear();
      probe.mockResolvedValue({ ok: true, models: ['m'], facts: {} });
      chat.mockResolvedValue({ ok: true });
      await checkAndRecord(downNow(hosted));
      expect(db.updateMany.mock.calls[0][0].where).toEqual({ ...checked(hosted), ownerId: { not: null }, downSince: downNow(hosted).downSince });
      expect(db.updateMany.mock.calls[1][0].where).toEqual(checked(hosted));
    });

    it('Edit key’s own markWorking, which has just saved the new configuration, carries none', async () => {
      await markWorking({ providerId: 'key-1', ownerId: 'owner' });
      expect(db.updateMany.mock.calls[0][0].where).toEqual({ providerId: 'key-1', ownerId: { not: null }, downSince: { not: null } });
    });
  });

  // CodeRabbit on d5bc1e40 (Major): 0 rows saved because the address, secret or kind changed is no "someone else's model stands": the answer was about the old key
  describe.each([
    ['address', { endpoint: 'https://other.example.com' }],
    ['secret', { apiKeyEncrypted: 'enc:new-secret' }],
    ['kind', { settings: { kind: 'openai' } }],
    ['row gone', null],
  ])('a key whose %s changed while it was checked', (_what, changed) => {
    const now = () => (changed === null ? null : { endpoint: hosted.endpoint, apiKeyEncrypted: hosted.apiKeyEncrypted, settings: hosted.settings, ...changed });
    it('records nothing (no Working, no cleared Down notice, no checked time) and says to check again', async () => {
      probe.mockResolvedValue({ ok: true, models: ['deepseek-chat'], facts: {} });
      chat.mockResolvedValueOnce({ ok: false, reason: 'gone', message: 'gone' });
      chat.mockResolvedValueOnce({ ok: true });
      db.updateMany.mockResolvedValue({ count: 0 });
      db.findUnique.mockResolvedValue(now());
      const result = await checkAndRecord({ ...hosted, model: 'deepseek-v4-flash', downSince: new Date() });
      expect(result).toEqual({ ok: false, busy: true, message: KEY_CHANGED_WHILE_CHECKED });
      // Nothing was written: not the check model, not Working, not a checked time. The one call is the hold on the key as it was checked, which found no row
      expect(db.updateMany.mock.calls.map(([args]) => args.data)).toEqual([{ refusedInARow: { increment: 0 } }]);
      expect(db.update).not.toHaveBeenCalled();
      expect(notice).not.toHaveBeenCalled();
    });
  });

  it('saves the model that answered in place of the gone one, with what the provider says about it', async () => {
    probe.mockResolvedValue({ ok: true, models: ['deepseek-chat', 'deepseek-v4-pro'], facts: { 'deepseek-chat': { vision: false, tools: true } } });
    chat.mockResolvedValueOnce({ ok: false, reason: 'gone', message: 'gone' });
    chat.mockResolvedValueOnce({ ok: true });
    await checkAndRecord({ ...hosted, model: 'deepseek-v4-flash' });
    expect(db.updateMany).toHaveBeenCalledWith({
      // …only on the address, secret and kind its models were asked with (CodeRabbit on ebfe8171)
      where: expect.objectContaining({ providerId: 'key-1', ownerId: { not: null }, model: 'deepseek-v4-flash', endpoint: 'https://api.deepseek.com', apiKeyEncrypted: 'enc:sk-secret', settings: { path: ['kind'], equals: 'deepseek' } }),
      data: { model: 'deepseek-chat', settings: { kind: 'deepseek', caps: { tools: true, vision: false } }, supportsVision: false },
    });
  });

  it('keeps how much the new check model reads, as Add key does', async () => {
    probe.mockResolvedValue({ ok: true, models: ['deepseek-chat'], facts: { 'deepseek-chat': { tools: true, context: 128000 } } });
    chat.mockResolvedValueOnce({ ok: false, reason: 'gone', message: 'gone' });
    chat.mockResolvedValueOnce({ ok: true });
    await checkAndRecord({ ...hosted, model: 'deepseek-v4-flash' });
    expect(db.updateMany).toHaveBeenCalledWith(expect.objectContaining({ data: expect.objectContaining({ settings: { kind: 'deepseek', caps: { tools: true, context: 128000 } } }) }));
  });

  it('replaces a check model still listed that answers with a 404 too, and never asks it again', async () => {
    probe.mockResolvedValue({ ok: true, models: ['deepseek-v4-flash', 'deepseek-chat'], facts: {} });
    chat.mockResolvedValueOnce({ ok: false, reason: 'gone', message: 'gone' });
    chat.mockResolvedValueOnce({ ok: true });
    expect(await checkKey(downNow({ ...hosted, model: 'deepseek-v4-flash' }))).toMatchObject({ ok: true, checkModel: 'deepseek-chat' });
    expect(chat).toHaveBeenCalledTimes(2);
  });

  it('goes past another model’s 403 or server error to one that answers, and says why when none does', async () => {
    probe.mockResolvedValue({ ok: true, models: ['deepseek-v4-flash', 'model-a', 'model-b', 'model-c'], facts: {} });
    chat.mockResolvedValueOnce({ ok: false, reason: 'gone', message: 'gone' });
    chat.mockResolvedValueOnce({ ok: false, reason: 'rejected', status: 403, message: 'not for this model' });
    chat.mockResolvedValueOnce({ ok: false, reason: 'unreachable', status: 503, message: 'down' });
    chat.mockResolvedValueOnce({ ok: true });
    expect(await checkKey(downNow({ ...hosted, model: 'deepseek-v4-flash' }))).toMatchObject({ ok: true, checkModel: 'model-c' });
    chat.mockReset();
    chat.mockResolvedValueOnce({ ok: false, reason: 'gone', message: 'gone' });
    chat.mockResolvedValue({ ok: false, reason: 'rejected', status: 403, message: 'not for this model' });
    expect(await checkKey(downNow({ ...hosted, model: 'deepseek-v4-flash' }))).toMatchObject({ ok: false, reason: 'rejected' });
  });

  it('a busy or failing Responses route on every replacement is the provider’s moment: busy, or stopped for a server error, never a key verdict (Opus on c73c5d86)', async () => {
    probe.mockResolvedValue({ ok: true, models: ['deepseek-v4-flash', 'model-a', 'model-b'], facts: {} });
    chat.mockResolvedValueOnce({ ok: false, reason: 'gone', message: 'gone' });
    chat.mockResolvedValue({ ok: false, reason: 'busy', status: 429, viaResponses: true, message: 'busy' });
    expect(await checkKey(downNow({ ...hosted, model: 'deepseek-v4-flash' }))).toMatchObject({ ok: false, busy: true });
    chat.mockReset();
    chat.mockResolvedValueOnce({ ok: false, reason: 'gone', message: 'gone' });
    chat.mockResolvedValue({ ok: false, reason: 'other', status: 404, viaResponses: true, message: 'answered with an error' });
    expect(await checkKey(downNow({ ...hosted, model: 'deepseek-v4-flash' }))).toMatchObject({ ok: false, reason: 'stopped' });
  });

  it('still stops at a 401: the key itself was refused', async () => {
    probe.mockResolvedValue({ ok: true, models: ['deepseek-v4-flash', 'model-a', 'model-b'], facts: {} });
    chat.mockResolvedValueOnce({ ok: false, reason: 'gone', message: 'gone' });
    chat.mockResolvedValueOnce({ ok: false, reason: 'rejected', status: 401, message: 'refused' });
    expect(await checkKey(downNow({ ...hosted, model: 'deepseek-v4-flash' }))).toMatchObject({ ok: false, reason: 'rejected' });
    expect(chat).toHaveBeenCalledTimes(2);
  });

  it('never makes a model the provider says calls no tools the check model, since bots on it offer tools', async () => {
    probe.mockResolvedValue({ ok: true, models: ['plain-x', 'chat-x'], facts: { 'plain-x': { tools: false } } });
    chat.mockResolvedValueOnce({ ok: false, reason: 'gone', message: 'gone' });
    chat.mockResolvedValueOnce({ ok: true });
    expect(await checkKey({ ...hosted, model: 'deepseek-v4-flash' })).toMatchObject({ ok: true, checkModel: 'chat-x' });
    expect(chat).not.toHaveBeenCalledWith(expect.objectContaining({ model: 'plain-x' }));
  });

  it('asks the models that could replace the check model with a tool, as a bot asks, and never takes one that refuses it', async () => {
    probe.mockResolvedValue({ ok: true, models: ['no-tools', 'chat-x'], facts: {} });
    chat.mockResolvedValueOnce({ ok: false, reason: 'gone', message: 'gone' });
    chat.mockResolvedValueOnce({ ok: false, reason: 'request', message: 'Tools are not supported.' });
    chat.mockResolvedValueOnce({ ok: true });
    expect(await checkKey({ ...hosted, model: 'deepseek-v4-flash' })).toMatchObject({ ok: true, checkModel: 'chat-x' });
    expect(chat.mock.calls[0][0]).not.toHaveProperty('withTool');
    expect(chat.mock.calls.slice(1).map(([asked]) => asked.withTool)).toEqual([true, true]);
  });

  it('asks models the provider says call tools first, past a list that starts with ones that don’t chat', async () => {
    probe.mockResolvedValue({ ok: true, models: ['embed-a', 'embed-b', 'embed-c', 'embed-d', 'chat-x'], facts: { 'chat-x': { tools: true } } });
    chat.mockResolvedValueOnce({ ok: false, reason: 'gone', message: 'gone' });
    chat.mockResolvedValueOnce({ ok: true });
    expect(await checkKey({ ...hosted, model: 'deepseek-v4-flash' })).toMatchObject({ ok: true, checkModel: 'chat-x' });
    expect(chat).toHaveBeenCalledTimes(2);
  });

  it('leaves a Down key Down when the new check model can’t be saved, so the next due check tries again', async () => {
    probe.mockResolvedValue({ ok: true, models: ['deepseek-chat'], facts: {} });
    chat.mockResolvedValueOnce({ ok: false, reason: 'gone', message: 'gone' });
    chat.mockResolvedValueOnce({ ok: true });
    db.findUnique.mockRejectedValue(new Error('connection lost'));
    await expect(checkAndRecord(downNow({ ...hosted, model: 'deepseek-v4-flash' }))).rejects.toThrow('connection lost');
    expect(db.updateMany).not.toHaveBeenCalledWith(expect.objectContaining({ data: expect.objectContaining({ downSince: null }) }));
  });

  it('keeps settings saved while the check ran', async () => {
    probe.mockResolvedValue({ ok: true, models: ['deepseek-chat'], facts: {} });
    chat.mockResolvedValueOnce({ ok: false, reason: 'gone', message: 'gone' });
    chat.mockResolvedValueOnce({ ok: true });
    db.findUnique.mockResolvedValue({ endpoint: hosted.endpoint, apiKeyEncrypted: hosted.apiKeyEncrypted, settings: { kind: 'deepseek', label: 'Work' } });
    await checkAndRecord({ ...hosted, model: 'deepseek-v4-flash' });
    expect(db.updateMany).toHaveBeenCalledWith(expect.objectContaining({ data: expect.objectContaining({ model: 'deepseek-chat', settings: { kind: 'deepseek', label: 'Work' } }) }));
  });
});

describe('recordReply', () => {
  const row = (over: object = {}) => ({ ...hosted, failedReplies: 0, refusedBricks: {} as Record<string, number>, ...over });

  it('does not mark a key Down after one failed reply', async () => {
    db.findFirst.mockResolvedValue(row());
    db.update.mockResolvedValue({ failedReplies: 1 });
    await recordReply('key-1', { ok: false });
    expect(db.update).toHaveBeenCalledWith(expect.objectContaining({ data: { failedReplies: { increment: 1 } } }));
    expect(notice).not.toHaveBeenCalled();
  });

  it('does nothing more when the key is revoked between the read and the count', async () => {
    db.findFirst.mockResolvedValue(row({ failedReplies: 1 }));
    db.update.mockRejectedValue(new Prisma.PrismaClientKnownRequestError('Record not found', { code: 'P2025', clientVersion: 'test' }));
    await expect(recordReply('key-1', { ok: false })).resolves.toBeUndefined();
    expect(notice).not.toHaveBeenCalled();
  });

  it('still fails loudly on any other database error while counting', async () => {
    db.findFirst.mockResolvedValue(row());
    db.update.mockRejectedValue(new Error('connection lost'));
    await expect(recordReply('key-1', { ok: false })).rejects.toThrow('connection lost');
  });

  it('marks it Down after two in a row', async () => {
    db.findFirst.mockResolvedValue(row({ failedReplies: 1 }));
    db.update.mockResolvedValue({ failedReplies: 2 });
    await recordReply('key-1', { ok: false });
    expect(notice).toHaveBeenCalledTimes(1);
    expect(db.updateMany.mock.calls[0][0].data).toMatchObject({ downReason: 'errors' });
  });

  it('marks it Down at once when the provider rejects the key', async () => {
    db.findFirst.mockResolvedValue(row());
    await recordReply('key-1', { ok: false, rejected: true });
    expect(db.updateMany.mock.calls[0][0].data).toMatchObject({ downReason: 'rejected' });
    expect(db.update).not.toHaveBeenCalled();
  });

  it.each([
    [401, 'rejected'],
    [404, 'model'],
  ])('a %s from the provider marks the key Down at once, as "%s"', async (status, reason) => {
    db.findFirst.mockResolvedValue(row());
    await recordReply('key-1', { ok: false, status });
    expect(db.updateMany.mock.calls[0][0].data).toMatchObject({ downReason: reason });
    expect(db.update).not.toHaveBeenCalled();
  });

  describe('a 403, which a provider also answers for one message it will not take', () => {
    const forbidden = { ok: false as const, rejected: true, status: 403 };
    const list = { ok: true, models: ['deepseek-chat'], facts: {} };
    const withModel = (over: Partial<KeyRow & { failedReplies: number }> = {}) => row({ model: 'deepseek-chat', ...over });
    const downWrites = () => db.updateMany.mock.calls.filter(([call]) => call.data.downSince instanceof Date);
    /** The key's run of 402s, as its row holds it: added to by `update`, ended by a working reply or a change of state. */
    let refused = 0;
    beforeEach(() => {
      refused = 0;
      db.update.mockImplementation(async ({ data }: { data: { refusedInARow?: unknown } }) => {
        if (data.refusedInARow) refused += 1;
        return { refusedInARow: refused, failedReplies: 1 };
      });
      db.updateMany.mockImplementation(async ({ where, data }: { where: { healthCheckedAt?: unknown }; data: { refusedInARow?: number } }) => {
        // The write that starts a stale run over matches nothing here: this run was checked just now
        if (data.refusedInARow === 0 && !where.healthCheckedAt) refused = 0;
        return { count: 1 };
      });
    });
    /** The key as `recordReply` reads it, with the run it has now. */
    const readWithRun = (over: Record<string, unknown> = {}) => db.findFirst.mockImplementation(async () => ({ ...withModel(over), refusedInARow: refused }));

    it('leaves the key Working, and counts nothing, when a check with our own words answers', async () => {
      db.findFirst.mockResolvedValue(withModel());
      probe.mockResolvedValue(list);
      chat.mockResolvedValue({ ok: true });
      await recordReply('key-1', forbidden);
      // A listed model is still asked for a reply: a list that answers does not show the key may chat
      expect(chat).toHaveBeenCalledWith(expect.objectContaining({ model: 'deepseek-chat' }));
      expect(downWrites()).toHaveLength(0);
      expect(db.update).not.toHaveBeenCalled();
      expect(notice).not.toHaveBeenCalled();
    });

    it('marks the key Down as "rejected" when the check is refused too', async () => {
      db.findFirst.mockResolvedValue(withModel());
      probe.mockResolvedValue(list);
      chat.mockResolvedValue({ ok: false, reason: 'rejected', status: 403, message: 'no' });
      await recordReply('key-1', forbidden);
      expect(downWrites()).toHaveLength(1);
      expect(downWrites()[0][0].data).toMatchObject({ downReason: 'rejected' });
      expect(notice).toHaveBeenCalledTimes(1);
    });

    it.each([
      ['credit', 402],
      ['rejected', 402],
      ['gone', 403],
    ])('after the reply, a check that says "%s" takes the key Down', async (reason, status) => {
      db.findFirst.mockResolvedValue(withModel());
      probe.mockResolvedValue(list);
      chat.mockResolvedValue({ ok: false, reason, status, message: 'no' });
      await recordReply('key-1', { ok: false, status });
      expect(downWrites()).toHaveLength(1);
      expect(downWrites()[0][0].data).toMatchObject({ downReason: reason === 'gone' ? 'model' : reason });
    });

    it('leaves the key Working after a 402 when the check answers', async () => {
      db.findFirst.mockResolvedValue(withModel());
      probe.mockResolvedValue(list);
      chat.mockResolvedValue({ ok: true });
      await recordReply('key-1', { ok: false, status: 402 });
      expect(downWrites()).toHaveLength(0);
      // Counted on the key as it was read, into the run it was named to, never as a failed reply
      expect(db.update).toHaveBeenCalledWith({ where: { ...checked(hosted), ownerId: { not: null }, downSince: null, checkClaim: 'run-1' }, data: { refusedInARow: { increment: 1 } }, select: { refusedInARow: true } });
    });

    it('marks the key Down as "credit" after several 402s in a row that the short check passed', async () => {
      readWithRun();
      probe.mockResolvedValue(list);
      chat.mockResolvedValue({ ok: true });
      for (let n = 1; n < REFUSED_IN_A_ROW_TO_DOWN; n++) await recordReply('key-1', { ok: false, status: 402 });
      expect(downWrites()).toHaveLength(0);
      await recordReply('key-1', { ok: false, status: 402 });
      expect(downWrites()).toHaveLength(1);
      expect(downWrites()[0][0].data).toMatchObject({ downReason: 'credit' });
    });

    it('starts that run again when a reply works, and never runs up one for 403s', async () => {
      readWithRun();
      probe.mockResolvedValue(list);
      chat.mockResolvedValue({ ok: true });
      for (let n = 1; n < REFUSED_IN_A_ROW_TO_DOWN; n++) await recordReply('key-1', { ok: false, status: 402 });
      await recordReply('key-1', { ok: true });
      for (let n = 1; n < REFUSED_IN_A_ROW_TO_DOWN; n++) await recordReply('key-1', { ok: false, status: 402 });
      for (let n = 0; n <= REFUSED_IN_A_ROW_TO_DOWN; n++) await recordReply('key-1', forbidden);
      expect(downWrites()).toHaveLength(0);
    });

    it('never brings a key back on a check a reply asked for: it may have gone Down while the check ran', async () => {
      db.findFirst.mockResolvedValue(withModel());
      probe.mockResolvedValue(list);
      chat.mockResolvedValue({ ok: true });
      await recordReply('key-1', { ok: false, status: 402 });
      expect(db.updateMany.mock.calls.filter(([call]) => call.data.downSince === null)).toHaveLength(0);
      expect(clear).not.toHaveBeenCalled();
    });

    it('does not put a 402 back into the run when a reply works while its check is waited for', async () => {
      readWithRun();
      probe.mockResolvedValue(list);
      chat.mockResolvedValue({ ok: true });
      chat.mockImplementationOnce(async () => {
        await recordReply('key-1', { ok: true });
        return { ok: true };
      });
      for (let n = 0; n < REFUSED_IN_A_ROW_TO_DOWN; n++) await recordReply('key-1', { ok: false, status: 402 });
      expect(downWrites()).toHaveLength(0);
    });

    it('takes the key Down only while the run is still long enough, decided in that statement', async () => {
      readWithRun();
      probe.mockResolvedValue(list);
      chat.mockResolvedValue({ ok: true });
      for (let n = 0; n < REFUSED_IN_A_ROW_TO_DOWN; n++) await recordReply('key-1', { ok: false, status: 402 });
      expect(downWrites()[0][0].where).toMatchObject({ downSince: null, refusedInARow: { gte: REFUSED_IN_A_ROW_TO_DOWN } });
    });

    it.each(['unreachable', 'busy', 'other'])('does not take the key Down on one check that came to nothing ("%s")', async (reason) => {
      db.findFirst.mockResolvedValue(withModel());
      probe.mockResolvedValue(list);
      chat.mockResolvedValue({ ok: false, reason, message: 'no' });
      await recordReply('key-1', forbidden);
      expect(downWrites()).toHaveLength(0);
      expect(notice).not.toHaveBeenCalled();
    });

    it.each([
      ['refused too', { ok: false, reason: 'rejected', status: 403, message: 'no' }, 1],
      ['passed', { ok: true }, 2],
    ])('counts a 403 only once its check does not find the key itself dead (the check %s)', async (_what, answer, writes) => {
      const raw = prisma.$executeRaw as unknown as jest.Mock;
      raw.mockReset().mockResolvedValue(1);
      const query = jest.fn(async (strings: string[]) => (strings.join('?').includes('FROM "bots_ai_providers"') ? [{ model: 'deepseek-chat' }] : [{ ai_provider_ref: 'key-1', ai_model: null }]));
      (prisma.$transaction as jest.Mock).mockReset().mockImplementation(async (work: (tx: unknown) => unknown) => work({ botsAiProvider: db, $queryRaw: query, $executeRaw: raw }));
      db.findFirst.mockResolvedValue(withModel());
      probe.mockResolvedValue(list);
      chat.mockResolvedValue(answer);
      await recordReply('key-1', forbidden, 'bot-1', 'deepseek-chat');
      expect(raw).toHaveBeenCalledTimes(writes);
      // The run is opened with nothing added to it
      expect(raw.mock.calls[0][5]).toBe(0);
      if (writes === 2) expect((raw.mock.calls[1][0] as string[]).join('?')).toContain('"down_since" IS NULL');
    });

    it('counts a 403 only into the run it was opened for, by the run’s name in the database', async () => {
      const raw = prisma.$executeRaw as unknown as jest.Mock;
      raw.mockReset().mockResolvedValue(1);
      const query = jest.fn(async (strings: string[]) => (strings.join('?').includes('FROM "bots_ai_providers"') ? [{ model: 'deepseek-chat', refused_bricks: {} }] : [{ ai_provider_ref: 'key-1', ai_model: null }]));
      (prisma.$transaction as jest.Mock).mockReset().mockImplementation(async (work: (tx: unknown) => unknown) => work({ botsAiProvider: db, $queryRaw: query, $executeRaw: raw }));
      db.findFirst.mockResolvedValue(withModel());
      probe.mockResolvedValue(list);
      chat.mockResolvedValue({ ok: true });
      await recordReply('key-1', forbidden, 'bot-1', 'deepseek-chat');
      const [opened, counted] = raw.mock.calls;
      const name = opened[2];
      expect(opened[1]).toBe('run:bot-1');
      expect((counted[0] as string[]).join('?')).toContain('"refused_bricks" ->> ? = ?');
      expect(counted.slice(-2)).toEqual(['run:bot-1', name]);
    });

    it('holds a check that is out for half a minute past its last sign of life, so one lost to a restart is made again soon', async () => {
      jest.useFakeTimers({ now: new Date('2026-12-25T10:00:00Z') });
      try {
        db.findFirst.mockResolvedValue(withModel());
        probe.mockResolvedValue(list);
        let answer: (value: { ok: boolean }) => void = () => {};
        chat.mockImplementation(() => new Promise((resolve) => { answer = resolve; }));
        const report = recordReply('key-1', forbidden);
        await jest.advanceTimersByTimeAsync(0);
        const stamps = () => db.updateMany.mock.calls.filter(([call]) => call.data.refusedInARow !== 0).map(([call]) => call.data.healthCheckedAt).filter(Boolean) as Date[];
        const dueIn = (stamp: Date) => stamp.getTime() + RECHECK_MS - Date.now();
        expect(dueIn(stamps()[0])).toBe(30_000);
        await jest.advanceTimersByTimeAsync(40_000);
        expect(dueIn(stamps().at(-1) as Date)).toBeGreaterThan(20_000);
        answer({ ok: true });
        await report;
        // Once it is over the next one waits the usual five minutes
        expect(dueIn(stamps().at(-1) as Date)).toBe(RECHECK_MS);
      } finally {
        jest.useRealTimers();
      }
    });

    it('takes a key Down from a reply’s check only while the check time is still that check’s own', async () => {
      db.findFirst.mockResolvedValue(withModel());
      probe.mockResolvedValue({ ok: false, reason: 'rejected', message: 'no' });
      await recordReply('key-1', forbidden);
      const claimedAt = db.updateMany.mock.calls[3][0].data.healthCheckedAt;
      expect(downWrites()[0][0].where).toMatchObject({ healthCheckedAt: claimedAt, checkClaim: 'run-1' });
    });

    it('names the run of refusals first, and claims the check only while the key still carries that name', async () => {
      db.findFirst.mockResolvedValue(withModel());
      probe.mockResolvedValue(list);
      chat.mockResolvedValue({ ok: true });
      await recordReply('key-1', forbidden);
      const [[held], [stale], [name], [claim], [passed]] = db.updateMany.mock.calls;
      // The key's row is taken first, so no reply that works lands between naming the run and reading the name
      expect(held.data).toEqual({ refusedInARow: { increment: 0 } });
      // A run nobody has added to in a day is started over
      expect(stale).toEqual({ where: { ...checked(hosted), ownerId: { not: null }, downSince: null, healthCheckedAt: { lt: expect.any(Date) } }, data: { refusedInARow: 0, checkClaim: null, healthCheckedAt: expect.any(Date) } });
      expect(name).toEqual({ where: { ...checked(hosted), ownerId: { not: null }, downSince: null, checkClaim: null }, data: { checkClaim: expect.any(String) } });
      expect(claim.where).toMatchObject({ checkClaim: 'run-1' });
      // ...and what the check then writes is limited to its own claim, so a reply that worked meanwhile leaves it nothing to write
      expect(passed.where).toEqual({ ...checked(hosted), healthCheckedAt: claim.data.healthCheckedAt, checkClaim: 'run-1' });
    });

    it('gives no verdict from a check whose claim was lost, so the Brick’s refusal still counts', async () => {
      const raw = prisma.$executeRaw as unknown as jest.Mock;
      raw.mockReset().mockResolvedValue(1);
      (prisma.$queryRaw as unknown as jest.Mock).mockReset().mockImplementation(async (strings: string[]) => (strings.join('?').includes('FROM "bots_ai_providers"') ? [{ model: 'deepseek-chat' }] : [{ ai_provider_ref: 'key-1', ai_model: null }]));
      (prisma.$transaction as jest.Mock).mockImplementation(async (work: (tx: unknown) => unknown) => work({ botsAiProvider: db, $queryRaw: prisma.$queryRaw, $executeRaw: raw }));
      db.findFirst.mockResolvedValue(withModel());
      db.updateMany.mockResolvedValueOnce({ count: 1 }).mockResolvedValueOnce({ count: 0 }).mockResolvedValueOnce({ count: 1 }).mockResolvedValueOnce({ count: 1 }).mockResolvedValueOnce({ count: 0 });
      probe.mockResolvedValue({ ok: false, reason: 'rejected', message: 'no' });
      await recordReply('key-1', forbidden, 'bot-1', 'deepseek-chat');
      // The run is opened, then counted
      expect(raw).toHaveBeenCalledTimes(2);
    });

    it('spends no check on a key the Brick has moved off since the report', async () => {
      db.findFirst.mockResolvedValue(withModel());
      (prisma.bot.findUnique as jest.Mock).mockResolvedValue({ id: 'bot-1', createdById: 'owner', roomId: null, ownerId: 'owner', deletedAt: null, aiProviderRef: 'key-9' });
      await recordReply('key-1', forbidden, 'bot-1');
      expect(probe).not.toHaveBeenCalled();
    });

    it('counts a 402 only into the run it was named to', async () => {
      db.findFirst.mockResolvedValue(withModel());
      db.update.mockResolvedValue({ refusedInARow: 1 });
      probe.mockResolvedValue(list);
      chat.mockResolvedValue({ ok: true });
      await recordReply('key-1', { ok: false, status: 402 });
      expect(db.update.mock.calls[0][0].where).toMatchObject({ checkClaim: 'run-1', downSince: null });
    });

    it('checks nothing when a reply worked before the name could be read', async () => {
      db.findFirst.mockResolvedValue(withModel());
      db.findUnique.mockResolvedValue({ checkClaim: null });
      await recordReply('key-1', forbidden);
      expect(probe).not.toHaveBeenCalled();
      expect(db.updateMany).toHaveBeenCalledTimes(3);
    });

    it('counts a 403 the check passed as that Brick’s request turned down', async () => {
      const raw = prisma.$executeRaw as unknown as jest.Mock;
      raw.mockReset().mockResolvedValue(1);
      (prisma.$queryRaw as unknown as jest.Mock).mockReset().mockImplementation(async (strings: string[]) => (strings.join('?').includes('FROM "bots_ai_providers"') ? [{ model: 'deepseek-chat' }] : [{ ai_provider_ref: 'key-1', ai_model: null }]));
      (prisma.$transaction as jest.Mock).mockReset().mockImplementation(async (work: (tx: unknown) => unknown) => work({ botsAiProvider: db, $queryRaw: prisma.$queryRaw, $executeRaw: raw }));
      db.findFirst.mockResolvedValue(withModel());
      probe.mockResolvedValue(list);
      chat.mockResolvedValue({ ok: true });
      await recordReply('key-1', forbidden, 'bot-1', 'deepseek-chat');
      expect((raw.mock.calls[0][0] as string[]).join('?')).toContain('jsonb_set("refused_bricks"');
    });

    it('keeps the Brick’s count when the check could not tell whether the key is Down', async () => {
      const raw = prisma.$executeRaw as unknown as jest.Mock;
      raw.mockReset().mockResolvedValue(1);
      (prisma.$queryRaw as unknown as jest.Mock).mockReset().mockImplementation(async (strings: string[]) => (strings.join('?').includes('FROM "bots_ai_providers"') ? [{ model: 'deepseek-chat' }] : [{ ai_provider_ref: 'key-1', ai_model: null }]));
      (prisma.$transaction as jest.Mock).mockReset().mockImplementation(async (work: (tx: unknown) => unknown) => work({ botsAiProvider: db, $queryRaw: prisma.$queryRaw, $executeRaw: raw }));
      db.findFirst.mockResolvedValue(withModel());
      probe.mockResolvedValue({ ok: false, reason: 'busy', message: 'busy' });
      await recordReply('key-1', forbidden, 'bot-1', 'deepseek-chat');
      // The run is opened, then counted
      expect(raw).toHaveBeenCalledTimes(2);
    });

    it.each([
      ['is not there', null],
      ['was deleted', { id: 'bot-1', createdById: 'owner', roomId: null, ownerId: 'owner', deletedAt: new Date() }],
      ['may not run on the key', { id: 'bot-1', createdById: 'other', roomId: null, ownerId: 'other', deletedAt: null }],
    ])('spends no check on the key for a Brick that %s', async (_name, bot) => {
      (prisma.bot.findUnique as jest.Mock).mockResolvedValue(bot);
      db.findFirst.mockResolvedValue(withModel());
      await recordReply('key-1', { ok: false, status: 403 }, 'bot-1');
      expect(probe).not.toHaveBeenCalled();
      // The run of refusals is named; no check is claimed. The one time written says when the refusal was, and leaves a check due
      const times = db.updateMany.mock.calls.filter(([write]) => write.data.healthCheckedAt && write.data.refusedInARow !== 0).map(([write]) => write.data.healthCheckedAt as Date);
      expect(times).toHaveLength(1);
      expect(Date.now() - times[0].getTime()).toBeGreaterThanOrEqual(5 * 60_000);
    });

    it('writes nothing more when newer state overtook the check before it ended', async () => {
      db.findFirst.mockResolvedValue(withModel());
      db.updateMany.mockResolvedValueOnce({ count: 1 }).mockResolvedValueOnce({ count: 0 }).mockResolvedValueOnce({ count: 1 }).mockResolvedValueOnce({ count: 1 }).mockResolvedValueOnce({ count: 0 });
      probe.mockResolvedValue({ ok: false, reason: 'rejected', message: 'no' });
      await recordReply('key-1', forbidden);
      // The three writes that name the run, the claim of the check, the Down write that found its claim gone, and the check's time
      expect(db.updateMany).toHaveBeenCalledTimes(6);
    });

    it.each([
      [{ ok: true }, 0],
      [{ ok: false, reason: 'rejected', status: 403, message: 'no' }, 1],
    ])('asks a listed model when the key was saved with no check model', async (answer, downs) => {
      db.findFirst.mockResolvedValue(withModel({ model: null }));
      probe.mockResolvedValue(list);
      chat.mockResolvedValue(answer);
      await recordReply('key-1', forbidden);
      expect(chat).toHaveBeenCalledWith(expect.objectContaining({ model: 'deepseek-chat', withTool: true }));
      expect(downWrites()).toHaveLength(downs);
    });

    it('takes the check for a 403 the reporter did not call a rejection too', async () => {
      db.findFirst.mockResolvedValue(withModel());
      probe.mockResolvedValue({ ok: false, reason: 'rejected', message: 'no' });
      await recordReply('key-1', { ok: false, status: 403 });
      expect(downWrites()).toHaveLength(1);
    });

    it('checks at most once in five minutes: the time is claimed first, and a claim that loses asks the provider nothing', async () => {
      db.findFirst.mockResolvedValue(withModel());
      db.updateMany.mockResolvedValueOnce({ count: 1 }).mockResolvedValueOnce({ count: 0 }).mockResolvedValue({ count: 0 });
      const before = Date.now();
      await recordReply('key-1', forbidden);
      expect(probe).not.toHaveBeenCalled();
      expect(chat).not.toHaveBeenCalled();
      expect(db.updateMany).toHaveBeenCalledTimes(4);
      const { where, data } = db.updateMany.mock.calls[3][0];
      expect(where).toMatchObject({ providerId: 'key-1', downSince: null });
      expect(where.OR[0]).toEqual({ healthCheckedAt: null });
      expect(where.OR[1].healthCheckedAt.lt.getTime()).toBeGreaterThanOrEqual(before - RECHECK_MS);
      // Claimed as out now: due again in half a minute if this copy stops saying so
      expect(data.healthCheckedAt.getTime() - where.OR[1].healthCheckedAt.lt.getTime()).toBe(30_000);
    });
  });

  it('a 413 says this one conversation was too long: nothing is counted for the key, and it is not a refusal either', async () => {
    db.findFirst.mockResolvedValue(row({ failedReplies: 1 }));
    await recordReply('key-1', { ok: false, status: 413 });
    expect(db.update).not.toHaveBeenCalled();
    expect(db.updateMany).not.toHaveBeenCalled();
  });

  describe('a provider that turns requests down (400, 422, 409)', () => {
    const bot = prisma.bot as unknown as { findUnique: jest.Mock; findFirst: jest.Mock };
    const raw = prisma.$executeRaw as unknown as jest.Mock;
    const query = prisma.$queryRaw as unknown as jest.Mock;
    let brickRows: { ai_provider_ref: string | null; ai_model: string | null }[] = [];
    let keyRows: { model: string | null }[] = [];
    const sqlOf = () => (raw.mock.calls[0][0] as string[]).join('?');
    beforeEach(() => {
      bot.findUnique.mockReset();
      bot.findFirst.mockReset();
      raw.mockReset();
      raw.mockResolvedValue(1);
      // By default the refusing bot is one of the key owner's own Bricks, on this key and the key's own model (the key's row is read first, then the Brick)
      brickRows = [{ ai_provider_ref: 'key-1', ai_model: null }];
      keyRows = [{ model: 'm-key' }];
      query.mockReset();
      query.mockImplementation(async (strings: string[]) => ((strings.join('?') as string).includes('FROM "bots_ai_providers"') ? keyRows : brickRows));
      (prisma.$transaction as jest.Mock).mockReset();
      (prisma.$transaction as jest.Mock).mockImplementation(async (work: (tx: unknown) => unknown) => work({ botsAiProvider: db, $queryRaw: query, $executeRaw: raw, bot: { findFirst: bot.findFirst } }));
    });

    it.each([400, 422, 409])('a %s never counts toward Down: failed_replies and downSince stay as they are', async (status) => {
      db.findFirst.mockResolvedValue(row({ failedReplies: 1 }));
      await recordReply('key-1', { ok: false, status }, 'bot-1', 'm-key');
      expect(raw).toHaveBeenCalledTimes(1);
      expect(db.update).not.toHaveBeenCalled();
      expect(db.updateMany).not.toHaveBeenCalled();
      expect(notice).not.toHaveBeenCalled();
    });

    it('counts the refusal for that Brick alone, in ONE statement, and writes no notice (the owner is told in the chat, by the bot server)', async () => {
      db.findFirst.mockResolvedValue(row());
      await recordReply('key-1', { ok: false, status: 400 }, 'bot-1', 'm-key');
      expect(raw).toHaveBeenCalledTimes(1);
      expect(sqlOf()).toContain('jsonb_set("refused_bricks"');
      expect(sqlOf()).toContain("COALESCE((\"refused_bricks\" ->> ?)::int, 0) + ?::int");
      expect(raw.mock.calls[0].slice(1)).toContain('bot-1');
      expect(notice).not.toHaveBeenCalled();
    });

    it('has no limit on how many Bricks it counts: the statement holds no entry cap, so the 21st Brick\'s third refusal counts like the first Brick\'s', async () => {
      db.findFirst.mockResolvedValue(row());
      await recordReply('key-1', { ok: false, status: 400 }, 'brick-21', 'm-key');
      expect(raw).toHaveBeenCalledTimes(1);
      expect(sqlOf()).not.toContain('jsonb_object_keys');
      expect(sqlOf()).not.toContain('CASE');
      expect(raw.mock.calls[0].slice(1)).toEqual(['run:brick-21', expect.any(String), 'brick-21', 'brick-21', 1, 'key-1']);
    });

    it('only the key owner\'s own Bricks count: a room bot or a bot of someone else leaves the run alone', async () => {
      db.findFirst.mockResolvedValue(row());
      brickRows = [];
      await recordReply('key-1', { ok: false, status: 400 }, 'room-bot', 'm-key');
      // The Brick is read as the key owner's own, live, with no room, held FOR SHARE
      const brickQuery = query.mock.calls.map((call) => (call[0] as string[]).join('?')).find((text) => text.includes('FROM "bots"')) as string;
      expect(brickQuery).toContain('"owner_id" = ? AND "room_id" IS NULL AND "deleted_at" IS NULL FOR SHARE');
      expect(query.mock.calls.find((call) => (call[0] as string[]).join('?').includes('FROM "bots"'))?.slice(1)).toEqual(['room-bot', 'owner']);
      expect(raw).not.toHaveBeenCalled();
    });

    it('takes the key\'s row first and reads the Brick after it, so a move saving at the same moment is seen (and its clear is not undone)', async () => {
      db.findFirst.mockResolvedValue(row());
      await recordReply('key-1', { ok: false, status: 400 }, 'bot-1', 'm-key');
      expect(query.mock.calls[0][0].join('?')).toContain('"provider_id" = ? AND "owner_id" IS NOT NULL FOR UPDATE');
      expect(query.mock.calls[1][0].join('?')).toContain('FROM "bots"');
      expect(query.mock.invocationCallOrder[1]).toBeLessThan(raw.mock.invocationCallOrder[0]);
    });

    it('a refusal for a Brick that moved to another key meanwhile is dropped, not counted for either key', async () => {
      db.findFirst.mockResolvedValue(row());
      brickRows = [{ ai_provider_ref: 'key-2', ai_model: null }];
      await recordReply('key-1', { ok: false, status: 400 }, 'bot-1', 'm-key');
      expect(raw).not.toHaveBeenCalled();
    });

    it('counts a refusal only while the Brick is still on the model it was sent on: its own pick, else the key\'s', async () => {
      db.findFirst.mockResolvedValue(row());
      // Its own pick, unchanged
      brickRows = [{ ai_provider_ref: 'key-1', ai_model: 'm-own' }];
      await recordReply('key-1', { ok: false, status: 400 }, 'bot-1', 'm-own');
      expect(raw).toHaveBeenCalledTimes(1);
      // The key's own model, which it follows
      raw.mockClear();
      brickRows = [{ ai_provider_ref: 'key-1', ai_model: null }];
      await recordReply('key-1', { ok: false, status: 400 }, 'bot-1', 'm-key');
      expect(raw).toHaveBeenCalledTimes(1);
      // A report for the model it has since left (a late one) counts for nothing
      raw.mockClear();
      await recordReply('key-1', { ok: false, status: 400 }, 'bot-1', 'm-old');
      brickRows = [{ ai_provider_ref: 'key-1', ai_model: 'm-new' }];
      await recordReply('key-1', { ok: false, status: 400 }, 'bot-1', 'm-own');
      expect(raw).not.toHaveBeenCalled();
    });

    it('a key revoked while the report is counted leaves nothing to count', async () => {
      db.findFirst.mockResolvedValue(row());
      keyRows = [];
      await recordReply('key-1', { ok: false, status: 400 }, 'bot-1', 'm-key');
      expect(query).toHaveBeenCalledTimes(1);
      expect(raw).not.toHaveBeenCalled();
    });

    it('a report with no model never changes a run: it counts for the key\'s health only (a reply served to someone else on a lend-narrowed model, or an older bot server)', async () => {
      db.findFirst.mockResolvedValue(row({ refusedBricks: { 'bot-1': 2 } }));
      await recordReply('key-1', { ok: false, status: 400 }, 'bot-1');
      await recordReply('key-1', { ok: true }, 'bot-1');
      expect(raw).not.toHaveBeenCalled();
      expect(query).not.toHaveBeenCalled();
    });

    it('a report with no bot id counts nothing', async () => {
      db.findFirst.mockResolvedValue(row());
      await recordReply('key-1', { ok: false, status: 400 });
      expect(raw).not.toHaveBeenCalled();
    });

    it('later refusals write no notice and move nothing', async () => {
      db.findFirst.mockResolvedValue(row({ refusedBricks: { 'bot-1': 2 } }));
      for (let i = 0; i < 3; i++) await recordReply('key-1', { ok: false, status: 400 }, 'bot-1', 'm-key');
      expect(notice).not.toHaveBeenCalled();
      expect(db.updateMany).not.toHaveBeenCalled();
      expect(db.update).not.toHaveBeenCalled();
    });

    it('a reply that works for a refused Brick takes only that Brick out of this key\'s row, once it is seen to be on this key (the same checks as a refusal)', async () => {
      db.findFirst.mockResolvedValue(row({ refusedBricks: { 'bot-1': 3, 'bot-2': 1 } }));
      await recordReply('key-1', { ok: true }, 'bot-1', 'm-key');
      expect(raw).toHaveBeenCalledTimes(1);
      expect(sqlOf()).toContain('"refused_bricks" - ?::text[] WHERE "provider_id" = ?');
      expect(raw.mock.calls[0].slice(1)).toEqual([['bot-1', 'run:bot-1'], 'key-1', ['bot-1']]);
      expect(db.updateMany.mock.calls).toEqual([[endsRuns()]]);
      expect(clear).not.toHaveBeenCalled();
    });

    it('a late working reply from a model the Brick has left, or a key it has left, clears nothing of the run it has now', async () => {
      db.findFirst.mockResolvedValue(row({ refusedBricks: { 'bot-1': 3 } }));
      brickRows = [{ ai_provider_ref: 'key-1', ai_model: 'm-new' }];
      await recordReply('key-1', { ok: true }, 'bot-1', 'm-old');
      brickRows = [{ ai_provider_ref: 'key-2', ai_model: null }];
      await recordReply('key-1', { ok: true }, 'bot-1', 'm-key');
      expect(raw).not.toHaveBeenCalled();
      // On the model it was sent on, it does
      brickRows = [{ ai_provider_ref: 'key-1', ai_model: 'm-new' }];
      await recordReply('key-1', { ok: true }, 'bot-1', 'm-new');
      expect(raw).toHaveBeenCalledTimes(1);
    });

    it('a reply that works for a Brick that was never refused changes nothing', async () => {
      db.findFirst.mockResolvedValue(row({ refusedBricks: { 'bot-1': 3 } }));
      await recordReply('key-1', { ok: true }, 'bot-9', 'm-key');
      // The success path always takes the key's lock (no unlocked pre-check), but the write is guarded: it matches nothing for a Brick with no run
      expect(raw).toHaveBeenCalledTimes(1);
      expect(sqlOf()).toContain('jsonb_exists_any("refused_bricks"');
      expect(raw.mock.calls[0].slice(1)).toEqual([['bot-9', 'run:bot-9'], 'key-1', ['bot-9']]);
      expect(db.updateMany.mock.calls).toEqual([[endsRuns()]]);
      expect(clear).not.toHaveBeenCalled();
    });

    it('a working reply with no run changes nothing', async () => {
      db.findFirst.mockResolvedValue(row());
      await recordReply('key-1', { ok: true }, 'bot-1', 'm-key');
      expect(raw).toHaveBeenCalledTimes(1);
      expect(sqlOf()).toContain('jsonb_exists_any("refused_bricks"');
      expect(db.updateMany.mock.calls).toEqual([[endsRuns()]]);
    });

    it('a rejected key is Down at once, not a refusal', async () => {
      db.findFirst.mockResolvedValue(row());
      await recordReply('key-1', { ok: false, rejected: true, status: 400 }, 'bot-1');
      expect(raw).not.toHaveBeenCalled();
      expect(db.updateMany.mock.calls[0][0].data).toMatchObject({ downReason: 'rejected' });
    });

    it('a Down key reports nothing new, as before', async () => {
      db.findFirst.mockResolvedValue(row({ downSince: new Date() }));
      await recordReply('key-1', { ok: false, status: 400 }, 'bot-1');
      expect(raw).not.toHaveBeenCalled();
    });

    it('clearBrickRefusals runs in the transaction it is given (a purge takes the Brick out in the step that deletes it)', async () => {
      const tx = { $executeRaw: jest.fn().mockResolvedValue(1) };
      await clearBrickRefusals('bot-1', tx as never);
      expect(tx.$executeRaw).toHaveBeenCalledTimes(1);
      expect(raw).not.toHaveBeenCalled();
    });

    it('clearBrickRefusals takes one Brick out of every key that has it', async () => {
      await clearBrickRefusals('bot-1');
      expect(sqlOf()).toContain('jsonb_exists("refused_bricks"');
      expect(raw.mock.calls[0].slice(1)).toEqual([['bot-1', 'run:bot-1'], 'bot-1']);
    });

    it('readRefusedBricks keeps only real counts', () => {
      expect(readRefusedBricks({ a: 3, b: 0, c: 'x', d: -1, e: 2.7 })).toEqual({ a: 3, e: 2 });
      expect(readRefusedBricks(null)).toEqual({});
      expect(readRefusedBricks(['a'])).toEqual({});
    });
  });

  describe('isModelRefusal', () => {
    it.each([400, 405, 409, 410, 415, 422, 451])('%s is the provider turning a request down', (status) => expect(isModelRefusal(status)).toBe(true));
    it.each([undefined, 200, 401, 402, 403, 404, 408, 413, 429, 500, 503])('%s is not', (status) => expect(isModelRefusal(status)).toBe(false));
  });

  it.each([429, 408, 500, 503, undefined])('a %s counts, and two in a row mark the key Down', async (status) => {
    db.findFirst.mockResolvedValue(row());
    db.update.mockResolvedValueOnce({ failedReplies: 1 });
    await recordReply('key-1', { ok: false, status });
    expect(db.updateMany).not.toHaveBeenCalled();
    db.update.mockResolvedValueOnce({ failedReplies: 2 });
    await recordReply('key-1', { ok: false, status });
    expect(db.updateMany.mock.calls[0][0].data).toMatchObject({ downReason: 'errors' });
  });

  it('a good reply resets the run of failures', async () => {
    db.findFirst.mockResolvedValue(row({ failedReplies: 1 }));
    await recordReply('key-1', { ok: true });
    expect(db.updateMany).toHaveBeenCalledWith(endsRuns());
  });

  it('a good reply on a healthy key changes nothing', async () => {
    db.findFirst.mockResolvedValue(row());
    await recordReply('key-1', { ok: true });
    expect(db.updateMany.mock.calls).toEqual([[endsRuns()]]);
    expect(db.update).not.toHaveBeenCalled();
  });

  it('ignores reports for a key that is already Down, good or bad', async () => {
    db.findFirst.mockResolvedValue(row({ downSince: new Date() }));
    await recordReply('key-1', { ok: true });
    await recordReply('key-1', { ok: false });
    expect(db.updateMany).not.toHaveBeenCalled();
    expect(db.update).not.toHaveBeenCalled();
  });

  it('ignores a server provider or an id that is not a key', async () => {
    db.findFirst.mockResolvedValue(null);
    await recordReply('deepseek-flash', { ok: false, rejected: true });
    expect(db.findFirst.mock.calls[0][0].where).toEqual({ providerId: 'deepseek-flash', ownerId: { not: null } });
    expect(db.updateMany).not.toHaveBeenCalled();
  });
});

describe('judgeFailedReply', () => {
  it('keeps the old report working: a flag of "rejected" with no status is a rejection', () => {
    expect(judgeFailedReply(undefined, true)).toEqual({ counts: true, down: 'rejected' });
    expect(judgeFailedReply(undefined)).toEqual({ counts: true });
  });
});

describe('checkKey and checkAndRecord', () => {
  it('asks a key with no model list for a chat reply every time, and does not mark it Down for the missing list (#456)', async () => {
    const groq: KeyRow = { ...hosted, settings: { kind: 'groq' }, model: 'llama-3.3-70b' } as KeyRow;
    probe.mockResolvedValue({ ok: false, noList: true, reason: 'other', message: 'Groq doesn’t share a list of its models. Type the model name.' });
    chat.mockResolvedValue({ ok: true });
    expect(await checkKey(groq)).toEqual({ ok: true });
    expect(chat).toHaveBeenCalledTimes(1);
    chat.mockResolvedValue({ ok: false, reason: 'rejected', message: 'Groq didn’t accept this key.' });
    expect(await checkKey(groq)).toMatchObject({ ok: false, reason: 'rejected' });
  });

  it('asks the provider with the saved key and the type it was added as', async () => {
    probe.mockResolvedValue({ ok: true, models: ['m'] });
    expect(await checkKey(hosted)).toEqual({ ok: true });
    expect(probe).toHaveBeenCalledWith({ kind: 'deepseek', address: 'https://api.deepseek.com', apiKey: 'sk-secret' });
  });

  it('asks an own-computer key with no key', async () => {
    probe.mockResolvedValue({ ok: true, models: ['m'] });
    await checkKey(own);
    expect(probe).toHaveBeenCalledWith({ kind: 'lmstudio', address: 'https://lm.example.com', apiKey: undefined });
  });

  it('a rejected key is "rejected", anything else that fails is "stopped"', async () => {
    probe.mockResolvedValueOnce({ ok: false, message: 'no', reason: 'rejected' });
    expect(await checkKey(hosted)).toMatchObject({ ok: false, reason: 'rejected' });
    probe.mockResolvedValueOnce({ ok: false, message: 'no', reason: 'unreachable' });
    expect(await checkKey(hosted)).toMatchObject({ ok: false, reason: 'stopped' });
  });

  it('a provider that is only busy (429) changes nothing: not Down, not Working, only the check time moves', async () => {
    probe.mockResolvedValue({ ok: false, message: 'DeepSeek is busy right now. Try again in a moment.', reason: 'busy' });
    expect(await checkAndRecord(own)).toEqual({ ok: false, busy: true, message: 'DeepSeek is busy right now. Try again in a moment.' });
    expect(notice).not.toHaveBeenCalled();
    expect(clear).not.toHaveBeenCalled();
    expect(db.updateMany).toHaveBeenCalledTimes(1);
    expect(db.updateMany).toHaveBeenCalledWith({ where: checked(own), data: { healthCheckedAt: expect.any(Date) } });
  });

  describe('a key that went Down on failed replies', () => {
    const erred = (key: KeyRow) => downNow(key, { downReason: 'errors', model: 'deepseek-v4-flash' });

    it('is trusted again only when a chat reply from its saved model works, not on the model list alone', async () => {
      probe.mockResolvedValue({ ok: true, models: ['m'] });
      chat.mockResolvedValue({ ok: false, reason: 'other', message: 'DeepSeek lists its models, but a chat call to deepseek-v4-flash failed (404). Check the model.' });
      expect(await checkAndRecord(erred(hosted))).toMatchObject({ ok: false, reason: 'stopped' });
      expect(chat).toHaveBeenCalledWith({ kind: 'deepseek', address: 'https://api.deepseek.com', apiKey: 'sk-secret', model: 'deepseek-v4-flash', maxTokens: 500 });
      expect(clear).not.toHaveBeenCalled();
    });

    it('comes back when chat works', async () => {
      probe.mockResolvedValue({ ok: true, models: ['m'] });
      chat.mockResolvedValue({ ok: true });
      expect(await checkKey(erred(hosted))).toEqual({ ok: true });
    });

    it('stays as it is while chat is only busy', async () => {
      probe.mockResolvedValue({ ok: true, models: ['m'] });
      chat.mockResolvedValue({ ok: false, reason: 'busy', message: 'busy' });
      expect(await checkKey(erred(hosted))).toEqual({ ok: false, busy: true, message: 'busy' });
    });
  });

  describe('the saved model must really answer', () => {
    const withModel = (key: KeyRow, over: Partial<KeyRow> = {}): KeyRow => ({ ...key, model: 'deepseek-v4-flash', ...over });

    it('a Down key for any reason is trusted again only after a chat reply, not on the model list alone', async () => {
      probe.mockResolvedValue({ ok: true, models: ['deepseek-v4-flash'] });
      chat.mockResolvedValue({ ok: true });
      for (const downReason of ['stopped', 'errors', 'credit', 'model', null]) {
        chat.mockClear();
        expect(await checkKey(downNow(withModel(hosted), { downReason }))).toEqual({ ok: true });
        expect(chat).toHaveBeenCalledTimes(1);
      }
    });

    it('a Working key whose model is on the list is not asked to chat, so a check costs nothing', async () => {
      probe.mockResolvedValue({ ok: true, models: ['deepseek-v4-flash'] });
      expect(await checkKey(withModel(hosted))).toEqual({ ok: true });
      expect(chat).not.toHaveBeenCalled();
    });

    const badRequest = { ok: false, reason: 'request', message: 'DeepSeek lists its models, but a chat call to deepseek-v4-flash failed (400). Check the model.' };

    it('a Working key whose model is off the list is not failed by a probe the provider refused as a bad request (400, 413, 422)', async () => {
      probe.mockResolvedValue({ ok: true, models: ['something-else'] });
      chat.mockResolvedValue(badRequest);
      expect(await checkKey(withModel(hosted))).toEqual({ ok: true });
      expect(chat).toHaveBeenCalledTimes(1);
    });

    it('a key Down for credit is asked for a reply as long as its Bricks ask for, the shortest of them', async () => {
      probe.mockResolvedValue({ ok: true, models: ['deepseek-chat'] });
      chat.mockResolvedValue({ ok: true });
      (prisma.bot.findMany as jest.Mock).mockResolvedValue([{ maxReplyTokens: null }, { maxReplyTokens: 4000 }]);
      expect(await checkKey(downNow(withModel(hosted), { downReason: 'credit' }))).toEqual({ ok: true });
      expect(chat).toHaveBeenLastCalledWith(expect.objectContaining({ maxTokens: 4000 }));
      // No Brick on it: the key's own limit
      (prisma.bot.findMany as jest.Mock).mockResolvedValue([]);
      expect(await checkKey(downNow(withModel(hosted), { downReason: 'credit' }))).toEqual({ ok: true });
      expect(chat).toHaveBeenLastCalledWith(expect.objectContaining({ maxTokens: 32000 }));
      // Down for anything else, credit is not the question
      expect(await checkKey(downNow(withModel(hosted), { downReason: 'errors' }))).toEqual({ ok: true });
      expect(chat).toHaveBeenLastCalledWith(expect.objectContaining({ maxTokens: 500 }));
    });

    it('a length refused on the second route is asked again at the usual one too', async () => {
      probe.mockResolvedValue({ ok: true, models: ['deepseek-chat'] });
      (prisma.bot.findMany as jest.Mock).mockResolvedValue([]);
      chat.mockResolvedValueOnce({ ok: false, reason: 'other', badRequest: true, message: 'no' }).mockResolvedValueOnce({ ok: true });
      expect(await checkKey(downNow(withModel(hosted), { downReason: 'credit' }))).toEqual({ ok: true });
      expect(chat.mock.calls.map(([call]) => call.maxTokens)).toEqual([32000, 500]);
    });

    it('a Down key is asked at a normal reply size, and a model that refuses even that leaves it as it is', async () => {
      probe.mockResolvedValue({ ok: true, models: ['something-else'] });
      chat.mockResolvedValue({ ok: true });
      expect(await checkKey(downNow(withModel(hosted), { downReason: 'credit' }))).toEqual({ ok: true });
      // A length the model won't take is asked again at the usual one
      chat.mockClear();
      chat.mockResolvedValueOnce(badRequest).mockResolvedValueOnce({ ok: true });
      expect(await checkKey(downNow(withModel(hosted), { downReason: 'credit' }))).toEqual({ ok: true });
      expect(chat.mock.calls.map(([call]) => call.maxTokens)).toEqual([32000, 500]);
      chat.mockResolvedValue(badRequest);
      expect(await checkKey(downNow(withModel(hosted), { downReason: 'credit' }))).toEqual({ ok: false, busy: true, message: badRequest.message });
      chat.mockResolvedValue({ ok: false, reason: 'other', badRequest: true, message: 'refused on the other route' });
      expect(await checkKey(downNow(withModel(hosted), { downReason: 'credit' }))).toEqual({ ok: false, busy: true, message: 'refused on the other route' });
      // A Working key is still asked the tiny request
      chat.mockClear();
      chat.mockResolvedValue({ ok: true });
      expect(await checkKey(withModel(hosted))).toEqual({ ok: true });
      expect(chat.mock.calls[0][0]).not.toHaveProperty('maxTokens');
    });

    it('a Down key with no saved model has its listed models asked at a normal reply size too', async () => {
      probe.mockResolvedValue({ ok: true, models: ['deepseek-chat'] });
      chat.mockResolvedValue({ ok: true });
      expect(await checkKey(downNow({ ...hosted, model: null }, { downReason: 'errors' }))).toMatchObject({ ok: true });
      expect(chat).toHaveBeenCalledWith(expect.objectContaining({ model: 'deepseek-chat', withTool: true, maxTokens: 500 }));
    });

    it('a key whose provider lists its models to anyone (Vercel AI Gateway) is asked to chat on every check', async () => {
      const vercel: KeyRow = { ...hosted, settings: { kind: 'vercel' }, endpoint: 'https://ai-gateway.vercel.sh/v1', model: 'openai/gpt-4o' };
      probe.mockResolvedValue({ ok: true, models: ['openai/gpt-4o'] });
      chat.mockResolvedValueOnce({ ok: false, reason: 'rejected', message: 'Vercel AI Gateway didn’t accept this key.' });
      expect(await checkKey(vercel)).toMatchObject({ ok: false, reason: 'rejected' });
      chat.mockResolvedValueOnce({ ok: true });
      expect(await checkKey(vercel)).toEqual({ ok: true });
      expect(chat).toHaveBeenCalledTimes(2);
    });

    it('a model that has dropped off the list is asked directly, and the answer decides', async () => {
      probe.mockResolvedValue({ ok: true, models: ['something-else'], facts: {} });
      chat.mockResolvedValueOnce({ ok: true });
      expect(await checkKey(withModel(hosted))).toEqual({ ok: true });
      // Gone, but the provider lists another: that one is asked, and becomes the key's check model when it answers (#575)
      chat.mockResolvedValueOnce({ ok: false, reason: 'gone', message: 'DeepSeek no longer has the model deepseek-v4-flash.' });
      chat.mockResolvedValueOnce({ ok: true });
      expect(await checkKey(withModel(hosted))).toEqual({ ok: true, checkModel: 'something-else', facts: {}, refused: ['deepseek-v4-flash'] });
      expect(chat).toHaveBeenLastCalledWith(expect.objectContaining({ model: 'something-else' }));
      // Neither answers: the key is Down for its model, as before
      chat.mockResolvedValueOnce({ ok: false, reason: 'gone', message: 'DeepSeek no longer has the model deepseek-v4-flash.' });
      chat.mockResolvedValueOnce({ ok: false, reason: 'gone', message: 'DeepSeek no longer has the model something-else.' });
      expect(await checkKey(withModel(hosted))).toMatchObject({ ok: false, reason: 'model' });
    });

    it('a model that only refused the tiny request is never picked on a key out of credit', async () => {
      probe.mockResolvedValue({ ok: true, models: ['all-minilm', 'deepseek-chat', 'qwen3-8b'], facts: {} });
      chat.mockResolvedValueOnce({ ok: false, reason: 'gone', message: 'gone' });
      chat.mockResolvedValueOnce({ ok: false, reason: 'request', message: 'a chat call to all-minilm failed (400).' });
      chat.mockResolvedValueOnce({ ok: false, reason: 'credit', message: 'DeepSeek says this key is out of credit.' });
      chat.mockResolvedValueOnce({ ok: false, reason: 'gone', message: 'gone' });
      expect(await checkKey(withModel(hosted))).toMatchObject({ ok: false, reason: 'credit' });
    });

    it('a gone check model is replaced by the provider’s suggested model when it lists it', async () => {
      probe.mockResolvedValue({ ok: true, models: ['deepseek-chat', 'deepseek-v4-flash'], facts: { 'deepseek-v4-flash': { vision: false } } });
      chat.mockResolvedValueOnce({ ok: false, reason: 'gone', message: 'gone' });
      chat.mockResolvedValueOnce({ ok: true });
      expect(await checkKey({ ...withModel(hosted), model: 'deepseek-v3' })).toEqual({ ok: true, checkModel: 'deepseek-v4-flash', facts: { vision: false }, refused: ['deepseek-v3'] });
    });

    it('a gone check model moves to the first listed model that really replies, past one that doesn’t chat', async () => {
      probe.mockResolvedValue({ ok: true, models: ['all-minilm', 'nomic-text', 'qwen3-8b'], facts: {} });
      chat.mockResolvedValueOnce({ ok: false, reason: 'gone', message: 'gone' });
      chat.mockResolvedValueOnce({ ok: false, reason: 'other', message: 'not a chat model' });
      chat.mockResolvedValueOnce({ ok: false, reason: 'request', message: 'a chat call to nomic-text failed (400).' });
      chat.mockResolvedValueOnce({ ok: true });
      expect(await checkKey(withModel(hosted))).toEqual({ ok: true, checkModel: 'qwen3-8b', facts: {}, refused: ['deepseek-v4-flash'] });
      // Only models that refused a call with a tool in it, as bots send: none becomes the check model, since bots on it
      // couldn't reply either
      chat.mockReset();
      chat.mockResolvedValueOnce({ ok: false, reason: 'gone', message: 'gone' });
      chat.mockResolvedValue({ ok: false, reason: 'request', message: 'a chat call failed (400).' });
      // The check model being gone is what the owner hears, not the others' refusals
      expect(await checkKey(withModel(hosted))).toMatchObject({ ok: false, reason: 'model', message: 'gone' });
      expect(chat).toHaveBeenCalledTimes(4);
    });

    it('a key refused after one model only refused the tiny request is not kept Working on that model', async () => {
      probe.mockResolvedValue({ ok: true, models: ['a', 'b', 'c'], facts: {} });
      chat.mockResolvedValueOnce({ ok: false, reason: 'gone', message: 'gone' });
      chat.mockResolvedValueOnce({ ok: false, reason: 'request', message: 'a chat call to a failed (400).' });
      chat.mockResolvedValueOnce({ ok: false, reason: 'rejected', message: 'DeepSeek didn’t accept this key.' });
      expect(await checkKey(withModel(hosted))).toMatchObject({ ok: false, reason: 'rejected' });
    });

    it('Gemini’s "models/" prefix does not make a listed model look missing', async () => {
      const gemini: KeyRow = { ...hosted, settings: { kind: 'gemini' }, endpoint: 'https://generativelanguage.googleapis.com/v1beta/openai', model: 'gemini-flash-latest' };
      probe.mockResolvedValue({ ok: true, models: ['gemini-flash-latest'] });
      expect(await checkKey(gemini)).toEqual({ ok: true });
      expect(chat).not.toHaveBeenCalled();
      expect(await checkKey({ ...gemini, model: 'models/gemini-flash-latest' })).toEqual({ ok: true });
      expect(chat).not.toHaveBeenCalled();
    });

    it('no credit and a missing model each get their own reason', async () => {
      probe.mockResolvedValue({ ok: true, models: ['deepseek-v4-flash'] });
      chat.mockResolvedValueOnce({ ok: false, reason: 'credit', message: 'out of credit' });
      expect(await checkKey(downNow(withModel(hosted)))).toMatchObject({ ok: false, reason: 'credit' });
      chat.mockResolvedValueOnce({ ok: false, reason: 'rejected', message: 'no' });
      expect(await checkKey(downNow(withModel(hosted)))).toMatchObject({ ok: false, reason: 'rejected' });
    });

    it('a Working key with no saved model is checked by its list as before', async () => {
      probe.mockResolvedValue({ ok: true, models: ['m'] });
      expect(await checkKey(hosted)).toEqual({ ok: true });
      expect(chat).not.toHaveBeenCalled();
    });

    it('a Down key with no saved model is asked on a listed one, and is not given it as its check model', async () => {
      probe.mockResolvedValue({ ok: true, models: ['m'] });
      chat.mockResolvedValue({ ok: true });
      expect(await checkKey(downNow(hosted))).toEqual({ ok: true });
      expect(chat).toHaveBeenCalledWith(expect.objectContaining({ model: 'm', withTool: true }));
    });

    it('a Down key with no saved model is asked first on the model its owner’s Brick is on, however far down the list', async () => {
      probe.mockResolvedValue({ ok: true, models: ['a', 'b', 'c', 'd', 'e'], facts: { a: { tools: true }, b: { tools: true } } });
      (prisma.bot.findMany as jest.Mock).mockResolvedValue(ownBricks('e'));
      chat.mockResolvedValue({ ok: true });
      expect(await checkKey(downNow(hosted))).toEqual({ ok: true });
      expect(chat).toHaveBeenCalledTimes(1);
      expect(chat).toHaveBeenCalledWith(expect.objectContaining({ model: 'e' }));
      expect(prisma.bot.findMany).toHaveBeenCalledWith(expect.objectContaining({ where: { aiProviderRef: 'key-1', deletedAt: null } }));
    });

    it('a check of a key read as Working never brings one back, asked by Check now or by a reply', async () => {
      probe.mockResolvedValue({ ok: true, models: ['deepseek-v4-flash'] });
      chat.mockResolvedValue({ ok: true });
      await checkAndRecord(withModel(hosted));
      expect(db.updateMany.mock.calls.filter(([call]) => call.data.downSince === null)).toHaveLength(0);
    });

    it('a Down key with no saved model keeps one try for the list when its owner’s Bricks name four or more', async () => {
      probe.mockResolvedValue({ ok: true, models: ['a', 'b', 'deepseek-v4-flash'], facts: { a: { tools: true } } });
      (prisma.bot.findMany as jest.Mock).mockResolvedValue(ownBricks('m1', 'm2', 'm3', 'm4'));
      chat.mockResolvedValue({ ok: false, reason: 'gone', message: 'gone' });
      await checkKey(downNow(hosted));
      const asked = chat.mock.calls.map(([call]) => call.model);
      expect(asked.slice(0, 3)).toEqual(['m1', 'm2', 'm3']);
      expect(['a', 'b', 'deepseek-v4-flash']).toContain(asked[3]);
      // ...and the Brick's model that did not fit the first tries is asked before the key is judged
      expect(asked.slice(4)).toEqual(['m4']);
    });

    it('asks every model its owner’s Bricks name over a few checks when they are more than one check can ask', async () => {
      probe.mockResolvedValue({ ok: true, models: [], facts: {} });
      (prisma.bot.findMany as jest.Mock).mockResolvedValue(ownBricks('m1', 'm2', 'm3', 'm4', 'm5'));
      chat.mockResolvedValue({ ok: false, reason: 'gone', message: 'gone' });
      const noted = prisma.$executeRaw as unknown as jest.Mock;
      noted.mockReset().mockResolvedValue(1);
      await checkKey(downNow(hosted));
      expect(chat.mock.calls.map(([call]) => call.model).slice(0, 3)).toEqual(['m1', 'm2', 'm3']);
      // Where the next one starts is kept on the key, so a restart carries on from there
      expect(noted.mock.calls[0].slice(1)).toEqual([3, 'key-1']);
      chat.mockClear();
      await checkKey(downNow(hosted, { settings: { kind: 'deepseek', askedFrom: 3 } }));
      expect(chat.mock.calls.map(([call]) => call.model).slice(0, 3)).toEqual(['m4', 'm5', 'm1']);
    });

    it('asks its owner’s Brick models when the provider’s list is empty, on a Down key with no saved model', async () => {
      probe.mockResolvedValue({ ok: false, empty: true, reason: 'other', message: 'no models' });
      (prisma.bot.findMany as jest.Mock).mockResolvedValue(ownBricks('m1'));
      chat.mockResolvedValue({ ok: true });
      expect(await checkKey(downNow(hosted))).toEqual({ ok: true });
      expect(chat).toHaveBeenCalledWith(expect.objectContaining({ model: 'm1', withTool: true }));
    });

    it('says what the empty list says when no Brick names a model, and when the key has a model of its own', async () => {
      probe.mockResolvedValue({ ok: false, empty: true, reason: 'other', message: 'no models' });
      expect(await checkKey(downNow(hosted))).toEqual({ ok: false, reason: 'stopped', message: 'no models' });
      (prisma.bot.findMany as jest.Mock).mockResolvedValue(ownBricks('m1'));
      expect(await checkKey(downNow(withModel(hosted)))).toEqual({ ok: false, reason: 'stopped', message: 'no models' });
      expect(chat).not.toHaveBeenCalled();
    });

    it('asks a Brick’s own model even when the list says it calls no tools: the reply decides', async () => {
      probe.mockResolvedValue({ ok: true, models: ['m1'], facts: { m1: { tools: false } } });
      (prisma.bot.findMany as jest.Mock).mockResolvedValue(ownBricks('m1'));
      chat.mockResolvedValue({ ok: true });
      expect(await checkKey(downNow(hosted))).toEqual({ ok: true });
      expect(chat).toHaveBeenCalledWith(expect.objectContaining({ model: 'm1' }));
    });

    it.each([
      ['lists no models', { ok: true, models: [], facts: {} }],
      ['has no model list', { ok: false, noList: true, reason: 'other', message: 'no list' }],
    ])('a Down key with no saved model stays Down when its provider %s and no Brick names one', async (_what, listed) => {
      probe.mockResolvedValue(listed);
      expect(await checkKey(downNow(hosted))).toMatchObject({ ok: false, reason: 'stopped' });
      expect(chat).not.toHaveBeenCalled();
    });

    it('a Down key with no saved model stays Down while no listed model replies', async () => {
      probe.mockResolvedValue({ ok: true, models: ['m'] });
      chat.mockResolvedValue({ ok: false, reason: 'credit', message: 'no credit' });
      expect(await checkKey(downNow(hosted))).toEqual({ ok: false, reason: 'credit', message: 'no credit' });
      chat.mockResolvedValue({ ok: false, reason: 'request', message: 'refused' });
      expect(await checkKey(downNow(hosted))).toEqual({ ok: false, busy: true, message: 'refused' });
    });

    it('a failed check on a Down key keeps a better reason, but a rejection, no credit or a missing model replaces it', async () => {
      probe.mockResolvedValue({ ok: true, models: ['deepseek-v4-flash'] });
      db.updateMany.mockResolvedValueOnce({ count: 0 }).mockResolvedValue({ count: 1 });
      chat.mockResolvedValue({ ok: false, reason: 'other', message: 'chat failed' });
      await checkAndRecord(downNow(withModel(hosted), { downReason: 'errors' }));
      expect(db.updateMany).toHaveBeenLastCalledWith({ where: checked(hosted), data: { healthCheckedAt: expect.any(Date) } });
      db.updateMany.mockReset();
      db.updateMany.mockResolvedValueOnce({ count: 0 }).mockResolvedValue({ count: 1 });
      chat.mockResolvedValue({ ok: false, reason: 'gone', message: 'gone' });
      await checkAndRecord(downNow(withModel(hosted), { downReason: 'errors' }));
      expect(db.updateMany).toHaveBeenLastCalledWith({ where: checked(hosted), data: { healthCheckedAt: expect.any(Date), downReason: 'model' } });
    });
  });

  it('a failed check marks a Working key Down', async () => {
    probe.mockResolvedValue({ ok: false, message: 'It didn’t answer.', reason: 'unreachable' });
    expect(await checkAndRecord(own)).toMatchObject({ ok: false });
    expect(notice).toHaveBeenCalledTimes(1);
  });

  it('a passing check brings a Down key back', async () => {
    probe.mockResolvedValue({ ok: true, models: ['m'] });
    chat.mockResolvedValue({ ok: true });
    await checkAndRecord(downNow(own));
    expect(clear).toHaveBeenCalledWith('owner', 'ai-key-down', 'down:key-2:');
  });

  it('a failed check on a key that is already Down only refreshes the check time, with no second notice', async () => {
    probe.mockResolvedValue({ ok: false, message: 'no', reason: 'unreachable' });
    db.updateMany.mockResolvedValueOnce({ count: 0 }).mockResolvedValue({ count: 1 });
    await checkAndRecord(downNow(own));
    expect(notice).not.toHaveBeenCalled();
    expect(db.updateMany).toHaveBeenLastCalledWith({ where: checked(own), data: { healthCheckedAt: expect.any(Date) } });
  });

  it('a failed check never rewrites why a Down key went Down, so a key Down on failed replies keeps needing a chat reply', async () => {
    probe.mockResolvedValue({ ok: true, models: ['m'] });
    chat.mockResolvedValue({ ok: false, reason: 'other', message: 'chat failed' });
    db.updateMany.mockResolvedValueOnce({ count: 0 }).mockResolvedValue({ count: 1 });
    const key = downNow(hosted, { downReason: 'errors', model: 'deepseek-v4-flash' });
    await checkAndRecord(key);
    // The first write is the (refused) attempt to mark it Down; what lands afterwards is only the check time
    expect(db.updateMany).toHaveBeenLastCalledWith({ where: checked(hosted), data: { healthCheckedAt: expect.any(Date) } });
  });

  it('a rejection on a Down key does change why', async () => {
    probe.mockResolvedValue({ ok: false, message: 'no', reason: 'rejected' });
    db.updateMany.mockResolvedValueOnce({ count: 0 }).mockResolvedValue({ count: 1 });
    await checkAndRecord(downNow(hosted, { downReason: 'errors', model: 'm' }));
    expect(db.updateMany).toHaveBeenLastCalledWith({ where: checked(hosted), data: { healthCheckedAt: expect.any(Date), downReason: 'rejected' } });
  });
});

describe('recheckIfDue', () => {
  const now = new Date('2026-10-19T12:10:00Z');
  const minutesAgo = (n: number) => new Date(now.getTime() - n * 60_000);

  it('leaves a Working key alone', async () => {
    expect(await recheckIfDue(hosted, now)).toBe(hosted);
    expect(db.updateMany).not.toHaveBeenCalled();
  });

  it('does not check again inside 5 minutes', async () => {
    const key = downNow(own, { healthCheckedAt: minutesAgo(4) });
    expect(await recheckIfDue(key, now)).toBe(key);
    expect(probe).not.toHaveBeenCalled();
  });

  it('does not check when another request claimed the check first', async () => {
    db.updateMany.mockResolvedValue({ count: 0 });
    const key = downNow(own, { healthCheckedAt: minutesAgo(6) });
    expect(await recheckIfDue(key, now)).toBe(key);
    expect(probe).not.toHaveBeenCalled();
  });

  it('keeps the key as it is when the database fails while claiming the check', async () => {
    db.updateMany.mockRejectedValue(new Error('connection lost'));
    const key = downNow(own, { ifDown: 'stop', healthCheckedAt: minutesAgo(6) });
    expect(await recheckIfDue(key, now)).toBe(key);
    expect(probe).not.toHaveBeenCalled();
  });

  it('keeps the key as it is when the database fails reading it after the check', async () => {
    probe.mockResolvedValue({ ok: true, models: ['m'] });
    db.findUnique.mockRejectedValue(new Error('connection lost'));
    const key = downNow(own, { ifDown: 'stop', healthCheckedAt: minutesAgo(6) });
    expect(await recheckIfDue(key, now)).toBe(key);
  });

  it('with Stop replying it waits for the check and returns the key as it is after', async () => {
    probe.mockResolvedValue({ ok: true, models: ['m'] });
    const key = downNow(own, { ifDown: 'stop', healthCheckedAt: minutesAgo(6) });
    db.findUnique.mockResolvedValue({ ...key, downSince: null });
    const after = await recheckIfDue(key, now);
    expect(after.downSince).toBeNull();
    expect(probe).toHaveBeenCalledTimes(1);
  });

  it('with Stop replying it does not wait longer than the deadline for a provider that hangs, and the check carries on', async () => {
    jest.useFakeTimers();
    try {
      let finish: (value: unknown) => void = () => {};
      probe.mockReturnValue(new Promise((resolve) => (finish = resolve)));
      const key = downNow(own, { ifDown: 'stop', healthCheckedAt: minutesAgo(6) });
      const pending = recheckIfDue(key, now);
      await jest.advanceTimersByTimeAsync(CHECK_WAIT_MS);
      expect(await pending).toBe(key);
      expect(db.findUnique).not.toHaveBeenCalled();
      finish({ ok: true, models: ['m'] });
    } finally {
      jest.useRealTimers();
    }
  });

  it('with Universe AI answering it does not make the reply wait for the check', async () => {
    let finish: (value: unknown) => void = () => {};
    probe.mockReturnValue(new Promise((resolve) => (finish = resolve)));
    const key = downNow(own, { healthCheckedAt: minutesAgo(6) });
    expect(await recheckIfDue(key, now)).toBe(key);
    finish({ ok: true, models: ['m'] });
  });

  it('the wait is five minutes', () => {
    expect(RECHECK_MS).toBe(300_000);
  });
});

describe('health is kept for each model', () => {
  const answering = (working: string) => chat.mockImplementation(async ({ model }: { model: string }) => (model === working ? { ok: true } : { ok: false, reason: 'busy', message: 'busy' }));

  it('two failed replies on one model mark that model alone while another answers, and the key stays Working', async () => {
    const row = { ...hosted, model: 'deepseek-v4-flash', failedReplies: 1, refusedInARow: 0 };
    db.findFirst.mockResolvedValue(row);
    db.findUnique.mockResolvedValue(row);
    db.update.mockResolvedValue({ failedReplies: 2 });
    probe.mockResolvedValue({ ok: true, models: ['deepseek-v4-flash', 'deepseek-v4-pro'], facts: {} });
    answering('deepseek-v4-flash');
    await recordReply('key-1', { ok: false, status: 503 }, undefined, undefined, undefined, { sentModel: 'deepseek-v4-pro' });
    expect(db.updateMany.mock.calls.some(([args]) => args.data.downSince)).toBe(false);
    expect(db.updateMany.mock.calls.some(([args]) => args.data.settings?.refusedModels?.['deepseek-v4-pro'])).toBe(true);
  });

  it('no credit on one model alone asks the check model, and marks only the one that failed', async () => {
    chat.mockResolvedValueOnce({ ok: false, reason: 'credit', status: 402, message: 'no credit' }).mockResolvedValue({ ok: true });
    expect(await checkKey({ ...hosted, model: 'deepseek-v4-flash' }, { askChat: true, sent: 'deepseek-v4-pro' })).toEqual({ ok: true, refused: ['deepseek-v4-pro'], unpaid: ['deepseek-v4-pro'] });
  });

  it('no credit for the check model alone marks it and keeps the owner’s choice; none replying takes the key Down for credit', async () => {
    probe.mockResolvedValue({ ok: true, models: ['deepseek-v4-flash', 'deepseek-v4-pro'], facts: {} });
    const broke = { ok: false, reason: 'credit', status: 402, message: 'no credit' };
    chat.mockResolvedValueOnce(broke).mockResolvedValue({ ok: true });
    expect(await checkKey({ ...hosted, model: 'deepseek-v4-flash' }, { askChat: true })).toEqual({ ok: true, refused: ['deepseek-v4-flash'], standIn: 'deepseek-v4-pro', unpaid: ['deepseek-v4-flash'] });
    chat.mockReset().mockResolvedValue(broke);
    const none = await checkKey({ ...hosted, model: 'deepseek-v4-flash' }, { askChat: true });
    expect(none).toMatchObject({ ok: false, reason: 'credit' });
    expect(none.refused).toBeUndefined();
  });

  describe('a refusal with another model not answering is no verdict on the key', () => {
    const two = { ...hosted, model: 'deepseek-v4-flash' };
    const broke = { ok: false, reason: 'credit', status: 402, message: 'no credit' };
    const forbidden = { ok: false, reason: 'rejected', status: 403, message: 'DeepSeek rejected it.' };
    const failing = { ok: false, reason: 'unreachable', status: 500, message: 'server error' };
    const gone = { ok: false, reason: 'gone', status: 404, message: 'gone' };
    const timeout = { ok: false, reason: 'unreachable', message: 'no answer' };
    const says = (flash: unknown, pro: unknown) => chat.mockImplementation(async ({ model }: { model: string }) => (model === 'deepseek-v4-flash' ? flash : pro));
    beforeEach(() => probe.mockResolvedValue({ ok: true, models: ['deepseek-v4-flash', 'deepseek-v4-pro'], facts: {} }));

    it('no credit for the check model and a server error from the other leaves the key as it is', async () => {
      says(broke, failing);
      const result = await checkKey(two, { askChat: true });
      expect(result).toMatchObject({ ok: false, busy: true });
      expect(result.refused).toBeUndefined();
    });

    it.each([['refused', forbidden], ['gone', gone]])('a %s check model and a server error from the other marks it and leaves the key as it is', async (_name, first) => {
      says(first, failing);
      expect(await checkKey(two, { askChat: true })).toMatchObject({ ok: false, busy: true, refused: ['deepseek-v4-flash'] });
    });

    it.each([['server error', failing], ['timeout', timeout]])('a refused reply on one model and a %s from the check model leaves the key as it is', async (_name, check) => {
      says(check, forbidden);
      expect(await checkKey(two, { askChat: true, sent: 'deepseek-v4-pro' })).toMatchObject({ ok: false, busy: true, refused: ['deepseek-v4-pro'] });
      says(check, broke);
      const unpaid = await checkKey(two, { askChat: true, sent: 'deepseek-v4-pro' });
      expect(unpaid).toMatchObject({ ok: false, busy: true });
      expect(unpaid.refused).toBeUndefined();
    });

    it('the same with no check model saved', async () => {
      says(failing, forbidden);
      expect(await checkKey({ ...two, model: null }, { askChat: true, sent: 'deepseek-v4-pro' })).toMatchObject({ ok: false, busy: true, refused: ['deepseek-v4-pro'] });
    });

    it('with nothing refused, a provider that only gives server errors is still Down as stopped', async () => {
      says(failing, failing);
      expect(await checkKey(two, { askChat: true })).toMatchObject({ ok: false, reason: 'stopped' });
      expect(await checkKey({ ...two, model: null }, { askChat: true })).toMatchObject({ ok: false, reason: 'stopped' });
    });

    it('a marked model that fails holds nothing up, and no credit on every model is still the account’s', async () => {
      says(broke, failing);
      const marked = { ...two, settings: { kind: 'deepseek', refusedModels: { 'deepseek-v4-pro': '2026-12-25T00:00:00.000Z' } } };
      expect(await checkKey(marked, { askChat: true })).toMatchObject({ ok: false, reason: 'credit' });
      says(broke, broke);
      expect(await checkKey(two, { askChat: true })).toMatchObject({ ok: false, reason: 'credit' });
    });
  });

  it('a Down key whose check model turns the test down comes back when another replies, with the choice unchanged', async () => {
    probe.mockResolvedValue({ ok: true, models: ['deepseek-v4-flash', 'deepseek-v4-pro'], facts: {} });
    chat.mockResolvedValueOnce({ ok: false, reason: 'request', message: 'no' }).mockResolvedValue({ ok: true });
    expect(await checkKey({ ...hosted, model: 'deepseek-v4-flash', downSince: new Date('2026-12-25T00:00:00.000Z') })).toEqual({ ok: true, refused: ['deepseek-v4-flash'], standIn: 'deepseek-v4-pro' });
  });

  /** A Working key one failure into a run, with two listed models; `working` are the ones that answer a tiny request. */
  let runs = 0;
  const failing = (failures: number, working: string[], onModel = failures) => {
    // A run of its own each time: one run asks about a model only once in a while
    const failedRun = `run-${++runs}`;
    (prisma.$queryRaw as unknown as jest.Mock).mockReset().mockResolvedValue([{ n: onModel }]);
    const row = { ...hosted, model: 'deepseek-v4-flash', failedReplies: failures - 1, refusedInARow: 0, failedRun };
    db.findFirst.mockResolvedValue(row);
    db.findUnique.mockResolvedValue(row);
    db.update.mockResolvedValue({ failedReplies: failures, failedRun });
    probe.mockResolvedValue({ ok: true, models: ['deepseek-v4-flash', 'deepseek-v4-pro'], facts: {} });
    chat.mockImplementation(async ({ model }: { model: string }) => (working.includes(model) ? { ok: true } : { ok: false, reason: 'busy', message: 'busy' }));
  };
  const writes = () => db.updateMany.mock.calls.map(([args]) => args.data);

  it('passing failures on the owner’s own model mark it and never replace it', async () => {
    failing(2, ['deepseek-v4-pro']);
    await recordReply('key-1', { ok: false, status: 503 }, undefined, undefined, undefined, { sentModel: 'deepseek-v4-flash' });
    expect(writes().some((data) => data.settings?.refusedModels?.['deepseek-v4-flash'])).toBe(true);
    expect(writes().some((data) => data.model || data.downSince)).toBe(false);
  });

  it('a model that answers when asked is left alone on two failures, and marked after five', async () => {
    failing(2, ['deepseek-v4-flash', 'deepseek-v4-pro']);
    await recordReply('key-1', { ok: false, status: 503 }, undefined, undefined, undefined, { sentModel: 'deepseek-v4-pro' });
    expect(writes().some((data) => data.settings || data.downSince)).toBe(false);
    failing(5, ['deepseek-v4-flash', 'deepseek-v4-pro']);
    await recordReply('key-1', { ok: false, status: 503 }, undefined, undefined, undefined, { sentModel: 'deepseek-v4-pro' });
    expect(writes().some((data) => data.settings?.refusedModels?.['deepseek-v4-pro'])).toBe(true);
  });

  it('a run mixed over two models is not taken as one model’s: the one that failed once is left alone while it answers', async () => {
    failing(5, ['deepseek-v4-flash', 'deepseek-v4-pro'], 1);
    await recordReply('key-1', { ok: false, status: 503 }, undefined, undefined, undefined, { sentModel: 'deepseek-v4-pro' });
    expect(writes().some((data) => data.settings || data.downSince)).toBe(false);
  });

  it('failures reported together ask once', async () => {
    failing(2, ['deepseek-v4-flash']);
    await Promise.all([1, 2, 3].map(() => recordReply('key-1', { ok: false, status: 503 }, undefined, undefined, undefined, { sentModel: 'deepseek-v4-pro' })));
    expect(probe).toHaveBeenCalledTimes(1);
  });

  it('failures that keep coming in one run ask about a model once, and once more when there are enough of them', async () => {
    failing(2, ['deepseek-v4-flash', 'deepseek-v4-pro']);
    const fail = () => recordReply('key-1', { ok: false, status: 503 }, undefined, undefined, undefined, { sentModel: 'deepseek-v4-pro' });
    await fail();
    await fail();
    await fail();
    expect(chat).toHaveBeenCalledTimes(1);
    expect(probe).toHaveBeenCalledTimes(1);
    expect(writes().some((data) => data.downSince || data.settings?.refusedModels)).toBe(false);
    // Five on this model: its replies are the proof, so it is judged again
    (prisma.$queryRaw as unknown as jest.Mock).mockResolvedValue([{ n: 5 }]);
    await fail();
    expect(probe).toHaveBeenCalledTimes(2);
    expect(writes().some((data) => data.settings?.refusedModels?.['deepseek-v4-pro'])).toBe(true);
  });

  const lent: KeyRow = { ...hosted, model: 'deepseek-v4-flash' };
  const forbidden = { ok: false, reason: 'rejected', status: 403, message: 'DeepSeek rejected it.' };
  beforeEach(() => probe.mockResolvedValue({ ok: true, models: ['deepseek-v4-flash', 'deepseek-v4-pro'], facts: {} }));

  it('asks the model that failed, not only the check model: refused alone, it is marked and the key stays Working', async () => {
    chat.mockResolvedValueOnce(forbidden).mockResolvedValue({ ok: true });
    expect(await checkKey(lent, { askChat: true, sent: 'deepseek-v4-pro' })).toEqual({ ok: true, refused: ['deepseek-v4-pro'] });
    expect(chat.mock.calls.map((call) => call[0].model)).toEqual(['deepseek-v4-pro', 'deepseek-v4-flash']);
  });

  it('a model that answers marks nothing: the refused reply was about that message', async () => {
    chat.mockResolvedValue({ ok: true });
    expect(await checkKey(lent, { askChat: true, sent: 'deepseek-v4-pro' })).toEqual({ ok: true });
    expect(chat).toHaveBeenCalledTimes(1);
  });

  it('a key that is rejected or out of credit is the key’s, whichever model was asked', async () => {
    for (const [reason, status] of [['rejected', 401], ['credit', 402]] as const) {
      chat.mockReset().mockResolvedValue({ ok: false, reason, status, message: 'no' });
      const result = await checkKey(lent, { askChat: true, sent: 'deepseek-v4-pro' });
      expect(result).toMatchObject({ ok: false, reason });
      expect(result.refused).toBeUndefined();
    }
  });

  it('a check model refused on its own moves the check to a model that answers, and stays marked', async () => {
    chat.mockResolvedValueOnce(forbidden).mockResolvedValue({ ok: true });
    expect(await checkKey(lent, { askChat: true, sent: 'deepseek-v4-flash' })).toMatchObject({ ok: true, checkModel: 'deepseek-v4-pro', refused: ['deepseek-v4-flash'] });
  });

  it('a gone check model replaced by another is marked too, so a lend without the new one never falls back to it', async () => {
    probe.mockResolvedValue({ ok: true, models: ['deepseek-v4-pro', 'deepseek-chat'], facts: {} });
    chat.mockResolvedValueOnce({ ok: false, reason: 'gone', message: 'gone' }).mockResolvedValue({ ok: true });
    const down = { ...lent, downSince: new Date('2026-12-25T00:00:00.000Z') };
    expect(await checkKey(down)).toMatchObject({ ok: true, checkModel: 'deepseek-v4-pro', refused: ['deepseek-v4-flash'] });
    const after = { ...down, model: 'deepseek-v4-pro', settings: { kind: 'deepseek', refusedModels: { 'deepseek-v4-flash': '2026-12-25T00:00:00.000Z' } } };
    expect(servedModel({ aiModel: null }, after, ['deepseek-v4-flash', 'deepseek-chat'])).toBe('deepseek-chat');
  });

  it('when no model answers, the key is Down', async () => {
    chat.mockResolvedValue(forbidden);
    expect(await checkKey(lent, { askChat: true, sent: 'deepseek-v4-pro' })).toMatchObject({ ok: false, reason: 'rejected', refused: ['deepseek-v4-flash', 'deepseek-v4-pro'] });
  });

  it('a reply that works on a marked model clears its mark; a missing model already marked counts nothing', async () => {
    const marked = { ...lent, settings: { kind: 'deepseek', refusedModels: { 'deepseek-v4-pro': '2026-12-25T00:00:00.000Z' } }, failedReplies: 0, refusedInARow: 0 };
    db.findFirst.mockResolvedValue(marked);
    db.findUnique.mockResolvedValue(marked);
    chat.mockResolvedValue({ ok: true });
    // A report naming a model this Brick can't be served spends nothing on the owner's key
    await recordReply('key-1', { ok: true }, 'bot-1', undefined, undefined, { sentModel: 'deepseek-v4-pro' });
    expect(chat).not.toHaveBeenCalled();
    (prisma.bot.findUnique as jest.Mock).mockResolvedValue({ id: 'bot-1', createdById: 'owner', roomId: null, ownerId: 'owner', deletedAt: null, aiProviderRef: 'key-1', aiModel: 'deepseek-v4-pro' });
    await recordReply('key-1', { ok: true }, 'bot-1', undefined, undefined, { sentModel: 'deepseek-v4-pro' });
    expect(db.updateMany.mock.calls.at(-1)?.[0].data.settings).toEqual({ kind: 'deepseek' });
    // ...and the model is asked at most once in the wait, however many replies name it
    await recordReply('key-1', { ok: true }, 'bot-1', undefined, undefined, { sentModel: 'deepseek-v4-pro' });
    expect(chat).toHaveBeenCalledTimes(1);
    db.updateMany.mockClear();
    (moveBotOffGoneModel as jest.Mock).mockReset();
    await recordReply('key-1', { ok: false, status: 404 }, 'bot-1', undefined, undefined, { sentModel: 'deepseek-v4-pro' });
    expect(moveBotOffGoneModel).not.toHaveBeenCalled();
    expect(db.updateMany).not.toHaveBeenCalled();
  });

  it('counts a failure on the stand-in a Brick is served, and none on one its lend leaves out', async () => {
    const stood = { ...lent, settings: { kind: 'deepseek', refusedModels: { 'deepseek-v4-flash': '2026-12-25T00:00:00.000Z' }, standIn: 'deepseek-chat' }, failedReplies: 0, refusedInARow: 0 };
    db.findFirst.mockResolvedValue(stood);
    db.findUnique.mockResolvedValue(stood);
    db.update.mockResolvedValue({ failedReplies: 1 });
    await recordReply('key-1', { ok: false, status: 503 }, 'bot-1', undefined, undefined, { sentModel: 'deepseek-chat' });
    expect(db.update).toHaveBeenCalledTimes(1);
    // A room bot under a lend without the stand-in is never served it, so its report of it counts nothing
    db.update.mockClear();
    (prisma.bot.findUnique as jest.Mock).mockResolvedValue({ id: 'bot-1', createdById: 'owner', roomId: 'room-1', ownerId: null, deletedAt: null, aiProviderRef: 'key-1', aiModel: null });
    Object.assign(prisma, { room: { findUnique: jest.fn(async () => ({ world: { universeId: 'u1' } })) } });
    Object.assign(prisma.aiKeyLend, { findUnique: jest.fn(async () => ({ models: ['deepseek-v4-pro'] })) });
    await recordReply('key-1', { ok: false, status: 503 }, 'bot-1', undefined, undefined, { sentModel: 'deepseek-chat' });
    expect(db.update).not.toHaveBeenCalled();
  });

  it('a recheck whose held time was taken over writes nothing of what it found', async () => {
    const down = { ...lent, downSince: new Date('2026-12-25T00:00:00.000Z') };
    const held = { at: new Date('2026-12-26T09:00:00.000Z') };
    db.findFirst.mockResolvedValue(down);
    db.findUnique.mockResolvedValue(down);
    chat.mockResolvedValue({ ok: false, reason: 'credit', message: 'no credit' });
    db.updateMany.mockResolvedValue({ count: 0 });
    await checkAndRecord(down, { held });
    // Every write of the result is held to the stamp this check holds
    const writes = db.updateMany.mock.calls.map((call) => call[0]).filter((write) => 'downReason' in write.data || write.data.downSince !== undefined || write.data.settings);
    expect(writes.length).toBeGreaterThan(0);
    for (const write of writes) expect(write.where.healthCheckedAt).toEqual(held.at);
  });

  it('a report from before the key’s address or secret was edited counts for nothing', async () => {
    db.findFirst.mockResolvedValue({ ...lent, failedReplies: 1, refusedInARow: 0 });
    await recordReply('key-1', { ok: false, rejected: true }, 'bot-1', undefined, undefined, { keyVersion: keyVersionOf({ ...lent, apiKeyEncrypted: 'enc:old' }) });
    expect(db.updateMany).not.toHaveBeenCalled();
    expect(chat).not.toHaveBeenCalled();
  });
});
