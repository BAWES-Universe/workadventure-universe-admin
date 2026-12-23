import type { Prisma } from '@prisma/client';
import { z } from 'zod';
import { prisma } from '@/lib/db';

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
  // By Brick: what its own voice was like, and the voice it speaks with meanwhile (null: none matched, so it answers in text)
  voices: z.record(z.string(), z.object({ want, voice: matched.nullable() })),
});

export type OffMatches = z.infer<typeof schema>;
export type MatchedVoice = z.infer<typeof matched>;
/** What one Brick borrows: the company it was matched on, and its voice there (null: it answers in text). */
export type OffMatch = { toProviderId: string; voice: MatchedVoice | null };

const PREFIX = 'voice.offMatches.';

export async function readOffMatches(providerId: string): Promise<OffMatches | null> {
  const row = await prisma.appSetting.findUnique({ where: { key: PREFIX + providerId } });
  const parsed = schema.safeParse(row?.value);
  return parsed.success ? parsed.data : null;
}

/** One Brick's entry, or undefined when the company has none saved (turned off before voices were matched: it borrows as before). */
export async function offMatchFor(providerId: string, botId: string): Promise<OffMatch | undefined> {
  const saved = await readOffMatches(providerId);
  return saved ? { toProviderId: saved.toProviderId, voice: saved.voices[botId]?.voice ?? null } : undefined;
}

export async function writeOffMatches(providerId: string, value: OffMatches, userId: string): Promise<void> {
  const key = PREFIX + providerId;
  const data = { value: value as Prisma.InputJsonValue, updatedById: userId };
  await prisma.appSetting.upsert({ where: { key }, create: { key, ...data }, update: data });
}

export async function forgetOffMatches(providerId: string): Promise<void> {
  try {
    await prisma.appSetting.deleteMany({ where: { key: PREFIX + providerId } });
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
