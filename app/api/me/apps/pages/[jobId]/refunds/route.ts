import { NextRequest } from 'next/server';
import { appsRoute, preflight } from '@/lib/me-apps-route';
import { checkRefunds } from '@/lib/app-direct/sales';
import { NOT_FOUND } from '@/lib/app-connections';

export const runtime = 'nodejs';

const METHODS = 'POST, OPTIONS';

export async function OPTIONS(request: NextRequest) {
  return preflight(request, METHODS);
}

/** POST /api/me/apps/pages/:jobId/refunds - ask the payment service whether this page's newest paid orders were refunded. { refunded: [orderId], unread?: [orderId] }. Only theirs. */
export async function POST(request: NextRequest, { params }: { params: Promise<{ jobId: string }> }) {
  return appsRoute(request, METHODS, 'looking for refunds', async (user, respond) => {
    const { jobId } = await params;
    const found = await checkRefunds(user.id, jobId);
    return found ? respond(found) : respond({ error: NOT_FOUND }, 404);
  });
}
