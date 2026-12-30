import { NextRequest, NextResponse } from 'next/server';
import { requireAuth } from '@/lib/auth';
import { getSessionUser } from '@/lib/auth-session';
import { prisma } from '@/lib/db';
import { deleteWithBotData, mustStayPrivateAfterMove } from '@/lib/bot-privacy';
import { canManageBots, canManageThisBot } from '@/lib/bot-permissions';
import { mayReadRoomBots } from '@/lib/bot-room-access';
import { maySeeBotPrivateParts, toPublicBotCard } from '@/lib/bot-public-card';
import { validateAccessToken } from '@/lib/oidc';
import { parsePlayUri } from '@/lib/utils';
import { z } from 'zod';
import { checkAiProviderRef, checkBotModel } from '@/lib/ai-provider-ref';
import { roomBehaviorConfigSchema } from '@/lib/bot-answer-length';
import { toolTimeoutSecondsSchema } from '@/lib/bot-tool-timeout';
import { maxReplyTokensSchema, maxStepsSchema } from '@/lib/bot-limits';
import { keepAnswerLength, keepToolCallSetting, keepVisionPick } from '@/lib/bot-config-helpers';
import { checkConfigVision, dropOthersVisionKey } from '@/lib/bot-vision';
import { tellKeyOwnerMovedOff } from '@/lib/ai-key-moved-off';
import { corsHeaders } from '@/lib/cors';
import { clearBotRunsOnNotices } from '@/lib/notices';
import { syncToolSignInNotices } from '@/lib/tool-signin';
import { brickHasNoRoomText, ownsBrick } from '@/lib/brick';
import { holdForRoomSave } from '@/lib/map-share';

// Ensure this route runs in Node.js runtime (not Edge) to support Prisma
export const runtime = 'nodejs';

/**
 * OPTIONS /api/bots/:id
 * Handle CORS preflight
 */
export async function OPTIONS(request: NextRequest) {
  return NextResponse.json({}, { headers: corsHeaders(request) });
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
      }
      
      return { userId: user.id, userEmail: user.email, isAdminToken: false };
    }
  } catch (error) {
    // Token validation failed - return null (session already checked above)
  }
  
  // No valid authentication found
  return { userId: null, userEmail: null, isAdminToken: false };
}

// Validation schema for updating a bot (all fields optional for partial updates)
const updateBotSchema = z.object({
  roomId: z.string().min(1, 'roomId must be a non-empty string').optional(), // Accept UUID or playUri
  name: z.string().min(1, 'name cannot be empty').max(100, 'name must be at most 100 characters').optional(),
  description: z.string().optional().nullable(),
  characterTextureId: z.string().max(100, 'characterTextureId must be at most 100 characters').optional().nullable(),
  enabled: z.boolean().optional(),
  behaviorType: z.enum(['idle', 'patrol', 'social'], {
    message: 'behaviorType must be one of: idle, patrol, social',
  }).optional(),
  behaviorConfig: roomBehaviorConfigSchema.optional(),
  chatInstructions: z.string().optional().nullable(),
  movementInstructions: z.string().optional().nullable(),
  aiProviderRef: z.string().max(100, 'aiProviderRef must be at most 100 characters').optional().nullable(),
  // The bot's model on a person's key (#575); null = the key's check model
  aiModel: z.string().trim().min(1, 'aiModel cannot be empty').max(255, 'aiModel must be at most 255 characters').optional().nullable(),
  toolTimeoutSeconds: toolTimeoutSecondsSchema,
  // The bot's own longest reply and steps (#666); null = its key's
  maxReplyTokens: maxReplyTokensSchema,
  maxSteps: maxStepsSchema,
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

// GET /api/bots/:id
// Get a single bot by UUID
export async function GET(
  request: NextRequest,
  { params }: { params: Promise<{ id: string }> }
) {
  try {
    const { id } = await params;

    // Get user ID from various auth methods
    const { userId, userEmail, isAdminToken } = await getUserIdFromRequest(request);
    const isAuthenticated = isAdminToken || !!userId;

    if (isAdminToken) {
      // Admin token - require it
      requireAuth(request);
    }

    // Fetch bot with room relation (including world and universe for visibility check)
    const bot = await prisma.bot.findUnique({
      where: { id },
      include: {
        room: {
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

    if (!bot) {
      // Someone who is not signed in gets the same answer for a bot that does not exist as for a members-only
      // one, so the answer does not tell them which bots exist
      const response = isAuthenticated
        ? NextResponse.json({ error: 'Brick not found' }, { status: 404 })
        : NextResponse.json({ error: 'Unauthorized' }, { status: 401 });
      Object.entries(corsHeaders(request)).forEach(([key, value]) => {
        response.headers.set(key, value);
      });
      return response;
    }

    // A Brick (game #1992) has no room to be seen in. It is there for its owner and the bot server, and for nobody else:
    // they get the same answer as for a bot that does not exist.
    const room = bot.room;
    if (!room) {
      const response = isAdminToken || ownsBrick(bot, userId)
        ? NextResponse.json(transformBot(bot))
        : isAuthenticated
          ? NextResponse.json({ error: 'Brick not found' }, { status: 404 })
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

    // A members-only room's bots are for the people who may see the room. The bot server's admin token keeps full access.
    if (!isPublic && !isAdminToken && userId && !(await mayReadRoomBots(room, userId))) {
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

    // Transform to camelCase. What steers the bot and what it runs on (#797) goes only to the bot server and the
    // people who manage this bot; everyone else who can see the room gets its public card.
    const transformedBot = transformBot(bot);
    const showPrivateParts = await maySeeBotPrivateParts({ userId, userEmail, isAdminToken }, bot);

    const response = NextResponse.json(showPrivateParts ? transformedBot : toPublicBotCard(transformedBot));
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
    console.error('Error fetching bot:', error);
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

// PUT /api/bots/:id
// Update a bot
export async function PUT(
  request: NextRequest,
  { params }: { params: Promise<{ id: string }> }
) {
  try {
    const { id } = await params;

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

    // Check if bot exists
    const existingBot = await prisma.bot.findUnique({
      where: { id },
      include: {
        room: true,
      },
    });

    if (!existingBot) {
      const response = NextResponse.json(
        { error: 'Brick not found' },
        { status: 404 }
      );
      Object.entries(corsHeaders(request)).forEach(([key, value]) => {
        response.headers.set(key, value);
      });
      return response;
    }

    // A Brick (game #1992) has no room, and this save reads the room's keys and rules and can move a bot to another room.
    // What a Brick's owner may change has its own route, `PATCH /api/bricks/:id` (game #1995); more opens with the issue
    // for each part.
    const currentRoomId = existingBot.roomId;
    if (currentRoomId === null) {
      const response = NextResponse.json(
        { error: brickHasNoRoomText(existingBot, { userId, isAdminToken }) },
        { status: 404 }
      );
      Object.entries(corsHeaders(request)).forEach(([key, value]) => {
        response.headers.set(key, value);
      });
      return response;
    }

    // Check permissions (skip if admin token)
    if (!isAdminToken && userId) {
      const hasPermission = await canManageThisBot(userId, null, existingBot, { creatorPasses: false });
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

    // Parse and validate request body
    const body = await request.json();
    const validatedData = updateBotSchema.parse(body);

    // Handle roomId: can be either UUID or playUri
    let resolvedRoomId: string | undefined;
    if (validatedData.roomId !== undefined) {
      const roomIdOrPlayUri = validatedData.roomId;
      const isUuid = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(roomIdOrPlayUri);
      
      if (isUuid) {
        // It's a UUID, use it directly
        resolvedRoomId = roomIdOrPlayUri;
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
          
          resolvedRoomId = roomRecord.id;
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
    }

    // If roomId is being updated, verify the new room exists
    if (resolvedRoomId && resolvedRoomId !== currentRoomId) {
      const newRoom = await prisma.room.findUnique({
        where: { id: resolvedRoomId },
      });

      if (!newRoom) {
        const response = NextResponse.json(
          { error: 'Room not found' },
          { status: 404 }
        );
        Object.entries(corsHeaders(request)).forEach(([key, value]) => {
          response.headers.set(key, value);
        });
        return response;
      }

      // Check permissions for the new room
      if (!isAdminToken && userId) {
        const hasPermission = await canManageBots(userId, resolvedRoomId);
        if (!hasPermission) {
          const response = NextResponse.json(
            { error: 'You do not have permission to manage Bricks in the target room' },
            { status: 403 }
          );
          Object.entries(corsHeaders(request)).forEach(([key, value]) => {
            response.headers.set(key, value);
          });
          return response;
        }
      }
    }

    // Hide bot conversations (#435): a move out of a hiding universe keeps the bot Private, so what it wrote stays hidden
    const keepPrivate = resolvedRoomId && resolvedRoomId !== currentRoomId
      ? await mustStayPrivateAfterMove(id, resolvedRoomId)
      : false;

    // The provider ref must name an existing provider (an unchanged ref is let through)
    if (validatedData.aiProviderRef) {
      const providerError = await checkAiProviderRef(validatedData.aiProviderRef, existingBot.aiProviderRef, {
        actorId: userId ?? null,
        makerId: existingBot.createdById ?? null,
        roomId: resolvedRoomId ?? currentRoomId,
        botId: id,
      });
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
    }

    // The bot's model on its key (#575): the key the bot will be on after this save, a model it has and its lend allows
    const nextRef = validatedData.aiProviderRef !== undefined ? validatedData.aiProviderRef : existingBot.aiProviderRef;
    {
      const modelError = await checkBotModel(validatedData.aiModel, {
        ref: nextRef ?? null,
        currentRef: existingBot.aiProviderRef,
        currentModel: existingBot.aiModel,
        actorId: userId ?? null,
        makerId: existingBot.createdById ?? null,
        roomId: resolvedRoomId ?? currentRoomId,
        botId: id,
      });
      if (modelError) {
        const response = NextResponse.json({ error: modelError }, { status: 400 });
        Object.entries(corsHeaders(request)).forEach(([key, value]) => {
          response.headers.set(key, value);
        });
        return response;
      }
    }

    // Where the bot's images go is checked like its provider: a key may only be picked by its own owner (#709)
    {
      const visionError = await checkConfigVision(validatedData.behaviorConfig, {
        storedConfig: existingBot.behaviorConfig,
        actorId: userId ?? null,
        makerId: existingBot.createdById ?? null,
        roomId: resolvedRoomId ?? currentRoomId,
        botId: id,
        mainRef: nextRef ?? null,
      });
      if (visionError) {
        const response = NextResponse.json({ error: visionError }, { status: 400 });
        Object.entries(corsHeaders(request)).forEach(([key, value]) => {
          response.headers.set(key, value);
        });
        return response;
      }
    }

    // Prepare update data (only include fields that were provided)
    const updateData: any = {};
    if (resolvedRoomId !== undefined) updateData.roomId = resolvedRoomId;
    if (keepPrivate) updateData.hideConversations = true;
    if (validatedData.name !== undefined) updateData.name = validatedData.name;
    if (validatedData.description !== undefined) updateData.description = validatedData.description;
    if (validatedData.characterTextureId !== undefined) updateData.characterTextureId = validatedData.characterTextureId;
    if (validatedData.enabled !== undefined) updateData.enabled = validatedData.enabled;
    if (validatedData.behaviorType !== undefined) updateData.behaviorType = validatedData.behaviorType;
    if (validatedData.chatInstructions !== undefined) updateData.chatInstructions = validatedData.chatInstructions;
    if (validatedData.movementInstructions !== undefined) updateData.movementInstructions = validatedData.movementInstructions;
    if (validatedData.aiProviderRef !== undefined) updateData.aiProviderRef = validatedData.aiProviderRef;
    // A model belongs to one key: a bot moved to another key (or off keys) without a model picked starts on its check model
    if (validatedData.aiModel !== undefined) updateData.aiModel = validatedData.aiModel;
    else if (nextRef !== existingBot.aiProviderRef) updateData.aiModel = null;
    if (validatedData.toolTimeoutSeconds !== undefined) updateData.toolTimeoutSeconds = validatedData.toolTimeoutSeconds;
    if (validatedData.maxReplyTokens !== undefined) updateData.maxReplyTokens = validatedData.maxReplyTokens;
    if (validatedData.maxSteps !== undefined) updateData.maxSteps = validatedData.maxSteps;
    if (validatedData.companionTextureId !== undefined) updateData.companionTextureId = validatedData.companionTextureId;
    // Update bot (updatedAt is automatically updated by Prisma)
    // Always update updatedById when any field changes
    if (userId) {
      updateData.updatedById = userId;
    }

    // The row is held while it is written, and what is saved in the config is read again under that hold: a save made since the
    // read above is kept
    const bot = await prisma.$transaction(async (tx) => {
      // A share is never open in a place its owner did not choose (lib/map-share.ts). Narrowed in the move's own transaction with
      // the Brick held, so a move that fails narrows nothing and nothing is shared in between
      if (resolvedRoomId) {
        const moved = await holdForRoomSave(tx, id, resolvedRoomId, userId ?? null);
        // The Brick may have moved since this save read its room: the privacy check is made again on where it is now
        if (moved && (await mustStayPrivateAfterMove(id, resolvedRoomId, tx))) {
          updateData.hideConversations = true;
        }
      }
      await tx.$queryRaw`SELECT "id" FROM "bots" WHERE "id" = ${id} FOR NO KEY UPDATE`;
      const stored = (await tx.bot.findUnique({ where: { id }, select: { behaviorConfig: true } }))?.behaviorConfig;
      if (validatedData.behaviorConfig !== undefined) {
        updateData.behaviorConfig = keepAnswerLength(
          stored,
          keepVisionPick(stored, keepToolCallSetting(stored, validatedData.behaviorConfig))
        );
      }
      // Moving a bot off a key also moves its images off another person's key (#709)
      if (nextRef !== existingBot.aiProviderRef) {
        const withoutVision = await dropOthersVisionKey(updateData.behaviorConfig ?? stored, userId ?? null, tx);
        if (withoutVision) updateData.behaviorConfig = withoutVision;
      }
      return tx.bot.update({
        where: { id },
        data: updateData,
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
    });

    // What the bot runs on changed: the notices that said where it was are out of date
    if (nextRef !== existingBot.aiProviderRef || (validatedData.aiModel !== undefined && validatedData.aiModel !== existingBot.aiModel)) {
      await clearBotRunsOnNotices(id);
    }
    // The person whose key it left is told (#709)
    if (nextRef !== existingBot.aiProviderRef) {
      await tellKeyOwnerMovedOff({ bot: { id, name: bot.name }, fromRef: existingBot.aiProviderRef, toRef: nextRef ?? null, actorId: userId ?? null });
    }

    // Transform to camelCase
    const transformedBot = transformBot(bot);

    const response = NextResponse.json(transformedBot);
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
    console.error('Error updating bot:', error);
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

// DELETE /api/bots/:id
// Delete a bot by UUID
export async function DELETE(
  request: NextRequest,
  { params }: { params: Promise<{ id: string }> }
) {
  try {
    const { id } = await params;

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

    // Check if bot exists
    const bot = await prisma.bot.findUnique({
      where: { id },
      include: {
        room: true,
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

    // A Brick (game #1992) is not deleted here: this is the room editor's delete, and what goes with a Brick when it is
    // deleted is decided with the Brick's own delete (game #1996)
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
          { error: 'You do not have permission to manage Bricks in this room' },
          { status: 403 }
        );
        Object.entries(corsHeaders(request)).forEach(([key, value]) => {
          response.headers.set(key, value);
        });
        return response;
      }
    }

    // Delete bot. deleteMany, not delete: when two deletes of the same bot overlap (a double tap), the second finds
    // nothing left to delete; that is "not found", not a server error.
    const { count } = await deleteWithBotData({ id }, async (tx) => {
      // Asked again with the bot's row locked: the role may have been taken away, or the bot moved, since the check above
      if (!isAdminToken && userId) {
        const current = await tx.bot.findUnique({ where: { id }, select: { id: true, createdById: true, roomId: true, ownerId: true, deletedAt: true } });
        if (current && !(await canManageThisBot(userId, null, current, { creatorPasses: false, db: tx }))) throw new Error('Forbidden');
      }
      return tx.bot.deleteMany({ where: { id } });
    });
    // Its tools' sign-in cards on Orbit home go with it (game #1819)
    if (count > 0) await syncToolSignInNotices(id);
    if (count === 0) {
      const response = NextResponse.json(
        { error: 'Brick not found' },
        { status: 404 }
      );
      Object.entries(corsHeaders(request)).forEach(([key, value]) => {
        response.headers.set(key, value);
      });
      return response;
    }

    // Return 204 No Content on success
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
    console.error('Error deleting bot:', error);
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

