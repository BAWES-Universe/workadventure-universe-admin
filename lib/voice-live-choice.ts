import type { VoiceProvider } from '@prisma/client';
import { z } from 'zod';
import { prisma } from '@/lib/db';
import { talksLive, voiceKeyCompanyInfo } from '@/lib/voice-key-companies';
import { providerReady, readModels } from '@/lib/voice-providers';

/**
 * Universe AI talks live with (item 65), as a Brick speaking reads it: the setting, and the profile it speaks with while one is
 * picked. Picking it is lib/voice-live.ts (kept apart: that one reads the companies' voice lists, which import lib/bot-voice.ts).
 */

export const LIVE_CHOICE = 'voice.universeAiTalk';

const choiceSchema = z.object({ providerId: z.string(), model: z.string(), voiceId: z.string(), voiceName: z.string(), languages: z.array(z.string()) });
export type LiveChoice = z.infer<typeof choiceSchema>;

export async function readLiveChoice(): Promise<LiveChoice | null> {
  const row = await prisma.appSetting.findUnique({ where: { key: LIVE_CHOICE } });
  const parsed = choiceSchema.safeParse(row?.value);
  return parsed.success ? parsed.data : null;
}

/** A server provider as it is for the live voice: it listens and speaks, and lists the talking model. Nothing is saved. */
export function asLive(row: VoiceProvider, model: string): VoiceProvider {
  const models = readModels(row.models).filter((entry) => !(entry.kind === 'talk' && entry.id === model));
  return { ...row, recognition: true, speech: true, models: [...models, { id: model, kind: 'talk' }] as unknown as VoiceProvider['models'] };
}

type Part = { providerId: string; model: string };
type Spoken = { recognition: Part; speech: Part & { voiceId: string; voiceName?: string }; language?: { mode: string; code?: string } };

/**
 * The profile a Brick speaks with while Universe AI talks live: both its parts become the live voice when both are on Universe
 * AI's defaults now. Null otherwise: a Brick on another company or on a key, one whose fixed language the voice doesn't list,
 * or a live voice whose provider is off or has no key. `providers` is added to with the row the profile then names.
 */
export async function talkingLive<P extends Spoken>(profile: P, providers: Map<string, VoiceProvider>): Promise<P | null> {
  const parts = [providers.get(profile.recognition.providerId), providers.get(profile.speech.providerId)];
  if (parts.some((row) => !row || row.ownerId !== null)) return null;
  const choice = await readLiveChoice();
  if (!choice) return null;
  const rows = await prisma.voiceProvider.findMany({ where: { ownerId: null, enabled: true, OR: [{ id: choice.providerId }, { defaultRecognition: true }, { defaultSpeech: true }] } });
  const live = rows.find((row) => row.id === choice.providerId);
  if (!live || !providerReady(live) || !voiceKeyCompanyInfo(live.adapter)?.jobs.talk) return null;
  // The two rows it takes over from. A profile already naming the live voice (both parts) stays on it
  const ears = rows.find((row) => row.defaultRecognition)?.id;
  const mouth = rows.find((row) => row.defaultSpeech)?.id;
  if (profile.recognition.providerId !== ears || profile.speech.providerId !== mouth || talksLive(profile, readModels(providers.get(profile.speech.providerId)!.models))) return null;
  const fixed = profile.language?.mode === 'fixed' ? profile.language.code?.toLowerCase().split('-')[0] : null;
  if (fixed && choice.languages.length > 0 && !choice.languages.includes(fixed)) return null;
  providers.set(live.id, asLive(live, choice.model));
  const part = { providerId: live.id, model: choice.model };
  return { ...profile, recognition: part, speech: { ...part, voiceId: choice.voiceId, voiceName: choice.voiceName } };
}
