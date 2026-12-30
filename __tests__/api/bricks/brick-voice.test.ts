/**
 * Which voices a Brick offers when asked to sound different, and the route that lists them: for the bot server's token only, and
 * only to the Brick's owner.
 */
import { NextRequest } from 'next/server';
import { POST } from '@/app/api/bots/[id]/self/voices/route';
import { VOICES_OFFERED, voiceAskSchema, voicesMatching, voicesToOffer, withVoice } from '@/lib/brick-voice';
import { ownerAskingThrough } from '@/lib/brick-make';
import { changeItself } from '@/lib/brick-self';
import { prisma } from '@/lib/db';

jest.mock('@/lib/db', () => ({ prisma: {} }));
jest.mock('@/lib/brick-make', () => ({ ...jest.requireActual('@/lib/brick-make'), ownerAskingThrough: jest.fn() }));
jest.mock('@/lib/brick-voice', () => ({ ...jest.requireActual('@/lib/brick-voice'), voicesToOffer: jest.fn(), planVoice: jest.fn(async () => ({ ok: true, plan: {} })) }));
jest.mock('@sentry/nextjs', () => ({ captureException: jest.fn() }));

const owner = ownerAskingThrough as jest.Mock;
const offer = voicesToOffer as jest.Mock;
const tokenBefore = process.env.BOT_SERVICE_TOKEN;

const voice = (voiceId: string, description: string, languages: string[] = ['en']) => ({ voiceId, name: voiceId, description, languages });
const VOICES = [
  voice('adam', 'deep male voice'),
  voice('bella', 'bright female voice'),
  voice('cara', 'soft, gentle female voice'),
  voice('salma', 'female voice', ['ar']),
  voice('dan', 'calm male voice', []),
];
const ids = (answer: { voices: { voiceId: string }[] }) => answer.voices.map((one) => one.voiceId);

const ask = (body: Record<string, unknown>, token: string | null = 'bot-server-secret') =>
  POST(
    new NextRequest('http://localhost:3333/api/bots/b1/self/voices', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', ...(token ? { Authorization: `Bearer ${token}` } : {}) },
      body: JSON.stringify(body),
    }),
    { params: Promise.resolve({ id: 'b1' }) },
  );

beforeEach(() => {
  jest.clearAllMocks();
  process.env.BOT_SERVICE_TOKEN = 'bot-server-secret';
  owner.mockResolvedValue('owner-1');
  offer.mockResolvedValue({ ok: true, offer: { voices: [] } });
});
afterAll(() => {
  if (tokenBefore === undefined) delete process.env.BOT_SERVICE_TOKEN;
  else process.env.BOT_SERVICE_TOKEN = tokenBefore;
});

it('puts the voices that sound as wished first, and a woman is never read as a man', () => {
  // "female" holds "male": words are matched whole
  expect(ids(voicesMatching(VOICES, { wish: "a woman's voice", language: 'en' })).slice(0, 2)).toEqual(['bella', 'cara']);
  expect(ids(voicesMatching(VOICES, { wish: 'a man', language: 'en' }))[0]).toBe('adam');
  expect(ids(voicesMatching(VOICES, { wish: 'calmer woman' }))[0]).toBe('cara');
});

it('keeps to the language asked for, says when none lists it, and leaves out the voice it has', () => {
  expect(ids(voicesMatching(VOICES, { language: 'ar-KW' }))).toEqual(['salma']);
  const none = voicesMatching(VOICES, { language: 'fr' });
  expect(none.language).toBe(false);
  expect(ids(none)).toEqual(['dan']);
  expect(ids(voicesMatching(VOICES, { language: 'en', current: 'adam' }))).not.toContain('adam');
});

it('offers no voice of another language when only the one it has speaks the language asked for', () => {
  const two = [
    { voiceId: 'mine', name: 'Mine', description: '', languages: ['ar'] },
    { voiceId: 'other', name: 'Other', description: '', languages: ['en'] },
  ];
  expect(voicesMatching(two, { language: 'ar', current: 'mine' })).toEqual({ voices: [], language: true });
  // Nothing asked: their other voice stays open to them, whatever it speaks
  expect(ids(voicesMatching(two, { current: 'mine', preferred: ['ar'] }))).toEqual(['other']);
});

it('keeps hearing and speaking on one talking model when only the voice changes', () => {
  const live = { recognition: { providerId: 'ai', model: 'talk-1' }, speech: { providerId: 'ai', model: 'talk-1', voiceId: 'a' } };
  const listed = { voiceId: 'b', name: 'Bee', model: 'talk-2' };
  expect(withVoice(live as never, listed)).toEqual({ providerId: 'ai', model: 'talk-1', voiceId: 'b', voiceName: 'Bee' });
  const apart = { recognition: { providerId: 'ears', model: 'hear-1' }, speech: { providerId: 'ai', model: 'say-1', voiceId: 'a' } };
  expect(withVoice(apart as never, { ...listed, model: 'say-2' }).model).toBe('say-2');
});

it(`offers at most ${VOICES_OFFERED}`, () => {
  const many = Array.from({ length: 20 }, (_, at) => voice(`v${at}`, 'a voice'));
  expect(voicesMatching(many, {}).voices).toHaveLength(VOICES_OFFERED);
});

it('takes a change of voice or going back, never both, and never an empty ask', () => {
  expect(voiceAskSchema.safeParse({ voiceId: 'adam' }).success).toBe(true);
  // Turning voice on starts paid speech: no ask does it
  expect(voiceAskSchema.safeParse({ on: true }).success).toBe(false);
  expect(voiceAskSchema.safeParse({ voiceId: 'adam', on: true }).success).toBe(false);
  expect(voiceAskSchema.safeParse({ back: true }).success).toBe(true);
  expect(voiceAskSchema.safeParse({ on: false }).success).toBe(true);
  for (const wrong of [{}, { back: true, voiceId: 'adam' }, { back: true, on: false }, { language: 'english please' }, { providerId: 'p1' }]) {
    expect(voiceAskSchema.safeParse(wrong).success).toBe(false);
  }
});

it('keeps to the language it already speaks when none is asked, and knows three-letter codes', () => {
  expect(ids(voicesMatching(VOICES, { wish: 'a woman', preferred: ['ar'] }))).toEqual(['salma']);
  expect(ids(voicesMatching(VOICES, { language: 'ara' }))).toEqual(['salma']);
  // The only voice that speaks it is the one it has: not offered again, and still a language that is listed
  const only = voicesMatching(VOICES, { language: 'ar', current: 'salma' });
  expect(only.language).toBe(true);
  expect(ids(only)).toEqual(['dan']);
});

it('lists voices only for the bot server and only for the owner', async () => {
  expect((await ask({ userId: 'sara' }, 'wrong')).status).toBe(401);
  owner.mockResolvedValue(null);
  expect((await ask({ userId: 'omar' })).status).toBe(404);
  expect(offer).not.toHaveBeenCalled();
  owner.mockResolvedValue('owner-1');
  expect((await ask({ userId: 'sara', language: 'ar' })).status).toBe(200);
  expect(offer).toHaveBeenCalledWith('b1', 'owner-1', { userId: 'sara', language: 'ar' });
  expect((await ask({ language: 'ar' })).status).toBe(400);
});

it('answers that the voice moved when another write takes its place in the same moment', async () => {
  const db = prisma as unknown as { $transaction: jest.Mock };
  db.$transaction = jest.fn().mockRejectedValue(new Error('deadlock detected'));
  expect(await changeItself('b1', { userId: 'sara', voice: { voiceId: 'adam' } })).toMatchObject({ ok: false, status: 409 });
  db.$transaction.mockRejectedValue(new Error('the database is gone'));
  await expect(changeItself('b1', { userId: 'sara', voice: { voiceId: 'adam' } })).rejects.toThrow('gone');
});
