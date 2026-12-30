import { NextRequest } from 'next/server';
import { z } from 'zod';
import { appsRoute, preflight } from '@/lib/me-apps-route';
import { markSent } from '@/lib/app-direct/sales';
import { NOT_FOUND } from '@/lib/app-connections';

export const runtime = 'nodejs';

const METHODS = 'PATCH, OPTIONS';
const body = z.object({ sent: z.boolean() }).strict();

export async function OPTIONS(request: NextRequest) {
  return preflight(request, METHODS);
}

/** PATCH /api/me/apps/sales/:orderId { sent } - the seller marks a paid sale of theirs as sent, or takes the mark back. */
export async function PATCH(request: NextRequest, { params }: { params: Promise<{ orderId: string }> }) {
  return appsRoute(request, METHODS, 'marking a sale', async (user, respond) => {
    const { orderId } = await params;
    const parsed = body.safeParse(await request.json().catch(() => null));
    if (!parsed.success) return respond({ error: 'Invalid request data' }, 400);
    return (await markSent(user.id, orderId, parsed.data.sent)) ? respond({ sent: parsed.data.sent }) : respond({ error: NOT_FOUND }, 404);
  });
}
