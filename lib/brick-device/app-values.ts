/**
 * The fixed numbers of the small apps a Brick makes for a linked device (apps contract, A1, A7 and A9). Technical limits,
 * not settings.
 */

/** The text of an app, in bytes of UTF-8. */
export const APP_SOURCE_MAX = 32 * 1024;
/** An app's name, in characters. */
export const APP_NAME_MAX = 24;
/** Apps on one device. */
export const APPS_PER_DEVICE = 8;
/**
 * The symbols a device draws itself: an app's own, and the small pieces of its opening. The device's list is the same one.
 */
export const APP_SYMBOLS = ['die', 'breathe', 'ball', 'cup', 'balance', 'pencil', 'note', 'calc', 'clock', 'spinner', 'brick', 'bubbles', 'tuner', 'candles', 'plus-one', 'star', 'dot', 'square', 'arc'] as const;
/** The eight apps every device has built in: a made app must not look like one of them. */
export const BUILT_IN_APPS: readonly { symbol: (typeof APP_SYMBOLS)[number]; color: string }[] = [
  { symbol: 'balance', color: '#19c3a6' },
  { symbol: 'pencil', color: '#f2569b' },
  { symbol: 'note', color: '#7a5cf0' },
  { symbol: 'calc', color: '#3a3b44' },
  { symbol: 'clock', color: '#ff6648' },
  { symbol: 'spinner', color: '#9ccf3c' },
  { symbol: 'brick', color: '#5bc2ef' },
  { symbol: 'bubbles', color: '#1d5f86' },
];
/** Two "#rrggbb" colours nearer than this, as a straight line through red, green and blue, look the same on a symbol. */
const SAME_COLOUR_WITHIN = 64;

export function sameColour(one: string, other: string): boolean {
  const parts = (colour: string) => [1, 3, 5].map((at) => Number.parseInt(colour.slice(at, at + 2), 16));
  const [a, b] = [parts(one), parts(other)];
  return Math.hypot(a[0] - b[0], a[1] - b[1], a[2] - b[2]) < SAME_COLOUR_WITHIN;
}

/** What an app may ask of the device beyond drawing, touch, motion and sound. */
export const APP_USES = ['mic'] as const;
/** Why a device ended an app. No words of the app's or the engine's own ever come with it. */
export const APP_END_REASONS = ['error', 'too_slow', 'too_much_memory', 'bad_start', 'old_engine'] as const;
/** The highest engine version and line number taken from a device: only so that a number cannot be anything. */
export const APP_ENGINE_MAX = 1000;
export const APP_LINE_MAX = 100_000;

export interface AppLook {
  /** Three background colours, "#rrggbb". */
  colors: [string, string, string];
  /** Up to three small pieces, from the symbols. */
  pieces: string[];
}
