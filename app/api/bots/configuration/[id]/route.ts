import { NextRequest, NextResponse } from 'next/server';
import { requireAuth } from '@/lib/auth';
import { getSessionUser } from '@/lib/auth-session';
import { prisma } from '@/lib/db';
import { deleteWithBotData } from '@/lib/bot-privacy';
import { canManageThisBot } from '@/lib/bot-permissions';
import { isSuperAdmin } from '@/lib/super-admin';
import { validateAccessToken } from '@/lib/oidc';
import { transformBotToServerFormat, transformBrickToServerFormat } from '@/lib/bot-config-helpers';
import { corsHeaders } from '@/lib/cors';
import { syncToolSignInNotices } from '@/lib/tool-signin';
import { brickHasNoRoomText, ownsBrick } from '@/lib/brick';
import { isDefaultBrick } from '@/lib/brick-default';
import { claimBans } from '@/lib/account/bans';
import { isLeaving } from '@/lib/account/leaving-check';

// Ensure this route runs in Node.js runtime (not Edge) to support Prisma
export const runtime = 'nodejs';

/**
 * OPTIONS /api/bots/configuration/[botId]
 * Handle CORS preflight
 */
export async function OPTIONS(request: NextRequest) {
  return NextResponse.json({}, { headers: corsHeaders(request) });
}

// Helper function to get user ID from various auth methods
async function getUserIdFromRequest(request: NextRequest): Promise<{ userId: string | null; isAdminToken: boolean; userEmail: string | null }> {
  // PRIORITY 1: Check session token FIRST (from URL param, cookie, or Authorization header)
  // This handles session tokens sent via _token URL param, cookies, or Authorization header
  // Session tokens have 7-day expiration and work even after JWT expires
  const sessionUser = await getSessionUser(request);
  if (sessionUser) {
    return { 
      userId: sessionUser.id, 
      isAdminToken: false,
      userEmail: sessionUser.email,
    };
  }
  
  // PRIORITY 2: Check Authorization header for admin token or OIDC token
  const authHeader = request.headers.get('authorization');
  
  if (!authHeader || !authHeader.startsWith('Bearer ')) {
    // No Bearer token and no session - unauthorized
    return { userId: null, isAdminToken: false, userEmail: null };
  }
  
  const token = authHeader.replace('Bearer ', '').trim();
  const expectedToken = process.env.ADMIN_API_TOKEN;
  
  // Check if it's the admin API token
  if (expectedToken && token === expectedToken) {
    return { userId: null, isAdminToken: true, userEmail: null };
  }
  
  // PRIORITY 3: Try to validate as OIDC token (for initial login/fallback)
  // This will fail if JWT is expired, but that's OK since we already checked session
  try {
    const userInfo = await validateAccessToken(token);
    if (userInfo) {
      // Find or create user from OIDC token
      const identifier = userInfo.sub || userInfo.email || 'unknown';
      let user = await prisma.user.findFirst({
        where: {
          OR: [
            { uuid: identifier },
            { email: userInfo.email || undefined },
          ],
        },
      });
      
      if (!user) {
        user = await prisma.user.create({
          data: {
            uuid: identifier,
            email: userInfo.email || null,
            name: userInfo.name || userInfo.preferred_username || null,
            isGuest: false,
          },
        });
        await claimBans(user);
      }
      // Asked to be deleted (Orbit #509): nothing is done in their name
      if (await isLeaving(user.id)) return { userId: null, isAdminToken: false, userEmail: null };
      
      return { userId: user.id, isAdminToken: false, userEmail: user.email };
    }
  } catch (error) {
    // Token validation failed - return null (session already checked above)
  }
  
  // No valid authentication found
  return { userId: null, isAdminToken: false, userEmail: null };
}

// GET /api/bots/configuration/:botId
// Get single bot configuration
/**
 * A Brick's owner by the id a chat names a person with (their WorkAdventure uuid): the bot server compares it with who is talking.
 * The configuration never depends on it: a lookup that fails is left out, as the owner of a Brick that has none.
 */
async function ownerUuidOf(ownerId: string | null): Promise<string | null> {
  if (!ownerId) return null;
  try {
    return (await prisma.user.findUnique({ where: { id: ownerId }, select: { uuid: true } }))?.uuid ?? null;
  } catch {
    return null;
  }
}

export async function GET(
  request: NextRequest,
  { params }: { params: Promise<{ id: string }> }
) {
  try {
    const { id: botId } = await params;

    // Get user ID from various auth methods
    const { userId, isAdminToken, userEmail } = await getUserIdFromRequest(request);

    if (!isAdminToken && !userId) {
      const response = NextResponse.json(
        { error: 'Unauthorized' },
        { status: 401 }
      );
      Object.entries(corsHeaders(request)).forEach(([key, value]) => {
        response.headers.set(key, value);
      });
      return response;
    }

    if (isAdminToken) {
      // Admin token - require it
      requireAuth(request);
    }

    const { searchParams } = new URL(request.url);
    const includeSensitive = searchParams.get('includeSensitive') === 'true';

    // Fetch bot with relations
    // NOTE: Do NOT filter by enabled = true - allow fetching disabled bots for editing
    const bot = await prisma.bot.findUnique({
      where: { id: botId },
      include: {
        room: {
          include: {
            world: {
              include: {
                universe: true,
              },
            },
          },
        },
        createdBy: {
          select: { id: true, name: true, email: true },
        },
        updatedBy: {
          select: { id: true, name: true, email: true },
        },
      },
    });

    if (!bot) {
      const response = NextResponse.json(
        { error: 'Brick not found' },
        { status: 404 }
      );
      Object.entries(corsHeaders(request)).forEach(([key, value]) => {
        response.headers.set(key, value);
      });
      return response;
    }

    // A Brick (game #1992) has no room URL, so it has its own shape (game #1995), and only a caller that says it knows
    // that shape gets it (`?bricks=1`): a bot server from before reads every answer here as a bot in a room. It is for
    // the bot server and the Brick's owner. Anyone else gets the same answer as for a bot that does not exist, a super
    // admin included.
    if (bot.roomId === null) {
      const mayRead = isAdminToken || ownsBrick(bot, userId);
      const response =
        mayRead && searchParams.get('bricks') === '1'
          ? NextResponse.json(transformBrickToServerFormat(bot, await isDefaultBrick(bot.id), await ownerUuidOf(bot.ownerId)))
          : NextResponse.json({ error: brickHasNoRoomText(bot, { userId, isAdminToken }) }, { status: 404 });
      Object.entries(corsHeaders(request)).forEach(([key, value]) => {
        response.headers.set(key, value);
      });
      return response;
    }

    // A session user may only read bots in rooms they can manage (the config carries chat instructions)
    let hasPermission = false;
    if (userId) {
      hasPermission = await canManageThisBot(userId, null, bot, { creatorPasses: false }) || isSuperAdmin(userEmail);
      if (!hasPermission) {
        // The same answer as for a bot that does not exist, so a stranger learns nothing about it
        const response = NextResponse.json(
          { error: 'Brick not found' },
          { status: 404 }
        );
        Object.entries(corsHeaders(request)).forEach(([key, value]) => {
          response.headers.set(key, value);
        });
        return response;
      }
    }

    // Transform to server format
    const transformedBot = await transformBotToServerFormat(bot, includeSensitive, hasPermission);

    const response = NextResponse.json(transformedBot);
    Object.entries(corsHeaders(request)).forEach(([key, value]) => {
      response.headers.set(key, value);
    });
    return response;
  } catch (error) {
    console.error('Error fetching bot configuration:', error);
    const response = NextResponse.json(
      { error: 'Internal server error' },
      { status: 500 }
    );
    Object.entries(corsHeaders(request)).forEach(([key, value]) => {
      response.headers.set(key, value);
    });
    return response;
  }
}

// DELETE /api/bots/configuration/:botId
// Delete bot configuration
export async function DELETE(
  request: NextRequest,
  { params }: { params: Promise<{ id: string }> }
) {
  try {
    const { id: botId } = await params;

    // Get user ID from various auth methods
    const { userId, isAdminToken } = await getUserIdFromRequest(request);

    if (!isAdminToken && !userId) {
      const response = NextResponse.json(
        { error: 'Unauthorized' },
        { status: 401 }
      );
      Object.entries(corsHeaders(request)).forEach(([key, value]) => {
        response.headers.set(key, value);
      });
      return response;
    }

    if (isAdminToken) {
      // Admin token - require it
      requireAuth(request);
    }

    // Fetch bot to check permissions
    const bot = await prisma.bot.findUnique({
      where: { id: botId },
      select: {
        id: true,
        createdById: true,
        roomId: true,
        ownerId: true,
        deletedAt: true,
      },
    });

    if (!bot) {
      const response = NextResponse.json(
        { error: 'Brick not found' },
        { status: 404 }
      );
      Object.entries(corsHeaders(request)).forEach(([key, value]) => {
        response.headers.set(key, value);
      });
      return response;
    }

    // A Brick (game #1992) is not deleted here: this is a room bot's delete (see DELETE /api/bots/:id)
    if (bot.roomId === null) {
      const response = NextResponse.json(
        { error: brickHasNoRoomText(bot, { userId, isAdminToken }) },
        { status: 404 }
      );
      Object.entries(corsHeaders(request)).forEach(([key, value]) => {
        response.headers.set(key, value);
      });
      return response;
    }

    // Check permissions (skip if admin token)
    if (!isAdminToken && userId) {
      const hasPermission = await canManageThisBot(userId, null, bot, { creatorPasses: false });
      if (!hasPermission) {
        const response = NextResponse.json(
          { error: 'You do not have permission to delete Bricks in this room' },
          { status: 403 }
        );
        Object.entries(corsHeaders(request)).forEach(([key, value]) => {
          response.headers.set(key, value);
        });
        return response;
      }
    }

    // Delete bot
    await deleteWithBotData({ id: botId }, async (tx) => {
      // Asked again with the bot's row locked: the role may have been taken away, or the bot moved, since the check above
      if (!isAdminToken && userId) {
        const current = await tx.bot.findUnique({ where: { id: botId }, select: { id: true, createdById: true, roomId: true, ownerId: true, deletedAt: true } });
        if (current && !(await canManageThisBot(userId, null, current, { creatorPasses: false, db: tx }))) throw new Error('Forbidden');
      }
      return tx.bot.delete({ where: { id: botId } });
    });

    // Its tools' sign-in cards on Orbit home go with it (game #1819)
    await syncToolSignInNotices(botId);

    // Return 204 No Content
    const response = new NextResponse(null, { status: 204 });
    Object.entries(corsHeaders(request)).forEach(([key, value]) => {
      response.headers.set(key, value);
    });
    return response;
  } catch (error) {
    if (error instanceof Error && error.message === 'Unauthorized') {
      const response = NextResponse.json(
        { error: 'Unauthorized' },
        { status: 401 }
      );
      Object.entries(corsHeaders(request)).forEach(([key, value]) => {
        response.headers.set(key, value);
      });
      return response;
    }
    // The check asked again inside the delete said no: nothing was deleted
    if (error instanceof Error && error.message === 'Forbidden') {
      const response = NextResponse.json(
        { error: 'You do not have permission to delete Bricks in this room' },
        { status: 403 }
      );
      Object.entries(corsHeaders(request)).forEach(([key, value]) => {
        response.headers.set(key, value);
      });
      return response;
    }
    console.error('Error deleting bot configuration:', error);
    const response = NextResponse.json(
      { error: 'Internal server error' },
      { status: 500 }
    );
    Object.entries(corsHeaders(request)).forEach(([key, value]) => {
      response.headers.set(key, value);
    });
    return response;
  }
}

