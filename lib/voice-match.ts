import type { Prisma, VoiceProvider } from '@prisma/client';
import { prisma } from '@/lib/db';
import { providerReady, readModels } from '@/lib/voice-providers';
import { languageCode, matchVoices, VoiceListRefused, type MatchVoice } from '@/lib/voice-voices';
import { hasUndecided, providersWithOffMatches, readOffMatches, retryIsDue, withProviderHeld, writeOffMatches, type OffMatches } from '@/lib/voice-off-matches';

/**
 * The closest voice for each Brick when a voice company is turned off (item 63): the same language first, then man or woman,
 * then tone. A voice in another language, or one whose language the company doesn't say (unless all its voices speak every
 * language), is never picked on its own: that Brick answers in text unless a super admin picks a voice for it. Only the
 * companies' free voice lists are read.
 */

export type Gender = 'woman' | 'man' | null;
export interface Want {
  /** The language it must speak; null when nothing says, so only a voice that speaks every language is picked. */
  language: string | null;
  gender: Gender;
  tone: string[];
}

/** Man or woman, from what the company says: its own field when it has one, else the words it describes the voice with. */
export function genderOf(...said: (string | undefined)[]): Gender {
  for (const text of said) {
    if (/\b(female|woman|feminine)\b/i.test(text ?? '')) return 'woman';
    if (/\b(male|man|masculine)\b/i.test(text ?? '')) return 'man';
  }
  return null;
}

// Words that say nothing about how a voice sounds
const NOT_TONE = new Set(
  'a an and or the with for of in to is it its this that voice voices female male woman man feminine masculine neutral gender young old adult middle aged speaker speaking english arabic american british uk us french spanish german accent great perfect ideal'.split(' '),
);

/** The words a voice's description says it sounds like, in the company's order. */
export function toneOf(description: string): string[] {
  return [...new Set((description.toLowerCase().match(/\p{L}{3,}/gu) ?? []).filter((word) => !NOT_TONE.has(word)))].slice(0, 12);
}

export const traitsOf = (voice: Pick<MatchVoice, 'description' | 'gender'>): { gender: Gender; tone: string[] } => ({
  gender: genderOf(voice.gender, voice.description),
  tone: toneOf(voice.description),
});

/**
 * The closest of `voices`, or null when none speaks the language. Man or woman counts before tone; between equals, one that
 * fewer Bricks were given (`used`), then the company's own order.
 */
export function closestVoice(want: Want, voices: MatchVoice[], used: ReadonlyMap<string, number> = new Map()): MatchVoice | null {
  let best: { voice: MatchVoice; score: number[] } | null = null;
  for (const voice of voices) {
    if (!voice.everyLanguage && !(want.language && voice.languages.includes(want.language))) continue;
    const { gender, tone } = traitsOf(voice);
    const score = [want.gender !== null && gender === want.gender ? 1 : 0, tone.filter((word) => want.tone.includes(word)).length, -(used.get(voice.voiceId) ?? 0)];
    const better = best === null || score.findIndex((value, index) => value !== best!.score[index]);
    if (best === null || (better !== -1 && score[better as number] > best.score[better as number])) best = { voice, score };
  }
  return best?.voice ?? null;
}

type Target = Pick<VoiceProvider, 'id' | 'adapter' | 'name'>;

/** Universe AI's speaking provider other than the one going off: where its Bricks speak meanwhile (the rule borrowUniverseAi uses). */
async function targetFor(providerId: string, db: Prisma.TransactionClient = prisma): Promise<VoiceProvider | null> {
  const row = await db.voiceProvider.findFirst({ where: { ownerId: null, enabled: true, speech: true, defaultSpeech: true } });
  return row && row.id !== providerId && providerReady(row) && readModels(row.models).some((model) => model.kind === 'speech') ? row : null;
}

interface BrickOnIt {
  botId: string;
  name: string;
  voiceOn: boolean;
  profile: unknown;
}

/** Every Brick whose live voice speaks on this company, voice on or not (a deleted one too: put back, it is matched already). */
async function bricksSpeakingOn(providerId: string): Promise<BrickOnIt[]> {
  const rows = await prisma.$queryRaw<BrickOnIt[]>`
    SELECT b.id AS "botId", b.name AS name, (b.voice_enabled AND b.deleted_at IS NULL) AS "voiceOn", r.profile AS profile
    FROM bots b
    JOIN bot_voice_revisions r ON r.bot_id = b.id AND r.number = b.voice_revision
    WHERE r.profile->'speech'->>'providerId' = ${providerId}
    ORDER BY b.name, b.id`;
  return rows ?? [];
}

const read = (value: unknown) =>
  (typeof value === 'object' && value !== null ? value : {}) as { speech?: { voiceId?: string; voiceName?: string }; language?: { mode?: string; code?: string } };

export interface PlannedBrick {
  botId: string;
  name: string;
  voiceOn: boolean;
  from: { voiceId: string; name: string };
  want: Want;
  /** The voice it would get, or null: it would answer in text. */
  match: string | null;
}

export interface OffPlan {
  /** `startingVoice` is what its Bricks borrow while its voices can't be read, or null when it has none. */
  to: (Target & { startingVoice: string | null }) | null;
  /** Why the new company's voices couldn't be read, when they couldn't: then nothing is matched. */
  failure: string | null;
  bricks: PlannedBrick[];
  voices: (MatchVoice & { gender?: string; tone: string })[];
}

async function voicesOf(providerId: string): Promise<{ voices: MatchVoice[]; failure: string | null }> {
  try {
    return { voices: await matchVoices(providerId), failure: null };
  } catch (error) {
    if (!(error instanceof VoiceListRefused)) throw error;
    return { voices: [], failure: error.message };
  }
}

/** Matches each wanted voice: Bricks that had one voice get one match, and different voices get different ones while there are enough. */
function matchAll(wants: { key: string; want: Want }[], voices: MatchVoice[]): (MatchVoice | null)[] {
  const used = new Map<string, number>();
  const given = new Map<string, MatchVoice | null>();
  return wants.map(({ key, want }) => {
    if (!given.has(key)) {
      const voice = closestVoice(want, voices, used);
      if (voice) used.set(voice.voiceId, (used.get(voice.voiceId) ?? 0) + 1);
      given.set(key, voice);
    }
    return given.get(key)!;
  });
}

/** What turning a speaking company off would give each of its Bricks. Saves nothing. */
export async function planOffMatches(providerId: string): Promise<OffPlan> {
  const [to, bricks] = await Promise.all([targetFor(providerId), bricksSpeakingOn(providerId)]);
  const shown = to && { id: to.id, adapter: to.adapter, name: to.name, startingVoice: to.defaultVoiceId ? (to.defaultVoiceName ?? to.defaultVoiceId) : null };
  if (!to || bricks.length === 0) return { to: shown, failure: null, bricks: [], voices: [] };
  // The old company may be why it is going off: its voices unreadable, only a fixed language is known and the rest match nothing
  const [old, next] = await Promise.all([voicesOf(providerId), voicesOf(to.id)]);
  const wants = bricks.map((brick) => {
    const profile = read(brick.profile);
    const voiceId = profile.speech?.voiceId ?? '';
    const voice = old.voices.find((entry) => entry.voiceId === voiceId);
    const fixed = profile.language?.mode === 'fixed' ? languageCode(profile.language.code) : null;
    const want: Want = { language: fixed ?? voice?.languages[0] ?? null, ...(voice ? traitsOf(voice) : { gender: null, tone: [] }) };
    return { brick, from: { voiceId, name: profile.speech?.voiceName ?? voice?.name ?? voiceId }, key: `${voiceId}:${want.language}`, want };
  });
  const matches = matchAll(wants, next.voices);
  return {
    to: shown,
    failure: next.failure,
    bricks: wants.map(({ brick, from, want }, index) => ({ botId: brick.botId, name: brick.name, voiceOn: brick.voiceOn, from, want, match: matches[index]?.voiceId ?? null })),
    voices: next.voices.map((voice) => ({ ...voice, gender: genderOf(voice.gender, voice.description) ?? undefined, tone: toneOf(voice.description)[0] ?? '' })),
  };
}

/** What a super admin changed in the sheet, for the company it showed: a voice id, or null for text. */
export type Picks = { toProviderId: string; voices: Record<string, string | null> };

const stored = (voice: MatchVoice | undefined | null) => (voice ? { voiceId: voice.voiceId, voiceName: voice.name, model: voice.model } : null);

/**
 * The voices a company's Bricks are to speak with while it is off, for turning it off: the closest ones, with the super admin's
 * picks over them (those made for another company than the one they borrow now are left out). When the new company's voices
 * can't be read, only a pick of text is decided: the rest is left for later. Null when there is nothing to save. The caller
 * saves it while it holds the provider (writeOffMatches).
 */
export async function offMatchesToSave(providerId: string, picks: Picks | undefined): Promise<OffMatches | null> {
  const row = await prisma.voiceProvider.findUnique({ where: { id: providerId } });
  // A default can't be turned off (the save refuses it), so nothing is matched for one
  if (!row || row.ownerId !== null || !row.speech || !row.enabled || row.defaultSpeech || row.defaultRecognition) return null;
  const plan = await planOffMatches(providerId);
  if (!plan.to || plan.bricks.length === 0) return null;
  const chosen = picks?.toProviderId === plan.to.id ? picks.voices : {};
  const byId = new Map(plan.voices.map((voice) => [voice.voiceId, voice]));
  const voices: OffMatches['voices'] = {};
  for (const brick of plan.bricks) {
    const pick = Object.hasOwn(chosen, brick.botId) ? chosen[brick.botId] : undefined;
    if (plan.failure) {
      voices[brick.botId] = pick === null ? { want: brick.want, voice: null } : { want: brick.want, ...(pick ? { pick } : {}) };
      continue;
    }
    // A pick the company doesn't list is ignored: the closest voice stands
    const voiceId = pick === null ? null : pick !== undefined && byId.has(pick) ? pick : brick.match;
    voices[brick.botId] = { want: brick.want, voice: stored(voiceId === null ? null : byId.get(voiceId)) };
  }
  return { toProviderId: plan.to.id, voices, ...(plan.failure ? { triedAt: new Date().toISOString() } : {}) };
}

/**
 * Matches an off company's Bricks on `to`, from what their own voices were like. Moved to another company, every Brick is
 * matched anew; on the same one, only those with nothing decided. A list that can't be read decides nothing, so those Bricks
 * borrow the starting voice until it can be. The list is read first; the write holds the provider and gives way to whatever
 * changed meanwhile.
 */
async function matchAgain(providerId: string, to: VoiceProvider, userId: string | null): Promise<void> {
  const next = await voicesOf(to.id);
  await withProviderHeld(providerId, async (tx, provider) => {
    const saved = await readOffMatches(providerId, tx);
    // Turned on again, or Universe AI moved on once more (that change matches again itself)
    if (!saved || !provider || provider.enabled || (await targetFor(providerId, tx))?.id !== to.id) return;
    const moved = saved.toProviderId !== to.id;
    const open = Object.entries(saved.voices).filter(([, entry]) => moved || entry.voice === undefined);
    const voices: OffMatches['voices'] = { ...saved.voices };
    if (next.failure) {
      // A pick was made among one company's voices: it doesn't carry to another
      for (const [botId, entry] of open) voices[botId] = { want: entry.want, ...(!moved && entry.pick ? { pick: entry.pick } : {}) };
    } else {
      const matches = matchAll(open.map(([botId, entry]) => ({ key: JSON.stringify(entry.want) || botId, want: entry.want })), next.voices);
      open.forEach(([botId, entry], index) => {
        const picked = moved ? undefined : next.voices.find((voice) => voice.voiceId === entry.pick);
        voices[botId] = { want: entry.want, voice: stored(picked ?? matches[index]) };
      });
    }
    await writeOffMatches(providerId, { toProviderId: to.id, voices, ...(next.failure ? { triedAt: new Date().toISOString() } : {}) }, userId, tx);
  });
}

/** Universe AI moved its speaking company while others are off: their Bricks are matched again on the new one. */
export async function refreshOffMatches(userId: string): Promise<void> {
  for (const providerId of await providersWithOffMatches()) {
    const saved = await readOffMatches(providerId);
    const to = saved && (await targetFor(providerId));
    if (!saved || !to || saved.toProviderId === to.id) continue;
    await matchAgain(providerId, to, userId);
  }
}

/**
 * Asks again for a voice list that couldn't be read, for an off company with Bricks still undecided (lib/voice-off-matches.ts
 * offMatchFor, when a Brick is about to speak). The try is claimed first, so the company is asked at most once per wait however
 * many Bricks ask.
 */
export async function retryOffMatches(providerId: string): Promise<void> {
  const claimed = await withProviderHeld(providerId, async (tx, provider) => {
    const saved = await readOffMatches(providerId, tx);
    if (!saved || !provider || provider.enabled || !hasUndecided(saved) || !retryIsDue(saved)) return false;
    await writeOffMatches(providerId, { ...saved, triedAt: new Date().toISOString() }, null, tx);
    return true;
  });
  const to = claimed ? await targetFor(providerId) : null;
  if (to) await matchAgain(providerId, to, null);
}
