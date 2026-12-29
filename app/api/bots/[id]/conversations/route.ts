import { NextRequest, NextResponse } from 'next/server';
import { prisma } from '@/lib/db';
import { requireServiceToken } from '@/lib/service-tokens';
import { isPurged } from '@/lib/brick-purge';
import { whileBotStands } from '@/lib/brick-purge-lock';
import { botContentReadDenied, getViewer, isPrivileged } from '@/lib/access-scope';
import { corsHeaders } from '@/lib/cors';
import { visibleUserUuid } from '@/lib/visible-identity';
import { isBotHidden } from '@/lib/bot-privacy';
import { repliesSoFar } from '@/lib/bot-usage-report';
import { storedPlayerId } from '@/lib/player-id';
import { reportFailure } from '@/lib/report-failure';

export const runtime = 'nodejs';

/**
 * OPTIONS /api/bots/:botId/conversations
 * Handle CORS preflight
 */
export async function OPTIONS(request: NextRequest) {
  return NextResponse.json({}, { headers: corsHeaders(request) });
}

/**
 * POST /api/bots/:botId/conversations
 * Create new conversation or update existing active conversation
 * 
 * Auth: BOT_SERVICE_TOKEN
 * 
 * Response: { conversationId: string, status: "created" | "updated" }
 */
export async function POST(
  request: NextRequest,
  { params }: { params: Promise<{ id: string }> }
) {
  try {
    requireServiceToken(request);

    const { id: botId } = await params;

    const body = await request.json();

    const {
      userUuid,      // WorkAdventure UUID (string) - REQUIRED
      userId,        // User.id if authenticated (string) - Optional, will be matched if not provided
      userName,      // Display name (string)
      isGuest,       // boolean - if false, try to match UUID
      isLogged,      // Alternative field from bot server (true if authenticated)
      messages,
      startedAt,
      endedAt,
      messageCount,
    } = body;

    // Validate required fields
    if (!userUuid || !messages || !Array.isArray(messages) || !startedAt) {
      return NextResponse.json(
        { error: 'Missing required fields: userUuid, messages, startedAt' },
        { status: 400, headers: corsHeaders(request) }
      );
    }

    // A Brick that was deleted for good keeps no chat, and nothing a bot server still holds for it is written back (audit F08)
    if (await isPurged(botId)) {
      return NextResponse.json({ conversationId: null, status: 'gone' }, { headers: corsHeaders(request) });
    }

    // Try to match userUuid to User table
    let finalUserId: string | null = userId || null;
    let finalIsGuest = true;

    // Check if userUuid looks like an email
    const isEmail = userUuid.includes('@');

    // Only try to match if user is logged in (isGuest = false) OR if userUuid is an email
    // (emails are always from authenticated users, even if isGuest flag is wrong)
    if (!isGuest || isEmail) {
      try {
        let user = null;
        
        if (isEmail) {
          // OIDC case: Look up by email
          user = await prisma.user.findUnique({
            where: { email: userUuid },
            select: { id: true, uuid: true },
          });
        } else {
          // Normal case: Look up by UUID
          user = await prisma.user.findUnique({
            where: { uuid: userUuid },
            select: { id: true, uuid: true },
          });
        }
        
        if (user) {
          finalUserId = user.id;
          finalIsGuest = false;
        } else {
          // User not found - treat as guest
          finalIsGuest = true;
          if (process.env.NODE_ENV === 'development') {
            if (isEmail) {
              console.warn('User email not found in database, treating as guest');
            } else {
              console.warn(`User UUID ${userUuid} not found in database, treating as guest`);
            }
          }
        }
      } catch (err) {
        // Database error during lookup - log but continue as guest
        console.error(`Error looking up user (${storedPlayerId(userUuid)}):`, err);
        reportFailure('api/bots/[id]/conversations', 'Error looking up user (…)', err);
        finalIsGuest = true;
      }
    } else {
      // Guest user (isGuest = true and not an email) - no lookup needed
      finalIsGuest = true;
    }

    // If userId was explicitly provided, trust it (but still set isGuest correctly)
    if (userId) {
      finalUserId = userId;
      // If userId provided, user is authenticated
      if (!finalIsGuest) {
        // Already set to false above
      } else {
        // userId provided but lookup failed - trust the userId
        finalIsGuest = false;
      }
    }

    // Saved under an id that is never their email (#505); the account above was found with the id as sent
    const savedAs = storedPlayerId(userUuid);

    // Chats the release before this one saved under their email while this one was going out move to the saved id,
    // closed where they started if still open, so two are never open for one person (#505)
    if (savedAs !== userUuid) {
      try {
        await prisma.$executeRaw`UPDATE "bots_conversations_recent" SET "user_uuid" = ${savedAs}, "ended_at" = CASE WHEN "ended_at" = "started_at" THEN "started_at" + interval '1 millisecond' ELSE "ended_at" END WHERE "bot_id" = ${botId} AND "user_uuid" = ${userUuid}`;
      } catch (error) {
        console.error('Error moving an earlier chat to the saved id:', error instanceof Error ? error.message : 'unknown');
        reportFailure('api/bots/[id]/conversations', 'Error moving an earlier chat to the saved id', error);
      }
    }

    // Prepare timestamps
    const conversationStartedAt = new Date(startedAt);
    const conversationEndedAt = endedAt ? new Date(endedAt) : conversationStartedAt; // Active: ended_at = started_at

    try {
      // Try to create new active conversation (ended_at = started_at for active conversations)
      // Written under the lock a purge takes, after looking again for the purge marker: a purge that began after the check above cannot leave
      // this row behind, because either it waits for this write and deletes it, or this waits for the purge and finds the marker
      const made = await whileBotStands(botId, (tx) =>
        tx.botsConversation.create({
          data: {
            botId,
            userUuid: savedAs,
            userId: finalUserId,
            userName: userName || null,
            isGuest: finalIsGuest,
            messages: messages,
            startedAt: conversationStartedAt,
            endedAt: conversationEndedAt,
            messageCount: messageCount || messages.length,
          },
          select: { id: true },
        }),
      );
      if (made.gone) return NextResponse.json({ conversationId: null, status: 'gone' }, { headers: corsHeaders(request) });
      const conversation = made.value;
      
      console.log(`Created new conversation ${conversation.id} for bot ${botId}, user ${savedAs}`);
      
      return NextResponse.json(
        { 
          conversationId: conversation.id.toString(), 
          status: 'created' as const 
        },
        { headers: corsHeaders(request) }
      );
      
    } catch (error: any) {
      // Check if this is a unique constraint violation — the inner logic safely
      // finds and updates the existing active conversation regardless of fields.
      if (error.code === 'P2002') {
        // Active conversation already exists - update it
        try {
          // Find existing active conversation using proper Prisma query
          const existingConversation = await prisma.botsConversation.findFirst({
            where: {
              botId,
              userUuid: savedAs,
              // Find active conversations by comparing dates as timestamps
              AND: [
                {
                  startedAt: {
                    gte: new Date(Date.now() - 300000) // Within last 5 minutes to catch recent conversations
                  }
                }
              ]
            },
            select: { id: true, startedAt: true, endedAt: true },
            orderBy: { createdAt: 'desc' } // Get the most recent conversation
          });
          
          // Double-check if this is actually an active conversation (endedAt = startedAt)
          const isActiveConversation = existingConversation && 
            existingConversation.startedAt.getTime() === existingConversation.endedAt.getTime();
          
          if (existingConversation && isActiveConversation) {
            // Update existing active conversation. Under the lock a purge takes, after looking again for the marker, like the create: a purge that
            // deleted the row since it was found means the Brick is gone (not an error), and nothing is written for it
            const updated = await whileBotStands(botId, (tx) =>
              tx.botsConversation.updateMany({
                where: { id: existingConversation.id },
                data: {
                  messages: messages,
                  messageCount: messageCount || messages.length,
                  userId: finalUserId,
                  userName: userName || null,
                  isGuest: finalIsGuest,
                  // Keep endedAt = startedAt (still active) unless endedAt was provided and > startedAt
                  endedAt: (endedAt && new Date(endedAt) > conversationStartedAt) 
                    ? new Date(endedAt) 
                    : undefined, // Keep current endedAt
                },
              }),
            );
            if (updated.gone || updated.value.count === 0) return NextResponse.json({ conversationId: null, status: 'gone' }, { headers: corsHeaders(request) });
            
            return NextResponse.json(
              { 
                conversationId: existingConversation.id.toString(), 
                status: 'updated' as const 
              },
              { headers: corsHeaders(request) }
            );
          } else {
            console.warn(`Unique constraint violation but no active conversation found for bot ${botId}, user ${savedAs}`);
            
            // Fallback: Try to find ANY recent conversation for this bot+user combination
            const anyRecentConversation = await prisma.botsConversation.findFirst({
              where: {
                botId,
                userUuid: savedAs,
                createdAt: {
                  gte: new Date(Date.now() - 60000) // Within last minute
                }
              },
              select: { id: true },
              orderBy: { createdAt: 'desc' }
            });
            
            if (anyRecentConversation) {
              console.log(`Found recent conversation ${anyRecentConversation.id} for bot ${botId}, user ${savedAs}`);
              return NextResponse.json(
                { 
                  conversationId: anyRecentConversation.id.toString(), 
                  status: 'updated' as const 
                },
                { headers: corsHeaders(request) }
              );
            }
          }
        } catch (updateError: any) {
          const msg = updateError?.message || 'Unknown error';
          console.error(`Error updating existing conversation: ${msg}`);
          reportFailure('api/bots/[id]/conversations', 'Error updating existing conversation: …', updateError);
        }
      }
      
      // Re-throw the original error if it's not a handled constraint violation
      throw error;
    }
  } catch (error: any) {
    if (error.message === 'Unauthorized: Invalid service token') {
      return NextResponse.json(
        { error: 'Unauthorized' },
        { status: 401, headers: corsHeaders(request) }
      );
    }

    console.error('Error in conversation storage endpoint:', error?.message || 'Unknown error');
    reportFailure('api/bots/[id]/conversations', 'Error in conversation storage endpoint', error);
    return NextResponse.json(
      { error: 'Internal server error' },
      { status: 500, headers: corsHeaders(request) }
    );
  }
}

/**
 * GET /api/bots/:botId/conversations
 * Get conversations with filters
 * 
 * Auth: Admin (session or admin token)
 * 
 * Query params:
 * - limit: Maximum results (default: 50)
 * - offset: Pagination offset
 * - userUuid: Filter by user UUID (string)
 * - userId: Filter by user ID (string)
 * - startDate: Start timestamp
 * - endDate: End timestamp
 */
export async function GET(
  request: NextRequest,
  { params }: { params: Promise<{ id: string }> }
) {
  try {
    const { id: botId } = await params;
    const denied = await botContentReadDenied(request, botId, corsHeaders(request));
    if (denied) return denied;
    // Hide bot conversations (#435): no transcript for anyone, super admins included. The count comes from usage rows.
    if (await isBotHidden(botId)) {
      return NextResponse.json(
        { botId, private: true, conversations: [], count: 0, replies: await repliesSoFar(botId) },
        { headers: corsHeaders(request) }
      );
    }
    // Visitors' emails are only for super admins, as in access logs; room managers see names
    const showEmails = isPrivileged(await getViewer(request));
    const { searchParams } = new URL(request.url);

    // Parse query params
    const limit = Math.min(parseInt(searchParams.get('limit') || '50', 10), 500);
    const offset = parseInt(searchParams.get('offset') || '0', 10);
    const userUuid = searchParams.get('userUuid');
    const userId = searchParams.get('userId');
    const startDate = searchParams.get('startDate');
    const endDate = searchParams.get('endDate');

    // Build where clause
    const where: any = {
      botId,
    };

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
        where.endedAt.gte = new Date(parseInt(startDate, 10));
      }
      if (endDate) {
        where.endedAt.lte = new Date(parseInt(endDate, 10));
      }
    }

    // Query conversations with user relation
    const [conversations, totalCount] = await Promise.all([
      prisma.botsConversation.findMany({
        where,
        include: {
          user: {
            select: {
              id: true,
              email: showEmails,
              name: true,
              uuid: true,
            },
          },
        },
        orderBy: { endedAt: 'desc' },
        take: limit,
        skip: offset,
      }),
      prisma.botsConversation.count({ where }),
    ]);

    return NextResponse.json(
      {
        botId,
        conversations: conversations.map((conversation) => ({
          ...conversation,
          userUuid: visibleUserUuid(conversation.userUuid, showEmails, conversation.user?.uuid),
        })),
        count: totalCount,
      },
      { headers: corsHeaders(request) }
    );
  } catch (error: any) {
    if (error.message === 'Unauthorized: Admin authentication required') {
      return NextResponse.json(
        { error: 'Unauthorized' },
        { status: 401, headers: corsHeaders(request) }
      );
    }

    console.error('Error querying conversations:', error);
    reportFailure('api/bots/[id]/conversations', 'Error querying conversations', error);
    return NextResponse.json(
      { error: 'Internal server error' },
      { status: 500, headers: corsHeaders(request) }
    );
  }
}
