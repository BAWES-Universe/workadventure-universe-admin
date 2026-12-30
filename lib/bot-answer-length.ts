/**
 * "How much your Brick says" (mock "How much your Brick says", approved 25 Dec 2026), kept in a bot's `behaviorConfig`:
 * `answerLength` is what it does with everything (`match`: starts short and follows how much the person likes to read;
 * `short`; `full`), and `answerTopics` the subjects the person asked for differently ("details when it's about travel").
 * A bot with neither answers as it did before the setting existed, until its owner picks.
 */
import { z } from 'zod';

export const ANSWER_LENGTHS = ['match', 'short', 'full'] as const;
export type AnswerLength = (typeof ANSWER_LENGTHS)[number];

/** A subject as the person calls it ("travel"), and as many as anyone would keep by hand. */
export const ANSWER_TOPIC_MAX = 40;
export const ANSWER_TOPICS_MAX = 10;

export const answerLengthSchema = z.enum(ANSWER_LENGTHS);
/** Counted in characters as a person sees them (and as the bot server cuts it), so a subject with an emoji is not turned down. */
export const answerTopicNameSchema = z
  .string()
  .trim()
  .min(1)
  .refine((topic) => Array.from(topic).length <= ANSWER_TOPIC_MAX, 'Too long');
export const answerTopicSchema = z
  .object({ topic: answerTopicNameSchema, length: z.enum(['short', 'full']) })
  .strict();
export const answerTopicsSchema = z.array(answerTopicSchema).max(ANSWER_TOPICS_MAX);
/**
 * A room bot's whole config as a save sends it: how much it says is one of the three, the rest is the bot's own. "any" was
 * saved by the older screen, which sends it back with everything else: it reads as not said.
 */
export const roomBehaviorConfigSchema = z
  .record(z.string(), z.any())
  .transform((config) => Object.fromEntries(Object.entries(config).filter(([key, value]) => key !== 'answerLength' || value !== 'any')))
  .superRefine((config, ctx) => {
  if (config.answerLength !== undefined && !answerLengthSchema.safeParse(config.answerLength).success) {
    ctx.addIssue({ code: 'custom', path: ['answerLength'], message: `answerLength must be one of: ${ANSWER_LENGTHS.join(', ')}` });
  }
  });
export const answerSettingSchema = z
  .object({ length: answerLengthSchema.nullable(), topics: answerTopicsSchema })
  .strict();

export type AnswerTopic = z.infer<typeof answerTopicSchema>;
export type AnswerSetting = z.infer<typeof answerSettingSchema>;

/** A new bot starts with "Match me". If the caller says how much, that wins. */
export function startMatchingAnswers<T extends Record<string, unknown>>(config: T): T & { answerLength: string } {
  const said = answerLengthSchema.safeParse(config.answerLength);
  return { ...config, answerLength: said.success ? said.data : 'match' };
}

const record = (value: unknown): Record<string, unknown> =>
  value && typeof value === 'object' && !Array.isArray(value) ? (value as Record<string, unknown>) : {};

/** What a saved config says, with anything that is not as written above left out. */
export function answerSettingOf(config: unknown): AnswerSetting {
  const saved = record(config);
  const length = answerLengthSchema.safeParse(saved.answerLength);
  const topics = Array.isArray(saved.answerTopics)
    ? saved.answerTopics.flatMap((one) => {
        const topic = answerTopicSchema.safeParse(one);
        return topic.success ? [topic.data] : [];
      })
    : [];
  return { length: length.success ? length.data : null, topics: topics.slice(-ANSWER_TOPICS_MAX) };
}

/** The config with this setting in it, and nothing else of it touched. */
export function withAnswerSetting(config: unknown, setting: AnswerSetting): Record<string, unknown> {
  const next: Record<string, unknown> = { ...record(config) };
  delete next.answerLength;
  delete next.answerTopics;
  if (setting.length) next.answerLength = setting.length;
  if (setting.topics.length) next.answerTopics = setting.topics;
  return next;
}

/**
 * What the person asked for in chat. About one subject: that subject alone changes (`match`: it goes back to being like
 * everything else). About everything: the choice changes, and a subject that now says the same as it is dropped.
 */
export function changeAnswerSetting(
  setting: AnswerSetting,
  asked: { length: AnswerLength; topic?: string }
): AnswerSetting {
  const topic = asked.topic?.trim();
  if (topic) {
    const others = setting.topics.filter((one) => one.topic.toLowerCase() !== topic.toLowerCase());
    const topics = asked.length === 'match' ? others : [...others, { topic, length: asked.length }];
    return { length: setting.length, topics: topics.slice(-ANSWER_TOPICS_MAX) };
  }
  return { length: asked.length, topics: setting.topics.filter((one) => one.length !== asked.length) };
}

export function sameAnswerSetting(a: AnswerSetting, b: AnswerSetting): boolean {
  const flat = (setting: AnswerSetting) =>
    JSON.stringify([setting.length, setting.topics.map((one) => [one.topic, one.length])]);
  return flat(a) === flat(b);
}

const byTopic = (setting: AnswerSetting) => new Map(setting.topics.map((one) => [one.topic.toLowerCase(), one.length]));

/** The parts two settings differ in: '' for the choice for everything, else the subject in lower case. */
export function answerPartsChanged(a: AnswerSetting, b: AnswerSetting): string[] {
  const was = byTopic(a);
  const is = byTopic(b);
  const parts = [...new Set([...was.keys(), ...is.keys()])].filter((key) => was.get(key) !== is.get(key));
  return a.length === b.length ? parts : ['', ...parts];
}

/**
 * Which change from a chat last wrote each part. Its card names that change, so an older card with the same words cannot
 * take back a newer one. Kept as [part, change] pairs in the order written: a subject can be any word, and the oldest are
 * the first to go.
 */
export function answerStampsOf(config: unknown): Map<string, string> {
  const saved = record(config).answerChanges;
  if (!Array.isArray(saved)) return new Map();
  return new Map(saved.flatMap((one): [string, string][] => (Array.isArray(one) && typeof one[0] === 'string' && typeof one[1] === 'string' ? [[one[0], one[1]]] : [])));
}

/** The config with these parts written by `stamp`; with no stamp they are nobody's (saved from somewhere without a card). */
export function withAnswerStamps(config: Record<string, unknown>, parts: string[], stamp?: string): Record<string, unknown> {
  const stamps = answerStampsOf(config);
  for (const part of parts) {
    stamps.delete(part);
    if (stamp) stamps.set(part, stamp);
  }
  const next = { ...config };
  delete next.answerChanges;
  // Only the newest are kept: a card older than all of these is told it was changed since
  const kept = [...stamps].slice(-(ANSWER_TOPICS_MAX * 2));
  if (kept.length) next.answerChanges = kept;
  return next;
}

/** What one save from a chat did, kept a day under the name its caller gave it, so its card can be made again. */
export interface AnswerReceipt {
  ref: string;
  length: AnswerLength;
  topic?: string;
  before: AnswerSetting;
  after: AnswerSetting;
  change?: string;
  at: number;
}

export const ANSWER_RECEIPT_FOR_MS = 24 * 60 * 60 * 1000;
export const ANSWER_RECEIPTS_MAX = 10;

function answerReceiptsOf(config: unknown, now = Date.now()): AnswerReceipt[] {
  const saved = record(config).answerReceipts;
  if (!Array.isArray(saved)) return [];
  return (saved as AnswerReceipt[]).filter((one) => typeof one?.ref === 'string' && now - one.at < ANSWER_RECEIPT_FOR_MS);
}

export function answerReceiptOf(config: unknown, ref: string): AnswerReceipt | undefined {
  return answerReceiptsOf(config).find((one) => one.ref === ref);
}

export function withAnswerReceipt(config: Record<string, unknown>, receipt: AnswerReceipt): Record<string, unknown> {
  return { ...config, answerReceipts: [...answerReceiptsOf(config), receipt].slice(-ANSWER_RECEIPTS_MAX) };
}

/**
 * "Undo" on the card of one change (`to` is what was there before it, `from` what it made). Only what that change changed
 * is put back, so a later wish about another subject stays and does not stop it. `changed` when the thing the card is
 * about (the choice for everything, else its subject) says something else by now.
 */
export function undoAnswerSetting(
  current: AnswerSetting,
  from: AnswerSetting,
  to: AnswerSetting
): { state: 'undone'; after: AnswerSetting } | { state: 'changed' } {
  const subject = (setting: AnswerSetting, key: string) =>
    setting.topics.find((one) => one.topic.toLowerCase() === key);
  const keys = [...new Set([...from.topics, ...to.topics].map((one) => one.topic.toLowerCase()))];
  const changed = keys.filter((key) => subject(from, key)?.length !== subject(to, key)?.length);
  const everything = from.length !== to.length;
  const subjectsAre = (setting: AnswerSetting) =>
    changed.every((key) => subject(current, key)?.length === subject(setting, key)?.length);
  // Already as it was: a second tap, or the same undo asked twice
  if ((!everything || current.length === to.length) && subjectsAre(to)) return { state: 'undone', after: current };
  // The choice for everything may be back already (picked on the Brick page) while a subject this change dropped is not
  if (everything ? current.length !== from.length && current.length !== to.length : !subjectsAre(from)) return { state: 'changed' };
  const back = new Set(changed.filter((key) => subject(current, key)?.length === subject(from, key)?.length));
  const topics = current.topics.filter((one) => !back.has(one.topic.toLowerCase()));
  // Each goes back to its place among the others, so what is dropped first from a full list stays the same
  const placeOf = (other: AnswerTopic) => topics.findIndex((one) => one.topic.toLowerCase() === other.topic.toLowerCase());
  to.topics.forEach((one, at) => {
    if (!back.has(one.topic.toLowerCase())) return;
    const earlier = to.topics.slice(0, at).reverse().map(placeOf).find((place) => place >= 0);
    const later = to.topics.slice(at + 1).map(placeOf).find((place) => place >= 0);
    topics.splice(earlier !== undefined ? earlier + 1 : later ?? topics.length, 0, one);
  });
  // No room to bring the old subjects back beside ones saved since: nothing is written, rather than a newer wish dropped to make room
  if (topics.length > ANSWER_TOPICS_MAX) return { state: 'changed' };
  return { state: 'undone', after: { length: everything ? to.length : current.length, topics } };
}
