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
