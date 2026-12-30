/**
 * Which level of a place each house rule comes from, for the admin screen and the card in the game. Kept apart from
 * lib/house-rules so the browser can use it without the database.
 */
import type { HouseRules, PlaceLevel } from '@/lib/house-rules';

/**
 * The level behind one rule, given the levels widest first. A rule that turns something off or hides something is the
 * widest one's: the levels under it cannot loosen it. `members` of a world or a room asks for the world's members, which
 * is stricter than the universe's, so it is theirs.
 */
export function ruleSource<T extends { level: PlaceLevel; rules: HouseRules }>(kind: keyof HouseRules, levels: readonly T[]): T | undefined {
  const set = levels.filter((one) => one.rules[kind]);
  const off = set.find((one) => one.rules[kind] === 'off');
  if (off) return off;
  if (set[0]?.rules[kind] === 'members') return set.find((one) => one.level !== 'universe') ?? set[0];
  return set[0];
}
