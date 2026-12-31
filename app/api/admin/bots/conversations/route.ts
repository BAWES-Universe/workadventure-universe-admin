import { NextRequest, NextResponse } from 'next/server';
import type { Prisma } from '@prisma/client';
import { prisma } from '@/lib/db';
import { getSessionUser } from '@/lib/auth-session';
import { isSuperAdmin } from '@/lib/super-admin';
import { hiddenBotIds } from '@/lib/bot-privacy';
import { storedPlayerId } from '@/lib/player-id';
import { reportFailure } from '@/lib/report-failure';

/**
 * GET /api/admin/bots/conversations
 * Browse all conversations with pagination and filters (super admin only)
 */
export async function GET(request: NextRequest) {
  try {
    const sessionUser = await getSessionUser(request);
    
    if (!sessionUser || !isSuperAdmin(sessionUser.email)) {
      return NextResponse.json(
        { error: 'Unauthorized: Super admin access required' },
        { status: 403 }
      );
    }

    const { searchParams } = new URL(request.url);
    const page = Math.max(1, parseInt(searchParams.get('page') || '1', 10));
    const limit = Math.min(100, Math.max(1, parseInt(searchParams.get('limit') || '50', 10)));
    const skip = (page - 1) * limit;

    // Filters
    const botId = searchParams.get('botId');
    const userUuid = searchParams.get('userUuid');
    const userId = searchParams.get('userId');
    const startDate = searchParams.get('startDate');
    const endDate = searchParams.get('endDate');

    // Build where clause
    const where: Prisma.BotsConversationWhereInput = {};

    if (botId) {
      where.botId = botId;
    }

    if (userUuid) {
      // Asked for by email, they are found under the saved id too
      const stored = storedPlayerId(userUuid);
      where.userUuid = stored === userUuid ? userUuid : { in: [userUuid, stored] };
    }
    if (userId) {
      where.userId = userId;
    }

    if (startDate || endDate) {
      where.endedAt = {};
      if (startDate) {
        where.endedAt.gte = new Date(startDate);
      }
      if (endDate) {
        where.endedAt.lte = new Date(endDate);
      }
    }

    // Hide bot conversations (#435): bots that hide theirs are left out for everyone, super admins included, and the
    // page is told how many it left out.
    const hidden = await hiddenBotIds();
    const hiddenCount = hidden.length > 0 ? await prisma.botsConversation.count({ where: { ...where, AND: [{ botId: { in: hidden } }] } }) : 0;
    if (hidden.length > 0) {
      where.AND = [{ botId: { notIn: hidden } }];
    }

    // Fetch conversations with pagination and user relation
    const [conversations, total] = await Promise.all([
      prisma.botsConversation.findMany({
        where,
        include: {
          user: {
            select: {
              id: true,
              email: true,
              name: true,
              uuid: true,
            },
          },
        },
        orderBy: { endedAt: 'desc' },
        skip,
        take: limit,
      }),
      prisma.botsConversation.count({ where }),
    ]);

    const totalPages = Math.ceil(total / limit);

    return NextResponse.json({
      conversations,
      hiddenCount,
      pagination: {
        page,
        limit,
        total,
        totalPages,
      },
    });
  } catch (error) {
    console.error('Error listing conversations:', error);
    reportFailure('api/admin/bots/conversations', 'Error listing conversations', error);
    return NextResponse.json(
      { error: (error as Error)?.message || 'Internal server error', details: (error as Error)?.stack },
      { status: 500 }
    );
  }
}
