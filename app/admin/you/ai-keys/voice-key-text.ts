import type { VoiceKeySummary } from '@/lib/voice-keys';
import { voiceDoesLine } from '@/lib/voice-key-companies';
import { VOICE_JOB_TITLES } from '../../components/ds/voice-model-picker';
import { RECHECK_MINUTES } from '@/lib/key-recheck';
import { count } from '../../components/ds';
import { DOWN_PHRASE, names, sinceText } from './key-text';

/** The words for a voice key on the AI keys page (#749). */

export type VoiceLent = VoiceKeySummary['lentTo'][number];

/**
 * What a key does: "Listens", "Speaks", "Listens and speaks", or with a talking model (game #1910) "Talks live",
 * "Listens and talks live"… A key that listens and speaks only through its talking model says only that.
 */
export const voiceDoes = (key: Pick<VoiceKeySummary, 'recognition' | 'speech' | 'models'>) => {
  const has = (kind: string) => key.models.some((model) => model.kind === kind);
  const talk = has('talk');
  return voiceDoesLine(talk ? { recognition: has('recognition'), speech: has('speech'), talk } : { recognition: key.recognition, speech: key.speech });
};

/**
 * "ElevenLabs · Listens and speaks · 5 models · ends in 7c1d". A speech server on the person's own computer shows its address where
 * a company's key shows its last four, and not the company line (its name says what it is): "Listens and speaks · 3 models · speech.example.com".
 */
export function describeVoice(key: VoiceKeySummary): string {
  const where = key.address ?? (key.last4 ? `ends in ${key.last4}` : null);
  return [key.address ? null : key.company, voiceDoes(key), count(key.models.length, 'model', 'models'), where].filter(Boolean).join(' · ');
}

/** The bots on a key across the universes it is lent to, once each. */
export const voiceBotNames = (key: VoiceKeySummary) => [...new Set(key.lentTo.flatMap((lent) => lent.bots.map((bot) => bot.name)))];

/** What its bots do while the key is down. */
export function repliesInText(bots: string[]): string {
  return bots.length === 0 ? '' : `${names(bots)} ${bots.length === 1 ? 'replies' : 'reply'} in text until it’s back.`;
}

/** The sentence under a Down voice key: since when, why, what its bots do meanwhile, and how often it is tried again. */
export function voiceDownText(key: VoiceKeySummary): string {
  const meanwhile = repliesInText(voiceBotNames(key));
  return `Down since ${sinceText(key.health.downSince ?? new Date().toISOString())}: ${key.address ?? key.company} ${DOWN_PHRASE[key.health.downReason ?? 'stopped']}.${meanwhile ? ` ${meanwhile}` : ''} Universe checks again, at most every ${RECHECK_MINUTES} minutes, whenever a Brick needs it, and switches back as soon as the key answers.`;
}

/** The line under "If this is down" for a voice key: there is no other voice to move to. */
export const VOICE_IF_DOWN = 'Bricks reply in text until it’s back. No other voice is used.';

/** "Listens: Scribe v1 · Speaks: Eleven Flash v2.5, Eleven v3": the models on the key, by job. */
export const keyModelsLine = (key: Pick<VoiceKeySummary, 'models'>) =>
  VOICE_JOB_TITLES.map(({ kind, title }) => {
    const list = key.models.filter((model) => model.kind === kind).map((model) => model.label || model.id);
    return list.length === 0 ? null : `${title}: ${list.join(', ')}`;
  })
    .filter(Boolean)
    .join(' · ');

/** A model of the key by its "kind:id", as people read it; the id when the key no longer lists it. */
const modelName = (key: Pick<VoiceKeySummary, 'models'>, entry: string) => {
  const model = key.models.find((model) => `${model.kind}:${model.id}` === entry);
  return model?.label || model?.id || entry.slice(entry.indexOf(':') + 1);
};

/**
 * The universes that would be pulled by saving the key with only the `kept` models ("kind:id"): those that may use only
 * models taken off. Each with its line above Save: "Plugn may only use Eleven Turbo v2.5, so saving pulls this key from
 * Plugn. Concierge there replies in text."
 */
export function pulledBySaving(key: Pick<VoiceKeySummary, 'models' | 'lentTo'>, kept: string[]): { universeId: string; text: string }[] {
  return key.lentTo
    .filter((lent) => lent.models && lent.models.length > 0 && !lent.models.some((entry) => kept.includes(entry)))
    .map((lent) => {
      const bots = lent.bots.map((bot) => bot.name);
      const after = bots.length === 0 ? '' : ` ${names(bots)} there ${bots.length === 1 ? 'replies' : 'reply'} in text.`;
      return {
        universeId: lent.universeId,
        text: `${lent.universeName} may only use ${names(lent.models!.map((entry) => modelName(key, entry)))}, so saving pulls this key from ${lent.universeName}.${after}`,
      };
    });
}

/** "All models", or "Only Scribe v1, Eleven Flash v2.5" for a lend that names some. */
export function lentModelsLine(key: VoiceKeySummary, lent: VoiceLent): string {
  if (!lent.models) return 'All models';
  return `Only ${lent.models.map((entry) => modelName(key, entry)).join(', ')}`;
}

/** One bot under a lend: "Sales Researcher · Eleven Flash v2.5 · 186 voice replies". */
export const voiceBotLine = (bot: VoiceLent['bots'][number]) => [bot.name, bot.model, count(bot.voiceReplies, 'voice reply', 'voice replies')].filter(Boolean).join(' · ');
