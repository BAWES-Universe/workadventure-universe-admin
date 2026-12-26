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
export const answerSettingSchema = z
  .object({ length: answerLengthSchema.nullable(), topics: answerTopicsSchema })
  .strict();

export type AnswerTopic = z.infer<typeof answerTopicSchema>;
export type AnswerSetting = z.infer<typeof answerSettingSchema>;

/** A new bot starts with "Match me". If the caller says how much, that wins. */
export function startMatchingAnswers<T extends Record<string, unknown>>(config: T): T & { answerLength: string } {
  return { ...config, answerLength: 'answerLength' in config ? (config.answerLength as string) : 'match' };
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
  let topics = current.topics;
  for (const key of changed) {
    if (subject(current, key)?.length !== subject(from, key)?.length) continue;
    const before = subject(to, key);
    topics = [...topics.filter((one) => one.topic.toLowerCase() !== key), ...(before ? [before] : [])];
  }
  // No room to bring the old subjects back beside ones saved since: nothing is written, rather than a newer wish dropped to make room
  if (topics.length > ANSWER_TOPICS_MAX) return { state: 'changed' };
  return { state: 'undone', after: { length: everything ? to.length : current.length, topics } };
}
