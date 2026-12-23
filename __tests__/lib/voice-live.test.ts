/**
 * Universe AI talks live with (item 65): nothing changes until a live voice is picked, none is picked without a price, and one
 * that is picked listens and speaks for the Bricks on Universe AI's two defaults only. Nothing here calls a company.
 */
import type { VoiceProvider } from '@prisma/client';
import { profileProblem, type VoiceProfile } from '@/lib/bot-voice';
import { prisma } from '@/lib/db';
import { liveVoiceView, setLiveVoice } from '@/lib/voice-live';
import { talkingLive } from '@/lib/voice-live-choice';

jest.mock('@sentry/nextjs', () => ({ captureException: jest.fn() }));
jest.mock('@/lib/db', () => ({
  prisma: { $executeRaw: jest.fn(), voiceProvider: { findMany: jest.fn(), findUnique: jest.fn() }, appSetting: { findUnique: jest.fn(), upsert: jest.fn(), deleteMany: jest.fn() } },
}));

const db = prisma as unknown as { $executeRaw: jest.Mock; voiceProvider: Record<string, jest.Mock>; appSetting: Record<string, jest.Mock> };

const row = (changes: Partial<VoiceProvider> & { id: string }) =>
  ({ adapter: 'elevenlabs', name: changes.id, recognition: false, speech: true, enabled: true, ownerId: null, apiKeyEncrypted: 'x', models: [], defaultRecognition: false, defaultSpeech: false, ...changes }) as unknown as VoiceProvider;
const ears = row({ id: 'soniox', adapter: 'soniox', recognition: true, speech: false, defaultRecognition: true, models: [{ id: 'stt', kind: 'recognition' }] });
const mouth = row({ id: 'eleven', defaultSpeech: true, models: [{ id: 'flash', kind: 'speech' }] });
const xai = row({ id: 'xai', adapter: 'xai', name: 'xAI', recognition: true, models: [] });
const theirs = row({ id: 'k1', ownerId: 'u-ana', models: [{ id: 'flash', kind: 'speech' }] });

const profile: VoiceProfile = { recognition: { providerId: 'soniox', model: 'stt' }, speech: { providerId: 'eleven', model: 'flash', voiceId: 'sarah', voiceName: 'Sarah' }, expression: 'natural', language: { mode: 'follow' } };
const map = (...rows: VoiceProvider[]) => new Map(rows.map((each) => [each.id, each]));
const choice = { providerId: 'xai', model: 'grok-voice-latest', voiceId: 'eve', voiceName: 'Eve', languages: [] as string[] };

let settings: Record<string, unknown>;
beforeEach(() => {
  jest.clearAllMocks();
  settings = {};
  db.appSetting.findUnique.mockImplementation(async ({ where }: { where: { key: string } }) => (where.key in settings ? { value: settings[where.key] } : null));
  db.voiceProvider.findMany.mockResolvedValue([ears, mouth, xai]);
});

describe('a Brick speaking', () => {
  it('is as before while nothing is picked', async () => {
    expect(await talkingLive(profile, map(ears, mouth))).toBeNull();
    expect(db.voiceProvider.findMany).not.toHaveBeenCalled();
  });

  it('on Universe AI’s two defaults talks live once one is picked, with nothing saved', async () => {
    settings['voice.universeAiTalk'] = choice;
    const providers = map(ears, mouth);
    const live = (await talkingLive(profile, providers))!;
    expect(live.recognition).toEqual({ providerId: 'xai', model: 'grok-voice-latest' });
    expect(live.speech).toEqual({ providerId: 'xai', model: 'grok-voice-latest', voiceId: 'eve', voiceName: 'Eve' });
    // The row it names is one it can speak with: it listens, speaks and lists the talking model
    expect(profileProblem(live, providers)).toBeNull();
    expect(profile.speech.providerId).toBe('eleven');
    expect(db.appSetting.upsert).not.toHaveBeenCalled();
  });

  it('keeps its own when a part is on a key or another company, the voice is gone, or doesn’t list its language', async () => {
    settings['voice.universeAiTalk'] = choice;
    const own = { ...profile, speech: { providerId: 'k1', model: 'flash', voiceId: 'x' } };
    expect(await talkingLive(own, map(ears, theirs))).toBeNull();
    const other = row({ id: 'cart', adapter: 'cartesia' });
    expect(await talkingLive({ ...profile, speech: { providerId: 'cart', model: 's', voiceId: 'x' } }, map(ears, other))).toBeNull();
    db.voiceProvider.findMany.mockResolvedValue([ears, mouth]);
    expect(await talkingLive(profile, map(ears, mouth))).toBeNull();
    db.voiceProvider.findMany.mockResolvedValue([ears, mouth, xai]);
    settings['voice.universeAiTalk'] = { ...choice, languages: ['en'] };
    expect(await talkingLive({ ...profile, language: { mode: 'fixed', code: 'ar' } }, map(ears, mouth))).toBeNull();
    expect(await talkingLive({ ...profile, language: { mode: 'fixed', code: 'en' } }, map(ears, mouth))).not.toBeNull();
  });
});

describe('picking one', () => {
  it('says the price isn’t set, and refuses', async () => {
    const view = await liveVoiceView();
    expect(view.live).toBeNull();
    expect(view.options.map((option) => option.providerId)).toEqual(['xai']);
    expect(view.options[0].models.every((model) => model.price === null)).toBe(true);
    await expect(setLiveVoice({ providerId: 'xai', model: 'grok-voice-latest', voiceId: 'eve' }, 'u-root')).rejects.toThrow('Price not set');
    expect(db.appSetting.upsert).not.toHaveBeenCalled();
  });

  it('saves the company, model and a voice it lists once the price is known', async () => {
    settings['voice.livePrices'] = { 'xai:grok-voice-latest': 'as the company lists it' };
    db.voiceProvider.findUnique.mockResolvedValue(xai);
    await expect(setLiveVoice({ providerId: 'xai', model: 'grok-voice-latest', voiceId: 'nobody' }, 'u-root')).rejects.toThrow('doesn’t list that voice');
    await setLiveVoice({ providerId: 'xai', model: 'grok-voice-latest', voiceId: 'eve' }, 'u-root');
    expect(db.appSetting.upsert.mock.calls[0][0].create).toMatchObject({ key: 'voice.universeAiTalk', value: { providerId: 'xai', model: 'grok-voice-latest', voiceId: 'eve', voiceName: 'Eve' } });
  });

  it('keeps the price the super admin typed, and picks with it', async () => {
    db.voiceProvider.findUnique.mockResolvedValue(xai);
    await setLiveVoice({ providerId: 'xai', model: 'grok-voice-latest', voiceId: 'eve', price: 'typed by them' }, 'u-root');
    // The price is added to those typed before in one statement (voice-races-db.test.ts), then the choice is saved
    expect(db.$executeRaw.mock.calls[0].slice(1, 3)).toEqual(['voice.livePrices', JSON.stringify({ 'xai:grok-voice-latest': 'typed by them' })]);
    expect(db.appSetting.upsert.mock.calls.map((call) => call[0].create.key)).toEqual(['voice.universeAiTalk']);
  });
});
