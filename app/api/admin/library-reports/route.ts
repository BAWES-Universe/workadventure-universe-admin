import { NextRequest, NextResponse } from 'next/server';
import { z } from 'zod';
import { getSessionUser } from '@/lib/auth-session';
import { putBackForUniverse, REASON_MAX, removedByUniverse, removeForUniverse } from '@/lib/library-platform-removals';
import { closePlatformReport, openPlatformReports } from '@/lib/library-platform-reports';
import { isSuperAdmin } from '@/lib/super-admin';

export const runtime = 'nodejs';

const time = z.iso.datetime().transform((value) => new Date(value));
const reply = (body: unknown, status = 200) => NextResponse.json(body, { status, headers: { 'Cache-Control': 'private, no-store' } });

async function admin(request: NextRequest, run: (adminId: string) => Promise<NextResponse>) {
  try {
    const user = await getSessionUser(request);
    if (!user || !isSuperAdmin(user.email)) return reply({ error: 'Forbidden' }, 403);
    return await run(user.id);
  } catch {
    return reply({ error: 'Internal server error' }, 500);
  }
}

/**
 * GET: the open reports of Library copies, latest sent first (?before=number&beforeAt=time for the next page), and the copies Universe has
 * removed (?removed=offset for more of those alone). Super admins only.
 */
export function GET(request: NextRequest) {
  return admin(request, async () => {
    const query = z
      .object({ before: z.coerce.number().pipe(z.int32().positive()).optional(), beforeAt: time.optional(), removed: z.coerce.number().pipe(z.int32().nonnegative()).optional() })
      .refine((value) => (value.before === undefined) === (value.beforeAt === undefined))
      .safeParse(Object.fromEntries(request.nextUrl.searchParams));
    if (!query.success) return reply({ error: 'Invalid request data' }, 400);
    if (query.data.removed !== undefined) return reply(await removedByUniverse(query.data.removed));
    const { before, beforeAt } = query.data;
    const [open, removed] = await Promise.all([openPlatformReports(before && beforeAt ? { number: before, createdAt: beforeAt } : undefined), removedByUniverse()]);
    return reply({ ...open, ...removed });
  });
}

/** A change by a super admin, with a body of the given shape, refused when another site sends it. */
function change<T>(request: NextRequest, shape: z.ZodType<T>, run: (body: T, adminId: string) => Promise<NextResponse>) {
  return admin(request, async (adminId) => {
    if (request.headers.get('sec-fetch-site') === 'cross-site') return reply({ error: 'Forbidden' }, 403);
    const body = shape.safeParse(await request.json().catch(() => null));
    if (!body.success) return reply({ error: 'Invalid request data' }, 400);
    return run(body.data, adminId);
  });
}

const close = z.object({ number: z.int32().positive(), createdAt: time }).strict();
const item = z.string().min(1).max(64);
const remove = z.object({ itemId: item, reason: z.string().trim().min(1).max(REASON_MAX) }).strict();
const putBack = z.object({ itemId: item }).strict();

/** PATCH { number, createdAt }: closes one report as it was shown. 404 when it is not open, or was sent again since. */
export function PATCH(request: NextRequest) {
  return change(request, close, async (body, adminId) =>
    (await closePlatformReport(body, adminId)) ? reply({ closed: true }) : reply({ error: 'not_found' }, 404));
}

/** POST { itemId, reason }: removes a copy and tells the people concerned; `unread` counts pages that could be added again. 404 when it is gone or already removed. */
export function POST(request: NextRequest) {
  return change(request, remove, async (body, adminId) => {
    const done = await removeForUniverse(body.itemId, adminId, body.reason);
    return done ? reply({ removed: true, ...done }) : reply({ error: 'not_found' }, 404);
  });
}

/** DELETE { itemId }: puts back a copy Universe removed. 404 when there is no such removal. */
export function DELETE(request: NextRequest) {
  return change(request, putBack, async (body, adminId) =>
    (await putBackForUniverse(body.itemId, adminId)) ? reply({ putBack: true }) : reply({ error: 'not_found' }, 404));
}
