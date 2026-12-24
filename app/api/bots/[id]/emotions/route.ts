import { NextRequest, NextResponse } from 'next/server';
import { prisma } from '@/lib/db';
import { botContentReadDenied, getViewer, isPrivileged } from '@/lib/access-scope';
import { corsHeaders } from '@/lib/cors';
import { visibleUserUuid } from '@/lib/visible-identity';
import { isBotHidden } from '@/lib/bot-privacy';
import { reportFailure } from '@/lib/report-failure';

export const runtime = 'nodejs';

/**
 * OPTIONS /api/bots/:botId/emotions
 * Handle CORS preflight
 */
export async function OPTIONS(request: NextRequest) {
  return NextResponse.json({}, { headers: corsHeaders(request) });
}

/**
 * GET /api/bots/:botId/emotions
 * Get bot emotions for admin UI
 * 
 * Auth: Admin
 */
export async function GET(
  request: NextRequest,
  { params }: { params: Promise<{ id: string }> }
) {
  try {
    const { id: botId } = await params;
    const denied = await botContentReadDenied(request, botId, corsHeaders(request));
    if (denied) return denied;
    // Hide bot conversations (#435): what the bot remembers about people, emotions included, is for the bot alone.
    if (await isBotHidden(botId)) return NextResponse.json([], { headers: corsHeaders(request) });
    // Visitors' emails are only for super admins, as in access logs; room managers see names
    const showEmails = isPrivileged(await getViewer(request));

    // Query memory table for emotions with user relation
    const memories = await prisma.botsMemory.findMany({
      where: { botId },
      select: {
        userUuid: true,
        userId: true,
        userName: true,
        isGuest: true,
        emotions: true,
        lastEmotionUpdate: true,
        user: {
          select: {
            id: true,
            email: showEmails,
            name: true,
            uuid: true,
          },
        },
      },
    });

    // Format response
    const emotions = memories.map((m) => ({
      userUuid: visibleUserUuid(m.userUuid, showEmails, m.user?.uuid),
      userId: m.userId,
      userName: m.userName || m.user?.name || null,
      isGuest: m.isGuest,
      user: m.user,
      emotions: m.emotions as any,
      lastEmotionUpdate: m.lastEmotionUpdate?.getTime() || null,
    }));

    return NextResponse.json(emotions, { headers: corsHeaders(request) });
  } catch (error: any) {
    if (error.message === 'Unauthorized: Admin authentication required') {
      return NextResponse.json(
        { error: 'Unauthorized' },
        { status: 401, headers: corsHeaders(request) }
      );
    }

    console.error('Error getting emotions:', error);
    reportFailure('api/bots/[id]/emotions', 'Error getting emotions', error);
    return NextResponse.json(
      { error: 'Internal server error' },
      { status: 500, headers: corsHeaders(request) }
    );
  }
}
