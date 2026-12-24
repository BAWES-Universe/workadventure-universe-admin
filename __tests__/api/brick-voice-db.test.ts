/**
 * A Brick changing its own voice at its owner's ask (lib/brick-voice.ts), against a real database, with the voice company's list
 * stood in for: only the company's own voices, only on what it speaks with, and going back. Runs only with ROLES_DB_TEST=yes and
 * a DATABASE_URL to a migrated throwaway database:
 *
 *   ROLES_DB_TEST=yes DATABASE_URL=postgres://... npx jest --runInBand __tests__/api/brick-voice-db.test.ts
 */
import { randomUUID } from 'node:crypto';

jest.mock('@sentry/nextjs', () => ({ captureException: jest.fn() }));

import { prisma } from '@/lib/db';
import { makeBrick } from '@/lib/brick-make';
import { changeItself } from '@/lib/brick-self';
import { voicesToOffer } from '@/lib/brick-voice';
import { encryptApiKey } from '@/lib/encryption';

const run = process.env.ROLES_DB_TEST === 'yes' ? describe : describe.skip;
const tag = randomUUID().slice(0, 8);
const people: string[] = [];
const providers: string[] = [];
const voice = (voice_id: string, name: string, category: string, description: string, language = 'en') => ({
  voice_id,
  name,
  category,
  description,
  verified_languages: [{ language }],
});
const COMPANY = [
  voice('v-start', 'Rachel', 'premade', 'clear female voice'),
  voice('v-soft', 'Lily', 'premade', 'soft calm female voice'),
  voice('v-deep', 'George', 'premade', 'deep warm male voice'),
  voice('v-made', 'Sounds like someone', 'generated', 'calm female voice'),
  voice('v-copy', 'A real singer', 'cloned', 'calm female voice'),
  voice('v-arabic', 'Salma', 'premade', 'female voice', 'ar'),
];

async function person(name: string) {
  const user = await prisma.user.create({ data: { uuid: `${name}-${tag}`, email: `${name}-${tag}@example.test`, name } });
  people.push(user.id);
  return user;
}

const row = (id: string) => prisma.bot.findUniqueOrThrow({ where: { id }, select: { voiceEnabled: true, voiceRevision: true } });

run('a Brick changes its voice when its owner asks', () => {
  const keyBefore = process.env.ENCRYPTION_KEY;
  const fetchBefore = global.fetch;

  beforeAll(async () => {
    process.env.ENCRYPTION_KEY = 'ab'.repeat(32);
    global.fetch = jest.fn(async () => new Response(JSON.stringify({ voices: COMPANY, has_more: false }), { status: 200 })) as typeof fetch;
    await prisma.voiceProvider.updateMany({ where: { ownerId: null }, data: { defaultSpeech: false, defaultRecognition: false } });
    const speaks = await prisma.voiceProvider.create({
      data: {
        adapter: 'elevenlabs', name: `speaks-${tag}`, speech: true, enabled: true, defaultSpeech: true, apiKeyEncrypted: encryptApiKey('k'),
        models: [{ id: 'eleven_flash_v2_5', kind: 'speech' }], defaultVoiceId: 'v-start', defaultVoiceName: 'Rachel',
      },
    });
    const hears = await prisma.voiceProvider.create({
      data: { adapter: 'deepgram', name: `hears-${tag}`, recognition: true, enabled: true, defaultRecognition: true, apiKeyEncrypted: encryptApiKey('k'), models: [{ id: 'nova-3', kind: 'recognition' }] },
    });
    providers.push(speaks.id, hears.id);
  });

  afterAll(async () => {
    await prisma.bot.deleteMany({ where: { ownerId: { in: people } } });
    await prisma.user.deleteMany({ where: { id: { in: people } } });
    await prisma.voiceProvider.deleteMany({ where: { id: { in: providers } } });
    process.env.ENCRYPTION_KEY = keyBefore;
    global.fetch = fetchBefore;
    await prisma.$disconnect();
  });

  it('offers the company’s own voices, changes to one, and goes back step by step', async () => {
    const sara = await person('voice-sara');
    const made = await makeBrick(sara.id, { name: 'Pixel' });

    const offered = await voicesToOffer(made.id, sara.id, { wish: 'a calm woman', language: 'en' });
    expect(offered).toMatchObject({ ok: true, offer: { canPick: true, languageListed: true, voice: { name: 'Rachel', on: false } } });
    // Neither a copy of a real person nor a voice someone designed is offered, and the voice it has is not offered again
    expect(offered.ok && offered.offer.voices.map((one) => one.voiceId)).toEqual(['v-soft', 'v-deep']);

    expect(await changeItself(made.id, { userId: sara.uuid, voice: { voiceId: 'v-copy' } })).toMatchObject({ ok: false, status: 400 });
    expect(await row(made.id)).toEqual({ voiceEnabled: false, voiceRevision: null });

    // A change of voice alone never turns voice on
    const first = await changeItself(made.id, { userId: sara.uuid, voice: { voiceId: 'v-soft' } });
    expect(first).toMatchObject({ ok: true, changed: { voice: { before: { revision: null, on: false }, after: { revision: 1, name: 'Lily', on: false } } } });
    expect(await row(made.id)).toEqual({ voiceEnabled: false, voiceRevision: 1 });

    const on = await changeItself(made.id, { userId: sara.uuid, voice: { on: true } });
    expect(on).toMatchObject({ ok: true, changed: { voice: { before: { on: false }, after: { revision: 2, name: 'Lily', on: true } } } });
    expect(await row(made.id)).toEqual({ voiceEnabled: true, voiceRevision: 2 });

    const second = await changeItself(made.id, { userId: sara.uuid, voice: { voiceId: 'v-deep', expression: 'restrained' } });
    expect(second).toMatchObject({ ok: true, changed: { voice: { before: { revision: 2, name: 'Lily' }, after: { revision: 3, name: 'George', expression: 'restrained' } } } });

    const back = await changeItself(made.id, { userId: sara.uuid, voice: { back: true } });
    expect(back).toMatchObject({ ok: true, changed: { voice: { after: { revision: 2, name: 'Lily', on: true } } } });
    expect(await row(made.id)).toEqual({ voiceEnabled: true, voiceRevision: 2 });
    // And again: the switch goes back off, on the same voice
    expect(await changeItself(made.id, { userId: sara.uuid, voice: { back: true } })).toMatchObject({ ok: true, changed: { voice: { after: { revision: 1, name: 'Lily', on: false } } } });
    expect(await row(made.id)).toEqual({ voiceEnabled: false, voiceRevision: 1 });

    // Turning it on was a step of its own, then the first change: back to no voice means voice off too
    const further = await changeItself(made.id, { userId: sara.uuid, voice: { back: true } });
    expect(further).toMatchObject({ ok: true, changed: { voice: { after: { revision: null, name: null, on: false } } } });
    expect(await row(made.id)).toEqual({ voiceEnabled: false, voiceRevision: null });
    expect(await changeItself(made.id, { userId: sara.uuid, voice: { back: true } })).toMatchObject({ ok: false, status: 400 });
  });

  it('turns voice on only when asked, and takes that back with the change that did it', async () => {
    const nora = await person('voice-nora');
    const made = await makeBrick(nora.id, { name: 'Pixel' });
    await changeItself(made.id, { userId: nora.uuid, voice: { language: 'ar', on: true } });
    expect(await row(made.id)).toEqual({ voiceEnabled: true, voiceRevision: 1 });
    const revision = await prisma.botVoiceRevision.findFirstOrThrow({ where: { botId: made.id } });
    expect(revision.profile).toMatchObject({ speech: { voiceId: 'v-start' }, language: { mode: 'fixed', code: 'ar' } });
    await changeItself(made.id, { userId: nora.uuid, voice: { back: true } });
    expect(await row(made.id)).toEqual({ voiceEnabled: false, voiceRevision: null });
  });

  it('takes back turning voice off and on without changing the voice, and never goes back to another company', async () => {
    const huda = await person('voice-huda');
    const made = await makeBrick(huda.id, { name: 'Pixel' });
    const pageRevision = (number: number, providerId: string, voiceId: string) =>
      prisma.botVoiceRevision.create({
        data: { botId: made.id, number, publishedById: huda.id, profile: { recognition: { providerId: providers[1], model: 'nova-3' }, speech: { providerId, model: 'eleven_flash_v2_5', voiceId } } },
      });
    await pageRevision(1, randomUUID(), 'v-elsewhere');
    await pageRevision(2, providers[0], 'v-soft');
    await prisma.bot.update({ where: { id: made.id }, data: { voiceRevision: 2 } });
    await prisma.botVoiceDraft.create({ data: { botId: made.id, updatedById: huda.id, profile: (await prisma.botVoiceRevision.findFirstOrThrow({ where: { botId: made.id, number: 2 } })).profile ?? {} } });

    expect(await changeItself(made.id, { userId: huda.uuid, voice: { back: true } })).toMatchObject({ ok: false, status: 409 });

    await changeItself(made.id, { userId: huda.uuid, voice: { on: true } });
    expect(await row(made.id)).toEqual({ voiceEnabled: true, voiceRevision: 3 });
    await changeItself(made.id, { userId: huda.uuid, voice: { on: false } });
    expect(await row(made.id)).toEqual({ voiceEnabled: false, voiceRevision: 4 });
    expect(await changeItself(made.id, { userId: huda.uuid, voice: { back: true } })).toMatchObject({ ok: true, changed: { voice: { after: { on: true } } } });
    expect(await row(made.id)).toEqual({ voiceEnabled: true, voiceRevision: 3 });

    // A draft that only mirrored the voice follows it
    await changeItself(made.id, { userId: huda.uuid, voice: { voiceId: 'v-deep' } });
    const draft = await prisma.botVoiceDraft.findUniqueOrThrow({ where: { botId: made.id } });
    expect(draft.profile).toMatchObject({ speech: { voiceId: 'v-deep' } });
    // A language the voice doesn't list is said
    expect(await changeItself(made.id, { userId: huda.uuid, voice: { language: 'ar' } })).toMatchObject({ ok: true, changed: { voice: { after: { speaksLanguage: false } } } });
  });

  it('is not found for anyone but its owner', async () => {
    const omar = await person('voice-omar');
    const lina = await person('voice-lina');
    const made = await makeBrick(omar.id, { name: 'Pixel' });
    expect(await changeItself(made.id, { userId: lina.uuid, voice: { voiceId: 'v-soft' } })).toMatchObject({ ok: false, status: 404 });
    expect(await row(made.id)).toEqual({ voiceEnabled: false, voiceRevision: null });
  });
});
