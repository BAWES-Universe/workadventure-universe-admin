/**
 * Search words for the directory. Pure, so a test reads the same rules the page does.
 */
import { nameKeyOf } from '@/lib/provider-apps/values';

export const MAX_TOKENS = 5;

/** What a person typed, made into the words searched for: lower case, no accents, at most 5 words. */
export function queryWords(q: string): { phrase: string; tokens: string[] } {
  const phrase = nameKeyOf(q.replace(/\s+/g, ' ').trim());
  return { phrase, tokens: phrase.split(' ').filter(Boolean).slice(0, MAX_TOKENS) };
}

/** Escapes what LIKE reads as its own (percent, underscore, backslash), so a person's typing is only ever text. */
export const likeEscape = (text: string): string => text.replace(/[\\%_]/g, '\\$&');

/** The number of edits (a letter added, dropped, changed, or two side by side swapped) between two words, or more than `max` once it is clear. */
export function editDistance(a: string, b: string, max: number): number {
  if (Math.abs(a.length - b.length) > max) return max + 1;
  const prev2: number[] = [];
  let prev = Array.from({ length: b.length + 1 }, (_, i) => i);
  for (let i = 1; i <= a.length; i += 1) {
    const row = [i];
    let best = i;
    for (let j = 1; j <= b.length; j += 1) {
      const cost = a[i - 1] === b[j - 1] ? 0 : 1;
      let value = Math.min(prev[j] + 1, row[j - 1] + 1, prev[j - 1] + cost);
      if (i > 1 && j > 1 && a[i - 1] === b[j - 2] && a[i - 2] === b[j - 1]) value = Math.min(value, (prev2[j - 2] ?? Infinity) + 1);
      row.push(value);
      best = Math.min(best, value);
    }
    if (best > max) return max + 1;
    prev2.length = 0;
    prev2.push(...prev);
    prev = row;
  }
  return prev[b.length];
}

/** How many edits are forgiven in a word of this length: none in a very short one. */
export const forgiven = (length: number): number => (length < 4 ? 0 : length < 8 ? 1 : 2);

/**
 * Names close to what was typed ("gogle calender" finds "Google Calendar"): each typed word must be near a word of the name (or near the
 * start of one, for a word still being typed). Nearest first. Only used when the plain search found nothing.
 */
export function closeNames(q: string, names: readonly { key: string; nameKey: string }[], limit = 50): string[] {
  const { tokens } = queryWords(q);
  if (tokens.length === 0 || tokens.some((token) => token.length < 3)) return [];
  const scored: { key: string; score: number }[] = [];
  for (const entry of names) {
    const words = entry.nameKey.split(' ').filter(Boolean);
    let total = 0;
    let all = true;
    for (const token of tokens) {
      const max = forgiven(token.length);
      let best = max + 1;
      for (const word of words) {
        best = Math.min(best, editDistance(token, word, max), word.length > token.length ? editDistance(token, word.slice(0, token.length), max) : max + 1);
      }
      if (best > max) {
        all = false;
        break;
      }
      total += best;
    }
    if (all) scored.push({ key: entry.key, score: total });
  }
  return scored.sort((a, b) => a.score - b.score || a.key.localeCompare(b.key)).slice(0, limit).map((entry) => entry.key);
}
