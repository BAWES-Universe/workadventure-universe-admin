import { NextRequest } from 'next/server';
import { z } from 'zod';
import { findMcpLink } from '@/lib/mcp/find-link';
import { appsRoute, preflight } from '@/lib/me-apps-route';

export const runtime = 'nodejs';

const METHODS = 'POST, OPTIONS';
const body = z.object({ address: z.string().min(1).max(2000) });

// One search asks a stranger's site several things, so each person gets a few a minute
const PER_MINUTE = 20;
const asked = new Map<string, number[]>();
function tooMany(userId: string): boolean {
  const since = Date.now() - 60_000;
  const recent = (asked.get(userId) ?? []).filter((at) => at > since);
  if (recent.length < PER_MINUTE) recent.push(Date.now());
  else return true;
  if (asked.size > 5000) asked.clear();
  asked.set(userId, recent);
  return false;
}

export async function OPTIONS(request: NextRequest) {
  return preflight(request, METHODS);
}

/**
 * POST /api/me/apps/find-link { address } - "App website or MCP link" (lib/mcp/find-link.ts): the MCP link for what was typed, to be shown
 * to the person before anything is connected. Nothing is saved.
 */
export async function POST(request: NextRequest) {
  return appsRoute(request, METHODS, 'looking for an App’s link', async (user, respond) => {
    const parsed = body.safeParse(await request.json().catch(() => null));
    if (!parsed.success) return respond({ error: 'Invalid input data' }, 400);
    if (tooMany(user.id)) return respond({ error: 'Too many tries. Wait a minute and try again.' }, 429);
    return respond(await findMcpLink(parsed.data.address));
  });
}
