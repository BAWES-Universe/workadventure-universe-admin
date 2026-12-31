import { isTimeZone, readWorkweek } from './brick-item-time';
import { HIDE_LOCATION_KEY, NAME_ON_PAGES_KEY, SHARE_PASSPORT_KEY, SHARE_ROOM_KEY, isAudience, isPeopleSettingKey, isValidPeopleSetting } from './people-settings';

/**
 * Per-user Orbit preferences. Only allowlisted keys can be read or written, and
 * each value is capped so the table cannot be used as general-purpose storage.
 */

export const PREFERENCE_VALUE_MAX_BYTES = 2048;

/** Invitations dismissed on Orbit home, `{ ids }`: hidden there and left out of the count on the Orbit tab. */
export const INVITATIONS_DISMISSED_KEY = 'guidance.dismissed.invitations';

export { HIDE_LOCATION_KEY, NAME_ON_PAGES_KEY, SHARE_PASSPORT_KEY, SHARE_ROOM_KEY };

/** The language the person's game is in ("ar-SA"), sent by the game: what the Home page on their Brick's computer is written in. */
export const LANGUAGE_KEY = 'language';
/** A language tag as the game names its languages: "en-US", "ar-SA", "dsb-DE". */
const LANGUAGE_TAG = /^[a-z]{2,3}(-[A-Za-z0-9]{2,8})?$/;

const FIXED_PREFERENCE_KEYS = new Set([
  'orbit.introSeen',
  'quests.invitationDeclined',
  HIDE_LOCATION_KEY,
  SHARE_ROOM_KEY,
  SHARE_PASSPORT_KEY,
  NAME_ON_PAGES_KEY,
  // The zone the person's own device is in, sent by the game, and the days they work (game #2002): what a Brick's reminders and briefings are read on
  'timeZone',
  'workweek',
  LANGUAGE_KEY,
]);

/** `guidance.dismissed.<id>`: id is 1-64 chars of letters, digits, `_` or `-`. */
const GUIDANCE_DISMISSED_KEY = /^guidance\.dismissed\.[A-Za-z0-9][A-Za-z0-9_-]{0,63}$/;

export function isAllowedPreferenceKey(key: unknown): key is string {
  return typeof key === 'string'
    && (FIXED_PREFERENCE_KEYS.has(key) || GUIDANCE_DISMISSED_KEY.test(key) || isPeopleSettingKey(key));
}

/**
 * Keys with a fixed set of values (the `people.*` settings, the Live now switch and the sharing choices) only accept those; other keys
 * accept any JSON. Live now hides someone only for exactly `true`, so a "true" string must not get stored.
 */
export function isAllowedPreferenceValue(key: string, value: unknown): boolean {
  // A name is off only for exactly `false`, so a "false" string must not get stored either
  if (key === HIDE_LOCATION_KEY || key === NAME_ON_PAGES_KEY) return typeof value === 'boolean';
  if (key === SHARE_ROOM_KEY || key === SHARE_PASSPORT_KEY) return isAudience(value);
  if (key === 'timeZone') return isTimeZone(value);
  if (key === 'workweek') return readWorkweek(value) !== null;
  if (key === LANGUAGE_KEY) return typeof value === 'string' && LANGUAGE_TAG.test(value);
  return isPeopleSettingKey(key) ? isValidPeopleSetting(key, value) : true;
}

/** Serialized size in bytes, or null when the value is not JSON-serializable. */
export function preferenceValueSize(value: unknown): number | null {
  try {
    const serialized = JSON.stringify(value);
    return typeof serialized === 'string' ? Buffer.byteLength(serialized, 'utf8') : null;
  } catch {
    return null;
  }
}
