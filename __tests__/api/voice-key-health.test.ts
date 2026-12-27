/**
 * Is a person's voice key working (#749): the bot server tells Orbit how each call went, a key the provider turns away is Down
 * and its bots reply in text, it is tried again at most every 5 minutes when a bot needs it, and its owner can ask for a
 * try now. The server's own providers have no health. Nothing here calls a provider. The database is a small in-memory stand-in.
 */
import { NextRequest } from 'next/server';
import { POST as report } from '@/app/api/voice/providers/[id]/health/route';
import { POST as check } from '@/app/api/me/voice-keys/[id]/check/route';
import { getSessionUser } from '@/lib/auth-session';
import { effectiveBotVoice } from '@/lib/bot-voice';
import { prisma } from '@/lib/db';
import { startOfMonth } from '@/lib/ai-keys';
import { claimVoiceKeyTry, reportVoiceKeyCall } from '@/lib/voice-key-health';
import { voiceKeyVersion } from '@/lib/voice-key-version';
import { REFUSED_IN_A_ROW_TO_DOWN } from '@/lib/ai-key-health';
import { voiceProviderTable, type ProviderRow } from '../helpers/voice-provider-rows';

jest.mock('@sentry/nextjs', () => ({ captureException: jest.fn() }));
jest.mock('@/lib/encryption', () => ({ decryptApiKey: () => 'sk-voice', encryptApiKey: (value: string) => value }));
jest.mock('@/lib/auth-session', () => ({ getSessionUser: jest.fn() }));
jest.mock('@/lib/db', () => ({ prisma: {} }));
jest.mock('@/lib/bot-voice', () => ({ ...jest.requireActual('@/lib/bot-voice'), effectiveBotVoice: jest.fn() }));
jest.mock('@/lib/voice-keys', () => ({
  ...jest.requireActual('@/lib/voice-keys'),
  voiceKeyCompanies: async () => [],
}));

let rows: ProviderRow[];
/** Voice replies counted so far, by "provider:bot:month" (a tiny stand-in for the usage table). */
let usage: Map<string, number>;
const usageUpsert = jest.fn(async ({ where, update }: { where: { providerId_botId_month: { providerId: string; botId: string; month: Date } }; update: { replies: { increment: number } } }) => {
  const { providerId, botId, month } = where.providerId_botId_month;
  const name = `${providerId}:${botId}:${month.toISOString().slice(0, 10)}`;
  usage.set(name, (usage.get(name) ?? 0) + update.replies.increment);
});

const row = (changes: ProviderRow = {}): ProviderRow => ({
  id: 'k1',
  ownerId: 'u-ana',
  adapter: 'elevenlabs',
  name: 'My ElevenLabs',
  recognition: false,
  speech: true,
  apiKeyLast4: '9f2a',
  models: [],
  createdAt: new Date('2026-10-30T10:00:00Z'),
  downSince: null,
  downReason: null,
  downPart: null,
  downEachSince: null,
  downReasonRecognition: null,
  downReasonSpeech: null,
  recoveredRecognition: 0,
  recoveredSpeech: 0,
  failedRecognition: 0,
  failedSpeech: 0,
  refusedRecognition: 0,
  refusedSpeech: 0,
  refusedRecognitionAt: null,
  refusedSpeechAt: null,
  checkClaim: null,
  healthCheckedAt: null,
  apiKeyEncrypted: 'enc',
  endpoint: null,
  region: null,
  lends: [],
  ...changes,
});

const asGame = { Authorization: 'Bearer service-secret' };
/** What the bot server reports for a call: speaking, unless a test says otherwise. */
const call = (outcome: Record<string, unknown>, part: 'speech' | 'recognition' = 'speech', id = 'k1') => send(report, { part, ...(outcome.ok === false ? { botId: 'b1' } : {}), ...outcome }, asGame, id);
/** The bot a failed report names speaks with the key `id` for both jobs, unless a test says otherwise. */
const speaksWithKey = (id: string, speaks = true) => (effectiveBotVoice as jest.Mock).mockResolvedValue({ speaks, profile: { recognition: { providerId: id }, speech: { providerId: id } } });
const send = (route: typeof report | typeof check, body?: unknown, headers: Record<string, string> = asGame, id = 'k1') =>
  route(new NextRequest('http://localhost:3333/api/x', { method: 'POST', headers: { 'Content-Type': 'application/json', ...headers }, body: body === undefined ? undefined : JSON.stringify(body) }), {
    params: Promise.resolve({ id }),
  });
const at = (minutes: number) => new Date(Date.UTC(2026, 9, 30, 11, minutes));
const THEN = at(0);

let transactions: Promise<unknown>;

beforeEach(() => {
  transactions = Promise.resolve();
  process.env.BOT_SERVICE_TOKEN = 'service-secret';
  rows = [row(), row({ id: 'server', ownerId: null })];
  usage = new Map();
  usageUpsert.mockClear();
  speaksWithKey('k1');
  const table = voiceProviderTable(() => rows);
  Object.assign(prisma, {
    voiceProvider: { ...table, findMany: async ({ where }: { where: { ownerId: string } }) => rows.filter((r) => r.ownerId === where.ownerId) },
    voiceKeyUsage: { findMany: async () => [], upsert: usageUpsert },
    // One at a time, as the held row makes them in the database
    $transaction: async (work: (tx: unknown) => unknown) => {
      const run = transactions.then(() => work(prisma));
      transactions = run.then(() => undefined, () => undefined);
      return run;
    },
    bot: { findMany: async () => [] },
    botVoiceRevision: { findMany: async () => [] },
  });
  (getSessionUser as jest.Mock).mockReset().mockResolvedValue({ id: 'u-ana', email: 'ana@example.com' });
  jest.spyOn(console, 'error').mockImplementation(() => undefined);
  // No test reaches a real company: one that answers nothing of its own gets a plain yes about the key
  jest.spyOn(global, 'fetch').mockImplementation(async () => new Response('{}', { status: 200 }));
});
afterEach(() => jest.restoreAllMocks());

describe('what the bot server reports', () => {
  it('is for the bot server only, and well formed', async () => {
    expect((await send(report, { part: 'speech', ok: true }, {})).status).toBe(401);
    expect((await send(report, { part: 'speech', ok: true }, { Authorization: 'Bearer wrong' })).status).toBe(401);
    for (const body of [undefined, {}, { ok: true }, { part: 'music', ok: true }, { part: 'speech', ok: 'yes' }, { part: 'speech', ok: false, status: 99 }, { part: 'speech', ok: true, status: 200 }, { part: 'speech', ok: false, extra: 1 }]) {
      expect((await send(report, body)).status).toBe(400);
    }
  });

  it('says "not found" for a server provider and for a key that isn\'t there', async () => {
    expect((await call({ ok: false, status: 402 }, 'speech', 'server')).status).toBe(404);
    expect((await call({ ok: false, status: 402 }, 'speech', 'nope')).status).toBe(404);
    expect(rows[1].downSince).toBeNull();
  });

  // What the bot server really sends for a failed call names the bot
  it('takes a failed report that names the bot', async () => {
    const response = await call({ ok: false, status: 401, rejected: true, botId: 'b1' });
    expect(response.status).toBe(200);
    expect(rows[0]).toMatchObject({ downReason: 'rejected' });
  });

  it.each([
    [401, 'rejected'],
  ])('marks a key Down at once for a %s, with the reason', async (status, reason) => {
    const response = await call({ ok: false, status });
    expect(response.status).toBe(200);
    expect(await response.json()).toMatchObject({ status: 'down', downReason: reason });
    expect(rows[0]).toMatchObject({ downPart: null });
    expect(rows[0].downSince).toBeInstanceOf(Date);
  });

  describe('a 402 or 403, which may be about the words of one call', () => {
    const asked = (status: number) => jest.spyOn(global, 'fetch').mockImplementation(async () => new Response('{}', { status }));
    it('has the company asked only for a bot that is named and speaks with the key', async () => {
      const fetched = asked(401);
      await call({ ok: false, status: 403, botId: undefined });
      speaksWithKey('another');
      await call({ ok: false, status: 403 });
      speaksWithKey('k1', false);
      await call({ ok: false, status: 403 });
      expect(fetched).not.toHaveBeenCalled();
      // The refusals are counted all the same
      expect(rows[0]).toMatchObject({ downSince: null, refusedSpeech: 3 });
    });

    it('leaves the key Working, and counts nothing, when its company still takes the key', async () => {
      const fetched = asked(200);
      expect(await (await call({ ok: false, status: 403, rejected: true })).json()).toMatchObject({ status: 'working' });
      expect(fetched).toHaveBeenCalledTimes(1);
      expect(rows[0]).toMatchObject({ failedSpeech: 0, downSince: null });
    });

    it('marks the key Down as "rejected" when its company turns the key away', async () => {
      asked(401);
      expect(await (await call({ ok: false, status: 403, rejected: true })).json()).toMatchObject({ status: 'down', downReason: 'rejected' });
    });

    it('leaves the key Working when its company gives no answer about it', async () => {
      asked(503);
      expect(await (await call({ ok: false, status: 403, rejected: true })).json()).toMatchObject({ status: 'working' });
    });

    it('asks the company at most once in five minutes', async () => {
      const fetched = asked(200);
      await reportVoiceKeyCall('k1', 'speech', { ok: false, status: 403 }, at(0));
      await reportVoiceKeyCall('k1', 'speech', { ok: false, status: 403 }, at(4));
      expect(fetched).toHaveBeenCalledTimes(1);
      await reportVoiceKeyCall('k1', 'speech', { ok: false, status: 403 }, at(6));
      expect(fetched).toHaveBeenCalledTimes(2);
    });

    it.each([
      [403, 'errors'],
      [402, 'credit'],
    ])('marks the key Down after several %ss in a row that the free call did not explain, as "%s"', async (status, reason) => {
      asked(200);
      for (let n = 1; n < REFUSED_IN_A_ROW_TO_DOWN; n++) await reportVoiceKeyCall('k1', 'speech', { ok: false, status }, at(n));
      expect(rows[0].downSince).toBeNull();
      await reportVoiceKeyCall('k1', 'speech', { ok: false, status }, at(9));
      expect(rows[0]).toMatchObject({ downReason: reason, downPart: 'speech' });
    });

    it('starts the run again when that job works, not when only the other job does', async () => {
      asked(200);
      const refuse = () => reportVoiceKeyCall('k1', 'speech', { ok: false, status: 403 }, at(1));
      for (let n = 1; n < REFUSED_IN_A_ROW_TO_DOWN; n++) await refuse();
      await call({ ok: true }, 'speech');
      for (let n = 1; n < REFUSED_IN_A_ROW_TO_DOWN; n++) await refuse();
      await call({ ok: true }, 'recognition');
      expect(rows[0].downSince).toBeNull();
      await refuse();
      expect(rows[0].downSince).toBeInstanceOf(Date);
    });

    it('does not mark a key Down for what the company said about the key it replaced', async () => {
      jest.spyOn(global, 'fetch').mockImplementation(async () => {
        rows[0].apiKeyEncrypted = 'enc-new';
        return new Response('{}', { status: 401 });
      });
      await call({ ok: false, status: 403 });
      expect(rows[0].downSince).toBeNull();
    });

    it('answers with the health as it was read when the last read fails, so a counted refusal is not sent and counted again', async () => {
      jest.spyOn(global, 'fetch').mockResolvedValue(new Response('{}', { status: 200 }));
      const table = (prisma as unknown as { voiceProvider: { findUnique: (args: unknown) => Promise<unknown> } }).voiceProvider;
      jest.spyOn(table, 'findUnique').mockRejectedValue(new Error('db went away'));
      await expect(reportVoiceKeyCall('k1', 'speech', { ok: false, status: 403 }, at(1))).resolves.toMatchObject({ status: 'working' });
      expect(rows[0].refusedSpeech).toBe(1);
    });

    it('counts nothing for a call made before the key was edited: the version served with it no longer matches', async () => {
      await reportVoiceKeyCall('k1', 'speech', { ok: false, status: 403, keyVersion: 'before-the-edit' }, at(1));
      expect(rows[0]).toMatchObject({ downSince: null, refusedSpeech: 0 });
      await reportVoiceKeyCall('k1', 'speech', { ok: false, status: 401, keyVersion: 'before-the-edit' }, at(1));
      expect(rows[0].downSince).toBeNull();
      await reportVoiceKeyCall('k1', 'speech', { ok: false, status: 401, keyVersion: voiceKeyVersion(rows[0] as never) }, at(2));
      expect(rows[0].downSince).toEqual(at(2));
    });

    it('leaves a key Working that went Down and came back while its company was asked', async () => {
      jest.spyOn(global, 'fetch').mockImplementationOnce(async () => {
        await reportVoiceKeyCall('k1', 'speech', { ok: false, status: 401 }, at(2));
        expect(rows[0].downSince).toEqual(at(2));
        await reportVoiceKeyCall('k1', 'speech', { ok: true }, at(3));
        return new Response('{}', { status: 401 });
      });
      await reportVoiceKeyCall('k1', 'speech', { ok: false, status: 403 }, at(1));
      expect(rows[0]).toMatchObject({ downSince: null, downReason: null });
    });

    it('does not put a refusal back into the run when the job works while its company is asked', async () => {
      jest.spyOn(global, 'fetch').mockImplementationOnce(async () => {
        await reportVoiceKeyCall('k1', 'speech', { ok: true }, at(0));
        return new Response('{}', { status: 200 });
      });
      for (let n = 1; n < REFUSED_IN_A_ROW_TO_DOWN; n++) await reportVoiceKeyCall('k1', 'speech', { ok: false, status: 402 }, at(1));
      await reportVoiceKeyCall('k1', 'speech', { ok: false, status: 402 }, at(2));
      expect(rows[0].downSince).toBeNull();
    });

    it('leaves a key Working when a call worked and another was refused while its company was asked', async () => {
      jest.spyOn(global, 'fetch').mockImplementationOnce(async () => {
        await reportVoiceKeyCall('k1', 'speech', { ok: true }, at(2));
        await reportVoiceKeyCall('k1', 'speech', { ok: false, status: 403 }, at(3));
        return new Response('{}', { status: 401 });
      });
      await reportVoiceKeyCall('k1', 'speech', { ok: false, status: 403 }, at(1));
      expect(rows[0]).toMatchObject({ downSince: null, refusedSpeech: 1 });
    });

    it('drops the check’s answer after a call that worked, even when all of it happens in one instant', async () => {
      jest.spyOn(global, 'fetch').mockImplementationOnce(async () => {
        await reportVoiceKeyCall('k1', 'speech', { ok: true }, at(1));
        await reportVoiceKeyCall('k1', 'speech', { ok: false, status: 403 }, at(1));
        return new Response('{}', { status: 401 });
      });
      await reportVoiceKeyCall('k1', 'speech', { ok: false, status: 403 }, at(1));
      expect(rows[0]).toMatchObject({ downSince: null, refusedSpeech: 1 });
    });

    it('starts a run left from days ago over, rather than adding to it', async () => {
      asked(200);
      rows[0] = row({ refusedSpeech: REFUSED_IN_A_ROW_TO_DOWN - 1, checkClaim: 'old', healthCheckedAt: new Date(THEN.getTime() - 2 * 24 * 60 * 60_000) });
      await reportVoiceKeyCall('k1', 'speech', { ok: false, status: 402 }, at(1));
      expect(rows[0]).toMatchObject({ downSince: null, refusedSpeech: 1 });
    });

    it('starts it over once, so refusals that no check can be made for still add up', async () => {
      asked(200);
      rows[0] = row({ healthCheckedAt: new Date(THEN.getTime() - 2 * 24 * 60 * 60_000) });
      for (let i = 0; i < 2; i += 1) await reportVoiceKeyCall('k1', 'speech', { ok: false, status: 402 }, at(1), async () => false);
      expect(rows[0]).toMatchObject({ downSince: null, refusedSpeech: 2 });
    });

    it('does not add up refusals days apart when no check was ever made for them', async () => {
      await reportVoiceKeyCall('k1', 'speech', { ok: false, status: 402 }, at(1), async () => false);
      await reportVoiceKeyCall('k1', 'speech', { ok: false, status: 402 }, new Date(at(1).getTime() + 2 * 24 * 60 * 60_000), async () => false);
      expect(rows[0]).toMatchObject({ downSince: null, refusedSpeech: 1 });
    });

    it('counts refusals of the job still served while the key is Down for the other, and then takes the whole key Down', async () => {
      rows[0] = row({ downSince: at(0), downReason: 'errors', downPart: 'recognition' });
      for (let n = 1; n < REFUSED_IN_A_ROW_TO_DOWN; n++) await reportVoiceKeyCall('k1', 'speech', { ok: false, status: 403 }, at(n));
      expect(rows[0]).toMatchObject({ downPart: 'recognition', refusedSpeech: REFUSED_IN_A_ROW_TO_DOWN - 1 });
      await reportVoiceKeyCall('k1', 'speech', { ok: false, status: 402 }, at(8));
      expect(rows[0]).toMatchObject({ downSince: at(0), downPart: null, downEachSince: at(0), downReason: 'credit' });
      // One job works again: the key stays Down for the other, until that one works too
      await reportVoiceKeyCall('k1', 'speech', { ok: true }, at(9));
      expect(rows[0]).toMatchObject({ downSince: at(0), downPart: 'recognition' });
      await reportVoiceKeyCall('k1', 'recognition', { ok: true }, at(15));
      expect(rows[0]).toMatchObject({ downSince: null, downPart: null });
    });

    it('brings a key Down for both back when both jobs report working at once', async () => {
      rows[0] = row({ recognition: true, downSince: THEN, downReason: 'errors', downPart: null, downEachSince: THEN });
      await Promise.all([reportVoiceKeyCall('k1', 'recognition', { ok: true }, at(1)), reportVoiceKeyCall('k1', 'speech', { ok: true }, at(1))]);
      expect(rows[0]).toMatchObject({ downSince: null, downPart: null, downEachSince: null });
    });

    it('reads an outage an older Orbit started as the whole key, whatever was kept from before', async () => {
      rows[0] = row({ recognition: true, downSince: at(3), downReason: 'rejected', downPart: null, downEachSince: THEN });
      await reportVoiceKeyCall('k1', 'speech', { ok: true }, at(9));
      expect(rows[0]).toMatchObject({ downSince: null });
    });

    it('leaves the other job’s refusals when one job goes Down', async () => {
      rows[0] = row({ recognition: true, refusedSpeech: REFUSED_IN_A_ROW_TO_DOWN - 1 });
      await reportVoiceKeyCall('k1', 'recognition', { ok: false, status: 404 }, at(1));
      expect(rows[0]).toMatchObject({ downPart: 'recognition', refusedSpeech: REFUSED_IN_A_ROW_TO_DOWN - 1 });
    });

    /** Changes the row right after the report has read it, as another request would. */
    const meanwhile = (changes: ProviderRow) => {
      const table = (prisma as unknown as { voiceProvider: { findFirst: (args: unknown) => Promise<unknown> } }).voiceProvider;
      const find = table.findFirst.bind(table);
      jest.spyOn(table, 'findFirst').mockImplementationOnce(async (args: unknown) => {
        const read = await find(args);
        const copy = read ? { ...(read as object) } : read;
        Object.assign(rows[0], changes);
        return copy;
      });
    };

    it('leaves a key replaced meanwhile as it is when an old 402 about a Down key lands', async () => {
      rows[0] = row({ downSince: at(0), downReason: 'errors', downPart: 'speech' });
      meanwhile({ apiKeyEncrypted: 'new', downSince: at(2), downReason: 'rejected', healthCheckedAt: at(2) });
      await reportVoiceKeyCall('k1', 'speech', { ok: false, status: 402 }, at(3));
      expect(rows[0]).toMatchObject({ downReason: 'rejected', healthCheckedAt: at(2) });
    });

    it('counts a failure once when the other job comes back while it is being counted', async () => {
      rows[0] = row({ recognition: true, downSince: at(0), downReason: 'model', downPart: 'recognition' });
      Object.assign(prisma, {
        $transaction: async (work: (tx: unknown) => unknown) => {
          const done = await work(prisma);
          Object.assign(rows[0], { downSince: null, downReason: null, downPart: null });
          return done;
        },
      });
      await reportVoiceKeyCall('k1', 'speech', { ok: false, status: 503 }, at(1));
      expect(rows[0]).toMatchObject({ downSince: null, failedSpeech: 1 });
    });

    it('ends a turned away key’s outage on either job', async () => {
      rows[0] = row({ recognition: true, downSince: THEN, downReason: 'rejected', downPart: null });
      await reportVoiceKeyCall('k1', 'speech', { ok: true }, at(9));
      expect(rows[0]).toMatchObject({ downSince: null });
    });

    it('counts the served job’s ordinary failures while the key is Down for the other', async () => {
      rows[0] = row({ recognition: true, downSince: at(0), downReason: 'model', downPart: 'recognition' });
      await reportVoiceKeyCall('k1', 'speech', { ok: false, status: 503 }, at(1));
      expect(rows[0]).toMatchObject({ downPart: 'recognition', failedSpeech: 1 });
      await reportVoiceKeyCall('k1', 'speech', { ok: false, status: 503 }, at(2));
      expect(rows[0]).toMatchObject({ downSince: at(0), downPart: null, downEachSince: at(0), downReason: 'errors' });
    });

    it('starts a served job’s refusals again after a quiet day, however often the other job is tried', async () => {
      rows[0] = row({ recognition: true, downSince: at(0), downReason: 'errors', downPart: 'recognition' });
      for (let day = 0; day < REFUSED_IN_A_ROW_TO_DOWN + 2; day++) {
        const then = new Date(at(0).getTime() + day * 2 * 24 * 60 * 60_000);
        await reportVoiceKeyCall('k1', 'speech', { ok: false, status: 402 }, then);
        await reportVoiceKeyCall('k1', 'recognition', { ok: false, status: 503 }, then);
      }
      expect(rows[0]).toMatchObject({ downPart: 'recognition', refusedSpeech: 1 });
    });

    it('ends the served job’s refusals when it works while the key is Down for the other', async () => {
      rows[0] = row({ downSince: at(0), downReason: 'errors', downPart: 'recognition', refusedSpeech: 3 });
      await reportVoiceKeyCall('k1', 'speech', { ok: true }, at(1));
      expect(rows[0]).toMatchObject({ downSince: at(0), downPart: 'recognition', refusedSpeech: 0 });
    });

    it('holds a check that is out for half a minute only, and waits the usual time once it is over', async () => {
      let during: Date | null = null;
      jest.spyOn(global, 'fetch').mockImplementationOnce(async () => {
        during = rows[0].healthCheckedAt as Date;
        return new Response('{}', { status: 200 });
      });
      await reportVoiceKeyCall('k1', 'speech', { ok: false, status: 403 }, at(10));
      expect(during).toEqual(new Date(at(10).getTime() - 5 * 60_000 + 30_000));
      expect(rows[0]).toMatchObject({ downSince: null, healthCheckedAt: at(10) });
    });

    it('drops a speech check’s answer when listening worked while its company was asked', async () => {
      jest.spyOn(global, 'fetch').mockImplementationOnce(async () => {
        await reportVoiceKeyCall('k1', 'recognition', { ok: true }, at(2));
        return new Response('{}', { status: 401 });
      });
      await reportVoiceKeyCall('k1', 'speech', { ok: false, status: 403 }, at(1));
      expect(rows[0]).toMatchObject({ downSince: null, checkClaim: null, refusedSpeech: 1 });
    });

    it.each(['speech', 'recognition'] as const)('asks the company nothing when a %s call works while the report waits to learn whether it may', async (part) => {
      const fetched = asked(401);
      await reportVoiceKeyCall('k1', 'speech', { ok: false, status: 403 }, at(1), async () => {
        await reportVoiceKeyCall('k1', part, { ok: true }, at(2));
        return true;
      });
      expect(fetched).not.toHaveBeenCalled();
      expect(rows[0]).toMatchObject({ downSince: null, healthCheckedAt: null });
    });

    it('lets a late working call end only the outage it read, never one that began since', async () => {
      const stale = { ...rows[0], downSince: at(0), downPart: null };
      rows[0] = row({ downSince: at(5), downReason: 'errors', downPart: 'recognition' });
      const findFirst = prisma.voiceProvider.findFirst.bind(prisma.voiceProvider);
      jest.spyOn(prisma.voiceProvider, 'findFirst').mockImplementationOnce((async () => stale) as never).mockImplementation(findFirst as never);
      await reportVoiceKeyCall('k1', 'speech', { ok: true }, at(6));
      expect(rows[0]).toMatchObject({ downSince: at(5), downPart: 'recognition' });
    });

    it('lets a late working call of a replaced key end no run of the new one', async () => {
      const stale = { ...rows[0], apiKeyEncrypted: 'enc-old' };
      rows[0].refusedSpeech = 4;
      const findFirst = prisma.voiceProvider.findFirst.bind(prisma.voiceProvider);
      jest.spyOn(prisma.voiceProvider, 'findFirst').mockImplementationOnce((async () => stale) as never).mockImplementation(findFirst as never);
      await reportVoiceKeyCall('k1', 'speech', { ok: true }, at(1));
      expect(rows[0].refusedSpeech).toBe(4);
    });

    it('leaves a replaced key its own check when a late report was read before the change', async () => {
      const fetched = asked(200);
      const stale = { ...rows[0], apiKeyEncrypted: 'enc-old' };
      const findFirst = prisma.voiceProvider.findFirst.bind(prisma.voiceProvider);
      jest.spyOn(prisma.voiceProvider, 'findFirst').mockImplementationOnce((async () => stale) as never).mockImplementation(findFirst as never);
      await reportVoiceKeyCall('k1', 'speech', { ok: false, status: 403 }, at(1));
      expect(rows[0].healthCheckedAt).toBeNull();
      expect(fetched).not.toHaveBeenCalled();
    });

    it('only restarts the wait of a key that is already Down', async () => {
      const fetched = asked(200);
      rows[0] = row({ downSince: THEN, downReason: 'credit', healthCheckedAt: THEN });
      await reportVoiceKeyCall('k1', 'speech', { ok: false, status: 403 }, at(10));
      expect(rows[0]).toMatchObject({ downReason: 'credit', healthCheckedAt: at(10) });
      expect(fetched).not.toHaveBeenCalled();
    });
  });

  it('marks a key Down for a 404 on listening (its model is gone), but not for a 404 on speaking (the voice that bot named)', async () => {
    rows[0] = row({ recognition: true });
    expect(await (await call({ ok: false, status: 404 }, 'speech')).json()).toMatchObject({ status: 'working' });
    expect(rows[0]).toMatchObject({ failedSpeech: 0, failedRecognition: 0, downSince: null });
    expect(await (await call({ ok: false, status: 404 }, 'speech')).json()).toMatchObject({ status: 'working' });
    expect(await (await call({ ok: false, status: 404 }, 'recognition')).json()).toMatchObject({ status: 'down', downReason: 'model' });
    // Only the job whose model is gone: speaking goes on
    expect(rows[0]).toMatchObject({ downPart: 'recognition' });
  });

  it('takes the whole key Down when the other job’s model is missing too', async () => {
    await call({ ok: false, status: 404 }, 'recognition');
    rows[0].downPart = 'speech';
    await call({ ok: false, status: 404 }, 'recognition');
    expect(rows[0]).toMatchObject({ downPart: null, downReason: 'model' });
  });

  it('counts a refused call once: a check that fails after it is not an error to the reporter', async () => {
    const logged = jest.spyOn(console, 'error').mockImplementation(() => {});
    await expect(reportVoiceKeyCall('k1', 'recognition', { ok: false, status: 402 }, new Date(), async () => { throw new Error('database is down'); })).resolves.not.toBeNull();
    expect(logged).toHaveBeenCalledWith('[VoiceKeys] The check after a refused call failed:', 'database is down');
    logged.mockRestore();
  });

  it('marks a key Down when the provider refuses the key itself', async () => {
    expect(await (await call({ ok: false, rejected: true })).json()).toMatchObject({ status: 'down', downReason: 'rejected' });
  });

  it('counts other failures and marks the key Down on the second in a row, and a call that works starts the count again', async () => {
    expect(await (await call({ ok: false, status: 503 })).json()).toMatchObject({ status: 'working' });
    expect(await (await call({ ok: true })).json()).toMatchObject({ status: 'working' });
    expect(rows[0].failedSpeech).toBe(0);
    await call({ ok: false });
    expect(await (await call({ ok: false, status: 500 })).json()).toMatchObject({ status: 'down', downReason: 'errors' });
    expect(rows[0].downPart).toBe('speech');
  });

  it('counts each job on its own: listening that works does not hide speaking that keeps failing', async () => {
    rows[0] = row({ recognition: true });
    await call({ ok: false, status: 503 }, 'speech');
    await call({ ok: true }, 'recognition');
    expect(rows[0].failedSpeech).toBe(1);
    expect(await (await call({ ok: false, status: 503 }, 'speech')).json()).toMatchObject({ status: 'down', downReason: 'errors' });
    expect(rows[0].downPart).toBe('speech');
  });

  it('is Working again when the job that failed works, not when only the other job does', async () => {
    rows[0] = row({ recognition: true, downSince: THEN, downReason: 'errors', downPart: 'speech', healthCheckedAt: THEN });
    expect(await (await call({ ok: true }, 'recognition')).json()).toMatchObject({ status: 'down' });
    expect(rows[0].healthCheckedAt).toEqual(THEN);
    expect(await (await call({ ok: true }, 'speech')).json()).toEqual({ status: 'working', downSince: null, downReason: null });
    expect(rows[0]).toMatchObject({ downPart: null, failedSpeech: 0, failedRecognition: 0 });
  });

  it('restarts the wait for a failing try of the job the key is Down for, not for the other job', async () => {
    rows[0] = row({ recognition: true, downSince: THEN, downReason: 'errors', downPart: 'speech', healthCheckedAt: THEN });
    await reportVoiceKeyCall('k1', 'recognition', { ok: false, status: 503 }, at(10));
    expect(rows[0]).toMatchObject({ downPart: 'speech', healthCheckedAt: THEN });
    await reportVoiceKeyCall('k1', 'speech', { ok: false, status: 503 }, at(12));
    expect(rows[0]).toMatchObject({ downPart: 'speech', healthCheckedAt: at(12) });
  });

  it('restarts the wait of a key turned away whole whichever job failed', async () => {
    rows[0] = row({ recognition: true, downSince: THEN, downReason: 'credit', downPart: null, healthCheckedAt: THEN });
    await reportVoiceKeyCall('k1', 'recognition', { ok: false, status: 503 }, at(10));
    expect(rows[0].healthCheckedAt).toEqual(at(10));
    await reportVoiceKeyCall('k1', 'speech', { ok: false, status: 402 }, at(20));
    expect(rows[0]).toMatchObject({ downReason: 'credit', healthCheckedAt: at(20) });
  });

  it('doesn\'t count a request the provider found wrong (a 400 or 422), a slow-down is counted', async () => {
    await call({ ok: false, status: 400 });
    await call({ ok: false, status: 422 });
    expect(rows[0].failedSpeech).toBe(0);
    await call({ ok: false, status: 429 });
    expect(rows[0].failedSpeech).toBe(1);
  });

  it('marks a key the provider turned away whole Working again as soon as any call works', async () => {
    rows[0] = row({ downSince: THEN, downReason: 'credit', healthCheckedAt: THEN });
    expect(await (await call({ ok: true }, 'recognition')).json()).toEqual({ status: 'working', downSince: null, downReason: null });
    expect(rows[0]).toMatchObject({ downSince: null, downReason: null, failedSpeech: 0 });
  });

  it('keeps the first moment a key went Down, and updates the reason a failed try shows', async () => {
    rows[0] = row({ downSince: THEN, downReason: 'errors', downPart: 'speech', healthCheckedAt: THEN });
    await reportVoiceKeyCall('k1', 'speech', { ok: false, status: 401, rejected: true }, at(10));
    expect(rows[0]).toMatchObject({ downSince: THEN, downReason: 'rejected', downPart: null, healthCheckedAt: at(10) });
  });

  it('keeps a key Down for speaking through another 402, so listening that works does not switch it back', async () => {
    rows[0] = row({ recognition: true, downSince: THEN, downReason: 'errors', downPart: 'speech', healthCheckedAt: THEN });
    await reportVoiceKeyCall('k1', 'speech', { ok: false, status: 402 }, at(10));
    expect(rows[0]).toMatchObject({ downSince: THEN, downReason: 'credit', downPart: 'speech', healthCheckedAt: at(10) });
    expect(await reportVoiceKeyCall('k1', 'recognition', { ok: true }, at(11))).toMatchObject({ status: 'down' });
  });
});

describe('a report about the other job of a key Down for one', () => {
  const downForSpeech = () => [row({ recognition: true, downSince: THEN, downReason: 'errors', downPart: 'speech', failedRecognition: 1, refusedRecognition: REFUSED_IN_A_ROW_TO_DOWN - 1, refusedRecognitionAt: at(1), healthCheckedAt: THEN })];

  it.each([['an ordinary failure', 503], ['a refusal', 403]])('counts %s only from a bot that uses the key for that job', async (_name, status) => {
    rows = downForSpeech();
    speaksWithKey('another');
    (prisma as unknown as { botVoiceRevision: unknown; bot: unknown }).bot = { findUnique: async () => null };
    await reportVoiceKeyCall('k1', 'recognition', { ok: false, status }, at(2), async () => false);
    expect(rows[0]).toMatchObject({ downPart: 'speech', failedRecognition: 1, refusedRecognition: REFUSED_IN_A_ROW_TO_DOWN - 1 });
    await reportVoiceKeyCall('k1', 'recognition', { ok: false, status }, at(3), async () => true);
    expect(rows[0]).toMatchObject({ downPart: null, downEachSince: THEN });
  });

  it('takes a missing model down beside the other job only on the word of a bot that uses the key for it', async () => {
    rows = downForSpeech();
    await reportVoiceKeyCall('k1', 'recognition', { ok: false, status: 404 }, at(2), async () => false);
    expect(rows[0]).toMatchObject({ downPart: 'speech' });
    await reportVoiceKeyCall('k1', 'recognition', { ok: false, status: 404 }, at(3), async () => true);
    expect(rows[0]).toMatchObject({ downPart: null, downEachSince: THEN, downReasonRecognition: 'model' });
  });

  it('counts a refusal on the key as it is when the other job came back while the report was on its way', async () => {
    rows = downForSpeech();
    await reportVoiceKeyCall('k1', 'recognition', { ok: false, status: 403 }, at(2), async () => {
      Object.assign(rows[0], { downSince: null, downReason: null, downPart: null });
      return true;
    });
    // The fifth in a row: this job is Down, though the report was read while the key was Down for speech only
    expect(rows[0]).toMatchObject({ downPart: 'recognition' });
    expect(rows[0].downSince).toEqual(at(2));
  });
});

describe('a call that worked while the other job changed the key', () => {
  /** The next write finds the rows as `change` left them: what happened while the report was on its way. */
  const meanwhile = (change: () => void) => {
    const table = prisma.voiceProvider as unknown as { updateMany: (args: unknown) => Promise<unknown> };
    const write = table.updateMany;
    table.updateMany = async (args) => {
      table.updateMany = write;
      change();
      return write(args);
    };
  };
  const both = { recognition: true, downReasonRecognition: 'errors', downReasonSpeech: 'errors' };

  it('ends this job\'s runs when the other job took the key Down', async () => {
    rows = [row({ recognition: true, failedSpeech: 1, refusedSpeech: 2 })];
    meanwhile(() => Object.assign(rows[0], { downSince: at(1), downReason: 'errors', downPart: 'recognition' }));
    await reportVoiceKeyCall('k1', 'speech', { ok: true }, at(2));
    expect(rows[0]).toMatchObject({ downSince: at(1), downPart: 'recognition', failedSpeech: 0, refusedSpeech: 0 });
  });

  it('ends this job\'s runs when the other job came back', async () => {
    rows = [row({ recognition: true, downSince: THEN, downReason: 'errors', downPart: 'recognition', failedSpeech: 1 })];
    meanwhile(() => Object.assign(rows[0], { downSince: null, downReason: null, downPart: null }));
    await reportVoiceKeyCall('k1', 'speech', { ok: true }, at(2));
    expect(rows[0]).toMatchObject({ downSince: null, failedSpeech: 0 });
  });

  it('leaves an outage of this job that began since the report read the key', async () => {
    rows = [row({ recognition: true, downSince: THEN, downReason: 'errors', downPart: 'recognition' })];
    meanwhile(() => Object.assign(rows[0], { ...both, downPart: null, downEachSince: THEN }));
    await reportVoiceKeyCall('k1', 'speech', { ok: true }, at(2));
    expect(rows[0]).toMatchObject({ downSince: THEN, downPart: null, downEachSince: THEN });
  });

  it('leaves an outage of this job that began after it came back once, though the key never did', async () => {
    rows = [row({ ...both, downSince: THEN, downReason: 'errors', downPart: null, downEachSince: THEN })];
    // Another reply brought speaking back and two more failed: the same moment on the key, another outage of this job
    meanwhile(() => Object.assign(rows[0], { recoveredSpeech: 1 }));
    await reportVoiceKeyCall('k1', 'speech', { ok: true }, at(2));
    expect(rows[0]).toMatchObject({ downSince: THEN, downPart: null, downEachSince: THEN });
  });

  it('counts each time a job comes back while the other keeps the key Down', async () => {
    rows = [row({ ...both, downSince: THEN, downReason: 'errors', downPart: null, downEachSince: THEN })];
    await reportVoiceKeyCall('k1', 'speech', { ok: true }, at(2));
    expect(rows[0]).toMatchObject({ downPart: 'recognition', recoveredSpeech: 1, recoveredRecognition: 0 });
  });

  it('still brings this job back when both were Down already', async () => {
    rows = [row({ ...both, downSince: THEN, downReason: 'errors', downPart: null, downEachSince: THEN })];
    await reportVoiceKeyCall('k1', 'speech', { ok: true }, at(2));
    expect(rows[0]).toMatchObject({ downSince: THEN, downPart: 'recognition', downEachSince: null });
  });
});

describe('voice replies this month', () => {
  it('counts one for the key, bot and month when a speaking call that worked names the bot', async () => {
    expect((await call({ ok: true, botId: 'b1' })).status).toBe(200);
    expect((await call({ ok: true, botId: 'b1' })).status).toBe(200);
    expect((await call({ ok: true, botId: 'b2' })).status).toBe(200);
    const month = startOfMonth().toISOString().slice(0, 10);
    expect(Object.fromEntries(usage)).toEqual({ [`k1:b1:${month}`]: 2, [`k1:b2:${month}`]: 1 });
  });

  it('counts from the first of the month, UTC, as a text key does', async () => {
    await reportVoiceKeyCall('k1', 'speech', { ok: true, botId: 'b1' }, new Date(Date.UTC(2026, 10, 1, 0, 0, 1)));
    await reportVoiceKeyCall('k1', 'speech', { ok: true, botId: 'b1' }, new Date(Date.UTC(2026, 9, 31, 23, 59, 59)));
    expect(Object.fromEntries(usage)).toEqual({ 'k1:b1:2026-11-01': 1, 'k1:b1:2026-10-01': 1 });
  });

  it('counts nothing for the old report shape, for listening, for a failed call, or for a server provider', async () => {
    await call({ ok: true });
    await call({ ok: true, botId: 'b1' }, 'recognition');
    await call({ ok: false, status: 500 });
    expect((await call({ ok: true, botId: 'b1' }, 'speech', 'server')).status).toBe(404);
    // A failed call names the bot too, and is not a reply
    expect((await call({ ok: false, botId: 'b1' })).status).toBe(200);
    expect(usage.size).toBe(0);
  });

  it('still brings a Down key back, and does not fail the report when the bot is gone', async () => {
    rows[0] = row({ downSince: THEN, downReason: 'credit', downPart: null });
    expect((await (await call({ ok: true, botId: 'b1' })).json()).status).toBe('working');
    usageUpsert.mockRejectedValueOnce(Object.assign(new Error('foreign key'), { code: 'P2003' }));
    expect((await call({ ok: true, botId: 'gone' })).status).toBe(200);
  });
});

describe('trying a Down key again', () => {
  it('gives one try per 5 minutes to whoever asks first, and never for a key that isn\'t Down', async () => {
    expect(await claimVoiceKeyTry('k1', at(0))).toBe(false);
    rows[0] = row({ downSince: THEN, downReason: 'credit', healthCheckedAt: THEN });
    expect(await claimVoiceKeyTry('k1', at(4))).toBe(false);
    expect(await claimVoiceKeyTry('k1', at(6))).toBe(true);
    expect(await claimVoiceKeyTry('k1', at(7))).toBe(false);
    expect(await claimVoiceKeyTry('k1', at(12))).toBe(true);
  });

  it('never claims a server provider', async () => {
    rows[1] = row({ id: 'server', ownerId: null, downSince: THEN });
    expect(await claimVoiceKeyTry('server', at(30))).toBe(false);
  });

  it('is brought forward by the owner\'s "Check now", which calls no provider', async () => {
    const fetchSpy = jest.spyOn(globalThis, 'fetch');
    rows[0] = row({ downSince: THEN, downReason: 'credit', healthCheckedAt: at(2) });
    expect(await claimVoiceKeyTry('k1', at(3))).toBe(false);
    const response = await send(check, undefined, {});
    expect(response.status).toBe(200);
    expect((await response.json()).key).toMatchObject({ id: 'k1', health: { status: 'down', downReason: 'credit' } });
    expect(await claimVoiceKeyTry('k1', at(3))).toBe(true);
    expect(fetchSpy).not.toHaveBeenCalled();
  });

  it('is the owner\'s to ask for, and leaves a key that isn\'t Down as it is', async () => {
    rows[0] = row({ downSince: THEN, downReason: 'credit', healthCheckedAt: at(2) });
    (getSessionUser as jest.Mock).mockResolvedValue({ id: 'u-ben', email: 'ben@example.com' });
    expect((await send(check, undefined, {})).status).toBe(404);
    expect(rows[0].healthCheckedAt).toEqual(at(2));
    (getSessionUser as jest.Mock).mockResolvedValue(null);
    expect((await send(check, undefined, {})).status).toBe(401);
    (getSessionUser as jest.Mock).mockResolvedValue({ id: 'u-ana', email: 'ana@example.com' });
    rows[0] = row({ healthCheckedAt: at(2) });
    expect((await (await send(check, undefined, {})).json()).key.health).toEqual({ status: 'working', downSince: null, downReason: null });
    expect(rows[0].healthCheckedAt).toEqual(at(2));
  });
});
