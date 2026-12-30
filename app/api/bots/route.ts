import { NextRequest, NextResponse } from 'next/server';
import { requireAuth } from '@/lib/auth';
import { getSessionUser } from '@/lib/auth-session';
import { prisma } from '@/lib/db';
import { canManageBots, preloadBotRules, type ManageMemo } from '@/lib/bot-permissions';
import { parsePlayUri } from '@/lib/utils';
import { validateAccessToken } from '@/lib/oidc';
import { z } from 'zod';
import { checkAiProviderRef, checkBotModel } from '@/lib/ai-provider-ref';
import { toolTimeoutSecondsSchema } from '@/lib/bot-tool-timeout';
import { mayReadRoomBots } from '@/lib/bot-room-access';
import { maySeeBotPrivateParts, toPublicBotCard } from '@/lib/bot-public-card';
import { checkConfigVision } from '@/lib/bot-vision';
import { startWithToolCallsOn } from '@/lib/bot-tool-call-default';
import { roomBehaviorConfigSchema, startMatchingAnswers } from '@/lib/bot-answer-length';
import { corsHeaders } from '@/lib/cors';
import { claimBans } from '@/lib/account/bans';
import { isLeaving } from '@/lib/account/leaving-check';

// Ensure this route runs in Node.js runtime (not Edge) to support Prisma
export const runtime = 'nodejs';

/**
 * OPTIONS /api/bots
 * Handle CORS preflight
 */
export async function OPTIONS(request: NextRequest) {
  return NextResponse.json({}, { headers: corsHeaders(request) });
}

// Validation schema for creating a bot
// roomId can be either a UUID or a playUri
const createBotSchema = z.object({
  roomId: z.string().min(1, 'roomId is required'), // Accept any string (UUID or playUri)
  name: z.string().min(1, 'name is required').max(100, 'name must be at most 100 characters'),
  description: z.string().optional().nullable(),
  characterTextureId: z.string().max(100, 'characterTextureId must be at most 100 characters').optional().nullable(),
  enabled: z.boolean().optional().default(true),
  behaviorType: z.enum(['idle', 'patrol', 'social'], {
    message: 'behaviorType must be one of: idle, patrol, social',
  }),
  behaviorConfig: roomBehaviorConfigSchema.default({}),
  chatInstructions: z.string().optional().nullable(),
  movementInstructions: z.string().optional().nullable(),
  aiProviderRef: z.string().max(100, 'aiProviderRef must be at most 100 characters').optional().nullable(),
  // The bot's model on a person's key (#575); null = the key's check model
  aiModel: z.string().trim().min(1, 'aiModel cannot be empty').max(255, 'aiModel must be at most 255 characters').optional().nullable(),
  toolTimeoutSeconds: toolTimeoutSecondsSchema,
  companionTextureId: z.string().max(100, 'companionTextureId must be at most 100 characters').optional().nullable(),
});

// Helper function to transform bot data from database to API response (snake_case to camelCase)
function transformBot(bot: any) {
  return {
    id: bot.id,
    roomId: bot.roomId,
    name: bot.name,
    description: bot.description,
    characterTextureId: bot.characterTextureId,
    enabled: bot.enabled,
    behaviorType: bot.behaviorType,
    behaviorConfig: bot.behaviorConfig,
    chatInstructions: bot.chatInstructions,
    movementInstructions: bot.movementInstructions,
    aiProviderRef: bot.aiProviderRef,
    aiModel: bot.aiModel ?? null,
    toolTimeoutSeconds: bot.toolTimeoutSeconds ?? null,
    maxReplyTokens: bot.maxReplyTokens ?? null,
    maxSteps: bot.maxSteps ?? null,
    companionTextureId: bot.companionTextureId ?? null,
    createdAt: bot.createdAt,
    updatedAt: bot.updatedAt,
    // Who made or last changed a bot is shown by name only: people's emails are private
    ...(bot.createdBy && {
      createdBy: {
        id: bot.createdBy.id,
        name: bot.createdBy.name,
      },
    }),
    ...(bot.updatedBy && {
      updatedBy: {
        id: bot.updatedBy.id,
        name: bot.updatedBy.name,
      },
    }),
    ...(bot.room && {
      room: {
        id: bot.room.id,
        worldId: bot.room.worldId,
        slug: bot.room.slug,
        name: bot.room.name,
        description: bot.room.description,
        mapUrl: bot.room.mapUrl,
        wamUrl: bot.room.wamUrl,
        isPublic: bot.room.isPublic,
        createdAt: bot.room.createdAt,
        updatedAt: bot.room.updatedAt,
      },
    }),
  };
}

// GET /api/bots?roomId={roomId}
// List all bots for a specific room
// roomId can be either a UUID or a playUri (e.g., http://play.workadventure.localhost/@/universe/world/room)
export async function GET(request: NextRequest) {
  try {
    const { searchParams } = new URL(request.url);
    const roomIdOrPlayUri = searchParams.get('roomId');

    if (!roomIdOrPlayUri) {
      const response = NextResponse.json(
        { error: 'roomId query parameter is required' },
        { status: 400 }
      );
      Object.entries(corsHeaders(request)).forEach(([key, value]) => {
        response.headers.set(key, value);
      });
      return response;
    }

    // Get user ID from various auth methods
    const { userId, userEmail, isAdminToken } = await getUserIdFromRequest(request);
    const isAuthenticated = isAdminToken || !!userId;

    if (isAdminToken) {
      // Admin token - require it
      requireAuth(request);
    }

    // Determine if roomIdOrPlayUri is a UUID or a playUri
    let roomId: string;
    const isUuid = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(roomIdOrPlayUri);
    
    if (isUuid) {
      // It's a UUID, use it directly
      roomId = roomIdOrPlayUri;
    } else {
      // It's a playUri, parse it and find the room by slugs
      try {
        const { universe, world, room } = parsePlayUri(roomIdOrPlayUri);
        const roomRecord = await prisma.room.findFirst({
          where: {
            slug: room,
            world: {
              slug: world,
              universe: {
                slug: universe,
              },
            },
          },
          select: {
            id: true,
          },
        });
        
        if (!roomRecord) {
          // Someone who is not signed in gets the same answer for a room that does not exist as for a members-only
          // one, so the answer does not tell them which rooms exist
          const response = isAuthenticated
            ? NextResponse.json({ error: 'Room not found' }, { status: 404 })
            : NextResponse.json({ error: 'Unauthorized' }, { status: 401 });
          Object.entries(corsHeaders(request)).forEach(([key, value]) => {
            response.headers.set(key, value);
          });
          return response;
        }
        
        roomId = roomRecord.id;
      } catch (parseError) {
        const response = NextResponse.json(
          { error: 'Invalid playUri format. Expected UUID or playUri like http://play.workadventure.localhost/@/universe/world/room' },
          { status: 400 }
        );
        Object.entries(corsHeaders(request)).forEach(([key, value]) => {
          response.headers.set(key, value);
        });
        return response;
      }
    }

    // Get room with world and universe to check visibility
    const room = await prisma.room.findUnique({
      where: { id: roomId },
      include: {
        world: {
          include: {
            universe: {
              select: {
                id: true,
                isPublic: true,
                ownerId: true,
              },
            },
          },
        },
      },
    });

    if (!room) {
      const response = isAuthenticated
        ? NextResponse.json({ error: 'Room not found' }, { status: 404 })
        : NextResponse.json({ error: 'Unauthorized' }, { status: 401 });
      Object.entries(corsHeaders(request)).forEach(([key, value]) => {
        response.headers.set(key, value);
      });
      return response;
    }

    // Check visibility: public if room.isPublic AND world.isPublic AND universe.isPublic
    const isPublic = room.isPublic && room.world.isPublic && room.world.universe.isPublic;

    // If not public, require authentication
    if (!isPublic && !isAuthenticated) {
      const response = NextResponse.json(
        { error: 'Unauthorized' },
        { status: 401 }
      );
      Object.entries(corsHeaders(request)).forEach(([key, value]) => {
        response.headers.set(key, value);
      });
      return response;
    }

    // A members-only room's bots (their instructions and settings) are for the people who may see the room: its
    // world's members, the universe owner and super admins. The bot server's admin token keeps full access.
    if (!isPublic && !isAdminToken && userId && !(await mayReadRoomBots(room, userId))) {
      // The same answer as for a room that does not exist, so a stranger learns nothing about it
      const response = NextResponse.json(
        { error: 'Room not found' },
        { status: 404 }
      );
      Object.entries(corsHeaders(request)).forEach(([key, value]) => {
        response.headers.set(key, value);
      });
      return response;
    }

    // Fetch bots for this room
    const bots = await prisma.bot.findMany({
      where: { roomId },
      include: {
        room: {
          select: {
            id: true,
            worldId: true,
            slug: true,
            name: true,
            description: true,
            mapUrl: true,
            wamUrl: true,
            isPublic: true,
            createdAt: true,
            updatedAt: true,
          },
        },
        createdBy: {
          select: {
            id: true,
            name: true,
          },
        },
        updatedBy: {
          select: {
            id: true,
            name: true,
          },
        },
      },
      orderBy: {
        createdAt: 'desc',
      },
    });

    // Transform bots to camelCase. What steers each bot and what it runs on (#797) goes only to the bot server and the
    // people who manage that bot; everyone else who can see the room gets its public card.
    // Every bot is in this room, so what the reader may do here is worked out once for the request, not once per bot
    const memo: ManageMemo = new Map();
    if (userId && !isAdminToken) await preloadBotRules(memo, bots.map((bot) => bot.id));
    const transformedBots = await Promise.all(
      bots.map(async (bot) => {
        const transformed = transformBot(bot);
        const showPrivateParts = await maySeeBotPrivateParts({ userId, userEmail, isAdminToken }, bot, memo);
        return showPrivateParts ? transformed : toPublicBotCard(transformed);
      }),
    );

    const response = NextResponse.json(transformedBots);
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
    console.error('Error fetching bots:', error);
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

// Helper function to get user ID from various auth methods
async function getUserIdFromRequest(request: NextRequest): Promise<{ userId: string | null; userEmail: string | null; isAdminToken: boolean }> {
  // PRIORITY 1: Check session token FIRST (from URL param, cookie, or Authorization header)
  // This handles session tokens sent via _token URL param, cookies, or Authorization header
  // Session tokens have 7-day expiration and work even after JWT expires
  const sessionUser = await getSessionUser(request);
  if (sessionUser) {
    return { userId: sessionUser.id, userEmail: sessionUser.email, isAdminToken: false };
  }
  
  // PRIORITY 2: Check Authorization header for admin token or OIDC token
  const authHeader = request.headers.get('authorization');
  
  if (!authHeader || !authHeader.startsWith('Bearer ')) {
    // No Bearer token and no session - unauthorized
    return { userId: null, userEmail: null, isAdminToken: false };
  }
  
  const token = authHeader.replace('Bearer ', '').trim();
  const expectedToken = process.env.ADMIN_API_TOKEN;
  
  // Check if it's the admin API token
  if (expectedToken && token === expectedToken) {
    return { userId: null, userEmail: null, isAdminToken: true };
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
      if (await isLeaving(user.id)) return { userId: null, userEmail: null, isAdminToken: false };
      
      return { userId: user.id, userEmail: user.email, isAdminToken: false };
    }
  } catch (error) {
    // Token validation failed - return null (session already checked above)
  }
  
  // No valid authentication found
  return { userId: null, userEmail: null, isAdminToken: false };
}

// POST /api/bots
// Create a new bot
export async function POST(request: NextRequest) {
  try {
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
      // For admin token, we'll skip permission check (full access)
    }

    // Parse and validate request body
    const body = await request.json();
    const validatedData = createBotSchema.parse(body);

    // Handle roomId: can be either UUID or playUri
    let roomId: string;
    const roomIdOrPlayUri = validatedData.roomId;
    const isUuid = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(roomIdOrPlayUri);
    
    if (isUuid) {
      // It's a UUID, use it directly
      roomId = roomIdOrPlayUri;
    } else {
      // It's a playUri, parse it and find the room by slugs
      try {
        const { universe, world, room } = parsePlayUri(roomIdOrPlayUri);
        const roomRecord = await prisma.room.findFirst({
          where: {
            slug: room,
            world: {
              slug: world,
              universe: {
                slug: universe,
              },
            },
          },
          select: {
            id: true,
          },
        });
        
        if (!roomRecord) {
          const response = NextResponse.json(
            { error: 'Room not found' },
            { status: 404 }
          );
          Object.entries(corsHeaders(request)).forEach(([key, value]) => {
            response.headers.set(key, value);
          });
          return response;
        }
        
        roomId = roomRecord.id;
      } catch (parseError) {
        const response = NextResponse.json(
          { error: 'Invalid roomId format. Expected UUID or playUri like http://play.workadventure.localhost/@/universe/world/room' },
          { status: 400 }
        );
        Object.entries(corsHeaders(request)).forEach(([key, value]) => {
          response.headers.set(key, value);
        });
        return response;
      }
    }

    // Verify room exists
    const room = await prisma.room.findUnique({
      where: { id: roomId },
    });

    if (!room) {
      const response = NextResponse.json(
        { error: 'Room not found' },
        { status: 404 }
      );
      Object.entries(corsHeaders(request)).forEach(([key, value]) => {
        response.headers.set(key, value);
      });
      return response;
    }

    // Check permissions (skip if admin token)
    if (!isAdminToken && userId) {
      const hasPermission = await canManageBots(userId, roomId);
      if (!hasPermission) {
        const response = NextResponse.json(
          { error: 'You do not have permission to manage Bricks in this room' },
          { status: 403 }
        );
        Object.entries(corsHeaders(request)).forEach(([key, value]) => {
          response.headers.set(key, value);
        });
        return response;
      }
    }

    // The provider ref must name an existing provider
    const providerError = await checkAiProviderRef(validatedData.aiProviderRef, undefined, { actorId: userId ?? null, makerId: userId ?? null, roomId, botId: null });
    if (providerError) {
      const response = NextResponse.json(
        { error: providerError },
        { status: 400 }
      );
      Object.entries(corsHeaders(request)).forEach(([key, value]) => {
        response.headers.set(key, value);
      });
      return response;
    }

    // The bot's model on its key (#575), checked like the key itself
    const modelError = await checkBotModel(validatedData.aiModel, {
      ref: validatedData.aiProviderRef ?? null,
      currentRef: null,
      currentModel: null,
      actorId: userId ?? null,
      makerId: userId ?? null,
      roomId,
      botId: null,
    });
    if (modelError) {
      const response = NextResponse.json({ error: modelError }, { status: 400 });
      Object.entries(corsHeaders(request)).forEach(([key, value]) => {
        response.headers.set(key, value);
      });
      return response;
    }

    // Where the bot's images go (the Vision row) is checked like its provider
    const visionError = await checkConfigVision(validatedData.behaviorConfig, { storedConfig: null, actorId: userId ?? null, makerId: userId ?? null, roomId, botId: null, mainRef: validatedData.aiProviderRef ?? null });
    if (visionError) {
      const response = NextResponse.json(
        { error: visionError },
        { status: 400 }
      );
      Object.entries(corsHeaders(request)).forEach(([key, value]) => {
        response.headers.set(key, value);
      });
      return response;
    }

    // Create bot
    const bot = await prisma.bot.create({
      data: {
        roomId: roomId,
        name: validatedData.name,
        description: validatedData.description ?? null,
        characterTextureId: validatedData.characterTextureId ?? null,
        enabled: validatedData.enabled ?? true,
        behaviorType: validatedData.behaviorType,
        behaviorConfig: startMatchingAnswers(startWithToolCallsOn(validatedData.behaviorConfig ?? {})),
        chatInstructions: validatedData.chatInstructions ?? null,
        movementInstructions: validatedData.movementInstructions ?? null,
        aiProviderRef: validatedData.aiProviderRef ?? null,
        aiModel: validatedData.aiModel ?? null,
        toolTimeoutSeconds: validatedData.toolTimeoutSeconds ?? null,
        companionTextureId: validatedData.companionTextureId ?? null,
        createdById: userId ?? null,
        updatedById: userId ?? null,
      },
      include: {
        room: {
          select: {
            id: true,
            worldId: true,
            slug: true,
            name: true,
            description: true,
            mapUrl: true,
            wamUrl: true,
            isPublic: true,
            createdAt: true,
            updatedAt: true,
          },
        },
        createdBy: {
          select: {
            id: true,
            name: true,
          },
        },
        updatedBy: {
          select: {
            id: true,
            name: true,
          },
        },
      },
    });

    // Transform to camelCase
    const transformedBot = transformBot(bot);

    const response = NextResponse.json(transformedBot, { status: 201 });
    Object.entries(corsHeaders(request)).forEach(([key, value]) => {
      response.headers.set(key, value);
    });
    return response;
  } catch (error) {
    if (error instanceof z.ZodError) {
      const response = NextResponse.json(
        {
          error: 'Invalid input data',
          details: error.issues,
        },
        { status: 400 }
      );
      Object.entries(corsHeaders(request)).forEach(([key, value]) => {
        response.headers.set(key, value);
      });
      return response;
    }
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
    console.error('Error creating bot:', error);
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

