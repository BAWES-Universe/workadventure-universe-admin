import type { Prisma, VoiceProvider } from '@prisma/client';
import { prisma } from '@/lib/db';
import { providerReady, readModels } from '@/lib/voice-providers';
import { languageCode, matchVoices, VoiceListRefused, type MatchVoice } from '@/lib/voice-voices';
import { hasUndecided, providersWithOffMatches, readOffMatches, retryIsDue, withProviderHeld, writeOffMatches, type OffMatches } from '@/lib/voice-off-matches';

/**
 * The closest voice for each Brick when a voice company is turned off (item 63): one that lists the same language first, then
 * man or woman, then tone. Language never blocks a match: a company's language tag is not a limit, since its models speak every
 * language they support. Only the companies' free voice lists are read.
 */

export type Gender = 'woman' | 'man' | null;
export interface Want {
  /** The language preferred: the one fixed for the Brick, else its old voice's first; null when nothing says. */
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
 * The closest of `voices`, or null when there are none. One that lists the language comes first; with none, the rest are still
 * matched. Then man or woman counts before tone; between equals, one that fewer Bricks were given (`used`), then the company's
 * own order.
 */
export function closestVoice(want: Want, voices: MatchVoice[], used: ReadonlyMap<string, number> = new Map()): MatchVoice | null {
  let best: { voice: MatchVoice; score: number[] } | null = null;
  for (const voice of voices) {
    const speaks = voice.everyLanguage === true || (want.language !== null && voice.languages.includes(want.language));
    const { gender, tone } = traitsOf(voice);
    const score = [speaks ? 1 : 0, want.gender !== null && gender === want.gender ? 1 : 0, tone.filter((word) => want.tone.includes(word)).length, -(used.get(voice.voiceId) ?? 0)];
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

/** targetFor with Universe AI's speaking default held until `tx` commits, so a move of it waits and then sees what `tx` saved. */
async function heldTarget(providerId: string, tx: Prisma.TransactionClient): Promise<VoiceProvider | null> {
  const hold = () => tx.$queryRaw<unknown[]>`SELECT "id" FROM "voice_providers" WHERE "owner_id" IS NULL AND "default_speech" FOR SHARE`;
  // Nothing held: the default moved while this waited for it, and that statement sees neither row. Ask again
  if ((await hold())?.length === 0) await hold();
  return targetFor(providerId, tx);
}

interface BrickOnIt {
  botId: string;
  name: string;
  voiceOn: boolean;
  profile: unknown;
}

/** Every Brick whose live voice speaks on this company, voice on or not (a deleted one too: put back, it is matched already). */
async function bricksSpeakingOn(providerId: string, db: Prisma.TransactionClient = prisma): Promise<BrickOnIt[]> {
  const rows = await db.$queryRaw<BrickOnIt[]>`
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
  /** The voice it would get, or null: the new company lists none or its list can't be read, or `later`. */
  match: string | null;
  /** Its own voice couldn't be read and no language is fixed: it borrows the starting voice and is matched later. */
  later: boolean;
}

export interface OffPlan {
  /** `startingVoice` is what its Bricks borrow while its voices can't be read, or null when it has none. */
  to: (Target & { startingVoice: string | null }) | null;
  /** Why the new company's voices couldn't be read, when they couldn't: then nothing is matched. */
  failure: string | null;
  /** Why the voices of the company going off couldn't be read, when some Brick has to wait for them. */
  oldFailure: string | null;
  bricks: PlannedBrick[];
  voices: (MatchVoice & { gender?: string; tone: string })[];
}

async function voicesOf(providerId: string): Promise<{ voices: MatchVoice[]; failure: string | null; noList: boolean }> {
  try {
    return { voices: await matchVoices(providerId), failure: null, noList: false };
  } catch (error) {
    if (!(error instanceof VoiceListRefused)) throw error;
    return { voices: [], failure: error.message, noList: error.code === 'no_voice_list' };
  }
}

/** What a Brick's own voice was like: the language fixed for it, else the voice's own. */
function wantOf(voice: MatchVoice | undefined, fixed: string | null): Want {
  return { language: fixed ?? voice?.languages[0] ?? null, ...(voice ? traitsOf(voice) : { gender: null, tone: [] }) };
}

/** What makes two Bricks share a match: the voice each had, and the language wanted. Alike descriptions don't. */
const groupOf = (voiceId: string, want: Want) => `${voiceId}:${want.language}`;

/**
 * Matches each wanted voice: Bricks that had one voice get one match, and different voices get different ones while there are
 * enough. `standing` are the matches already decided, which count the same way.
 */
function matchAll(wants: { key: string; want: Want }[], voices: MatchVoice[], standing: { key: string; voice: MatchVoice }[] = []): (MatchVoice | null)[] {
  const used = new Map<string, number>();
  const given = new Map<string, MatchVoice | null>();
  for (const { key, voice } of standing) {
    if (given.has(key)) continue;
    used.set(voice.voiceId, (used.get(voice.voiceId) ?? 0) + 1);
    given.set(key, voice);
  }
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
  if (!to || bricks.length === 0) return { to: shown, failure: null, oldFailure: null, bricks: [], voices: [] };
  // The old company may be why it is going off: its voices unreadable, only a fixed language is known and the rest wait for it.
  // A server that has no list at all has nothing to wait for
  const [old, next] = await Promise.all([voicesOf(providerId), voicesOf(to.id)]);
  const wants = bricks.map((brick) => {
    const profile = read(brick.profile);
    const voiceId = profile.speech?.voiceId ?? '';
    const voice = old.voices.find((entry) => entry.voiceId === voiceId);
    const fixed = profile.language?.mode === 'fixed' ? languageCode(profile.language.code) : null;
    const want = wantOf(voice, fixed);
    const later = old.failure !== null && !old.noList && !fixed;
    return { brick, from: { voiceId, name: profile.speech?.voiceName ?? voice?.name ?? voiceId }, key: groupOf(voiceId, want), want, later };
  });
  // A Brick that waits is given nothing yet, so it takes no voice from the others
  const matched = wants.filter(({ later }) => !later);
  const matches = matchAll(matched, next.voices);
  const matchOf = new Map(matched.map(({ brick }, index) => [brick.botId, matches[index]]));
  return {
    to: shown,
    failure: next.failure,
    oldFailure: wants.some(({ later }) => later) ? old.failure : null,
    bricks: wants.map(({ brick, from, want, later }) => ({ botId: brick.botId, name: brick.name, voiceOn: brick.voiceOn, from, want, match: matchOf.get(brick.botId)?.voiceId ?? null, later })),
    voices: next.voices.map((voice) => ({ ...voice, gender: genderOf(voice.gender, voice.description) ?? undefined, tone: toneOf(voice.description)[0] ?? '' })),
  };
}

const stored = (voice: MatchVoice | undefined | null) => (voice ? { voiceId: voice.voiceId, voiceName: voice.name, model: voice.model } : null);

/**
 * The voices a company's Bricks are to speak with while it is off, for turning it off: the closest ones. When the new company's
 * voices can't be read nothing is decided: it is left for later. So is a Brick whose own voice couldn't be read and has no fixed
 * language. Null when there is nothing to save. The caller saves it while it holds the provider (saveOffMatches).
 */
export async function offMatchesToSave(providerId: string): Promise<OffMatches | null> {
  const row = await prisma.voiceProvider.findUnique({ where: { id: providerId } });
  // A default can't be turned off (the save refuses it), so nothing is matched for one
  if (!row || row.ownerId !== null || !row.speech || !row.enabled || row.defaultSpeech || row.defaultRecognition) return null;
  const plan = await planOffMatches(providerId);
  if (!plan.to || plan.bricks.length === 0) return null;
  const byId = new Map(plan.voices.map((voice) => [voice.voiceId, voice]));
  const voices: OffMatches['voices'] = {};
  for (const brick of plan.bricks) {
    const kept = { want: brick.want, ...(brick.later ? { oldVoiceId: brick.from.voiceId } : {}) };
    voices[brick.botId] = plan.failure || brick.later ? kept : { ...kept, voice: stored(brick.match === null ? null : byId.get(brick.match)) };
  }
  const value = { toProviderId: plan.to.id, voices };
  return hasUndecided(value) ? { ...value, triedAt: new Date().toISOString() } : value;
}

/**
 * Saves what offMatchesToSave gave, in the transaction that turns the company off. Universe AI's speaking company may have moved
 * while the voice lists were read: those voices then belong to the wrong one, so nothing is decided for the new one.
 * The Bricks borrow its starting voice and are matched on it from their next turn.
 */
export async function saveOffMatches(providerId: string, matches: OffMatches, userId: string, tx: Prisma.TransactionClient): Promise<void> {
  const to = await heldTarget(providerId, tx);
  const moved = to !== null && to.id !== matches.toProviderId;
  const undecided = () => Object.fromEntries(Object.entries(matches.voices).map(([botId, { want, oldVoiceId }]) => [botId, { want, ...(oldVoiceId !== undefined ? { oldVoiceId } : {}) }]));
  await writeOffMatches(providerId, moved ? { toProviderId: to.id, voices: undecided() } : matches, userId, tx);
}

/**
 * Matches an off company's Bricks on `to`, from what their own voices were like. Moved to another company, every Brick is
 * matched anew; on the same one, only those with nothing decided. A list that can't be read decides nothing, so those Bricks
 * borrow the starting voice until it can be. That goes for the off company's own list too, while a Brick's voice is still to
 * be read from it. The lists are read first; the write holds the provider and gives way to whatever changed meanwhile.
 */
async function matchAgain(providerId: string, to: VoiceProvider, userId: string | null): Promise<void> {
  const waiting = Object.values((await readOffMatches(providerId))?.voices ?? {}).some((entry) => entry.oldVoiceId !== undefined);
  const [next, old] = await Promise.all([voicesOf(to.id), waiting ? voicesOf(providerId) : null]);
  await withProviderHeld(providerId, async (tx, provider) => {
    const saved = await readOffMatches(providerId, tx);
    // Turned on again, or Universe AI moved on once more (that change matches again itself)
    if (!saved || !provider || provider.enabled || (await heldTarget(providerId, tx))?.id !== to.id) return;
    const moved = saved.toProviderId !== to.id;
    const open = Object.entries(saved.voices)
      .filter(([, entry]) => moved || entry.voice === undefined)
      .map(([botId, entry]) => {
        const known = entry.oldVoiceId !== undefined && old !== null && (!old.failure || old.noList);
        const want = known ? wantOf(old.voices.find((voice) => voice.voiceId === entry.oldVoiceId), null) : entry.want;
        const waits = entry.oldVoiceId !== undefined && !known;
        return { botId, waits, kept: { want, ...(waits ? { oldVoiceId: entry.oldVoiceId } : {}) } };
      });
    const voices: OffMatches['voices'] = { ...saved.voices };
    if (next.failure) {
      for (const { botId, kept } of open) voices[botId] = kept;
    } else {
      // The voice each Brick still has of its own; one that has since left this company is matched by itself
      const own = new Map((await bricksSpeakingOn(providerId, tx)).map((brick) => [brick.botId, read(brick.profile).speech?.voiceId ?? '']));
      const keyOf = (botId: string, wanted: Want) => {
        const voiceId = own.get(botId);
        return voiceId === undefined ? botId : groupOf(voiceId, wanted);
      };
      const rematched = new Set(open.map(({ botId }) => botId));
      const standing = Object.entries(saved.voices).flatMap(([botId, entry]) => {
        const voice = rematched.has(botId) || !own.has(botId) ? undefined : next.voices.find((each) => each.voiceId === entry.voice?.voiceId);
        return voice ? [{ key: keyOf(botId, entry.want), voice }] : [];
      });
      // A Brick that waits takes no voice, and one that has left the company chooses after those still on it
      const ready = open.filter(({ waits }) => !waits).sort((a, b) => Number(!own.has(a.botId)) - Number(!own.has(b.botId)));
      const matches = matchAll(ready.map(({ botId, kept }) => ({ key: keyOf(botId, kept.want), want: kept.want })), next.voices, standing);
      const matchOf = new Map(ready.map(({ botId }, index) => [botId, matches[index]]));
      for (const { botId, waits, kept } of open) voices[botId] = waits ? kept : { ...kept, voice: stored(matchOf.get(botId)) };
    }
    const value = { toProviderId: to.id, voices };
    await writeOffMatches(providerId, hasUndecided(value) ? { ...value, triedAt: new Date().toISOString() } : value, userId, tx);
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
 * Asks again for the voice lists that couldn't be read, for an off company with Bricks still undecided (lib/voice-off-matches.ts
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
