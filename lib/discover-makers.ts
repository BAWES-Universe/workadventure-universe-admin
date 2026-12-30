import { z } from 'zod';
import { prisma } from '@/lib/db';
import { wokaLayersFor } from '@/lib/woka-avatar';
import { activeAccount, description, displayName, GalleryError, id, invalid, signedIn, snapshot, unavailable, type Viewer } from './discover-gallery';
import { entry, listed } from './discover-selection';
import { publicCollections } from './discover-collections';

// github.com/shinnn/github-username-regex documents GitHub's single internal
// hyphens and 39-character maximum. Reserve routes and service roles following
// github.com/shouldbee/reserved-usernames, plus our own names and addresses.
const reserved = new Set([
  'about', 'account', 'accounts', 'admin', 'administrator', 'anonymous', 'api', 'contact', 'help', 'info', 'login',
  'mail', 'me', 'new', 'official', 'postmaster', 'privacy', 'profile', 'public', 'root', 'security', 'settings', 'signup',
  'staff', 'static', 'support', 'system', 'team', 'terms', 'user', 'users', 'webmaster', 'www',
  'abuse', 'bawes', 'brick', 'bricks', 'collections', 'discover', 'library', 'makers', 'moderator', 'orbit', 'universe',
]);
export const handle = z.string().trim().max(39).regex(/^[A-Za-z0-9]+(-[A-Za-z0-9]+)*$/)
  .transform(value => value.toLowerCase()).refine(value => !reserved.has(value));

const requests = z.discriminatedUnion('action', [
  z.strictObject({ action: z.literal('get'), handle }),
  z.strictObject({ action: z.literal('visit'), userId: id }),
  z.strictObject({ action: z.literal('preview') }),
  z.strictObject({ action: z.literal('me') }),
  z.strictObject({ action: z.literal('disable') }),
  z.strictObject({ action: z.literal('save'), handle, name: displayName, bio: description.optional(), enabled: z.boolean() }),
]);

// #1138 owns permission, withdrawal and the pin. Its response is ordered by
// artifact id. Keep one public pin, dropping all unrelated fields (including
// the underlying Brick's private name). Never send a service token to a URL
// derived from the request, and never follow a redirect with it.
const publicPin = z.object({
  artifactId: id, version: z.int32().positive(), title: z.string(), kind: z.string(), why: z.string().nullable(),
});
async function pinFor(userId: string) {
  const configured = process.env.ADMIN_API_URL || process.env.NEXT_PUBLIC_API_URL;
  if (!configured || !process.env.ADMIN_API_TOKEN) return null;
  try {
    const url = new URL('/api/daily-publishing/profile', configured);
    if (url.protocol !== 'https:' && !(url.protocol === 'http:' && process.env.NODE_ENV !== 'production')) return null;
    const response = await fetch(url, {
      method: 'POST', redirect: 'error', cache: 'no-store', signal: AbortSignal.timeout(2_500), // live-presence.ts read budget
      headers: { Authorization: 'Bearer ' + process.env.ADMIN_API_TOKEN, 'Content-Type': 'application/json' },
      body: JSON.stringify({ userId }),
    });
    if (!response.ok) return null;
    const parsed = z.object({ pins: z.array(publicPin) }).safeParse(await response.json());
    return parsed.success ? parsed.data.pins[0] ?? null : null;
  } catch {
    return null;
  }
}

const safePicture = (layer: string) => {
  try { return ['http:', 'https:'].includes(new URL(layer).protocol); } catch { return false; }
};

async function page(where: { handle: string } | { userId: string }, preview = false) {
  const profile = await prisma.discoverMaker.findUnique({ where, select: { userId: true, enabled: true } });
  if (!profile || (!preview && !profile.enabled)) unavailable();
  const { userId } = profile;
  // No open connection while waiting for Orbit's profile route. Re-read the
  // opt-in and the handle after these requests, even in the visitor preview.
  const [picture, pin] = await Promise.all([wokaLayersFor(userId), pinFor(userId)]);
  return snapshot(async tx => {
    const live = await tx.discoverMaker.findFirst({
      where: { ...where, userId, ...(preview ? {} : { enabled: true }) }, select: { handle: true, name: true, bio: true },
    });
    if (!live || !await activeAccount(tx, userId)) unavailable();
    const items = (await listed(tx, { maker: userId })).map(item => entry({ ...item, makerName: live.name, makerHandle: live.handle }));
    const collections = await publicCollections(tx, { maker: userId });
    // A pin can be withdrawn from publication while its read is in flight.
    const currentPin = pin && await tx.artifact.findFirst({
      where: { id: pin.artifactId, ownerId: userId, publishedVersion: pin.version, openScope: { in: ['link', 'public'] },
        OR: [{ expiresAt: null }, { expiresAt: { gt: new Date() } }] }, select: { id: true },
    });
    return { ...live, picture: picture.filter(safePicture), items, collections, pin: currentPin ? pin : null };
  });
}

export function publicMaker(value: string) {
  const parsed = handle.safeParse(value);
  if (!parsed.success) unavailable();
  return page({ handle: parsed.data });
}

export async function makers(viewer: Viewer, input: unknown) {
  const parsed = requests.safeParse(input);
  if (!parsed.success) invalid();
  const command = parsed.data;
  if (command.action === 'get') return { maker: await page({ handle: command.handle }) };
  if (command.action === 'visit') {
    const matches = await prisma.user.findMany({ where: { isGuest: false, OR: [{ uuid: command.userId }, { id: command.userId }] }, select: { id: true } });
    if (matches.length !== 1) unavailable();
    return { maker: await page({ userId: matches[0].id }) };
  }
  if (command.action === 'preview') {
    const userId = await prisma.$transaction(tx => signedIn(tx, viewer));
    return { maker: await page({ userId }, true) };
  }
  return prisma.$transaction(async tx => {
    const userId = await signedIn(tx, viewer);
    const where = { userId };
    const select = { handle: true, name: true, bio: true, enabled: true };
    if (command.action === 'save') {
      // Serialize claims before checking, so neither a duplicate handle nor
      // a losing request's private profile reaches a database error message.
      await tx.$executeRaw`SELECT pg_advisory_xact_lock(hashtext('discover-handle'), hashtext(${command.handle}))`;
      const taken = await tx.discoverMaker.findUnique({ where: { handle: command.handle }, select: { userId: true } });
      if (taken && taken.userId !== userId) throw new GalleryError('handle_taken');
      const data = { handle: command.handle, name: command.name, bio: command.bio ?? '', enabled: command.enabled };
      return { profile: await tx.discoverMaker.upsert({ where, create: { userId, ...data }, update: data, select }) };
    }
    if (command.action === 'disable') await tx.discoverMaker.updateMany({ where, data: { enabled: false } });
    return { profile: await tx.discoverMaker.findUnique({ where, select }) };
  });
}
