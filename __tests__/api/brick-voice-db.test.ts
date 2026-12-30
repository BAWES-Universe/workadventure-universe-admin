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
import { publishVoiceDraft, setBotVoiceEnabled } from '@/lib/bot-voice';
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

    // Universe AI's starting voice, one of the company's own here, is gone back to like any of them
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

  const apply = async (botId: string, ownerId: string, plan: Parameters<typeof applyVoice>[3]) => {
    const now = await row(botId);
    return prisma.$transaction((tx) => applyVoice(tx, botId, ownerId, plan, { voice_revision: now.voiceRevision, voice_enabled: now.voiceEnabled }));
  };

  it('takes turns with a save from the page and with the switch, in the same moment', async () => {
    const dana = await person('voice-dana');
    for (let round = 0; round < 8; round++) {
      const made = await makeBrick(dana.id, { name: `Pixel ${round}` });
      await changeItself(made.id, { userId: dana.uuid, voice: { voiceId: 'v-soft' } });
      const draft = await prisma.botVoiceRevision.findFirstOrThrow({ where: { botId: made.id } });
      await prisma.botVoiceDraft.create({ data: { botId: made.id, updatedById: dana.id, profile: draft.profile ?? {} } });
      const [asked] = await Promise.all([changeItself(made.id, { userId: dana.uuid, voice: { voiceId: 'v-deep' } }), publishVoiceDraft(made.id, null, dana.id)]);
      // The page's save never fails for it; the ask either happens or says to ask again
      if (!asked.ok) expect(asked.status).toBe(409);

      // Switched on while "talk like before" takes the only voice away: never left on with nothing to say
      const bare = await makeBrick(dana.id, { name: `Quiet ${round}` });
      await changeItself(bare.id, { userId: dana.uuid, voice: { voiceId: 'v-soft' } });
      await Promise.allSettled([setBotVoiceEnabled(bare.id, true), changeItself(bare.id, { userId: dana.uuid, voice: { back: true } })]);
      const left = await row(bare.id);
      expect(left.voiceRevision === null && left.voiceEnabled).toBe(false);
    }
  });

  it('does not turn voice on when the voice it checked has been taken away again', async () => {
    const lina = await person('voice-noor');
    const made = await makeBrick(lina.id, { name: 'Pixel' });
    const setRevision = (voiceRevision: number | null) => prisma.bot.update({ where: { id: made.id }, data: { voiceRevision } });
    await changeItself(made.id, { userId: lina.uuid, voice: { voiceId: 'v-soft' } });
    await setRevision(null);
    // A first voice lands as the check reads the Brick, and "talk like before" takes it away before the switch is written
    const readBot = prisma.bot.findUnique.bind(prisma.bot);
    const readRevision = prisma.botVoiceRevision.findUnique.bind(prisma.botVoiceRevision);
    const bots = jest.spyOn(prisma.bot, 'findUnique').mockImplementation(((args: Parameters<typeof readBot>[0]) =>
      (async () => {
        if (args.select?.voiceEnabled) await setRevision(1);
        return readBot(args);
      })()) as never);
    const revisions = jest.spyOn(prisma.botVoiceRevision, 'findUnique').mockImplementation(((args: Parameters<typeof readRevision>[0]) =>
      (async () => {
        const found = await readRevision(args);
        await setRevision(null);
        return found;
      })()) as never);
    try {
      await expect(setBotVoiceEnabled(made.id, true)).rejects.toMatchObject({ status: 409 });
    } finally {
      bots.mockRestore();
      revisions.mockRestore();
    }
    expect(await row(made.id)).toEqual({ voiceEnabled: false, voiceRevision: null });
  });

  it('never starts speech with a first voice, and gives way to the server’s settings changing or being saved', async () => {
    const amal = await person('voice-amal');
    const made = await makeBrick(amal.id, { name: 'Pixel' });
    // On with no voice says nothing; asking for one doesn't make it speak
    await switchOn(made.id);
    expect(await changeItself(made.id, { userId: amal.uuid, voice: { voiceId: 'v-soft' } })).toMatchObject({ ok: true, changed: { voice: { after: { on: false } } } });
    expect(await row(made.id)).toEqual({ voiceEnabled: false, voiceRevision: 1 });

    // Universe AI's default moves between the checks and the write
    const planned = await planVoice(made.id, amal.id, { voiceId: 'v-deep' });
    if (!planned.ok) throw new Error(planned.error);
    await prisma.voiceProvider.update({ where: { id: providers[0] }, data: { defaultSpeech: false } });
    expect(await apply(made.id, amal.id, planned.plan)).toBeNull();
    await prisma.voiceProvider.update({ where: { id: providers[0] }, data: { defaultSpeech: true } });

    // A settings save holding the company's row is not waited for
    let release = () => {};
    let held = () => {};
    const holding = new Promise<void>((resolve) => (held = resolve));
    const save = prisma.$transaction(async (tx) => {
      await tx.voiceProvider.update({ where: { id: providers[0] }, data: { region: null } });
      held();
      await new Promise<void>((resolve) => (release = resolve));
    });
    await holding;
    try {
      expect(await changeItself(made.id, { userId: amal.uuid, voice: { voiceId: 'v-deep' } })).toMatchObject({ ok: false, status: 409 });
    } finally {
      release();
      await save;
    }
    expect(await row(made.id)).toEqual({ voiceEnabled: false, voiceRevision: 1 });
  });

  it('goes back to no voice even when every company it names is gone', async () => {
    const reem = await person('voice-reem');
    const made = await makeBrick(reem.id, { name: 'Pixel' });
    const gone = { providerId: randomUUID(), model: 'x' };
    await prisma.botVoiceRevision.create({ data: { botId: made.id, number: 1, publishedById: reem.id, note: 'Changed by asking (before: no voice)', profile: { recognition: gone, speech: { ...gone, voiceId: 'v' } } } });
    await prisma.bot.update({ where: { id: made.id }, data: { voiceRevision: 1 } });
    expect(await changeItself(made.id, { userId: reem.uuid, voice: { back: true } })).toMatchObject({ ok: true });
    expect(await row(made.id)).toEqual({ voiceEnabled: false, voiceRevision: null });
  });

  it('never puts a copied voice on because a super admin made it the starting voice', async () => {
    const salma = await person('voice-salma');
    const made = await makeBrick(salma.id, { name: 'Pixel' });
    await prisma.voiceProvider.update({ where: { id: providers[0] }, data: { defaultVoiceId: 'v-copy' } });
    try {
      // A language alone would publish the starting voice with it
      expect(await changeItself(made.id, { userId: salma.uuid, voice: { language: 'ar' } })).toMatchObject({ ok: false, status: 409, error: expect.stringContaining('Pick its voice first') });
      expect(await row(made.id)).toEqual({ voiceEnabled: false, voiceRevision: null });
      // Nor is it gone back to
      await page(made.id, salma.id, 1, speaks('v-copy'));
      await page(made.id, salma.id, 2, speaks('v-soft'));
      expect(await changeItself(made.id, { userId: salma.uuid, voice: { back: true } })).toMatchObject({ ok: false, status: 409, error: expect.stringContaining('only be set on its page') });
      expect(await row(made.id)).toEqual({ voiceEnabled: false, voiceRevision: 2 });
    } finally {
      await prisma.voiceProvider.update({ where: { id: providers[0] }, data: { defaultVoiceId: 'v-start' } });
    }
  });

  it('is not found for anyone but its owner', async () => {
    const omar = await person('voice-omar');
    const lina = await person('voice-lina');
    const made = await makeBrick(omar.id, { name: 'Pixel' });
    expect(await changeItself(made.id, { userId: lina.uuid, voice: { voiceId: 'v-soft' } })).toMatchObject({ ok: false, status: 404 });
    expect(await row(made.id)).toEqual({ voiceEnabled: false, voiceRevision: null });
  });
});
