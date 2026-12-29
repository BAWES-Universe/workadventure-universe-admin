/**
 * The fixed numbers of linking a device (device link contract v2.2). Technical limits, not settings.
 */
const SECOND = 1000;
const MINUTE = 60 * SECOND;

/** A link being made: ten minutes, one use (contract part 4). */
export const PAIRING_LIFE_MS = 10 * MINUTE;
/** Wrong digits before the link being made ends (part 4). */
export const MAX_WRONG_TRIES = 5;
/** How often the device asks what to show (RFC 8628, 3.2: five seconds when none is named). */
export const POLL_SECONDS = 5;
export const CHALLENGE_LIFE_MS = 2 * MINUTE;
/** A device's key to the gateway: one hour (the example lifetime of RFC 6749). It can always sign in again. */
export const TOKEN_LIFE_MS = 60 * MINUTE;
/**
 * How old a sign-in may be and still approve a new link. NIST SP 800-63B-4: at AAL2, sign in again at least every
 * 24 hours. Read from the sign-in service's own `auth_time`, never from when Orbit's session was made.
 */
export const FRESH_SIGN_IN_MS = 24 * 60 * MINUTE;
export const NAME_MAX = 40;
export const DEFAULT_DEVICE_NAME = 'Pocket Brick';
export const MODEL_MAX = 80;
export const FIRMWARE_MAX = 32;
/** A firmware version as it is taken, the same at linking and at every sign-in: printable ASCII with no spaces. */
export const firmwareText = (value: unknown): string | null => (typeof value === 'string' && value.length <= FIRMWARE_MAX && /^[\x21-\x7e]+$/.test(value) ? value : null);
/** More Bricks than anyone has; only so that a request cannot be endless. */
export const MAX_SEATS = 50;
/** "On now" for a device heard from this recently. */
export const ON_NOW_MS = 2 * MINUTE;
/** Older than this, "last seen" is kept to the day only (part 5). */
export const LAST_SEEN_EXACT_MS = 7 * 24 * 60 * MINUTE;

/** Tries per ten minutes. A normal link uses a handful of each. */
export const LIMIT_WINDOW_MS = 10 * MINUTE;
export const LIMITS = {
  /** A person opening links and typing digits. */
  account: 30,
  /** A person's address doing the same (several people may share one). */
  ownerAddress: 60,
  /** One device key starting links. */
  start: 10,
  /** One device key asking for a challenge or signing in. */
  deviceKey: 60,
  /** One address of devices. */
  deviceAddress: 120,
} as const;

/** A turn's ticket, from the gateway's ask to the bot server taking it: one use, one minute. */
export const TICKET_LIFE_MS = 60 * SECOND;
/** How long the record of a spoken turn is kept. Its words and answer are never in it. */
export const TURN_KEPT_MS = 60 * MINUTE;

/**
 * What a person was told when they linked a device, kept on the link. 1: whoever holds it can talk to the Bricks, and what
 * that uses. 2: they can use those Bricks and the owner's Apps as the owner does, and the Bricks may ask the owner's others.
 * A link made under anything older can't talk until its owner disconnects it and links it again; one made under 1 talks and
 * nothing more until then.
 */
export const SPEECH_CONSENT = 1;
export const ACT_CONSENT = 2;

/**
 * The warning on the link screen, which is what ACT_CONSENT means: change these words and that number goes up with them.
 * PROPOSED, NOT APPROVED (31 Dec 2026): not to be shipped before the owner's yes.
 */
export const LINK_WARNING = {
  lead: 'Only link it if it’s in your hand.',
  rest: 'Whoever holds it can use your Bricks and your Apps like you do. Paying and deleting for good still need a tap on your phone.',
} as const;
