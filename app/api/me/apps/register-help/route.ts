import { NextRequest } from 'next/server';
import { z } from 'zod';
import { prisma } from '@/lib/db';
import { isSuperAdmin } from '@/lib/super-admin';
import { registerHelpWords } from '@/lib/app-register-help';
import { appsRoute, preflight } from '@/lib/me-apps-route';

export const runtime = 'nodejs';

const METHODS = 'POST, OPTIONS';
const body = z.object({ token: z.string().min(1).max(4000) });

export async function OPTIONS(request: NextRequest) {
  return preflight(request, METHODS);
}

/**
 * POST /api/me/apps/register-help { token } - the words for "Start with {Brick}" (lib/app-register-help.ts), for the game to put in the
 * chat unsent. Super admins only, and only for a token Orbit made.
 */
export async function POST(request: NextRequest) {
  return appsRoute(request, METHODS, 'writing what to ask a Brick', async (user, respond) => {
    const parsed = body.safeParse(await request.json().catch(() => null));
    if (!parsed.success) return respond({ error: 'Invalid input data' }, 400);
    const account = await prisma.user.findUnique({ where: { id: user.id }, select: { email: true } });
    if (!isSuperAdmin(account?.email ?? null)) return respond({ error: 'Unauthorized: Super admin access required' }, 403);
    const words = await registerHelpWords(parsed.data.token);
    return words ? respond({ words }) : respond({ error: 'This link is too old. Start again from the App’s page in Orbit.' }, 404);
  });
}
