import { Prisma } from '@prisma/client';
import { z } from 'zod';
import { prisma } from '@/lib/db';
import { followUniverseAi, profileProblem, providersFor, voiceProfileSchema, type VoiceProfile } from '@/lib/bot-voice';
import { readModels, universeAiDefaults } from '@/lib/voice-providers';
import { VoiceListRefused, listStockVoices, type StockVoice } from '@/lib/voice-voices';

/**
 * A Brick's voice, changed by its owner asking it (lib/brick-self.ts). A change saves and publishes the next revision in one
 * step, on the provider the Brick already speaks with (Universe AI's default for a Brick that has no voice yet): never another
 * provider, key or payer, and only a voice from that company's own list, so no copy of a real person's. Going back names an
 * earlier revision again; a revision never changes once published.
 */

/** How many voices are offered at once. */
export const VOICES_OFFERED = 6;

export const voiceAskSchema = z
  .object({
    voiceId: z.string().trim().min(1).max(255).optional(),
    /** "follow" (answers in the language spoken) or a language code. */
    language: z.string().trim().regex(/^(follow|[A-Za-z]{2,3}(-[A-Za-z0-9]{2,8})*)$/, 'language code looks wrong').optional(),
    expression: z.enum(['restrained', 'natural', 'expressive']).optional(),
    /** Turn voice on. Only when the person said so: it is never turned on by a change of voice alone. */
    on: z.literal(true).optional(),
    /** "Talk like before": back to the voice it had before the last change. Nothing else may be asked with it. */
    back: z.literal(true).optional(),
  })
  .strict()
  .refine((ask) => Object.keys(ask).length > 0, { message: 'Say what to change about the voice' })
  .refine((ask) => !ask.back || Object.keys(ask).length === 1, { message: 'Going back takes nothing else' });

export type VoiceAsk = z.infer<typeof voiceAskSchema>;

/** A voice as the chat says it: `revision` is what Undo goes back to (null: the Brick had none). */
export interface VoiceState {
  revision: number | null;
  name: string | null;
  language: string;
  expression: string;
  on: boolean;
}

export type VoiceChange = { before: VoiceState; after: VoiceState };

export type VoiceRefusal = { ok: false; status: 400 | 409 | 502; error: string };

/** What the Brick's row and revisions should hold, worked out before the row is held (the company's list is read over the network). */
export interface VoicePlan {
  /** The revision the Brick spoke with when this was worked out: the change is made only while it still does. */
  from: number | null;
  /** A new revision to publish, an earlier one to name again, or neither (voice turned on, nothing else). */
  publish?: VoiceProfile;
  goTo?: number | null;
  turn?: boolean;
  before: VoiceState;
  after: Omit<VoiceState, 'revision'>;
}

const languageOf = (profile: VoiceProfile) => (profile.language.mode === 'fixed' ? profile.language.code : 'follow');

const stateOf = (profile: VoiceProfile | null, on: boolean): Omit<VoiceState, 'revision'> => ({
  name: profile?.speech.voiceName ?? null,
  language: profile ? languageOf(profile) : 'follow',
  expression: profile?.expression ?? 'natural',
  on,
});

/**
 * The note a revision made by asking carries, which says where "talk like before" goes: the version before it, and "voice off"
 * when that same change turned voice on. The owner reads it on the Brick's page.
 */
const noteOf = (from: number | null, turnedOn: boolean) => `Changed by asking (before: ${from === null ? 'no voice' : `version ${from}`}${turnedOn ? ', voice off' : ''})`;
const NOTE = /^Changed by asking \(before: (?:no voice|version (\d+))(, voice off)?\)$/;

const brickOf = async (brickId: string) =>
  prisma.bot.findUniqueOrThrow({ where: { id: brickId }, select: { voiceEnabled: true, voiceRevision: true } });

async function revisionProfile(brickId: string, number: number): Promise<{ profile: VoiceProfile; note: string | null } | null> {
  const row = await prisma.botVoiceRevision.findUnique({ where: { botId_number: { botId: brickId, number } }, select: { profile: true, note: true } });
  const parsed = row ? voiceProfileSchema.safeParse(row.profile) : null;
  return row && parsed?.success ? { profile: parsed.data, note: row.note } : null;
}

/** Why a profile can't be spoken with now, or null. */
async function problemWith(ownerId: string, profile: VoiceProfile): Promise<string | null> {
  const { providers, lent } = await providersFor(profile, { createdById: ownerId, universeId: null });
  return profileProblem(followUniverseAi(profile, providers), providers, lent);
}

/** What a Brick with no voice yet would speak with: Universe AI's, or null when the server has none. */
async function startingProfile(): Promise<VoiceProfile | null> {
  const { recognition, speech } = await universeAiDefaults();
  if (!recognition || !speech?.defaultVoice) return null;
  const parsed = voiceProfileSchema.safeParse({
    recognition: { providerId: recognition.providerId, model: recognition.model },
    speech: { providerId: speech.providerId, model: speech.model, voiceId: speech.defaultVoice.voiceId, ...(speech.defaultVoice.voiceName ? { voiceName: speech.defaultVoice.voiceName } : {}) },
  });
  return parsed.success ? parsed.data : null;
}

/** The voice the Brick has now, or the one it would start from. */
async function currentOf(brickId: string) {
  const bot = await brickOf(brickId);
  const published = bot.voiceRevision === null ? null : await revisionProfile(brickId, bot.voiceRevision);
  return { bot, published, profile: published?.profile ?? (await startingProfile()) };
}

/** The company's own voices where this profile speaks, each with the model it would speak in. */
async function voicesFor(profile: VoiceProfile): Promise<(StockVoice & { model: string })[]> {
  const provider = await prisma.voiceProvider.findUnique({ where: { id: profile.speech.providerId } });
  if (!provider || !provider.enabled) throw new VoiceListRefused('Its voice company is off right now. Try again later.', 409);
  const models = readModels(provider.models);
  const job = models.some((model) => model.kind === 'talk' && model.id === profile.speech.model) ? 'talk' : 'speech';
  const own = models.filter((model) => model.kind === job).map((model) => model.id);
  return (await listStockVoices(provider, job)).flatMap((voice) => {
    if (!voice.models) return [{ ...voice, model: profile.speech.model }];
    const model = voice.models.includes(profile.speech.model) ? profile.speech.model : own.find((id) => voice.models!.includes(id));
    return model ? [{ ...voice, model }] : [];
  });
}

/** Words people use for a voice, and the words companies describe it with. */
const SAME_WORDS: Record<string, string[]> = {
  woman: ['female'],
  womans: ['female'],
  girl: ['female'],
  lady: ['female'],
  female: ['female'],
  man: ['male'],
  mans: ['male'],
  boy: ['male'],
  guy: ['male'],
  male: ['male'],
  calm: ['calm', 'soft', 'gentle', 'soothing', 'relaxed'],
  calmer: ['calm', 'soft', 'gentle', 'soothing', 'relaxed'],
  cheerful: ['cheerful', 'upbeat', 'bright', 'energetic', 'friendly'],
  happier: ['cheerful', 'upbeat', 'bright', 'energetic', 'friendly'],
  deeper: ['deep'],
  older: ['old', 'mature', 'senior', 'elderly'],
  younger: ['young'],
};
const EMPTY_WORDS = new Set(['a', 'an', 'the', 'voice', 'more', 'use', 'with', 'and', 'or', 'like', 'sounding', 'accent']);

const wordsOf = (text: string) => text.toLowerCase().replace(/['’]/g, '').split(/[^\p{L}\p{N}]+/u).filter(Boolean);

/** At most six of these voices, the ones whose name and description say what was wished for first. */
export function voicesMatching<V extends { voiceId: string; name: string; description: string; languages: string[] }>(
  voices: V[],
  ask: { language?: string; wish?: string; current?: string },
): { voices: V[]; language: boolean } {
  const others = voices.filter((voice) => voice.voiceId !== ask.current);
  const code = ask.language?.toLowerCase().split('-')[0];
  // A company that lists no language for a voice says nothing against it
  const speaking = code ? others.filter((voice) => voice.languages.includes(code)) : others;
  const listed = !code || speaking.length > 0;
  const pool = code ? (speaking.length ? speaking : others.filter((voice) => voice.languages.length === 0)) : others;
  const from = pool.length ? pool : others;
  const wished = wordsOf(ask.wish ?? '').filter((word) => !EMPTY_WORDS.has(word)).map((word) => SAME_WORDS[word] ?? [word]);
  const scored = from.map((voice, order) => {
    const said = new Set(wordsOf(`${voice.name} ${voice.description}`));
    return { voice, order, score: wished.filter((same) => same.some((word) => said.has(word))).length };
  });
  scored.sort((a, b) => b.score - a.score || a.order - b.order);
  return { voices: scored.slice(0, VOICES_OFFERED).map((entry) => entry.voice), language: listed };
}

export interface VoicesForAsk {
  voice: Omit<VoiceState, 'revision'>;
  /** False when this Brick's voice company has no list that can be picked from by asking. */
  canPick: boolean;
  /** False when a language was asked for and no voice lists it. */
  languageListed: boolean;
  voices: { voiceId: string; name: string; description: string; languages: string[] }[];
}

export async function voicesToOffer(brickId: string, ask: { language?: string; wish?: string }): Promise<{ ok: true; offer: VoicesForAsk } | VoiceRefusal> {
  const { bot, profile } = await currentOf(brickId);
  if (!profile) return { ok: false, status: 409, error: 'There is no voice set up here yet.' };
  try {
    const all = await voicesFor(profile);
    const { voices, language } = voicesMatching(all, { ...ask, current: profile.speech.voiceId });
    const voice = stateOf(profile, bot.voiceEnabled);
    return {
      ok: true,
      offer: { voice, canPick: all.length > 0, languageListed: language, voices: voices.map(({ voiceId, name, description, languages }) => ({ voiceId, name, description, languages })) },
    };
  } catch (error) {
    if (error instanceof VoiceListRefused) return { ok: false, status: error.status === 502 ? 502 : 409, error: error.message };
    throw error;
  }
}

/** Back to what the last change replaced: the note says which; a voice picked on the page goes to the one before it that differs. */
async function planBack(brickId: string, ownerId: string): Promise<{ ok: true; plan: VoicePlan } | VoiceRefusal> {
  const bot = await brickOf(brickId);
  const none: VoiceRefusal = { ok: false, status: 400, error: 'It has no earlier voice to go back to.' };
  const current = bot.voiceRevision === null ? null : await revisionProfile(brickId, bot.voiceRevision);
  if (bot.voiceRevision === null || !current) return none;
  const said = current.note ? NOTE.exec(current.note) : null;
  let goTo: number | null | undefined;
  let turn: boolean | undefined;
  if (said) {
    goTo = said[1] ? Number(said[1]) : null;
    if (said[2]) turn = false;
  } else {
    const earlier = await prisma.botVoiceRevision.findMany({ where: { botId: brickId, number: { lt: bot.voiceRevision } }, orderBy: { number: 'desc' }, select: { number: true, profile: true } });
    goTo = earlier.find((row) => {
      const parsed = voiceProfileSchema.safeParse(row.profile);
      return parsed.success && (parsed.data.speech.voiceId !== current.profile.speech.voiceId || languageOf(parsed.data) !== languageOf(current.profile) || parsed.data.expression !== current.profile.expression);
    })?.number;
    if (goTo === undefined) return none;
  }
  const target = goTo === null ? null : await revisionProfile(brickId, goTo);
  if (goTo !== null && !target) return none;
  const problem = target ? await problemWith(ownerId, target.profile) : null;
  if (problem) return { ok: false, status: 409, error: problem };
  const before: VoiceState = { revision: bot.voiceRevision, ...stateOf(current.profile, bot.voiceEnabled) };
  return { ok: true, plan: { from: bot.voiceRevision, goTo, turn, before, after: stateOf(target?.profile ?? null, turn ?? bot.voiceEnabled) } };
}

export async function planVoice(brickId: string, ownerId: string, ask: VoiceAsk): Promise<{ ok: true; plan: VoicePlan } | VoiceRefusal> {
  if (ask.back) return planBack(brickId, ownerId);
  const { bot, published, profile } = await currentOf(brickId);
  if (!profile) return { ok: false, status: 409, error: 'There is no voice set up here yet.' };
  let speech = profile.speech;
  if (ask.voiceId && ask.voiceId !== speech.voiceId) {
    let voice: (StockVoice & { model: string }) | undefined;
    try {
      voice = (await voicesFor(profile)).find((one) => one.voiceId === ask.voiceId);
    } catch (error) {
      if (error instanceof VoiceListRefused) return { ok: false, status: error.status === 502 ? 502 : 409, error: error.message };
      throw error;
    }
    if (!voice) return { ok: false, status: 400, error: 'That is not one of its voices. Read the voices again.' };
    speech = { providerId: speech.providerId, model: voice.model, voiceId: voice.voiceId, voiceName: voice.name.slice(0, 255) };
  }
  const language: VoiceProfile['language'] = ask.language === undefined ? profile.language : ask.language === 'follow' ? { mode: 'follow' } : { mode: 'fixed', code: ask.language };
  const next: VoiceProfile = { ...profile, speech, language, expression: ask.expression ?? profile.expression };
  const differs = !published || speech !== profile.speech || languageOf(next) !== languageOf(profile) || next.expression !== profile.expression;
  // Turning voice on for a Brick that has none publishes the one it would start from; nothing else about an unchanged voice is written
  const publish = differs && (ask.voiceId !== undefined || ask.language !== undefined || ask.expression !== undefined || (ask.on && !published));
  if (publish) {
    const problem = await problemWith(ownerId, next);
    if (problem) return { ok: false, status: 409, error: problem };
  }
  const turn = ask.on && !bot.voiceEnabled ? true : undefined;
  const before: VoiceState = { revision: bot.voiceRevision, ...stateOf(published?.profile ?? null, bot.voiceEnabled) };
  const after = stateOf(publish ? next : (published?.profile ?? null), turn ?? bot.voiceEnabled);
  return { ok: true, plan: { from: bot.voiceRevision, ...(publish ? { publish: next } : {}), turn, before, after } };
}

/**
 * Writes a plan inside the transaction that holds the Brick's row (`held` is what it has now). Null when it changed meanwhile;
 * undefined when there was nothing to write.
 */
export async function applyVoice(tx: Prisma.TransactionClient, brickId: string, ownerId: string, plan: VoicePlan, held: { voice_revision: number | null }): Promise<VoiceChange | null | undefined> {
  if (held.voice_revision !== plan.from) return null;
  let revision = plan.from;
  if (plan.publish) {
    const last = await tx.botVoiceRevision.findFirst({ where: { botId: brickId }, orderBy: { number: 'desc' }, select: { number: true } });
    revision = (last?.number ?? 0) + 1;
    await tx.botVoiceRevision.create({
      data: { botId: brickId, number: revision, profile: plan.publish as Prisma.InputJsonValue, note: noteOf(plan.from, plan.turn === true), publishedById: ownerId },
    });
  } else if (plan.goTo !== undefined) {
    revision = plan.goTo;
  }
  if (revision === plan.from && plan.turn === undefined) return undefined;
  await tx.bot.update({
    where: { id: brickId },
    data: { ...(revision !== plan.from ? { voiceRevision: revision } : {}), ...(plan.turn !== undefined ? { voiceEnabled: plan.turn } : {}), updatedById: ownerId },
  });
  return { before: plan.before, after: { revision, ...plan.after } };
}
