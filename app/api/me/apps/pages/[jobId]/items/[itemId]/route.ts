import { NextRequest } from 'next/server';
import { z } from 'zod';
import { appsRoute, preflight } from '@/lib/me-apps-route';
import { setSoldOut } from '@/lib/app-direct/sales';
import { NOT_FOUND } from '@/lib/app-connections';

export const runtime = 'nodejs';

const METHODS = 'PATCH, OPTIONS';
const body = z.object({ soldOut: z.boolean() }).strict();

export async function OPTIONS(request: NextRequest) {
  return preflight(request, METHODS);
}

/** PATCH /api/me/apps/pages/:jobId/items/:itemId { soldOut } - the seller marks an item of their page sold out, or back. */
export async function PATCH(request: NextRequest, { params }: { params: Promise<{ jobId: string; itemId: string }> }) {
  return appsRoute(request, METHODS, 'marking an item', async (user, respond) => {
    const { jobId, itemId } = await params;
    const parsed = body.safeParse(await request.json().catch(() => null));
    if (!parsed.success) return respond({ error: 'Invalid request data' }, 400);
    return (await setSoldOut(user.id, jobId, itemId, parsed.data.soldOut)) ? respond({ soldOut: parsed.data.soldOut }) : respond({ error: NOT_FOUND }, 404);
  });
}
