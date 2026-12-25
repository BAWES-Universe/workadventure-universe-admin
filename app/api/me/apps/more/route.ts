import { NextRequest } from 'next/server';
import { prisma } from '@/lib/db';
import { appsRoute, preflight } from '@/lib/me-apps-route';
import { askInput } from '@/lib/extra-grants-input';
import { ExtraGiftError, requestExtra } from '@/lib/extra-gifts';

export const runtime = 'nodejs';
const METHODS = 'POST, OPTIONS';

export const OPTIONS = (request: NextRequest) => preflight(request, METHODS);

/** One pending ask per person and product. A second tap has the same answer, with no second request. */
export async function POST(request: NextRequest) {
  return appsRoute(request, METHODS, 'asking for more', async ({ id }, respond) => {
    const body = askInput.safeParse(await request.json().catch(() => null));
    if (!body.success) return respond({ error: 'Choose what you need more of.' }, 400);
    const { botId, product } = body.data;
    if (botId) {
      const own = await prisma.bot.findFirst({
        where: { id: botId, ownerId: id, roomId: null, deletedAt: null },
        select: { id: true },
      });
      if (!own) return respond({ error: 'Brick not found.' }, 404);
    }
    try {
      await requestExtra({ personId: id, botId, product });
      return respond({ sent: true });
    } catch (error) {
      if (error instanceof ExtraGiftError) return respond({ error: error.message }, 409);
      console.error('[Grants] Could not confirm a request for more.');
      return respond({ error: 'I couldn’t confirm your request. Try again.' }, 503);
    }
  });
}
