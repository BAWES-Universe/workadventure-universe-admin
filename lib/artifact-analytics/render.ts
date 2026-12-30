import { createHmac, timingSafeEqual } from 'node:crypto';
import type { Person } from '@/lib/artifact-service';
import { getSessionData } from '@/lib/auth-token';
import { sessionClosed } from '@/lib/account/leaving-check';
import { isBotIdentifier } from '@/lib/bot-visitor';
import { prisma } from '@/lib/db';
import { derivedKey } from '@/lib/encryption';
import { isSuperAdmin } from '@/lib/super-admin';
import { findUserByIdentifier } from '@/lib/user-identifier';
import { captureArtifact } from './events';
import { acceptRender } from './facts';

interface Opening {
  openingId: string;
  artifactId: string;
  version: number;
  openedAt: number;
}

type Host = { surface: 'game'; person: Person } | { surface: 'public'; sessionId: string | null };

// Single-use code lifetime per RFC 6749 §4.1.2.
// https://github.com/oauth-wg/oauth-v2-1/blob/main/draft-ietf-oauth-v2-1.md#L1819-L1824
const LIFE_MS = 10 * 60_000;

/** Only the opening UUID, version, timestamp and MAC leave Orbit. No App link, viewer or session in the code. */
function signature(open: Opening, host: Host): string {
  const who = host.surface === 'game' ? [host.person.signedIn, host.person.identifier ?? null] : host.sessionId;
  return createHmac('sha256', derivedKey('orbit/app-render/v1'))
    .update(JSON.stringify([open.artifactId, open.openingId, open.version, open.openedAt, host.surface, who]))
    .digest('base64url');
}

// A signed-in game identifier can be an email. Bind its original Orbit account too, even if that
// identifier changes hands before the receipt arrives and the original open insert has yet to run.
function accountProof(open: Opening, userId: string | null): string {
  return createHmac('sha256', derivedKey('orbit/app-render-account/v1'))
    .update(JSON.stringify([open.openingId, userId]))
    .digest('base64url');
}

function issue(open: Opening, host: Host, userId: string | null): string | undefined {
  try {
    const code = [open.openingId, open.version, open.openedAt, signature(open, host)].join('.');
    return host.surface === 'game' ? `${code}.${accountProof(open, userId)}` : code;
  } catch {
    // A missing or invalid Orbit key cannot break an open or yield an unsigned code.
    return undefined;
  }
}

export function issueGameRender(open: Opening & { person: Person; owner: boolean; userId: string | null }): string | undefined {
  if (open.owner || isBotIdentifier(open.person.identifier)) return undefined;
  return issue(open, { surface: 'game', person: open.person }, open.userId);
}

export function issuePublicRender(open: Opening & { sessionId: string | null }): string | undefined {
  return issue(open, { surface: 'public', sessionId: open.sessionId }, null);
}

// Admit at most one OpenTelemetry batch per interval per process before session or database work.
// https://github.com/open-telemetry/opentelemetry-specification/blob/main/specification/trace/sdk.md#L1167-L1174
// Anyone can fetch /a/:id and be handed a receipt, for a session id they invented too: a public receipt names its session before anything
// has checked it, so every public receipt, with a session or without, is the unauthenticated kind. They have their own, smaller share of the
// batch (and a smaller one still for each App), so a flood of them can use up only that share. Receipts from a game, which carry an Orbit
// service token that has been checked, always keep room, and a flood on one App cannot crowd out the public receipts of another.
const BATCH = 512;
const ANONYMOUS_BATCH = 256;
const ANONYMOUS_PER_APP = 32;
const INTERVAL_MS = 5_000;
interface Slot { until: number; anonymous: boolean; artifactId: string }
const recent = new Map<string, Slot>();
const anonymousPerApp = new Map<string, number>();
let anonymousTotal = 0;

function release(slot: Slot) {
  if (!slot.anonymous) return;
  anonymousTotal--;
  const left = (anonymousPerApp.get(slot.artifactId) ?? 1) - 1;
  if (left > 0) anonymousPerApp.set(slot.artifactId, left);
  else anonymousPerApp.delete(slot.artifactId);
}

function admit(open: Opening, host: Host, now: number): boolean {
  // Expirations are in insertion order. Never allocate keys for unverified requests.
  for (const [key, slot] of recent) {
    if (slot.until > now) break;
    recent.delete(key);
    release(slot);
  }
  if (recent.size >= BATCH) return false;
  const anonymous = host.surface === 'public';
  if (anonymous && (anonymousTotal >= ANONYMOUS_BATCH || (anonymousPerApp.get(open.artifactId) ?? 0) >= ANONYMOUS_PER_APP)) return false;
  // One report for this viewer and version in the interval. A public guest has no identity beyond this opening.
  const viewer = host.surface === 'game' ? host.person.identifier : host.sessionId;
  const key = createHmac('sha256', derivedKey('orbit/app-render-rate/v1'))
    .update(JSON.stringify([host.surface, viewer ?? open.openingId, open.artifactId, open.version]))
    .digest('hex');
  if (recent.has(key)) return false;
  recent.set(key, { until: now + INTERVAL_MS, anonymous, artifactId: open.artifactId });
  if (anonymous) {
    anonymousTotal++;
    anonymousPerApp.set(open.artifactId, (anonymousPerApp.get(open.artifactId) ?? 0) + 1);
  }
  return true;
}

async function accountOf(host: Host) {
  if (host.surface === 'game') {
    if (!host.person.signedIn) return 'guest';
    return host.person.identifier ? findUserByIdentifier(host.person.identifier) : null;
  }
  if (host.sessionId === null) return 'guest';
  const session = await getSessionData(host.sessionId);
  if (!session) return null; // An expired or revoked session is never downgraded to anonymous.
  const user = await prisma.user.findUnique({
    where: { id: session.userId },
    select: { id: true, isGuest: true, email: true, uuid: true, sessionsEndedAt: true, accountDeletion: { select: { userId: true } } },
  });
  return user && sessionClosed(session, user) ? null : user;
}

/** The host supplies its current credentials anew. Only Orbit's single successful claim emits an event. */
export async function receiveRender(artifactId: string, token: string, host: Host, doNotTrack = false): Promise<void> {
  const parts = /^([0-9a-f-]{36})\.([1-9]\d*)\.([1-9]\d*)\.([a-zA-Z0-9_-]{43})(?:\.([a-zA-Z0-9_-]{43}))?$/.exec(token);
  if (!parts || (host.surface === 'game') !== Boolean(parts[5])) return;
  const open = { artifactId, openingId: parts[1], version: Number(parts[2]), openedAt: Number(parts[3]) };
  const now = Date.now();
  if (now < open.openedAt || now - open.openedAt >= LIFE_MS) return;
  if (!timingSafeEqual(Buffer.from(parts[4]), Buffer.from(signature(open, host)))) return;
  if (!admit(open, host, now)) return;

  const account = await accountOf(host);
  // The only reviewers in Discover are super admins. Check the current record, including a Brick named via an alias.
  if (!account || (account !== 'guest' && (isBotIdentifier(account.uuid) || isSuperAdmin(account.email)))) return;
  const userId = account === 'guest' || account.isGuest ? null : account.id;
  if (host.surface === 'game' && !timingSafeEqual(Buffer.from(parts[5]), Buffer.from(accountProof(open, userId)))) return;
  const viewer = userId ? 'person' : 'guest';
  const surface = host.surface;
  // The database also checks ownership and version, and rejects replays across workers or restarts.
  if (!(await acceptRender({ ...open, surface, viewer, userId }))) return;
  captureArtifact({ name: 'artifact_rendered', artifactId, openingId: open.openingId, version: open.version, viewer, surface }, userId, Date.now(), doNotTrack);
}
