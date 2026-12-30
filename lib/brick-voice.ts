import { isDeepStrictEqual } from 'node:util';
import { Prisma } from '@prisma/client';
import { z } from 'zod';
import { prisma } from '@/lib/db';
import { followUniverseAi, profileProblem, providersFor, voiceProfileSchema, type VoiceProfile } from '@/lib/bot-voice';
import { readModels, universeAiDefaults } from '@/lib/voice-providers';
import { VoiceListRefused, languageCode, listStockVoices, type StockVoice } from '@/lib/voice-voices';

/**
 * A Brick's voice, changed by its owner asking it (lib/brick-self.ts). A change saves and publishes the next revision in one
 * step, on the provider and model the Brick already speaks with (Universe AI's default for a Brick that has no voice yet):
 * never another provider, key, payer or model, and only a voice from that company's own list, so no copy of a real person's.
 * Asking can turn voice off, never on: turning it on starts paid speech, so only the owner's own switch on the Brick's page
 * does that. Going back names an earlier revision again, held to the same rules; a revision never changes once published.
 */

/** How many voices are offered at once. */
export const VOICES_OFFERED = 6;

export const voiceAskSchema = z
  .object({
    voiceId: z.string().trim().min(1).max(255).optional(),
    /** "follow" (answers in the language spoken) or a language code. */
    language: z.string().trim().regex(/^(follow|[A-Za-z]{2,3}(-[A-Za-z0-9]{2,8})*)$/, 'language code looks wrong').optional(),
    expression: z.enum(['restrained', 'natural', 'expressive']).optional(),
    /** Turn voice off. There is no turning it on here (see above). */
    on: z.literal(false).optional(),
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
  /** False when a language was asked for and the voice it now has lists others. */
  speaksLanguage?: false;
}

export type VoiceChange = { before: VoiceState; after: VoiceState };

export type VoiceRefusal = { ok: false; status: 400 | 409 | 502; error: string };

/** What the Brick's row and revisions should hold, worked out before the row is held (the company's list is read over the network). */
export interface VoicePlan {
  /** The revision the Brick spoke with and the switch when this was worked out: the change is made only while they stand. */
  from: number | null;
  wasOn: boolean;
  /** What it spoke with before and speaks with after, for a draft on its page that only mirrored the voice. */
  was?: VoiceProfile;
  now?: VoiceProfile;
  /** The voice company's settings as they were when the change was checked: it is written only while they stand. */
  seen: ProviderState[];
  /** A new revision to publish, an earlier one to name again, or neither (voice turned off, nothing else). */
  publish?: VoiceProfile;
  goTo?: number | null;
  turn?: false;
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

/** The note a revision made by asking carries, which says where "talk like before" goes. The owner reads it on the Brick's page. */
const noteOf = (from: number | null) => `Changed by asking (before: ${from === null ? 'no voice' : `version ${from}`})`;
const NOTE = /^Changed by asking \(before: (?:no voice|version (\d+))\)$/;

const brickOf = async (brickId: string) =>
  prisma.bot.findUniqueOrThrow({ where: { id: brickId }, select: { voiceEnabled: true, voiceRevision: true } });

async function revisionProfile(brickId: string, number: number): Promise<{ profile: VoiceProfile; note: string | null } | null> {
  const row = await prisma.botVoiceRevision.findUnique({ where: { botId_number: { botId: brickId, number } }, select: { profile: true, note: true } });
  const parsed = row ? voiceProfileSchema.safeParse(row.profile) : null;
  return row && parsed?.success ? { profile: parsed.data, note: row.note } : null;
}

const homeOfOwner = (ownerId: string) => ({ createdById: ownerId, universeId: null });

/** Why a profile can't be spoken with now, or null. */
async function problemWith(ownerId: string, profile: VoiceProfile): Promise<string | null> {
  const { providers, lent } = await providersFor(profile, homeOfOwner(ownerId));
  return profileProblem(followUniverseAi(profile, providers), providers, lent);
}

/** What of a voice company decides what is spoken, with which voice, on whose key. */
const PROVIDER_STATE = {
  id: true, enabled: true, speech: true, recognition: true, models: true, adapter: true, ownerId: true, apiKeyEncrypted: true, region: true, endpoint: true,
  // Which company Universe AI speaks with, and its starting voice
  defaultRecognition: true, defaultSpeech: true, defaultVoiceId: true,
} as const;
type ProviderState = Prisma.VoiceProviderGetPayload<{ select: typeof PROVIDER_STATE }>;
const companiesOf = (profile: VoiceProfile) => [...new Set([profile.recognition.providerId, profile.speech.providerId])];
const providerState = (client: Pick<Prisma.TransactionClient, 'voiceProvider'>, ids: string[]): Promise<ProviderState[]> =>
  client.voiceProvider.findMany({ where: { id: { in: ids } }, select: PROVIDER_STATE, orderBy: { id: 'asc' } });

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

/** The voice the Brick has now, or the one it would start from. A published voice that can't be read is never replaced blind. */
async function currentOf(brickId: string) {
  const bot = await brickOf(brickId);
  const published = bot.voiceRevision === null ? null : await revisionProfile(brickId, bot.voiceRevision);
  if (bot.voiceRevision !== null && !published) return { ok: false, status: 409, error: 'Its voice can’t be read. Set it again on its page, under Voice.' } as const;
  const profile = published?.profile ?? (await startingProfile());
  if (!profile) return { ok: false, status: 409, error: 'There is no voice set up here yet.' } as const;
  return { ok: true, bot, published, profile } as const;
}

/** The company's own voices where this profile speaks, in the model it speaks in now and on a key its owner may use. */
async function voicesFor(profile: VoiceProfile, ownerId: string): Promise<(StockVoice & { model: string })[]> {
  const { providers } = await providersFor(profile, homeOfOwner(ownerId));
  const { model, providerId } = followUniverseAi(profile, providers).speech;
  const provider = providers.get(providerId);
  if (!provider || !provider.enabled) throw new VoiceListRefused('Its voice company is off right now. Try again later.', 409);
  const job = readModels(provider.models).some((entry) => entry.kind === 'talk' && entry.id === model) ? 'talk' : 'speech';
  return (await listStockVoices(provider, job)).filter((voice) => !voice.models || voice.models.includes(model)).map((voice) => ({ ...voice, model }));
}

/**
 * The speaking part with another voice. A Brick that talks live names one model for hearing and speaking, and it keeps that
 * name here: `followUniverseAi` moves both together, and changing only one would take them apart.
 */
export function withVoice(profile: VoiceProfile, listed: { voiceId: string; name: string; model: string }): VoiceProfile['speech'] {
  const { recognition, speech } = profile;
  const paired = recognition.providerId === speech.providerId && recognition.model === speech.model;
  return { providerId: speech.providerId, model: paired ? speech.model : listed.model, voiceId: listed.voiceId, voiceName: listed.name.slice(0, 255) };
}

const listRefused = (error: VoiceListRefused): VoiceRefusal => ({ ok: false, status: error.status === 502 ? 502 : 409, error: error.message });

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

/**
 * At most six of these voices, the ones whose name and description say what was wished for first. Only those of the language
 * asked for, else of the language it already speaks (`preferred`). `language` is false when a language was asked for and no
 * voice, the current one included, lists it.
 */
export function voicesMatching<V extends { voiceId: string; name: string; description: string; languages: string[] }>(
  voices: V[],
  ask: { language?: string; wish?: string; current?: string; preferred?: string[] },
): { voices: V[]; language: boolean } {
  const others = voices.filter((voice) => voice.voiceId !== ask.current);
  const asked = languageCode(ask.language);
  const listed = !asked || voices.some((voice) => voice.languages.includes(asked));
  const wanted = asked ? [asked] : (ask.preferred ?? []).map(languageCode).filter((code): code is string => code !== null);
  // A company that lists no language for a voice says nothing against it
  const speaking = others.filter((voice) => voice.languages.some((code) => wanted.includes(code)));
  const pool = !wanted.length ? others : speaking.length ? speaking : others.filter((voice) => voice.languages.length === 0);
  // The voice it has speaks the language asked for and no other does: none is offered, not one that doesn't. With no voice
  // listing it at all, or nothing asked, every voice stays open to them
  const from = pool.length || (asked && listed) ? pool : others;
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
  /** Whether the voice it has lists the language asked for; left out when nothing says. */
  currentSpeaks?: boolean;
  voices: { voiceId: string; name: string; description: string; languages: string[] }[];
}

export async function voicesToOffer(brickId: string, ownerId: string, ask: { language?: string; wish?: string }): Promise<{ ok: true; offer: VoicesForAsk } | VoiceRefusal> {
  const current = await currentOf(brickId);
  if (!current.ok) return current;
  const { bot, profile } = current;
  try {
    const all = await voicesFor(profile, ownerId);
    const mine = all.find((voice) => voice.voiceId === profile.speech.voiceId);
    const preferred = profile.language.mode === 'fixed' ? [profile.language.code] : mine?.languages;
    const { voices, language } = voicesMatching(all, { ...ask, current: profile.speech.voiceId, preferred });
    const asked = languageCode(ask.language);
    return {
      ok: true,
      offer: {
        voice: stateOf(profile, bot.voiceEnabled),
        canPick: all.length > 0,
        languageListed: language,
        ...(asked && mine?.languages.length ? { currentSpeaks: mine.languages.includes(asked) } : {}),
        voices: voices.map(({ voiceId, name, description, languages }) => ({ voiceId, name, description, languages })),
      },
    };
  } catch (error) {
    if (error instanceof VoiceListRefused) return listRefused(error);
    throw error;
  }
}

const OTHER_BILL: VoiceRefusal = { ok: false, status: 409, error: 'It spoke with another voice company or model before. Change that on its page, under Voice.' };

/**
 * Whether asking may put this voice on (going back included): the one it has, or one of the company's own in the model it
 * speaks in. Universe AI's starting voice is held to the same rule, since a super admin can pick any voice for it. Null when it may.
 */
async function notReturnable(target: VoiceProfile, current: VoiceProfile, ownerId: string): Promise<VoiceRefusal | null> {
  if (target.speech.voiceId === current.speech.voiceId) return null;
  try {
    if ((await voicesFor(current, ownerId)).some((voice) => voice.voiceId === target.speech.voiceId)) return null;
  } catch (error) {
    if (error instanceof VoiceListRefused) return listRefused(error);
    throw error;
  }
  return { ok: false, status: 409, error: 'That earlier voice can only be set on its page, under Voice.' };
}

/**
 * Back to what the last change replaced: the note says which; a voice picked on the page goes to the one before it that differs.
 * Only to a voice on the same companies and models, so going back never changes whose key speaks or what it costs, and never
 * to a voice that couldn't be asked for. It never turns voice on.
 */
async function planBack(brickId: string, ownerId: string): Promise<{ ok: true; plan: VoicePlan } | VoiceRefusal> {
  const bot = await brickOf(brickId);
  const none: VoiceRefusal = { ok: false, status: 400, error: 'It has no earlier voice to go back to.' };
  const current = bot.voiceRevision === null ? null : await revisionProfile(brickId, bot.voiceRevision);
  if (bot.voiceRevision === null || !current) return none;
  const seen = await providerState(prisma, companiesOf(current.profile));
  const { providers } = await providersFor(current.profile, homeOfOwner(ownerId));
  const billOf = (profile: VoiceProfile) => {
    const { recognition, speech } = followUniverseAi(profile, providers);
    return JSON.stringify([recognition.providerId, recognition.model, speech.providerId, speech.model]);
  };
  const sameBill = (profile: VoiceProfile) => billOf(profile) === billOf(current.profile);
  const said = current.note ? NOTE.exec(current.note) : null;
  let goTo: number | null;
  if (said) {
    goTo = said[1] ? Number(said[1]) : null;
  } else {
    const rows = await prisma.botVoiceRevision.findMany({ where: { botId: brickId, number: { lt: bot.voiceRevision } }, orderBy: { number: 'desc' }, select: { number: true, profile: true } });
    const different = rows.flatMap((row) => {
      const parsed = voiceProfileSchema.safeParse(row.profile);
      if (!parsed.success) return [];
      const differs = parsed.data.speech.voiceId !== current.profile.speech.voiceId || languageOf(parsed.data) !== languageOf(current.profile) || parsed.data.expression !== current.profile.expression;
      return differs || !sameBill(parsed.data) ? [{ number: row.number, profile: parsed.data }] : [];
    });
    const earlier = different.find((row) => sameBill(row.profile));
    if (!earlier) return different.length ? OTHER_BILL : none;
    goTo = earlier.number;
  }
  const target = goTo === null ? null : await revisionProfile(brickId, goTo);
  if (goTo !== null && !target) return none;
  if (target) {
    if (!sameBill(target.profile)) return OTHER_BILL;
    const refused = await notReturnable(target.profile, current.profile, ownerId);
    if (refused) return refused;
    const problem = await problemWith(ownerId, target.profile);
    if (problem) return { ok: false, status: 409, error: problem };
  }
  // No voice before means voice off too: left on, it would be a Brick that says it speaks and doesn't
  const turn = goTo === null && bot.voiceEnabled ? false : undefined;
  const before: VoiceState = { revision: bot.voiceRevision, ...stateOf(current.profile, bot.voiceEnabled) };
  const after = stateOf(target?.profile ?? null, turn ?? bot.voiceEnabled);
  return { ok: true, plan: { from: bot.voiceRevision, wasOn: bot.voiceEnabled, was: current.profile, now: target?.profile, seen, goTo, turn, before, after } };
}

export async function planVoice(brickId: string, ownerId: string, ask: VoiceAsk): Promise<{ ok: true; plan: VoicePlan } | VoiceRefusal> {
  if (ask.back) return planBack(brickId, ownerId);
  const current = await currentOf(brickId);
  if (!current.ok) return current;
  const { bot, published, profile } = current;
  // Read before the checks, so a setting changed during them is caught at the write
  const seen = await providerState(prisma, companiesOf(profile));
  let speech = profile.speech;
  const changing = ask.voiceId !== undefined && ask.voiceId !== speech.voiceId;
  const asked = ask.language === 'follow' ? null : languageCode(ask.language);
  let listed: (StockVoice & { model: string }) | undefined;
  if (changing || asked) {
    try {
      listed = (await voicesFor(profile, ownerId)).find((one) => one.voiceId === (ask.voiceId ?? speech.voiceId));
    } catch (error) {
      // A language alone needs no list: it only says whether the voice speaks it
      if (!(error instanceof VoiceListRefused)) throw error;
      if (changing) return listRefused(error);
    }
    if (changing) {
      if (!listed) return { ok: false, status: 400, error: 'That is not one of its voices. Read the voices again.' };
      speech = withVoice(profile, listed);
    }
  }
  const language: VoiceProfile['language'] = ask.language === undefined ? profile.language : ask.language === 'follow' ? { mode: 'follow' } : { mode: 'fixed', code: ask.language };
  const next: VoiceProfile = { ...profile, speech, language, expression: ask.expression ?? profile.expression };
  const differs = !published || speech !== profile.speech || languageOf(next) !== languageOf(profile) || next.expression !== profile.expression;
  const wants = ask.voiceId !== undefined || ask.language !== undefined || ask.expression !== undefined;
  const publish = differs && wants ? next : undefined;
  // With no voice yet, a change of language or style alone would put Universe AI's starting voice on: the same rule holds for it
  if (publish && !published && speech === profile.speech) {
    try {
      const stock = await voicesFor(profile, ownerId);
      if (!stock.some((voice) => voice.voiceId === speech.voiceId)) {
        // With none to offer by asking, only the page can pick one
        const how = stock.length ? 'ask for another voice, or set one on its page, under Voice.' : 'set one on its page, under Voice.';
        return { ok: false, status: 409, error: `Pick its voice first: ${how}` };
      }
    } catch (error) {
      if (error instanceof VoiceListRefused) return listRefused(error);
      throw error;
    }
  }
  // A Brick switched on with no voice yet says nothing: a first voice by asking doesn't start it speaking
  const turn = bot.voiceEnabled && (ask.on === false || (publish !== undefined && bot.voiceRevision === null)) ? false : undefined;
  const problem = publish ? await problemWith(ownerId, publish) : null;
  if (problem) return { ok: false, status: 409, error: problem };
  const now = publish ?? published?.profile;
  const before: VoiceState = { revision: bot.voiceRevision, ...stateOf(published?.profile ?? null, bot.voiceEnabled) };
  const after: Omit<VoiceState, 'revision'> = {
    ...stateOf(now ?? null, turn ?? bot.voiceEnabled),
    ...(asked && listed?.languages.length && !listed.languages.includes(asked) ? { speaksLanguage: false as const } : {}),
  };
  return { ok: true, plan: { from: bot.voiceRevision, wasOn: bot.voiceEnabled, was: published?.profile, now, seen, ...(publish ? { publish } : {}), turn, before, after } };
}

/** A draft on its page that only mirrored the voice follows it, so publishing the page later doesn't bring the old voice back. */
async function followDraft(tx: Prisma.TransactionClient, brickId: string, ownerId: string, plan: VoicePlan): Promise<void> {
  // Held until the write is done, so an edit saved from the page at the same moment is not written over
  await tx.$queryRaw(Prisma.sql`SELECT "bot_id" FROM "bot_voice_drafts" WHERE "bot_id" = ${brickId} FOR UPDATE`);
  const draft = await tx.botVoiceDraft.findUnique({ where: { botId: brickId }, select: { profile: true } });
  const parsed = draft ? voiceProfileSchema.safeParse(draft.profile) : null;
  // Anything else in the draft is the owner's unfinished edit, and is left as it is
  if (!parsed?.success || !plan.was || !isDeepStrictEqual(parsed.data, plan.was)) return;
  if (!plan.now) await tx.botVoiceDraft.delete({ where: { botId: brickId } });
  else await tx.botVoiceDraft.update({ where: { botId: brickId }, data: { profile: plan.now as Prisma.InputJsonValue, updatedById: ownerId } });
}

/**
 * Writes a plan inside the transaction that holds the Brick's row (`held` is what it has now). Null when it changed meanwhile;
 * undefined when there was nothing to write.
 */
export async function applyVoice(
  tx: Prisma.TransactionClient,
  brickId: string,
  ownerId: string,
  plan: VoicePlan,
  held: { voice_revision: number | null; voice_enabled: boolean },
): Promise<VoiceChange | null | undefined> {
  if (held.voice_revision !== plan.from || held.voice_enabled !== plan.wasOn) return null;
  if (plan.publish || (plan.goTo !== undefined && plan.goTo !== plan.from)) {
    // The company's settings are held and compared: a super admin or a key's owner changing them meanwhile means asking again
    const ids = plan.seen.map((company) => company.id);
    // NOWAIT: a save of those settings under way is never waited for, so it can't be the one that loses a deadlock
    if (ids.length) {
      await tx.$queryRaw(Prisma.sql`SELECT "id" FROM "voice_providers" WHERE "id" IN (${Prisma.join(ids)}) FOR SHARE NOWAIT`);
      if (!isDeepStrictEqual(await providerState(tx, ids), plan.seen)) return null;
    }
  }
  let revision = plan.from;
  if (plan.publish) {
    const last = await tx.botVoiceRevision.findFirst({ where: { botId: brickId }, orderBy: { number: 'desc' }, select: { number: true } });
    revision = (last?.number ?? 0) + 1;
    await tx.botVoiceRevision.create({
      data: { botId: brickId, number: revision, profile: plan.publish as Prisma.InputJsonValue, note: noteOf(plan.from), publishedById: ownerId },
    });
  } else if (plan.goTo !== undefined) {
    revision = plan.goTo;
  }
  if (revision === plan.from && plan.turn === undefined) return undefined;
  if (revision !== plan.from) await followDraft(tx, brickId, ownerId, plan);
  await tx.bot.update({
    where: { id: brickId },
    data: { ...(revision !== plan.from ? { voiceRevision: revision } : {}), ...(plan.turn !== undefined ? { voiceEnabled: plan.turn } : {}), updatedById: ownerId },
  });
  return { before: plan.before, after: { revision, ...plan.after } };
}
