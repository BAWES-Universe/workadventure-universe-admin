import { z } from 'zod';

/**
 * The Orbit bridge: the messages the game and Orbit exchange after the sign-in handshake (`orbit-auth-*-v2`).
 *
 * The game uses it to tell Orbit which page to show (`orbit-navigate`) and when something changed (`orbit-event`,
 * a refresh hint only). Orbit tells the game how many steps its pages added to the tab's history (`orbit-history`). No message is ever proof of anything: every page is resolved and authorised by Orbit's own
 * server. Orbit's actions on the game (closing, visiting a room) stay on the WorkAdventure scripting API (`WA.*`),
 * so the bridge has no message for them.
 *
 * Both sides check the exact origin and window, the version and the shape of every message, and ignore anything
 * they do not know, so an older game and a newer Orbit (and the reverse) keep working. Every request carries the
 * game's room revision (new on each room join or reconnect); one from an earlier revision is refused.
 */
export const ORBIT_BRIDGE_VERSION = 1 as const;

/** What this Orbit can do over the bridge (sent in `orbit-bridge-ready`). */
export const ORBIT_BRIDGE_CAPABILITIES = ['navigate', 'event', 'view', 'email-invitation'] as const;

/** Pages the game may ask for. Anything else lands on Orbit's home. */
export const ORBIT_NAVIGATE_INTENTS = ['new-universe', 'world-members', 'visit-card', 'user-profile'] as const;

/**
 * The two sizes of Orbit's window inside the game: the compact companion panel (the default) and the full-screen
 * view for bigger tasks. The game owns the size (its own maximise button) and tells Orbit (`orbit-view`).
 */
export const ORBIT_VIEWS = ['compact', 'full'] as const;
export type OrbitView = (typeof ORBIT_VIEWS)[number];
export type OrbitNavigateIntent = (typeof ORBIT_NAVIGATE_INTENTS)[number];

/** What changed, for a refresh hint. */
export const ORBIT_EVENT_TOPICS = ['all', 'universes', 'worlds', 'rooms', 'profile', 'memberships'] as const;
export type OrbitEventTopic = (typeof ORBIT_EVENT_TOPICS)[number];

export const ORBIT_HOME_PATH = '/admin';

const roomRevision = z.string().min(16).max(128);
const requestId = z.string().min(1).max(64);

export const orbitBridgeInitSchema = z.object({
  type: z.literal('orbit-bridge-init'),
  version: z.literal(ORBIT_BRIDGE_VERSION),
  roomRevision,
  capabilities: z.array(z.string().max(32)).max(16),
  // Which view the frame is in right now; an older game doesn't say, and the compact view is assumed.
  view: z.enum(ORBIT_VIEWS).optional(),
  // The longest name the game accepts (a game that can take a new name says "profile" in its capabilities).
  maxNameLength: z.number().int().min(1).max(128).optional(),
});

/** The most links Orbit asks about at once (a profile's links). */
export const MAX_CHECKED_LINKS = 10;
const linkUrl = z.string().min(1).max(2048);

/** The game's answer to `orbit-check-links`: which of those links it can show in its own window. */
export const orbitLinksSchema = z.object({
  type: z.literal('orbit-links'),
  version: z.literal(ORBIT_BRIDGE_VERSION),
  requestId,
  roomRevision,
  openHere: z.array(linkUrl).max(MAX_CHECKED_LINKS),
});

export const orbitViewSchema = z.object({
  type: z.literal('orbit-view'),
  version: z.literal(ORBIT_BRIDGE_VERSION),
  view: z.enum(ORBIT_VIEWS),
});

export const orbitNavigateSchema = z.object({
  type: z.literal('orbit-navigate'),
  version: z.literal(ORBIT_BRIDGE_VERSION),
  requestId,
  roomRevision,
  // Kept as a string here so an intent this Orbit does not know still gets an answer (home), not silence.
  intent: z.string().min(1).max(64),
  params: z.record(z.string().max(64), z.string().max(256)).optional(),
});

export const orbitEventSchema = z.object({
  type: z.literal('orbit-event'),
  version: z.literal(ORBIT_BRIDGE_VERSION),
  requestId,
  roomRevision,
  topic: z.enum(ORBIT_EVENT_TOPICS),
});

export type OrbitBridgeInit = z.infer<typeof orbitBridgeInitSchema>;
export type OrbitNavigate = z.infer<typeof orbitNavigateSchema>;
export type OrbitEvent = z.infer<typeof orbitEventSchema>;
export type OrbitViewChange = z.infer<typeof orbitViewSchema>;
export type OrbitLinks = z.infer<typeof orbitLinksSchema>;

export type OrbitBridgeAckError = 'stale-revision' | 'not-ready';

export interface OrbitBridgeReady {
  type: 'orbit-bridge-ready';
  version: typeof ORBIT_BRIDGE_VERSION;
  capabilities: readonly string[];
}

/** You saved a new name in your profile: the game shows it once Orbit closes (needs the game's "profile"). */
export interface OrbitProfileChanged {
  type: 'orbit-profile-changed';
  version: typeof ORBIT_BRIDGE_VERSION;
  roomRevision: string;
  name: string;
}

/**
 * Ask the game to invite this person over (needs "invite" in the game's capabilities). The game decides whether
 * and how: it checks reach, Busy and blocks itself, so this is a request, never an instruction.
 */
export interface OrbitInvitePerson {
  type: 'orbit-invite-person';
  version: typeof ORBIT_BRIDGE_VERSION;
  roomRevision: string;
  uuid: string;
  name: string;
}

/** Ask the game to open a chat with this person (needs "message" in the game's capabilities). */
export interface OrbitMessagePerson {
  type: 'orbit-message-person';
  version: typeof ORBIT_BRIDGE_VERSION;
  roomRevision: string;
  uuid: string;
  name: string;
  chatId: string;
}

/**
 * Ask the game which of these links it can show in its own window (needs "open-link" in the game's capabilities).
 * The game checks each page itself, as it does for a chat link, and answers with `orbit-links`.
 */
export interface OrbitCheckLinks {
  type: 'orbit-check-links';
  version: typeof ORBIT_BRIDGE_VERSION;
  requestId: string;
  roomRevision: string;
  urls: string[];
}

/**
 * Ask the game to open a link in its window, in front of Orbit (needs "open-link"). Only for a link the game said it
 * can show; the game checks that again and ignores any other.
 */
export interface OrbitOpenLink {
  type: 'orbit-open-link';
  version: typeof ORBIT_BRIDGE_VERSION;
  roomRevision: string;
  url: string;
}

/**
 * Ask the game to open one of your artifacts in its window, in front of Orbit (needs "open-artifact"; game #1474). The
 * game opens it the way a chat card does, so its own server checks again that this person may open it.
 */
export interface OrbitOpenArtifact {
  type: 'orbit-open-artifact';
  version: typeof ORBIT_BRIDGE_VERSION;
  roomRevision: string;
  id: string;
  title: string;
  kind: string;
  /** The version the list shows (its latest). */
  artifactVersion: number;
  /** The bot that made it, for the window's "By {bot}" line. */
  maker: string;
}

/**
 * Ask the game to open Your artifacts, every artifact this person owns, in its window, in front of Orbit (needs
 * "open-artifacts-list"; game #1609). Each one the person taps there opens as a tab beside the list.
 */
export interface OrbitOpenArtifactsList {
  type: 'orbit-open-artifacts-list';
  version: typeof ORBIT_BRIDGE_VERSION;
  roomRevision: string;
}

/**
 * How many steps Orbit's pages have added to the tab's history above the game's own (needs "history"), so closing
 * Orbit walks back over exactly those. Sent whenever it changes; never more than the real number (lib/orbit-history.ts).
 */
export interface OrbitHistoryStep {
  type: 'orbit-history';
  version: typeof ORBIT_BRIDGE_VERSION;
  roomRevision: string;
  step: number;
}

/**
 * Orbit looked up the emailed invitation the game opened it on, and shows the answer (needs "email-invitation"). Until
 * then the game keeps the link, and opens it again after a reconnect. Never carries the link's token.
 */
export interface OrbitEmailInvitationSettled {
  type: 'orbit-email-invitation-settled';
  version: typeof ORBIT_BRIDGE_VERSION;
  roomRevision: string;
}

export interface OrbitBridgeAck {
  type: 'orbit-bridge-ack';
  version: typeof ORBIT_BRIDGE_VERSION;
  requestId: string;
  roomRevision: string;
  ok: boolean;
  error?: OrbitBridgeAckError;
}

export type IncomingBridgeMessage =
  | { kind: 'init'; message: OrbitBridgeInit }
  | { kind: 'navigate'; message: OrbitNavigate }
  | { kind: 'event'; message: OrbitEvent }
  | { kind: 'view'; message: OrbitViewChange }
  | { kind: 'links'; message: OrbitLinks };

/**
 * Accept a message only from the game: exact origin, the parent window, and a known, well-formed message.
 * Anything else (another origin or window, another version, a malformed or unknown message) is ignored.
 */
export function parseBridgeMessage(
  event: { origin: string; source: unknown; data: unknown },
  expected: { origin: string; source: unknown },
): IncomingBridgeMessage | null {
  if (event.origin !== expected.origin || event.source !== expected.source) return null;
  const init = orbitBridgeInitSchema.safeParse(event.data);
  if (init.success) return { kind: 'init', message: init.data };
  const navigate = orbitNavigateSchema.safeParse(event.data);
  if (navigate.success) return { kind: 'navigate', message: navigate.data };
  const orbitEvent = orbitEventSchema.safeParse(event.data);
  if (orbitEvent.success) return { kind: 'event', message: orbitEvent.data };
  const view = orbitViewSchema.safeParse(event.data);
  if (view.success) return { kind: 'view', message: view.data };
  const links = orbitLinksSchema.safeParse(event.data);
  if (links.success) return { kind: 'links', message: links.data };
  return null;
}

export function isKnownIntent(intent: string): intent is OrbitNavigateIntent {
  return (ORBIT_NAVIGATE_INTENTS as readonly string[]).includes(intent);
}
