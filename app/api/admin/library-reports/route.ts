import { NextRequest, NextResponse } from 'next/server';
import { z } from 'zod';
import { getSessionUser } from '@/lib/auth-session';
import { closePlatformReport, openPlatformReports } from '@/lib/library-platform-reports';
import { isSuperAdmin } from '@/lib/super-admin';

export const runtime = 'nodejs';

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

/** GET: the open reports of Library copies, newest first (?before=number for the next page). Super admins only. */
export function GET(request: NextRequest) {
  return admin(request, async () => {
    const before = z.coerce.number().pipe(z.int32().positive()).optional().safeParse(request.nextUrl.searchParams.get('before') ?? undefined);
    if (!before.success) return reply({ error: 'Invalid request data' }, 400);
    return reply(await openPlatformReports(before.data));
  });
}

const close = z.object({ number: z.int32().positive() }).strict();

/** PATCH { number }: closes one report. 404 when it is not open. */
export function PATCH(request: NextRequest) {
  return admin(request, async (adminId) => {
    if (request.headers.get('sec-fetch-site') === 'cross-site') return reply({ error: 'Forbidden' }, 403);
    const body = close.safeParse(await request.json().catch(() => null));
    if (!body.success) return reply({ error: 'Invalid request data' }, 400);
    return (await closePlatformReport(body.data.number, adminId)) ? reply({ closed: true }) : reply({ error: 'not_found' }, 404);
  });
}
