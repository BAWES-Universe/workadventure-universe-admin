/**
 * Two changes to Universe AI's voice settings made at the same moment, on a real database: the speaking default moving while a
 * company is turned off, and many Bricks asking for a voice list that couldn't be read. Runs only with ROLES_DB_TEST=yes and a DATABASE_URL to
 * a migrated throwaway database:
 *
 *   ROLES_DB_TEST=yes DATABASE_URL=postgres://... npx jest __tests__/api/voice-races-db.test.ts
 */
import { randomUUID } from 'crypto';
import { prisma } from '@/lib/db';
import { retryOffMatches, saveOffMatches } from '@/lib/voice-match';
import { updateVoiceProvider } from '@/lib/voice-providers';
import { matchVoices } from '@/lib/voice-voices';
import { waitUntilBlockedOnLock } from '../helpers/db-blocked';

jest.mock('@sentry/nextjs', () => ({ captureException: jest.fn() }));
jest.mock('@/lib/voice-voices', () => ({ ...jest.requireActual('@/lib/voice-voices'), matchVoices: jest.fn() }));

const run = process.env.ROLES_DB_TEST === 'yes' ? describe : describe.skip;

const tag = randomUUID().slice(0, 8);
const ids: string[] = [];
let defaultsBefore: { id: string; defaultRecognition: boolean; defaultSpeech: boolean }[] = [];

const make = async (name: string, data: Record<string, unknown>) => {
  const row = await prisma.voiceProvider.create({ data: { adapter: 'elevenlabs', name: `${name}-${tag}`, enabled: true, apiKeyEncrypted: 'iv:tag:data', models: [], ...data } });
  ids.push(row.id);
  return row;
};

run('Universe AI voice settings changed at the same moment (database)', () => {
  beforeAll(async () => {
    defaultsBefore = await prisma.voiceProvider.findMany({ where: { OR: [{ defaultRecognition: true }, { defaultSpeech: true }] }, select: { id: true, defaultRecognition: true, defaultSpeech: true } });
    await prisma.voiceProvider.updateMany({ data: { defaultRecognition: false, defaultSpeech: false } });
  });

  afterAll(async () => {
    await prisma.appSetting.deleteMany({ where: { key: { in: ids.map((id) => `voice.offMatches.${id}`) } } });
    await prisma.voiceProvider.deleteMany({ where: { id: { in: ids } } });
    for (const { id, ...defaults } of defaultsBefore) await prisma.voiceProvider.update({ where: { id }, data: defaults });
    await prisma.$disconnect();
  });

  const speaking = async () => {
    await prisma.voiceProvider.updateMany({ where: { id: { in: ids } }, data: { defaultSpeech: false, defaultRecognition: false } });
    const was = await make('was', { speech: true, defaultSpeech: true, models: [{ id: 'm1', kind: 'speech' }] });
    const next = await make('now', { speech: true, models: [{ id: 'm1', kind: 'speech' }] });
    const going = await make('going', { speech: true });
    const matches = { toProviderId: was.id, voices: { b1: { want: { language: 'en', gender: null, tone: [] }, voice: { voiceId: 'brooke', voiceName: 'Brooke', model: 'm1' } } } };
    const turnOff = (after?: () => Promise<void>) =>
      updateVoiceProvider(going.id, { enabled: false }, async (tx) => {
        await saveOffMatches(going.id, matches, 'u-root', tx);
        await after?.();
      });
    const saved = async () => (await prisma.appSetting.findUnique({ where: { key: `voice.offMatches.${going.id}` } }))?.value as { toProviderId: string; voices: unknown };
    return { was, next, turnOff, saved };
  };

  it('waits for a move of the speaking default that is being saved, and saves the matches for the new company', async () => {
    const { next, turnOff, saved } = await speaking();
    let off: Promise<unknown> = Promise.resolve();
    await prisma.$transaction(
      async (tx) => {
        await tx.voiceProvider.updateMany({ where: { defaultSpeech: true }, data: { defaultSpeech: false } });
        await tx.voiceProvider.update({ where: { id: next.id }, data: { defaultSpeech: true } });
        off = turnOff();
        await waitUntilBlockedOnLock(1);
      },
      { timeout: 15_000 },
    );
    await off;
    expect(await saved()).toEqual({ toProviderId: next.id, voices: { b1: { want: { language: 'en', gender: null, tone: [] } } } });
  });

  it('holds a later move of the speaking default until the matches are saved, so it sees them', async () => {
    const { was, next, turnOff, saved } = await speaking();
    let move: Promise<unknown> = Promise.resolve();
    let seen: unknown;
    await turnOff(async () => {
      move = updateVoiceProvider(next.id, { defaultSpeech: true }).then(async () => {
        seen = await saved();
      });
      await waitUntilBlockedOnLock(1);
    });
    await move;
    expect(seen).toMatchObject({ toProviderId: was.id });
  });

  it('asks for an unreadable voice list once, however many Bricks ask at the same moment', async () => {
    await prisma.voiceProvider.updateMany({ where: { id: { in: ids } }, data: { defaultSpeech: false } });
    const next = await make('next', { speech: true, defaultSpeech: true, models: [{ id: 'm1', kind: 'speech' }] });
    const off = await make('off', { speech: true, enabled: false });
    const key = `voice.offMatches.${off.id}`;
    await prisma.appSetting.create({ data: { key, value: { toProviderId: next.id, voices: { b1: { want: { language: 'en', gender: null, tone: [] } } } } } });
    const listed = matchVoices as jest.Mock;
    listed.mockResolvedValue([{ voiceId: 'brooke', name: 'Brooke', description: '', languages: ['en'], previewUrl: null, model: 'm1' }]);
    await Promise.all(Array.from({ length: 8 }, () => retryOffMatches(off.id)));
    expect(listed).toHaveBeenCalledTimes(1);
    const saved = await prisma.appSetting.findUnique({ where: { key } });
    expect(saved!.value).toEqual({ toProviderId: next.id, voices: { b1: { want: { language: 'en', gender: null, tone: [] }, voice: { voiceId: 'brooke', voiceName: 'Brooke', model: 'm1' } } } });
  });
});
