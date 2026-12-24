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
import { changeItself, selfChangeSchema } from '@/lib/brick-self';
import { applyVoice, planVoice, voicesToOffer } from '@/lib/brick-voice';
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

  const switchOn = (id: string) => prisma.bot.update({ where: { id }, data: { voiceEnabled: true } });

  it('offers the company’s own voices, changes to one, and goes back step by step', async () => {
    const sara = await person('voice-sara');
    const made = await makeBrick(sara.id, { name: 'Pixel' });

    const offered = await voicesToOffer(made.id, sara.id, { wish: 'a calm woman', language: 'en' });
    expect(offered).toMatchObject({ ok: true, offer: { canPick: true, languageListed: true, voice: { name: 'Rachel', on: false } } });
    // Neither a copy of a real person nor a voice someone designed is offered, and the voice it has is not offered again
    expect(offered.ok && offered.offer.voices.map((one) => one.voiceId)).toEqual(['v-soft', 'v-deep']);

    expect(await changeItself(made.id, { userId: sara.uuid, voice: { voiceId: 'v-copy' } })).toMatchObject({ ok: false, status: 400 });
    expect(await row(made.id)).toEqual({ voiceEnabled: false, voiceRevision: null });

    // A change of voice never turns voice on
    const first = await changeItself(made.id, { userId: sara.uuid, voice: { voiceId: 'v-soft' } });
    expect(first).toMatchObject({ ok: true, changed: { voice: { before: { revision: null, on: false }, after: { revision: 1, name: 'Lily', on: false } } } });
    expect(await row(made.id)).toEqual({ voiceEnabled: false, voiceRevision: 1 });

    await switchOn(made.id);
    const second = await changeItself(made.id, { userId: sara.uuid, voice: { voiceId: 'v-deep', expression: 'restrained' } });
    expect(second).toMatchObject({ ok: true, changed: { voice: { before: { revision: 1, name: 'Lily' }, after: { revision: 2, name: 'George', expression: 'restrained', on: true } } } });

    const back = await changeItself(made.id, { userId: sara.uuid, voice: { back: true } });
    expect(back).toMatchObject({ ok: true, changed: { voice: { after: { revision: 1, name: 'Lily', on: true } } } });
    expect(await row(made.id)).toEqual({ voiceEnabled: true, voiceRevision: 1 });

    // Back to no voice means voice off too
    const further = await changeItself(made.id, { userId: sara.uuid, voice: { back: true } });
    expect(further).toMatchObject({ ok: true, changed: { voice: { after: { revision: null, name: null, on: false } } } });
    expect(await row(made.id)).toEqual({ voiceEnabled: false, voiceRevision: null });
    expect(await changeItself(made.id, { userId: sara.uuid, voice: { back: true } })).toMatchObject({ ok: false, status: 400 });
  });

  it('never turns voice on by any ask, going back included', async () => {
    const nora = await person('voice-nora');
    const made = await makeBrick(nora.id, { name: 'Pixel' });
    expect(selfChangeSchema.safeParse({ userId: nora.uuid, voice: { on: true } }).success).toBe(false);
    await changeItself(made.id, { userId: nora.uuid, voice: { language: 'ar' } });
    expect(await row(made.id)).toEqual({ voiceEnabled: false, voiceRevision: 1 });
    const revision = await prisma.botVoiceRevision.findFirstOrThrow({ where: { botId: made.id } });
    expect(revision.profile).toMatchObject({ speech: { voiceId: 'v-start' }, language: { mode: 'fixed', code: 'ar' } });
    await switchOn(made.id);
    expect(await changeItself(made.id, { userId: nora.uuid, voice: { on: false } })).toMatchObject({ ok: true, changed: { voice: { after: { on: false } } } });
    expect(await row(made.id)).toEqual({ voiceEnabled: false, voiceRevision: 1 });
    await changeItself(made.id, { userId: nora.uuid, voice: { back: true } });
    expect(await row(made.id)).toEqual({ voiceEnabled: false, voiceRevision: null });
  });

  const page = async (botId: string, ownerId: string, number: number, speech: { providerId: string; model: string; voiceId: string }) => {
    await prisma.botVoiceRevision.create({ data: { botId, number, publishedById: ownerId, profile: { recognition: { providerId: providers[1], model: 'nova-3' }, speech } } });
    await prisma.bot.update({ where: { id: botId }, data: { voiceRevision: number } });
  };
  const speaks = (voiceId: string, model = 'eleven_flash_v2_5') => ({ providerId: providers[0], model, voiceId });

  it('goes back only to the same company and model, and only to a voice that could be asked for', async () => {
    const huda = await person('voice-huda');
    const made = await makeBrick(huda.id, { name: 'Pixel' });
    const back = () => changeItself(made.id, { userId: huda.uuid, voice: { back: true } });

    await page(made.id, huda.id, 1, { providerId: randomUUID(), model: 'eleven_flash_v2_5', voiceId: 'v-elsewhere' });
    await page(made.id, huda.id, 2, speaks('v-soft'));
    expect(await back()).toMatchObject({ ok: false, status: 409, error: expect.stringContaining('company or model') });

    // A voice picked on the page that asking couldn't pick (a copy of someone) is not gone back to by asking
    await page(made.id, huda.id, 3, speaks('v-copy'));
    await page(made.id, huda.id, 4, speaks('v-deep'));
    expect(await back()).toMatchObject({ ok: false, status: 409, error: expect.stringContaining('only be set on its page') });
    expect(await row(made.id)).toEqual({ voiceEnabled: false, voiceRevision: 4 });

    // Universe AI's starting voice can always be gone back to
    await page(made.id, huda.id, 5, speaks('v-start'));
    await page(made.id, huda.id, 6, speaks('v-soft'));
    expect(await back()).toMatchObject({ ok: true, changed: { voice: { after: { revision: 5 } } } });
  });

  it('keeps a draft that mirrored the voice in step, says a language the voice lacks, and gives way to a change made meanwhile', async () => {
    const rana = await person('voice-rana');
    const made = await makeBrick(rana.id, { name: 'Pixel' });
    await page(made.id, rana.id, 1, speaks('v-soft'));
    const published = await prisma.botVoiceRevision.findFirstOrThrow({ where: { botId: made.id } });
    await prisma.botVoiceDraft.create({ data: { botId: made.id, updatedById: rana.id, profile: published.profile ?? {} } });

    await changeItself(made.id, { userId: rana.uuid, voice: { voiceId: 'v-deep' } });
    const draft = await prisma.botVoiceDraft.findUniqueOrThrow({ where: { botId: made.id } });
    expect(draft.profile).toMatchObject({ speech: { voiceId: 'v-deep' } });
    expect(await changeItself(made.id, { userId: rana.uuid, voice: { language: 'ar' } })).toMatchObject({ ok: true, changed: { voice: { after: { speaksLanguage: false } } } });

    // The company's settings change between the checks and the write: nothing is written
    const planned = await planVoice(made.id, rana.id, { voiceId: 'v-soft' });
    if (!planned.ok) throw new Error(planned.error);
    const before = await row(made.id);
    await prisma.voiceProvider.update({ where: { id: providers[0] }, data: { region: 'changed' } });
    const written = await prisma.$transaction((tx) => applyVoice(tx, made.id, rana.id, planned.plan, { voice_revision: before.voiceRevision, voice_enabled: before.voiceEnabled }));
    expect(written).toBeNull();
    expect(await row(made.id)).toEqual(before);
    await prisma.voiceProvider.update({ where: { id: providers[0] }, data: { region: null } });
  });

  it('is not found for anyone but its owner', async () => {
    const omar = await person('voice-omar');
    const lina = await person('voice-lina');
    const made = await makeBrick(omar.id, { name: 'Pixel' });
    expect(await changeItself(made.id, { userId: lina.uuid, voice: { voiceId: 'v-soft' } })).toMatchObject({ ok: false, status: 404 });
    expect(await row(made.id)).toEqual({ voiceEnabled: false, voiceRevision: null });
  });
});
