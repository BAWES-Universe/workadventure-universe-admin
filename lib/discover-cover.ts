/**
 * The plain cover a listed item has wherever it is shown: the game's Discover card (play/src/front/Artifacts/Discover/Cover.svelte) draws the
 * same one. It is made from the title alone, never from the item's own content or draft.
 */
export const COVER_TONES = [
  { base: '#21174d', ink: '#ff88cd', tile: '#6350de' },
  { base: '#083d5a', ink: '#b3e5ff', tile: '#48a5d1' },
  { base: '#fff1c5', ink: '#2b1825', tile: '#b34c21' },
  { base: '#4a103b', ink: '#ffd7fa', tile: '#ee6daa' },
  { base: '#17162e', ink: '#a3ffdf', tile: '#8d5eec' },
] as const;

export function coverTone(title: string): number {
  return Array.from(title).reduce((n, c) => (n * 31 + c.charCodeAt(0)) % 5, 0);
}
