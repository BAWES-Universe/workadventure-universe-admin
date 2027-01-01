import { NextRequest, NextResponse } from 'next/server';
import { z } from 'zod';
import * as Sentry from '@sentry/nextjs';
import { corsHeaders } from '@/lib/cors';
import { prisma } from '@/lib/db';
import { effectiveServer, WITH_CONNECTION } from '@/lib/app-connections';
import { credentialMatch, credentialStamp, type CredentialMatch } from '@/lib/mcp/credential-stamp';
import { noteToolWorked, reportToolSignIn } from '@/lib/tool-signin';

export const runtime = 'nodejs';

export async function OPTIONS(request: NextRequest) {
  return NextResponse.json({}, { headers: corsHeaders(request) });
}

const json = (request: NextRequest, body: unknown, status = 200) => NextResponse.json(body, { status, headers: corsHeaders(request) });

const TRAVEL_MS = 1000;

const reportSchema = z.object({
  state: z.enum(['expired', 'no-answer', 'ok']),
  at: z.string().datetime({ offset: true }).optional(),
  status: z.union([z.literal(401), z.literal(403)]).nullish(),
  // "expired" met on a real call, not only when the app was opened
  onCall: z.boolean().optional(),
  // "ok" seen on a real call: the key or sign-in was accepted
  used: z.boolean().optional(),
  // The `credential` the bot server was handed with this app
  credential: z.string().max(64).nullish(),
  // How long before this report it was seen. Read instead of `at`: the two servers' clocks need not agree
  ageMs: z.number().int().min(0).max(31_536_000_000).optional(),
});

/**
 * PUT /api/bots/:id/mcp-servers/:serverId/sign-in
 * The bot server tells Orbit what it saw when a bot really used this tool server (game #1819). Body:
 * { state: "expired" | "no-answer" | "ok", at?: ISO time it saw it, ageMs?: how long ago that was, status?: 401 | 403 (expired only),
 *   onCall?: true when a real call was refused (expired only), used?: true when a real call worked (ok only),
 *   credential?: what the app list gave for the key or sign-in used (a report about one since replaced changes nothing) }.
 * "expired" is a refused sign-in: Orbit keeps the first time as "since" and tells the person who connected it, once. "no-answer"
 * is a timeout or server error, shown as "Didn't answer" with no notice. "ok" clears both. A repeat changes nothing.
 * Answers { changed } (true only when what is stored moved), 404 when the bot has no such server, 400 for a bad body.
 *
 * Auth: the bot server's ADMIN_API_TOKEN only. No person can report this.
 */
export async function PUT(request: NextRequest, { params }: { params: Promise<{ id: string; serverId: string }> }) {
  try {
    const token = request.headers.get('authorization')?.replace(/^Bearer\s+/i, '').trim();
    const expected = process.env.ADMIN_API_TOKEN;
    if (!token || !expected || token !== expected) return json(request, { error: 'Unauthorized' }, 401);

    const { id, serverId } = await params;
    const parsed = reportSchema.safeParse(await request.json().catch(() => null));
    if (!parsed.success) return json(request, { error: 'Invalid request data', details: parsed.error.issues }, 400);

    // A call made with a key or sign-in that has been replaced since says nothing about the one saved now
    let match: CredentialMatch | undefined;
    if (parsed.data.credential) {
      const row = await prisma.botMcpServer.findFirst({ where: { id: serverId, botId: id }, include: WITH_CONNECTION });
      if (!row) return json(request, { error: 'App not found' }, 404);
      if (credentialStamp(effectiveServer(row)) !== parsed.data.credential) return json(request, { changed: false });
      match = credentialMatch(row);
    }

    const { ageMs } = parsed.data;
    const at = ageMs !== undefined ? new Date(Date.now() - ageMs) : parsed.data.at ? new Date(parsed.data.at) : undefined;
    // The report took a moment to arrive, which the age does not count. Against a key saved meanwhile a failure is taken to be that
    // much older, so one met with the old key never lands on the new one. A success is kept with the same allowance, so the order of
    // calls stays as it was
    const keyAt = ageMs !== undefined && at ? new Date(at.getTime() - TRAVEL_MS) : undefined;
    const outcome =
      parsed.data.state === 'ok' && parsed.data.used
        ? await noteToolWorked(id, serverId, at, keyAt, false, match)
        : await reportToolSignIn(id, serverId, { state: parsed.data.state, at, ...(keyAt ? { keyAt } : {}), status: parsed.data.status ?? null, onCall: parsed.data.onCall, ...(match ? { match } : {}) });
    if (!outcome) return json(request, { error: 'App not found' }, 404);
    return json(request, outcome);
  } catch (error) {
    Sentry.captureException(error, { tags: { area: 'tool-signin' } });
    console.error('Error saving a tool sign-in report:', error);
    return json(request, { error: 'Failed saving the report' }, 500);
  }
}
