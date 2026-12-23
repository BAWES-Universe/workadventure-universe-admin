import type { Prisma, VoiceProvider } from '@prisma/client';
import { after } from 'next/server';
import { z } from 'zod';
import { prisma } from '@/lib/db';
import { RECHECK_MS } from '@/lib/key-recheck';

/**
 * The voice each Brick speaks with while its company is off (item 63): picked when the company is turned off (lib/voice-match.ts),
 * kept as one setting per company, read when the Brick speaks (lib/bot-voice.ts borrowUniverseAi) and dropped when the company is
 * on again. Nothing is written into a Brick's own voice profile, so switching back restores it.
 */

const want = z.object({ language: z.string().nullable(), gender: z.enum(['woman', 'man']).nullable(), tone: z.array(z.string()) });
const matched = z.object({ voiceId: z.string(), voiceName: z.string(), model: z.string() });
const schema = z.object({
  // The Universe AI speaking provider the voices below belong to
  toProviderId: z.string(),
  // By Brick: what its own voice was like, and the voice it speaks with meanwhile (null: none matched, so it answers in text).
  // With no `voice`, nothing is decided, because that company's voices couldn't be read: the Brick borrows the starting voice
  // until they can be. `pick` is the voice the super admin picked for it, still to be looked up. `oldVoiceId` is its own voice,
  // kept when `want` couldn't be taken from it because the company going off didn't give its list
  voices: z.record(z.string(), z.object({ want, voice: matched.nullable().optional(), pick: z.string().optional(), oldVoiceId: z.string().optional() })),
  // When those voices were last asked for
  triedAt: z.string().optional(),
});

export type OffMatches = z.infer<typeof schema>;
export type MatchedVoice = z.infer<typeof matched>;
/** What one Brick borrows: the company it was matched on, and its voice there (null: it answers in text). */
export type OffMatch = { toProviderId: string; voice: MatchedVoice | null };

const PREFIX = 'voice.offMatches.';

type Db = Prisma.TransactionClient;

export async function readOffMatches(providerId: string, db: Db = prisma): Promise<OffMatches | null> {
  const row = await db.appSetting.findUnique({ where: { key: PREFIX + providerId } });
  const parsed = schema.safeParse(row?.value);
  return parsed.success ? parsed.data : null;
}

export const hasUndecided = (saved: OffMatches) => Object.values(saved.voices).some((entry) => entry.voice === undefined);

/** Whether a voice list that couldn't be read may be asked for again: the same wait a Down voice key gets. */
export const retryIsDue = (saved: OffMatches, now = new Date()) => !saved.triedAt || Date.parse(saved.triedAt) <= now.getTime() - RECHECK_MS;

/** Asks for the list again after the answer has gone out, so no turn waits on the company. */
function retryLater(providerId: string): void {
  const work = async () => {
    try {
      const { retryOffMatches } = await import('@/lib/voice-match');
      await retryOffMatches(providerId);
    } catch (error) {
      console.warn('[VoiceMatches] Could not match again:', error instanceof Error ? error.message : 'unknown');
    }
  };
  try {
    after(work);
  } catch {
    // Outside a request
    void work();
  }
}

/**
 * One Brick's entry, or undefined when it borrows the starting voice: the company has nothing saved (turned off before voices
 * were matched), or nothing is decided yet because a company's voices couldn't be read. Those are asked for again here.
 */
export async function offMatchFor(providerId: string, botId: string): Promise<OffMatch | undefined> {
  const saved = await readOffMatches(providerId);
  if (!saved) return undefined;
  if (hasUndecided(saved) && retryIsDue(saved)) retryLater(providerId);
  const entry = saved.voices[botId];
  if (entry && entry.voice === undefined) return undefined;
  return { toProviderId: saved.toProviderId, voice: entry?.voice ?? null };
}

/**
 * Runs `work` while the provider's row is held, as saving the provider holds it (lib/voice-providers.ts updateVoiceProvider),
 * so matches are never written or dropped in the middle of it being turned on or off.
 */
export function withProviderHeld<T>(providerId: string, work: (tx: Db, provider: VoiceProvider | null) => Promise<T>): Promise<T> {
  return prisma.$transaction(async (tx) => {
    await tx.$queryRaw`SELECT 1 FROM "voice_providers" WHERE "id" = ${providerId} FOR UPDATE`;
    return work(tx, await tx.voiceProvider.findUnique({ where: { id: providerId } }));
  });
}

export async function writeOffMatches(providerId: string, value: OffMatches, userId: string | null, db: Db = prisma): Promise<void> {
  const key = PREFIX + providerId;
  const data = { value: value as Prisma.InputJsonValue, updatedById: userId };
  await db.appSetting.upsert({ where: { key }, create: { key, ...data }, update: data });
}

/** Within a transaction `tx` a failure stops the whole change; on its own it is only logged. */
export async function forgetOffMatches(providerId: string, tx?: Db): Promise<void> {
  const where = { key: PREFIX + providerId };
  if (tx) {
    await tx.appSetting.deleteMany({ where });
    return;
  }
  try {
    await prisma.appSetting.deleteMany({ where });
  } catch (error) {
    // Left behind it changes nothing: it is read only while this company is off, and turning it off writes it anew
    console.warn('[VoiceMatches] Could not forget the matches:', error instanceof Error ? error.message : 'unknown');
  }
}

/** The companies that have matches saved. */
export async function providersWithOffMatches(): Promise<string[]> {
  const rows = await prisma.appSetting.findMany({ where: { key: { startsWith: PREFIX } }, select: { key: true } });
  return rows.map((row) => row.key.slice(PREFIX.length));
}
