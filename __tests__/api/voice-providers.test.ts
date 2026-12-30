/**
 * Voice providers (#740): a super admin sets them up, the bot server reads them without their keys and fetches a key
 * encrypted. Nothing here calls a provider.
 */
import { NextRequest } from 'next/server';
import { GET as listAdmin, POST as createAdmin } from '@/app/api/admin/voice-providers/route';
import { DELETE as deleteAdmin, GET as getAdmin, PATCH as patchAdmin } from '@/app/api/admin/voice-providers/[id]/route';
import { GET as listServed } from '@/app/api/voice/providers/route';
import { GET as credentials } from '@/app/api/voice/providers/[id]/credentials/route';
import { getSessionUser } from '@/lib/auth-session';
import { isSuperAdmin } from '@/lib/super-admin';
import { prisma } from '@/lib/db';
import { decryptApiKey } from '@/lib/encryption';

jest.mock('@sentry/nextjs', () => ({ captureException: jest.fn() }));
jest.mock('@/lib/auth-session', () => ({ getSessionUser: jest.fn() }));
jest.mock('@/lib/super-admin', () => ({ isSuperAdmin: jest.fn() }));
jest.mock('@/lib/db', () => ({
  prisma: {
    $transaction: jest.fn(),
    $queryRaw: jest.fn(),
    appSetting: { findUnique: jest.fn(), findMany: jest.fn().mockResolvedValue([]), upsert: jest.fn(), deleteMany: jest.fn() },
    voiceProvider: { findMany: jest.fn(), findUnique: jest.fn(), create: jest.fn(), update: jest.fn(), updateMany: jest.fn(), delete: jest.fn() },
  },
}));

const session = getSessionUser as jest.Mock;
const db = (prisma as unknown as { $transaction: jest.Mock; voiceProvider: Record<'findMany' | 'findUnique' | 'create' | 'update' | 'updateMany' | 'delete', jest.Mock> }).voiceProvider;
const transaction = (prisma as unknown as { $transaction: jest.Mock }).$transaction;

const root = { id: 'u-root', email: 'root@example.com' };
const call = (route: (request: NextRequest, context: { params: Promise<{ id: string }> }) => Promise<Response>, method: string, body?: unknown, headers: Record<string, string> = {}, id = 'p1') =>
  route(new NextRequest('http://localhost:3333/api/x', { method, headers: { 'Content-Type': 'application/json', ...headers }, body: body === undefined ? undefined : JSON.stringify(body) }), { params: Promise.resolve({ id }) });
const asGame = { Authorization: 'Bearer service-secret' };

const row = (changes: Record<string, unknown> = {}) => ({
  id: 'p1',
  adapter: 'elevenlabs',
  name: 'ElevenLabs',
  recognition: true,
  speech: true,
  enabled: true,
  endpoint: null,
  region: null,
  apiKeyEncrypted: 'iv:tag:data',
  apiKeyLast4: 'wxyz',
  models: [{ id: 'm1', label: 'Model one', kind: 'speech' }],
  defaultRecognition: false,
  defaultSpeech: false,
  createdById: 'u-root',
  ownerId: null,
  createdAt: new Date('2026-10-30T10:00:00Z'),
  updatedAt: new Date('2026-10-30T10:00:00Z'),
  ...changes,
});

beforeEach(() => {
  jest.resetAllMocks();
  process.env.BOT_SERVICE_TOKEN = 'service-secret';
  process.env.ENCRYPTION_KEY = 'a'.repeat(64);
  (isSuperAdmin as jest.Mock).mockImplementation((email?: string | null) => email === 'root@example.com');
  transaction.mockImplementation(async (fn: (tx: unknown) => unknown) => fn(prisma));
  (prisma as unknown as { $queryRaw: jest.Mock }).$queryRaw.mockResolvedValue([]);
  session.mockResolvedValue(root);
});

describe('super admin routes', () => {
  it('are for super admins only', async () => {
    session.mockResolvedValue({ id: 'u1', email: 'someone@example.com' });
    for (const response of [
      await listAdmin(new NextRequest('http://localhost:3333/api/x')),
      await createAdmin(new NextRequest('http://localhost:3333/api/x', { method: 'POST', body: '{}' })),
      await call(getAdmin, 'GET'),
      await call(patchAdmin, 'PATCH', { name: 'x' }),
      await call(deleteAdmin, 'DELETE'),
    ]) {
      expect(response.status).toBe(403);
    }
    expect(db.create).not.toHaveBeenCalled();
    expect(db.update).not.toHaveBeenCalled();
    expect(db.delete).not.toHaveBeenCalled();
  });

  it('list providers without their keys', async () => {
    db.findMany.mockResolvedValue([row()]);
    const body = await (await listAdmin(new NextRequest('http://localhost:3333/api/x'))).json();
    expect(body.providers).toHaveLength(1);
    expect(body.providers[0]).toMatchObject({ id: 'p1', hasKey: true, apiKeyLast4: 'wxyz', models: [{ id: 'm1', label: 'Model one', kind: 'speech' }] });
    expect(JSON.stringify(body)).not.toContain('iv:tag:data');
    expect(body.providers[0]).not.toHaveProperty('apiKeyEncrypted');
    // No bot uses it yet
    expect(body.providers[0].bots).toEqual({ recognition: 0, speech: 0, total: 0 });
  });

  it('say how many bots with voice on listen and speak with each provider (#792)', async () => {
    db.findMany.mockResolvedValue([row(), row({ id: 'p2', adapter: 'soniox', name: 'Soniox' }), row({ id: 'p3', adapter: 'both', name: 'Both' })]);
    (prisma as unknown as { $queryRaw: jest.Mock }).$queryRaw.mockResolvedValue([
      { profile: { recognition: { providerId: 'p2', model: 'm' }, speech: { providerId: 'p1', model: 'm', voiceId: 'v' } } },
      { profile: { recognition: { providerId: 'p2', model: 'm' }, speech: { providerId: 'p1', model: 'm', voiceId: 'w' } } },
      // A bot that listens and speaks with one provider is one bot there
      { profile: { recognition: { providerId: 'p3', model: 'm' }, speech: { providerId: 'p3', model: 'm', voiceId: 'x' } } },
      // A bot on someone's own key, and a profile that isn't readable, count for no server provider
      { profile: { recognition: { providerId: 'key-1' }, speech: { providerId: 'key-1' } } },
      { profile: null },
    ]);
    const body = await (await listAdmin(new NextRequest('http://localhost:3333/api/x'))).json();
    expect(body.providers.map((entry: { id: string; bots: unknown }) => [entry.id, entry.bots])).toEqual([
      ['p1', { recognition: 0, speech: 2, total: 2 }],
      ['p2', { recognition: 2, speech: 0, total: 2 }],
      ['p3', { recognition: 1, speech: 1, total: 1 }],
    ]);
  });

  it('take a wss:// address for a provider that only listens, and https:// for one that speaks (#792)', async () => {
    const add = async (body: unknown) => createAdmin(new NextRequest('http://localhost:3333/api/x', { method: 'POST', body: JSON.stringify(body) }));
    db.create.mockImplementation(async ({ data }: { data: Record<string, unknown> }) => row({ ...data, id: 'p9' }));
    expect((await add({ adapter: 'soniox', name: 'Soniox', recognition: true, endpoint: 'wss://stt-rt.soniox.com/transcribe-websocket' })).status).toBe(201);
    expect((await add({ adapter: 'soniox', name: 'Soniox', recognition: true, endpoint: 'https://proxy.example.com' })).status).toBe(201);
    const refused = await add({ adapter: 'elevenlabs', name: 'Eleven', speech: true, endpoint: 'wss://api.elevenlabs.io' });
    expect(refused.status).toBe(400);
    expect((await refused.json()).error).toBe('A provider that speaks needs an https:// address');
    expect((await add({ adapter: 'soniox', name: 'Soniox', recognition: true, endpoint: 'ftp://example.com' })).status).toBe(400);
    expect(db.create).toHaveBeenCalledTimes(2);
    // Changing a speaking provider's address to a websocket one is turned down too
    db.findUnique.mockResolvedValue(row());
    expect((await call(patchAdmin, 'PATCH', { endpoint: 'wss://api.elevenlabs.io' })).status).toBe(400);
    expect(db.update).not.toHaveBeenCalled();
  });

  it('add a provider that is off, with its key encrypted and never sent back', async () => {
    db.create.mockImplementation(async ({ data }: { data: Record<string, unknown> }) => row({ ...data, id: 'p2' }));
    const response = await createAdmin(
      new NextRequest('http://localhost:3333/api/x', {
        method: 'POST',
        body: JSON.stringify({ adapter: 'deepgram', name: 'Deepgram', recognition: true, apiKey: 'dg-secret-key-1234', models: [{ id: 'nova', kind: 'recognition' }] }),
      })
    );
    expect(response.status).toBe(201);
    const data = db.create.mock.calls[0][0].data;
    expect(data).toMatchObject({ adapter: 'deepgram', name: 'Deepgram', recognition: true, speech: false, enabled: false, apiKeyLast4: '1234', createdById: 'u-root' });
    expect(data.apiKeyEncrypted).not.toContain('dg-secret-key');
    expect(decryptApiKey(data.apiKeyEncrypted)).toBe('dg-secret-key-1234');
    expect(JSON.stringify(await response.json())).not.toContain('dg-secret');
  });

  it('turn down a provider that does nothing, a model it can\'t do, a repeated model, an address that isn\'t https and a field it doesn\'t have', async () => {
    const add = async (body: unknown) => createAdmin(new NextRequest('http://localhost:3333/api/x', { method: 'POST', body: JSON.stringify(body) }));
    expect((await add({ adapter: 'x1', name: 'None' })).status).toBe(400);
    expect((await add({ adapter: 'x1', name: 'Ears', recognition: true, models: [{ id: 'voice', kind: 'speech' }] })).status).toBe(400);
    expect((await add({ adapter: 'x1', name: 'Ears', recognition: true, models: [{ id: 'a', kind: 'recognition' }, { id: 'a', kind: 'recognition' }] })).status).toBe(400);
    expect((await add({ adapter: 'x1', name: 'Ears', recognition: true, endpoint: 'http://example.com' })).status).toBe(400);
    expect((await add({ adapter: 'Bad Name', name: 'Ears', recognition: true })).status).toBe(400);
    expect((await add({ adapter: 'x1', name: 'Ears', recognition: true, defaultSpeech: true })).status).toBe(400);
    expect((await createAdmin(new NextRequest('http://localhost:3333/api/x', { method: 'POST', body: 'nope' }))).status).toBe(400);
    expect(db.create).not.toHaveBeenCalled();
  });

  it('change only what is named, set a new key and take a key away', async () => {
    db.findUnique.mockResolvedValue(row());
    db.update.mockImplementation(async ({ data }: { data: Record<string, unknown> }) => row(data));
    expect((await call(patchAdmin, 'PATCH', { name: 'Eleven' })).status).toBe(200);
    expect(db.update.mock.calls[0][0].data).toEqual({ name: 'Eleven', recognition: true, speech: true, enabled: true, defaultRecognition: false, defaultSpeech: false });
    await call(patchAdmin, 'PATCH', { apiKey: 'new-secret-key-0000' });
    const withKey = db.update.mock.calls[1][0].data;
    expect(withKey.apiKeyLast4).toBe('0000');
    expect(decryptApiKey(withKey.apiKeyEncrypted)).toBe('new-secret-key-0000');
    await call(patchAdmin, 'PATCH', { apiKey: null });
    expect(db.update.mock.calls[2][0].data).toMatchObject({ apiKeyEncrypted: null, apiKeyLast4: null });
  });

  it('hold the provider row before reading the models a change saves over, as model discovery does', async () => {
    const lock = (prisma as unknown as { $queryRaw: jest.Mock }).$queryRaw;
    db.findUnique.mockResolvedValue(row());
    db.update.mockImplementation(async ({ data }: { data: Record<string, unknown> }) => row(data));
    lock.mockClear();
    expect((await call(patchAdmin, 'PATCH', { models: [{ id: 'm2', label: 'Model two', kind: 'speech' }], takenOff: ['speech:m1'] })).status).toBe(200);
    const [sql, id] = lock.mock.calls[0] as [TemplateStringsArray, string];
    expect(sql.join('?')).toMatch(/FROM "voice_providers" WHERE "id" = \? FOR UPDATE/);
    expect(id).toBe('p1');
    expect(lock.mock.invocationCallOrder[0]).toBeLessThan(db.findUnique.mock.invocationCallOrder[0]);
  });

  it('set the voice Universe AI speaks with, keep its name with it, and take it away', async () => {
    db.findUnique.mockResolvedValue(row({ defaultSpeech: true }));
    db.update.mockImplementation(async ({ data }: { data: Record<string, unknown> }) => row(data));
    const set = await call(patchAdmin, 'PATCH', { defaultVoiceId: 'nora', defaultVoiceName: 'Nora' });
    expect(set.status).toBe(200);
    expect(db.update.mock.calls[0][0].data).toMatchObject({ defaultVoiceId: 'nora', defaultVoiceName: 'Nora' });
    expect((await set.json()).provider).toMatchObject({ defaultVoiceId: 'nora', defaultVoiceName: 'Nora' });
    // Another voice without a name drops the old name; the same voice keeps it
    db.findUnique.mockResolvedValue(row({ defaultSpeech: true, defaultVoiceId: 'nora', defaultVoiceName: 'Nora' }));
    await call(patchAdmin, 'PATCH', { defaultVoiceId: 'sami' });
    expect(db.update.mock.calls[1][0].data).toMatchObject({ defaultVoiceId: 'sami', defaultVoiceName: null });
    await call(patchAdmin, 'PATCH', { defaultVoiceId: 'nora' });
    expect(db.update.mock.calls[2][0].data).toMatchObject({ defaultVoiceId: 'nora', defaultVoiceName: 'Nora' });
    await call(patchAdmin, 'PATCH', { defaultVoiceId: null });
    expect(db.update.mock.calls[3][0].data).toMatchObject({ defaultVoiceId: null, defaultVoiceName: null });
  });

  it('drop the default voice when the provider moves to another company, unless a new voice comes with it', async () => {
    db.findUnique.mockResolvedValue(row({ defaultSpeech: true, defaultVoiceId: 'nora', defaultVoiceName: 'Nora' }));
    db.update.mockImplementation(async ({ data }: { data: Record<string, unknown> }) => row(data));
    // A default needs the new company's key with it
    await call(patchAdmin, 'PATCH', { adapter: 'cartesia', apiKey: 'sk_car_new_key' });
    expect(db.update.mock.calls[0][0].data).toMatchObject({ adapter: 'cartesia', defaultVoiceId: null, defaultVoiceName: null });
    await call(patchAdmin, 'PATCH', { adapter: 'cartesia', apiKey: 'sk_car_new_key', defaultVoiceId: 'c1', defaultVoiceName: 'Skylar' });
    expect(db.update.mock.calls[1][0].data).toMatchObject({ adapter: 'cartesia', defaultVoiceId: 'c1', defaultVoiceName: 'Skylar' });
    // The same company, renamed: the voice stays
    await call(patchAdmin, 'PATCH', { adapter: 'elevenlabs', name: 'Eleven' });
    expect(db.update.mock.calls[2][0].data).not.toHaveProperty('defaultVoiceId');
  });

  it('drop the default voice when a company that lists voices per model gets a new starting model, unless a new voice comes with it', async () => {
    const MIST = { id: 'mistv2', label: 'Mist v2', kind: 'speech' };
    const CODA = { id: 'coda', label: 'Coda', kind: 'speech' };
    db.findUnique.mockResolvedValue(row({ adapter: 'rime', defaultSpeech: true, models: [MIST], defaultVoiceId: 'cove', defaultVoiceName: 'Cove' }));
    db.update.mockImplementation(async ({ data }: { data: Record<string, unknown> }) => row(data));
    await call(patchAdmin, 'PATCH', { models: [CODA, MIST] });
    expect(db.update.mock.calls[0][0].data).toMatchObject({ defaultVoiceId: null, defaultVoiceName: null });
    await call(patchAdmin, 'PATCH', { models: [CODA, MIST], defaultVoiceId: 'astra', defaultVoiceName: 'Astra' });
    expect(db.update.mock.calls[1][0].data).toMatchObject({ defaultVoiceId: 'astra', defaultVoiceName: 'Astra' });
    // The same starting model, another added after it: the voice stays
    await call(patchAdmin, 'PATCH', { models: [MIST, CODA] });
    expect(db.update.mock.calls[2][0].data).not.toHaveProperty('defaultVoiceId');
    // A company whose voices speak every model keeps its voice whatever the starting model
    db.findUnique.mockResolvedValue(row({ defaultSpeech: true, defaultVoiceId: 'nora', defaultVoiceName: 'Nora' }));
    await call(patchAdmin, 'PATCH', { models: [{ id: 'm2', label: 'Model two', kind: 'speech' }] });
    expect(db.update.mock.calls[3][0].data).not.toHaveProperty('defaultVoiceId');
  });

  it('drop the default voice on a new starting model for companies that list voices by model page or in model groups (Smallest AI, Together)', async () => {
    db.update.mockImplementation(async ({ data }: { data: Record<string, unknown> }) => row(data));
    const cases = [
      { adapter: 'smallest', first: { id: 'lightning_v3.1_pro', label: 'Lightning v3.1 Pro', kind: 'speech' }, next: { id: 'lightning_v3.1', label: 'Lightning v3.1', kind: 'speech' } },
      { adapter: 'together', first: { id: 'hexgrad/Kokoro-82M', label: 'Kokoro 82M', kind: 'speech' }, next: { id: 'canopylabs/orpheus-3b-0.1-ft', label: 'Orpheus 3B', kind: 'speech' } },
    ];
    for (const [index, { adapter, first, next }] of cases.entries()) {
      db.findUnique.mockResolvedValue(row({ adapter, defaultSpeech: true, models: [first], defaultVoiceId: 'v1', defaultVoiceName: 'Voice one' }));
      await call(patchAdmin, 'PATCH', { models: [next, first] });
      expect(db.update.mock.calls[index][0].data).toMatchObject({ defaultVoiceId: null, defaultVoiceName: null });
    }
  });

  it('drop the default voice on a new starting model for companies whose fixed voices each belong to one model (Groq, Sarvam)', async () => {
    db.update.mockImplementation(async ({ data }: { data: Record<string, unknown> }) => row(data));
    const cases = [
      { adapter: 'groq', voice: 'autumn', first: { id: 'canopylabs/orpheus-v1-english', label: 'Orpheus English', kind: 'speech' }, next: { id: 'canopylabs/orpheus-arabic-saudi', label: 'Orpheus Arabic (Saudi)', kind: 'speech' } },
      { adapter: 'sarvam', voice: 'shubh', first: { id: 'bulbul:v3', label: 'Bulbul v3', kind: 'speech' }, next: { id: 'bulbul:v4-flash', label: 'Bulbul v4 Flash', kind: 'speech' } },
    ];
    for (const [index, { adapter, voice, first, next }] of cases.entries()) {
      db.findUnique.mockResolvedValue(row({ adapter, defaultSpeech: true, models: [first], defaultVoiceId: voice, defaultVoiceName: 'Voice one' }));
      await call(patchAdmin, 'PATCH', { models: [next, first] });
      // The old voice goes, so Universe AI lends the new starting model rather than pulling it back to the old voice's model
      expect(db.update.mock.calls[index][0].data).toMatchObject({ defaultVoiceId: null, defaultVoiceName: null });
    }
  });

  it('turn down a default voice on a provider that doesn\'t speak, a name with no voice, and an empty voice', async () => {
    // No models listed, so the only thing wrong is the voice (a speaking model on a provider that doesn't speak would be refused first)
    db.findUnique.mockResolvedValue(row({ speech: false, models: [] }));
    const notSpeaking = await call(patchAdmin, 'PATCH', { defaultVoiceId: 'nora' });
    expect(notSpeaking.status).toBe(400);
    expect((await notSpeaking.json()).error).toBe('Only a provider that speaks can have a default voice');
    db.findUnique.mockResolvedValue(row());
    const noVoice = await call(patchAdmin, 'PATCH', { defaultVoiceName: 'Nora' });
    expect(noVoice.status).toBe(400);
    expect((await noVoice.json()).error).toBe('A default voice name needs the default voice');
    expect((await call(patchAdmin, 'PATCH', { defaultVoiceId: '  ' })).status).toBe(400);
    expect(db.update).not.toHaveBeenCalled();
  });

  it('say so when the provider is not there', async () => {
    db.findUnique.mockResolvedValue(null);
    expect((await call(getAdmin, 'GET')).status).toBe(404);
    expect((await call(patchAdmin, 'PATCH', { name: 'x' })).status).toBe(404);
    expect((await call(deleteAdmin, 'DELETE')).status).toBe(404);
  });

  it('make a provider the default and take it from the one that had it', async () => {
    db.findUnique.mockResolvedValue(row());
    db.update.mockImplementation(async ({ data }: { data: Record<string, unknown> }) => row(data));
    expect((await call(patchAdmin, 'PATCH', { defaultSpeech: true })).status).toBe(200);
    expect(db.updateMany).toHaveBeenCalledWith({ where: { defaultSpeech: true }, data: { defaultSpeech: false } });
    expect(db.update.mock.calls[0][0].data.defaultSpeech).toBe(true);
    expect(db.updateMany).toHaveBeenCalledTimes(1);
  });

  it('keep a default on, with its key and doing its job', async () => {
    db.findUnique.mockResolvedValue(row({ defaultSpeech: true }));
    for (const change of [{ enabled: false }, { apiKey: null }, { speech: false }]) {
      const response = await call(patchAdmin, 'PATCH', change);
      expect(response.status).toBe(409);
    }
    db.findUnique.mockResolvedValue(row({ enabled: false }));
    expect((await call(patchAdmin, 'PATCH', { defaultRecognition: true })).status).toBe(400);
    db.findUnique.mockResolvedValue(row({ apiKeyEncrypted: null, apiKeyLast4: null }));
    expect((await call(patchAdmin, 'PATCH', { defaultRecognition: true })).status).toBe(400);
    db.findUnique.mockResolvedValue(row({ speech: false }));
    expect((await call(patchAdmin, 'PATCH', { defaultSpeech: true })).status).toBe(400);
    expect(db.update).not.toHaveBeenCalled();
    expect(db.updateMany).not.toHaveBeenCalled();
  });

  it('ask again when two super admins make a default at the same moment', async () => {
    db.findUnique.mockResolvedValue(row());
    db.update.mockRejectedValue(Object.assign(new Error('unique'), { code: 'P2002' }));
    const response = await call(patchAdmin, 'PATCH', { defaultSpeech: true });
    expect(response.status).toBe(409);
    expect((await response.json()).error).toBe('Another provider was just made the default. Check the list and try again');
  });

  it('remove a provider unless it is a default', async () => {
    db.findUnique.mockResolvedValue(row({ defaultRecognition: true }));
    const refused = await call(deleteAdmin, 'DELETE');
    expect(refused.status).toBe(409);
    expect((await refused.json()).error).toBe('Make another provider the default for what this one does first');
    expect(db.delete).not.toHaveBeenCalled();
    db.findUnique.mockResolvedValue(row());
    expect((await call(deleteAdmin, 'DELETE')).status).toBe(200);
    expect(db.delete).toHaveBeenCalledWith({ where: { id: 'p1' } });
  });
});

describe('what the bot server reads', () => {
  it('needs the service token, not a session', async () => {
    expect((await listServed(new NextRequest('http://localhost:3333/api/x'))).status).toBe(401);
    expect((await call(credentials, 'GET')).status).toBe(401);
    expect((await call(credentials, 'GET', undefined, { Authorization: 'Bearer wrong' })).status).toBe(401);
  });

  it('lists the providers that are on, without keys, and the defaults', async () => {
    db.findMany.mockResolvedValue([row({ defaultSpeech: true }), row({ id: 'p2', name: 'Deepgram', speech: false, defaultRecognition: true })]);
    const response = await listServed(new NextRequest('http://localhost:3333/api/x', { headers: asGame }));
    expect(response.status).toBe(200);
    expect(db.findMany.mock.calls[0][0].where).toEqual({ enabled: true, ownerId: null });
    const body = await response.json();
    expect(body.defaults).toEqual({ recognition: 'p2', speech: 'p1' });
    expect(body.providers.map((p: { id: string }) => p.id)).toEqual(['p1', 'p2']);
    expect(JSON.stringify(body)).not.toContain('iv:tag:data');
    expect(body.providers[0]).toMatchObject({ hasKey: true, models: [{ id: 'm1', kind: 'speech', label: 'Model one' }] });
  });

  it('has no default when none is set', async () => {
    db.findMany.mockResolvedValue([row()]);
    expect((await (await listServed(new NextRequest('http://localhost:3333/api/x', { headers: asGame }))).json()).defaults).toEqual({ recognition: null, speech: null });
  });

  it('serves a key still encrypted, and only for a provider that is on and has one', async () => {
    db.findUnique.mockResolvedValue(row());
    const ok = await call(credentials, 'GET', undefined, asGame);
    expect(ok.status).toBe(200);
    expect((await ok.json()).apiKeyEncrypted).toBe('iv:tag:data');
    db.findUnique.mockResolvedValue(row({ enabled: false }));
    expect((await call(credentials, 'GET', undefined, asGame)).status).toBe(400);
    db.findUnique.mockResolvedValue(row({ apiKeyEncrypted: null }));
    expect((await call(credentials, 'GET', undefined, asGame)).status).toBe(400);
    db.findUnique.mockResolvedValue(null);
    expect((await call(credentials, 'GET', undefined, asGame)).status).toBe(404);
  });
});
