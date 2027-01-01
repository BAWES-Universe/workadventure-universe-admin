import { NextRequest, NextResponse } from 'next/server';
import { requireServiceToken } from '@/lib/service-tokens';
import { claimNews } from '@/lib/discover-news';
import { itemsFailed } from '@/lib/brick-item-api';

export const runtime = 'nodejs';

/**
 * POST /api/bricks/news/due
 * The good news to tell people about their own work on Discover now (lib/discover-news.ts has the rules). The bot server asks about
 * once an hour, says each in the person's own chat with their Brick, then confirms with POST /api/bricks/news/:id/told. One not
 * confirmed is handed out again, with the same id, so it is one message.
 * Answers { news: [{ id, brickId, userId, matrixUserId, news: trending | first_star | people | made, title, count?, copies?, since?,
 * timeZone? }] }. `count` is the milestone reached.
 * Auth: service token only.
 */
export async function POST(request: NextRequest) {
  try {
    requireServiceToken(request);
    return NextResponse.json({ news: await claimNews() });
  } catch (error) {
    return itemsFailed(error, 'Claiming good news');
  }
}
