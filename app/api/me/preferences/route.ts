import { NextRequest } from 'next/server';
import type { Prisma } from '@prisma/client';
import { prisma } from '@/lib/db';
import { getSessionUser } from '@/lib/auth-session';
import { meOriginAllowed, meRespond } from '@/lib/me-route';
import { shownPeople } from '@/lib/discover-credit';
import {
  LANGUAGE_KEY,
  NAME_ON_PAGES_KEY,
  PREFERENCE_VALUE_MAX_BYTES,
  isAllowedPreferenceKey,
  isAllowedPreferenceValue,
  preferenceValueSize,
} from '@/lib/user-preferences';
import { showOwnersScreens } from '@/lib/computer-screen-home';

export const runtime = 'nodejs';

const originAllowed = meOriginAllowed;
const respond = (request: NextRequest, body: unknown, status = 200) => meRespond(request, body, status, 'GET, PUT, OPTIONS');

export async function OPTIONS(request: NextRequest) {
  return respond(request, {}, request.headers.get('origin') && originAllowed(request) ? 204 : 403);
}

// GET /api/me/preferences[?key=] - the caller's own preferences. Asked for the name switch alone, it also says the name
// the caller's shared pages would show (`shownName`, null when there is none), so the switch can quote the very line
export async function GET(request: NextRequest) {
  if (!originAllowed(request)) return respond(request, { error: 'Origin not allowed' }, 403);
  const user = await getSessionUser(request);
  if (!user) return respond(request, { error: 'Unauthorized' }, 401);

  const key = request.nextUrl.searchParams.get('key');
  if (key !== null && !isAllowedPreferenceKey(key)) {
    return respond(request, { error: 'Unknown preference key' }, 400);
  }

  try {
    const rows = await prisma.userPreference.findMany({
      where: key === null ? { userId: user.id } : { userId: user.id, key },
      select: { key: true, value: true },
    });
    const preferences: Record<string, unknown> = {};
    for (const row of rows) preferences[row.key] = row.value;
    if (key === NAME_ON_PAGES_KEY) return respond(request, { preferences, shownName: (await shownPeople(prisma, [user.id])).get(user.id) ?? null });
    return respond(request, { preferences });
  } catch (error) {
    console.error('[Preferences] Read failed:', error);
    return respond(request, { error: 'Internal server error' }, 500);
  }
}

// PUT /api/me/preferences { key, value } - upsert one of the caller's own preferences
export async function PUT(request: NextRequest) {
  if (!originAllowed(request)) return respond(request, { error: 'Origin not allowed' }, 403);
  const user = await getSessionUser(request);
  if (!user) return respond(request, { error: 'Unauthorized' }, 401);

  let body: unknown;
  try {
    body = await request.json();
  } catch {
    return respond(request, { error: 'Invalid JSON body' }, 400);
  }
  if (typeof body !== 'object' || body === null || Array.isArray(body)) {
    return respond(request, { error: 'Expected { key, value }' }, 400);
  }
  const { key, value } = body as { key?: unknown; value?: unknown };
  if (!isAllowedPreferenceKey(key)) return respond(request, { error: 'Unknown preference key' }, 400);
  if (value === undefined || value === null) return respond(request, { error: 'Preference value required' }, 400);
  if (!isAllowedPreferenceValue(key, value)) return respond(request, { error: 'Invalid value for this preference' }, 400);

  const size = preferenceValueSize(value);
  if (size === null) return respond(request, { error: 'Preference value must be JSON' }, 400);
  if (size > PREFERENCE_VALUE_MAX_BYTES) {
    return respond(request, { error: `Preference value exceeds ${PREFERENCE_VALUE_MAX_BYTES} bytes` }, 413);
  }

  try {
    const jsonValue = value as Prisma.InputJsonValue;
    const shown = { key: true, value: true, updatedAt: true } as const;
    let changed = false;
    if (key === LANGUAGE_KEY && 'languageRevision' in body) {
      // null means "not created yet". Older games omit the revision and keep their existing contract.
      const expected = body.languageRevision;
      if (expected !== null && (typeof expected !== 'string' || !Number.isFinite(Date.parse(expected))
        || new Date(expected).toISOString() !== expected)) {
        return respond(request, { error: 'invalid_language_revision' }, 400);
      }
      const where = { userId: user.id, key };
      const read = async () => (await prisma.userPreference.findMany({ where, select: shown }))[0];
      const conflict = (row: { updatedAt: Date } | undefined) =>
        respond(request, { error: 'language_conflict', languageRevision: row?.updatedAt.toISOString() ?? null }, 409);
      const before = await read();
      if ((before?.updatedAt.toISOString() ?? null) !== expected) return conflict(before);
      // Advance even if the value is unchanged. A delayed save must lose to a return to the original language,
      // including two choices made within the same millisecond. Never take a timestamp from the player's clock.
      const updatedAt = new Date(Math.max(Date.now(), (before?.updatedAt.getTime() ?? 0) + 1));
      const data = { value: jsonValue, updatedAt };
      const write = before
        ? await prisma.userPreference.updateMany({ where: { ...where, updatedAt: before.updatedAt }, data })
        : await prisma.userPreference.createMany({ data: { ...where, ...data }, skipDuplicates: true });
      if (!write.count) return conflict(await read());
      if (before?.value !== value) void showOwnersScreens(user.id);
      return respond(request, { key, value, updatedAt });
    }
    if (key === LANGUAGE_KEY) {
      const had = (await prisma.userPreference.findMany({ where: { userId: user.id, key }, select: { key: true } })).length > 0;
      if (had) {
        // The database compares and writes in one step, and nothing writes after it: of two saves at once neither is taken for
        // "as it was" when it is not, and neither puts its value back over the other's
        const wrote = (await prisma.userPreference.updateMany({ where: { userId: user.id, key, NOT: { value: { equals: jsonValue } } }, data: { value: jsonValue } })).count > 0;
        if (wrote) void showOwnersScreens(user.id);
        const [now] = await prisma.userPreference.findMany({ where: { userId: user.id, key }, select: shown });
        if (now) return respond(request, now);
      }
      // A first save (or the row went away meanwhile)
      changed = true;
    }
    const saved = await prisma.userPreference.upsert({
      where: { userId_key: { userId: user.id, key } },
      create: { userId: user.id, key, value: jsonValue },
      update: { value: jsonValue },
      select: shown,
    });
    // An awake computer shows the new language now, not only at its next job. Not waited for: the save is done
    if (changed) void showOwnersScreens(user.id);
    return respond(request, saved);
  } catch (error) {
    console.error('[Preferences] Write failed:', error);
    return respond(request, { error: 'Internal server error' }, 500);
  }
}
