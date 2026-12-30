import { NextRequest, NextResponse } from 'next/server';
import { z } from 'zod';
import { getSessionUser } from '@/lib/auth-session';
import { isSuperAdmin } from '@/lib/super-admin';
import { peopleList, personLimits } from '@/lib/people-limits';

const read = z.union([
  z.object({ id: z.string().min(1) }).strict(),
  z.object({ tab: z.enum(['waiting', 'requests', 'exceptions', 'everyone']), search: z.string().trim(), offset: z.number().int().nonnegative() }).strict(),
]);
const respond = (data: unknown, status = 200) => NextResponse.json(data, { status, headers: { 'Cache-Control': 'private, no-store' } });

// A read via POST keeps the search and the selected account out of URLs and access logs.
export async function POST(request: NextRequest) {
  try {
    const user = await getSessionUser(request);
    if (!user || !isSuperAdmin(user.email)) return respond({}, 403);
    const parsed = read.safeParse(await request.json().catch(() => null));
    if (!parsed.success) return respond({}, 400);
    const input = parsed.data;
    if ('id' in input) {
      const detail = await personLimits(input.id);
      return detail ? respond(detail) : respond({}, 404);
    }
    return respond(await peopleList(input.tab, input.search, input.offset));
  } catch {
    return respond({}, 503);
  }
}
