import { NextRequest } from 'next/server';
import { prisma } from '@/lib/db';
import { appsRoute, preflight } from '@/lib/me-apps-route';
import { choicesForOwner, pickConnection, pickSchema } from '@/lib/app-selection';

export const runtime = 'nodejs';
const METHODS = 'GET, POST, OPTIONS';

export function OPTIONS(request: NextRequest) {
  return preflight(request, METHODS);
}

export function GET(request: NextRequest) {
  return appsRoute(request, METHODS, 'checking App routes', async (user, respond) => {
    const botId = request.nextUrl.searchParams.get('botId');
    if (!botId) {
      const bricks = await prisma.bot.findMany({ where: { ownerId: user.id, roomId: null, deletedAt: null }, select: { id: true, name: true } });
      return respond({ bricks });
    }
    const card = await choicesForOwner(botId, user.id);
    return card ? respond(card) : respond({ error: 'Brick not found' }, 404);
  });
}

export function POST(request: NextRequest) {
  return appsRoute(request, METHODS, 'choosing an App route', async (user, respond) => {
    const parsed = pickSchema.safeParse(await request.json().catch(() => null));
    if (!parsed.success) return respond({ error: 'Choose a connection shown on this Brick.' }, 400);
    const saved = await pickConnection(user.id, parsed.data);
    if (parsed.data.action === 'showSwitch') return respond({ show: saved });
    if (!saved) return respond({ error: 'This choice has changed. Review the connections again.' }, 409);
    return respond({ picked: true });
  });
}
