import { NextRequest, NextResponse } from 'next/server';
import * as Sentry from '@sentry/nextjs';
import { requireServiceToken } from '@/lib/service-tokens';
import { changeTeam, readTeam, teamChangeSchema } from '@/lib/brick-team-chat';

export const runtime = 'nodejs';

function failed(error: unknown, what: string) {
  if (error instanceof Error && error.message === 'Unauthorized: Invalid service token') {
    return NextResponse.json({ error: 'Unauthorized' }, { status: 401 });
  }
  Sentry.captureException(error, { tags: { area: 'brick-people' } });
  console.error(`[Bricks] ${what} failed:`, error instanceof Error ? error.message : 'unknown');
  return NextResponse.json({ error: 'Internal server error' }, { status: 500 });
}

const notFound = () => NextResponse.json({ error: 'Brick not found' }, { status: 404 });

/**
 * GET /api/bots/:id/team?userId=...[&brickId=...][&find=...]
 * For the Brick someone is writing to in their own chat with it (their own Brick, or one shared with them): the Bricks
 * they have and are in; with `brickId`, who is in that one; with `find`, who could be added by that name.
 *
 * Auth: service token only.
 */
export async function GET(request: NextRequest, { params }: { params: Promise<{ id: string }> }) {
  try {
    requireServiceToken(request);
    const { id } = await params;
    const query = request.nextUrl.searchParams;
    const userId = query.get('userId')?.trim();
    if (!userId) return NextResponse.json({ error: 'userId is required' }, { status: 400 });
    const read = await readTeam(id, userId, query.get('brickId')?.trim() || null, query.get('find'));
    return read ? NextResponse.json(read) : notFound();
  } catch (error) {
    return failed(error, 'Reading a team for a chat');
  }
}

/**
 * POST /api/bots/:id/team
 * The person tapped yes on the card their Brick showed them. Body: `teamChangeSchema`. Every step is checked as the People
 * page checks it, and the answer says which were done.
 *
 * Auth: service token only.
 */
export async function POST(request: NextRequest, { params }: { params: Promise<{ id: string }> }) {
  try {
    requireServiceToken(request);
    const { id } = await params;
    const parsed = teamChangeSchema.safeParse(await request.json().catch(() => null));
    if (!parsed.success) return NextResponse.json({ error: 'Invalid input data', details: parsed.error.issues }, { status: 400 });
    const answer = await changeTeam(id, parsed.data);
    return answer ? NextResponse.json(answer) : notFound();
  } catch (error) {
    return failed(error, 'Changing a team from a chat');
  }
}
