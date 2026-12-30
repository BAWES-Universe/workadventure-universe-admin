/**
 * Turning a voice company off gives each Brick the closest voice on Universe AI's speaking company (item 63): one that lists the
 * same language first, then man or woman, then tone. Language never blocks a match. Nothing here calls a company.
 */
import type { VoiceProvider } from '@prisma/client';
import { borrowUniverseAi, type VoiceProfile } from '@/lib/bot-voice';
import { prisma } from '@/lib/db';
import { closestVoice, genderOf, offMatchesToSave, planOffMatches, refreshOffMatches } from '@/lib/voice-match';
import { matchVoices, VoiceListRefused, type MatchVoice } from '@/lib/voice-voices';

jest.mock('@sentry/nextjs', () => ({ captureException: jest.fn() }));
jest.mock('@/lib/voice-voices', () => ({ ...jest.requireActual('@/lib/voice-voices'), matchVoices: jest.fn() }));
jest.mock('@/lib/db', () => ({
  prisma: {
    $transaction: jest.fn(),
    $queryRaw: jest.fn(),
    voiceProvider: { findFirst: jest.fn(), findUnique: jest.fn() },
    appSetting: { findUnique: jest.fn(), findMany: jest.fn(), upsert: jest.fn(), deleteMany: jest.fn() },
  },
}));

const db = prisma as unknown as { $transaction: jest.Mock; $queryRaw: jest.Mock; voiceProvider: Record<string, jest.Mock>; appSetting: Record<string, jest.Mock> };
const listed = matchVoices as jest.Mock;

const voice = (voiceId: string, changes: Partial<MatchVoice> = {}): MatchVoice => ({ voiceId, name: voiceId[0].toUpperCase() + voiceId.slice(1), description: '', languages: ['en'], previewUrl: null, model: 'sonic-3', ...changes });
const OLD = [
  voice('jessica', { description: 'Warm female voice', languages: ['en'] }),
  voice('george', { description: 'Deep male voice', languages: ['en'] }),
  voice('layla', { description: 'Clear female voice', languages: ['ar'] }),
  voice('pierre', { description: 'Male', languages: ['fr'] }),
];
const NEW = [
  voice('ronald', { description: 'Deep, calm man', languages: ['en'] }),
  voice('brooke', { description: 'Warm woman', languages: ['en'] }),
  voice('katie', { description: 'Bright woman', languages: ['en'] }),
  voice('hana', { description: 'Clear, soft', gender: 'feminine', languages: ['ar'] }),
];

const row = (changes: Partial<VoiceProvider> & { id: string }) =>
  ({ adapter: 'cartesia', name: 'Cartesia', recognition: false, speech: true, enabled: true, ownerId: null, apiKeyEncrypted: 'x', models: [{ id: 'sonic-3', kind: 'speech' }], defaultRecognition: false, defaultSpeech: false, defaultVoiceId: null, defaultVoiceName: null, ...changes }) as unknown as VoiceProvider;
const eleven = row({ id: 'eleven', adapter: 'elevenlabs', name: 'ElevenLabs' });
const cartesia = row({ id: 'cart', defaultSpeech: true });

const brick = (botId: string, voiceId: string, language?: string) => ({
  botId,
  name: botId,
  voiceOn: true,
  profile: { speech: { providerId: 'eleven', model: 'm', voiceId, voiceName: voiceId }, language: language ? { mode: 'fixed', code: language } : { mode: 'follow' } },
});

beforeEach(() => {
  jest.clearAllMocks();
  db.$transaction.mockImplementation(async (work: (tx: unknown) => unknown) => work(prisma));
  db.voiceProvider.findFirst.mockResolvedValue(cartesia);
  db.voiceProvider.findUnique.mockResolvedValue(eleven);
  db.$queryRaw.mockResolvedValue([brick('mais', 'jessica'), brick('concierge', 'george'), brick('salma', 'layla'), brick('louis', 'pierre')]);
  listed.mockImplementation(async (id: string) => (id === 'eleven' ? OLD : NEW));
});

describe('the closest voice', () => {
  it('reads man or woman from a company’s own field before the description', () => {
    expect(genderOf('Female', 'a man')).toBe('woman');
    expect(genderOf(undefined, 'Calm male narrator')).toBe('man');
    expect(genderOf('neutral', 'Bright')).toBeNull();
  });

  it('prefers the language, then man or woman, then tone', () => {
    const want = { language: 'en', gender: 'woman' as const, tone: ['warm'] };
    expect(closestVoice(want, NEW)?.voiceId).toBe('brooke');
    // Man or woman counts before tone
    expect(closestVoice({ ...want, gender: 'man' }, NEW)?.voiceId).toBe('ronald');
    // Between equals, the one fewer Bricks were given
    expect(closestVoice({ ...want, tone: [] }, NEW, new Map([['brooke', 2]]))?.voiceId).toBe('katie');
  });

  it('prefers a voice that lists the language over a closer one that doesn’t', () => {
    expect(closestVoice({ language: 'ar', gender: 'man', tone: ['deep'] }, NEW)?.voiceId).toBe('hana');
    // A voice of a company whose voices all speak every language (xAI, Google, Soniox) counts as listing it
    expect(closestVoice({ language: 'fr', gender: null, tone: [] }, [voice('ivy'), voice('eve', { languages: [], everyLanguage: true })])?.voiceId).toBe('eve');
  });

  it('still picks by man or woman, then tone, when no voice lists the language or the language isn’t known', () => {
    for (const language of ['fr', null]) {
      expect(closestVoice({ language, gender: 'man', tone: [] }, NEW)?.voiceId).toBe('ronald');
      expect(closestVoice({ language, gender: 'woman', tone: ['warm'] }, NEW)?.voiceId).toBe('brooke');
    }
    expect(closestVoice({ language: 'en', gender: null, tone: [] }, [voice('x', { languages: [] })])?.voiceId).toBe('x');
    expect(closestVoice({ language: 'en', gender: null, tone: [] }, [])).toBeNull();
  });
});

describe('turning a company off', () => {
  it('matches each Brick on Universe AI’s speaking company, also where no voice lists its language', async () => {
    const plan = await planOffMatches('eleven');
    expect(plan.to?.id).toBe('cart');
    expect(plan.bricks.map((each) => [each.botId, each.match])).toEqual([['mais', 'brooke'], ['concierge', 'ronald'], ['salma', 'hana'], ['louis', 'ronald']]);
    expect(db.appSetting.upsert).not.toHaveBeenCalled();
  });

  it('keeps a fixed language over the old voice’s own', async () => {
    db.$queryRaw.mockResolvedValue([brick('mais', 'jessica', 'ar')]);
    expect((await planOffMatches('eleven')).bricks[0].match).toBe('hana');
  });

  const savedVoices = async () => {
    const saved = await offMatchesToSave('eleven');
    expect(saved!.toProviderId).toBe('cart');
    return Object.fromEntries(Object.entries(saved!.voices).map(([id, each]) => [id, each.voice?.voiceId ?? null]));
  };

  it('saves the closest voice for each', async () => {
    expect(await savedVoices()).toEqual({ mais: 'brooke', concierge: 'ronald', salma: 'hana', louis: 'ronald' });
  });

  it('saves none only when the new company lists no voice at all', async () => {
    listed.mockImplementation(async (id: string) => (id === 'eleven' ? OLD : []));
    expect(await savedVoices()).toEqual({ mais: null, concierge: null, salma: null, louis: null });
  });

  it('matches none while the new company’s voices can’t be read', async () => {
    listed.mockImplementation(async (id: string) => {
      if (id === 'eleven') return OLD;
      throw new VoiceListRefused('Cartesia can’t be reached.', 502);
    });
    const plan = await planOffMatches('eleven');
    expect(plan.failure).toBe('Cartesia can’t be reached.');
    expect(plan.bricks.every((each) => each.match === null)).toBe(true);
  });

  it('saves nothing for a default, which can’t be turned off, or with no other company to speak', async () => {
    db.voiceProvider.findUnique.mockResolvedValue(row({ id: 'eleven', defaultSpeech: true }));
    expect(await offMatchesToSave('eleven')).toBeNull();
    db.voiceProvider.findUnique.mockResolvedValue(eleven);
    db.voiceProvider.findFirst.mockResolvedValue(null);
    expect(await offMatchesToSave('eleven')).toBeNull();
  });

  it('matches again, from what the old voice was like, when Universe AI moves its speaking company', async () => {
    db.appSetting.findMany.mockResolvedValue([{ key: 'voice.offMatches.eleven' }]);
    db.appSetting.findUnique.mockResolvedValue({ value: { toProviderId: 'was', voices: { mais: { want: { language: 'en', gender: 'woman', tone: ['warm'] }, voice: null } } } });
    db.voiceProvider.findUnique.mockResolvedValue(row({ id: 'eleven', adapter: 'elevenlabs', enabled: false }));
    await refreshOffMatches('u-root');
    expect(db.appSetting.upsert.mock.calls[0][0].update.value).toMatchObject({ toProviderId: 'cart', voices: { mais: { voice: { voiceId: 'brooke', model: 'sonic-3' } } } });
  });
});

describe('a Brick while its company is off', () => {
  const profile: VoiceProfile = { recognition: { providerId: 'ears', model: 'r' }, speech: { providerId: 'eleven', model: 'm', voiceId: 'jessica', voiceName: 'Jessica' }, expression: 'natural', language: { mode: 'follow' } };
  const ears = row({ id: 'ears', recognition: true, speech: false, models: [{ id: 'r', kind: 'recognition' }] });
  const off = row({ id: 'eleven', adapter: 'elevenlabs', enabled: false });
  const map = new Map([ears, off, row({ id: 'cart', defaultSpeech: true, defaultVoiceId: 'katie', defaultVoiceName: 'Katie' })].map((each) => [each.id, each]));
  const brooke = { voiceId: 'brooke', voiceName: 'Brooke', model: 'sonic-3' };

  it('speaks with its matched voice, without its saved profile changing', () => {
    expect(borrowUniverseAi(profile, map, { toProviderId: 'cart', voice: brooke }).speech).toEqual({ providerId: 'cart', model: 'sonic-3', voiceId: 'brooke', voiceName: 'Brooke' });
    expect(profile.speech.voiceId).toBe('jessica');
  });

  it('stays in text with no match, or a match made for another company', () => {
    expect(borrowUniverseAi(profile, map, { toProviderId: 'cart', voice: null }).speech.providerId).toBe('eleven');
    expect(borrowUniverseAi(profile, map, { toProviderId: 'was', voice: brooke }).speech.providerId).toBe('eleven');
  });

  it('borrows the starting voice when its company was turned off before voices were matched', () => {
    expect(borrowUniverseAi(profile, map).speech).toMatchObject({ providerId: 'cart', voiceId: 'katie' });
  });
});
