import { NextRequest, NextResponse } from 'next/server';
import { z } from 'zod';
import { getSessionUser } from '@/lib/auth-session';
import { artifactHash } from '@/lib/artifact-analytics/identity';
import { prisma } from '@/lib/db';
import { isSuperAdmin } from '@/lib/super-admin';

export const runtime = 'nodejs';

const query = z.union([z.strictObject({ id: z.uuid() }), z.strictObject({ hash: z.string().regex(/^[0-9a-f]{64}$/) })]);

// Bound each lookup page to one OpenTelemetry batch of ids (maxExportBatchSize).
// https://github.com/open-telemetry/opentelemetry-specification/blob/main/specification/logs/sdk.md#batching-processor
const PAGE_SIZE = 512;

/** A keyed digest cannot be decrypted. Compare locally, paging through ids only. The secret never goes to SQL. */
async function byHash(hash: string, signal: AbortSignal) {
  let after: string | undefined;
  while (!signal.aborted) {
    const page: { id: string }[] = await prisma.artifact.findMany({
      where: after ? { id: { gt: after } } : {}, select: { id: true }, orderBy: { id: 'asc' }, take: PAGE_SIZE,
    });
    const found = page.find(({ id }) => artifactHash(id) === hash);
    if (found || page.length < PAGE_SIZE) return found;
    after = page[page.length - 1].id;
  }
}

function reply(body: object, status: number) {
  return NextResponse.json(body, { status, headers: { 'Cache-Control': 'private, no-store' } });
}

/** One App per request. Keep the id and digest out of URLs, logs and caches. */
export async function POST(request: NextRequest) {
  const user = await getSessionUser(request);
  if (!user || !isSuperAdmin(user.email)) return reply({ error: 'Forbidden' }, 403);
  const input = query.safeParse(await request.json().catch(() => null));
  if (!input.success) return reply({ error: 'Send one id or hash' }, 400);
  try {
    const app = 'id' in input.data
      ? await prisma.artifact.findUnique({ where: { id: input.data.id }, select: { id: true } })
      : await byHash(input.data.hash, request.signal);
    if (!app) return reply({ error: 'Not found' }, 404);
    return reply({ id: app.id, hash: artifactHash(app.id) }, 200);
  } catch {
    return reply({ error: 'Lookup unavailable' }, 503);
  }
}
