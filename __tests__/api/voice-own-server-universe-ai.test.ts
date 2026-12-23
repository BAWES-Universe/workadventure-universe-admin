/**
 * A speech server the super admin runs, as one of Universe AI's voice providers: a public https address only, a key that is
 * optional, checked again when it moves. The server is a stand-in: no real call is made.
 */
import { NextRequest } from 'next/server';
import { POST as createAdmin } from '@/app/api/admin/voice-providers/route';
import { PATCH as patchAdmin } from '@/app/api/admin/voice-providers/[id]/route';
import { POST as checkAdmin } from '@/app/api/admin/voice-providers/check/route';
import { getSessionUser } from '@/lib/auth-session';
import { isSuperAdmin } from '@/lib/super-admin';
import { AddressError, checkPublicHttpsUrl, safeGet } from '@/lib/ai-key-fetch';
import { prisma } from '@/lib/db';
import { universeAiDefaults } from '@/lib/voice-providers';

jest.mock('@sentry/nextjs', () => ({ captureException: jest.fn() }));
jest.mock('@/lib/auth-session', () => ({ getSessionUser: jest.fn() }));
jest.mock('@/lib/super-admin', () => ({ isSuperAdmin: jest.fn() }));
jest.mock('@/lib/ai-key-fetch', () => ({ ...jest.requireActual('@/lib/ai-key-fetch'), checkPublicHttpsUrl: jest.fn(), safeGet: jest.fn() }));
jest.mock('@/lib/db', () => ({
  prisma: { $transaction: jest.fn(), $queryRaw: jest.fn(async () => []), voiceProvider: { findMany: jest.fn(), findUnique: jest.fn(), create: jest.fn(), update: jest.fn(), updateMany: jest.fn() } },
}));

const db = prisma as unknown as { $transaction: jest.Mock; voiceProvider: Record<string, jest.Mock> };
const checked = checkPublicHttpsUrl as jest.Mock;
const get = safeGet as jest.Mock;
const models = [
  { id: 'whisper', kind: 'recognition' },
  { id: 'kokoro', kind: 'speech' },
];
const row = (changes: Record<string, unknown> = {}) => ({
  id: 'p1', adapter: 'openai-compatible', name: 'Ours', recognition: true, speech: true, enabled: true, endpoint: 'https://speech.example.com/v1', region: null,
  apiKeyEncrypted: null, apiKeyLast4: null, models, defaultRecognition: false, defaultSpeech: false, defaultVoiceId: null, defaultVoiceName: null, hiddenModels: null, ownerId: null, updatedAt: new Date(), ...changes,
});
const send = (route: (request: NextRequest, context: never) => Promise<Response>, body: unknown, method = 'POST') =>
  route(new NextRequest('http://localhost:3333/api/x', { method, headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body) }), { params: Promise.resolve({ id: 'p1' }) } as never);
const create = (changes: Record<string, unknown> = {}) => send(createAdmin, { adapter: 'openai-compatible', name: 'Ours', recognition: true, speech: true, enabled: true, endpoint: 'https://speech.example.com/some/path', models, ...changes });
const answers = (ids: string[]) => get.mockResolvedValue({ ok: true, status: 200, body: JSON.stringify({ data: ids.map((id) => ({ id })) }) });

beforeEach(() => {
  jest.resetAllMocks();
  process.env.ENCRYPTION_KEY = 'a'.repeat(64);
  (getSessionUser as jest.Mock).mockResolvedValue({ id: 'u-root', email: 'root@example.com' });
  (isSuperAdmin as jest.Mock).mockReturnValue(true);
  checked.mockResolvedValue({ url: new URL('https://speech.example.com'), address: '93.184.216.34', family: 4, addresses: [] });
  db.$transaction.mockImplementation(async (fn: (tx: unknown) => unknown) => fn({ ...prisma, $queryRaw: jest.fn(async () => []) }));
  db.voiceProvider.create.mockImplementation(async ({ data }: { data: Record<string, unknown> }) => row(data));
  db.voiceProvider.update.mockImplementation(async ({ data }: { data: Record<string, unknown> }) => row(data));
  db.voiceProvider.findUnique.mockResolvedValue(row());
});

it('saves the public address as <origin>/v1, with no key', async () => {
  const response = await create();
  expect(response.status).toBe(201);
  expect(db.voiceProvider.create.mock.calls[0][0].data).toMatchObject({ endpoint: 'https://speech.example.com/v1' });
  expect(db.voiceProvider.create.mock.calls[0][0].data.apiKeyEncrypted).toBeUndefined();
});

it('keeps none of a short key to show, and still holds a company to eight characters', async () => {
  expect((await create({ apiKey: 'abc' })).status).toBe(201);
  expect(db.voiceProvider.create.mock.calls[0][0].data.apiKeyLast4).toBeNull();
  const company = await send(createAdmin, { adapter: 'elevenlabs', name: 'E', speech: true, apiKey: 'abc' });
  expect(company.status).toBe(400);
  expect(await company.json()).toEqual({ error: 'apiKey looks too short' });
});

it('refuses a private address, a plain http one and none at all, on create and on change', async () => {
  checked.mockRejectedValue(new AddressError('private'));
  expect((await create()).status).toBe(400);
  expect((await create({ endpoint: 'http://speech.example.com' })).status).toBe(400);
  expect((await create({ endpoint: null })).status).toBe(400);
  expect(db.voiceProvider.create).not.toHaveBeenCalled();
  expect((await send(patchAdmin, { endpoint: 'https://10.example.com' }, 'PATCH')).status).not.toBe(200);
  expect((await send(patchAdmin, { endpoint: null }, 'PATCH')).status).toBe(400);
  expect(db.voiceProvider.update).not.toHaveBeenCalled();
});

it('moves to a new address only when it answers there with the models it has', async () => {
  answers(['kokoro']);
  const refused = await send(patchAdmin, { endpoint: 'https://new.example.com' }, 'PATCH');
  expect(refused.status).toBe(400);
  expect((await refused.json()).error).toBe('That address doesn’t have whisper. If it is another server, add it as a new provider.');
  answers(['whisper', 'kokoro']);
  expect((await send(patchAdmin, { endpoint: 'https://new.example.com/x' }, 'PATCH')).status).toBe(200);
  expect(db.voiceProvider.update.mock.calls[0][0].data).toMatchObject({ endpoint: 'https://new.example.com/v1' });
});

it('can be the default with no key, and is what Universe AI starts from', async () => {
  expect((await send(patchAdmin, { defaultSpeech: true, defaultRecognition: true }, 'PATCH')).status).toBe(200);
  db.voiceProvider.findMany.mockResolvedValue([row({ defaultSpeech: true, defaultRecognition: true, defaultVoiceId: 'af_heart', defaultVoiceName: 'af_heart' })]);
  expect(await universeAiDefaults()).toMatchObject({ recognition: { providerId: 'p1', model: 'whisper' }, speech: { providerId: 'p1', model: 'kokoro', defaultVoice: { voiceId: 'af_heart' } } });
});

it('“Load models” asks the server with the typed address and no key', async () => {
  answers(['tts-1']);
  const response = await send(checkAdmin, { adapter: 'openai-compatible', address: 'https://speech.example.com' });
  expect(await response.json()).toEqual({ ok: true, models: [], unsure: ['tts-1'], voices: null });
});
