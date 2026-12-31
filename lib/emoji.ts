/**
 * The rules of a universe's own emojis that need no database: names and limits. Safe for the screens to import.
 *
 * Names and limits follow Discord: at least 2 characters of letters, digits and underscores, 128x128, 256 KB, 50 still
 * and 50 moving (https://support.discord.com/hc/articles/360036479811, https://docs.discord.com/developers/resources/emoji,
 * https://discord.com/blog/beginners-guide-to-custom-emojis). The 32 character maximum is Discord's behaviour; its
 * public pages state only the minimum.
 */
import { z } from 'zod';

export const MIN_EMOJI_NAME = 2;
export const MAX_EMOJI_NAME = 32;

/** The largest upload read at all. The picture stored is resized and re-encoded, and held to the limits below. */
export const MAX_EMOJI_UPLOAD_BYTES = 5 * 1024 * 1024;

export interface EmojiLimits {
  /** The longest side of the stored picture, in pixels. */
  maxDimension: number;
  /** The largest stored picture, in KB. */
  maxKilobytes: number;
  /** How many still emojis one universe may hold. */
  maxStill: number;
  /** How many moving ones. */
  maxAnimated: number;
}

export const DEFAULT_EMOJI_LIMITS: EmojiLimits = { maxDimension: 128, maxKilobytes: 256, maxStill: 50, maxAnimated: 50 };

export const emojiLimitsSchema = z
  .object({
    maxDimension: z.number().int().min(16).max(512),
    maxKilobytes: z.number().int().min(16).max(5120),
    maxStill: z.number().int().min(1).max(5000),
    maxAnimated: z.number().int().min(1).max(5000),
  })
  .strict();

/** ":Karak:" as typed or pasted is the name "karak". */
export function cleanEmojiName(typed: string): string {
  // Walked by hand: a pattern anchored at the end takes quadratic time on a long run of colons, and a form field can be huge
  const trimmed = typed.trim();
  let start = 0;
  let end = trimmed.length;
  while (trimmed[start] === ':') start++;
  while (end > start && trimmed[end - 1] === ':') end--;
  return trimmed.slice(start, end).toLowerCase();
}

/** Why a cleaned name can't be used, apart from already being taken; null when it can. */
export function emojiNameProblem(name: string, standardNames: ReadonlySet<string>): string | null {
  if (name.length < MIN_EMOJI_NAME || name.length > MAX_EMOJI_NAME) return `Use ${MIN_EMOJI_NAME} to ${MAX_EMOJI_NAME} characters.`;
  if (!/^[a-z0-9_]+$/.test(name)) return 'Use only letters a to z, numbers and underscores.';
  if (standardNames.has(name)) return `:${name}: is a standard emoji. Pick another name.`;
  return null;
}

/** Which kind has no room left: all of them, or only the still or the moving ones. */
export type EmojiFull = 'all' | 'still' | 'moving';

/** Who is told what: one who may remove any, one with some of their own there to remove, or one with none. */
export type EmojiRemover = 'any' | 'own' | 'none';

const HOLDS: Record<EmojiFull, string> = { all: 'emojis', still: 'still emojis', moving: 'moving emojis' };
const TO_DO: Record<EmojiRemover, string> = {
  any: 'Remove one to make room.',
  own: 'Remove one of yours, or ask an admin to make room.',
  none: 'Ask an admin to make room.',
};

export function noRoomWords(full: EmojiFull, remover: EmojiRemover): string {
  return `This universe has all the ${HOLDS[full]} it can hold. ${TO_DO[remover]}`;
}

/** What has no room before a picture is chosen: undefined while a picture of some kind could still fit. */
export function noRoomFor(
  emojis: readonly { animated: boolean; canRemove: boolean }[],
  limits: { maxStill: number; maxAnimated: number },
): string | undefined {
  const moving = emojis.filter((emoji) => emoji.animated).length;
  if (emojis.length - moving < limits.maxStill || moving < limits.maxAnimated) return undefined;
  const removable = emojis.filter((emoji) => emoji.canRemove).length;
  return noRoomWords('all', removable === 0 ? 'none' : removable === emojis.length ? 'any' : 'own');
}
