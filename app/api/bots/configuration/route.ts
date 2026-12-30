import { NextRequest, NextResponse } from 'next/server';
import { requireAuth } from '@/lib/auth';
import { getSessionUser } from '@/lib/auth-session';
import { prisma } from '@/lib/db';
import { canManageBots, canManageThisBot } from '@/lib/bot-permissions';
import { isSuperAdmin } from '@/lib/super-admin';
import { parsePlayUri } from '@/lib/utils';
import { validateAccessToken } from '@/lib/oidc';
import { resolveRoomIdFromPlayUri, transformBotToServerFormat } from '@/lib/bot-config-helpers';
import { startWithToolCallsOn } from '@/lib/bot-tool-call-default';
import { roomBehaviorConfigSchema, startMatchingAnswers } from '@/lib/bot-answer-length';
import { checkAiProviderRef } from '@/lib/ai-provider-ref';
import { checkConfigVision, dropOthersVisionKey } from '@/lib/bot-vision';
import { toolTimeoutSecondsSchema } from '@/lib/bot-tool-timeout';
import { maxReplyTokensSchema, maxStepsSchema } from '@/lib/bot-limits';
import { mustStayPrivateAfterMove } from '@/lib/bot-privacy';
import { clearBotRunsOnNotices } from '@/lib/notices';
import { tellKeyOwnerMovedOff } from '@/lib/ai-key-moved-off';
import { z } from 'zod';
import { holdForRoomSave } from '@/lib/map-share';
import type { Prisma } from '@prisma/client';
import { corsHeaders } from '@/lib/cors';
import { ROOM_BOTS_ONLY, brickHasNoRoomText } from '@/lib/brick';

// Ensure this route runs in Node.js runtime (not Edge) to support Prisma
export const runtime = 'nodejs';

/**
 * OPTIONS /api/bots/configuration
 * Handle CORS preflight
 */
export async function OPTIONS(request: NextRequest) {
  return NextResponse.json({}, { headers: corsHeaders(request) });
}

// Validation schema for creating/updating bot configuration
const botConfigSchema = z.object({
  botId: z.string().uuid().optional(),
  name: z.string().min(1, 'name is required').max(100, 'name must be at most 100 characters'),
  roomUrl: z.string().min(1, 'roomUrl is required'),
  behaviorType: z.enum(['idle', 'patrol', 'social'], {
    message: "behaviorType must be one of: 'idle', 'patrol', 'social'",
  }),
  behaviorConfig: roomBehaviorConfigSchema.optional(),
  enabled: z.boolean().optional().default(true),
  characterTextureIds: z.array(z.string()).optional(),
  description: z.string().optional().nullable(),
  chatInstructions: z.string().optional().nullable(),
  movementInstructions: z.string().optional().nullable(),
  aiProviderRef: z.string().max(100, 'aiProviderRef must be at most 100 characters').optional().nullable(),
  toolTimeoutSeconds: toolTimeoutSecondsSchema,
  // The bot's own longest reply and steps (#666); null = its key's
  maxReplyTokens: maxReplyTokensSchema,
  maxSteps: maxStepsSchema,
  companionTextureId: z.string().max(100, 'companionTextureId must be at most 100 characters').optional().nullable(),
});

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
      }
      
      return { userId: user.id, isAdminToken: false, userEmail: user.email };
    }
  } catch (error) {
    // Token validation failed - return null (session already checked above)
  }
  
  // No valid authentication found
  return { userId: null, isAdminToken: false, userEmail: null };
}

// GET /api/bots/configuration
// List bot configurations with filtering
export async function GET(request: NextRequest) {
  try {
    // Get user ID from various auth methods
    const { userId, isAdminToken, userEmail } = await getUserIdFromRequest(request);

    // The list carries every bot's room URL and chat instructions, so only the bot server (admin token)
    // and super admins may read it.
    if (!isAdminToken && !(userId && isSuperAdmin(userEmail))) {
      const response = NextResponse.json(
        { error: userId ? 'Forbidden' : 'Unauthorized' },
        { status: userId ? 403 : 401 }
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
    const roomUrl = searchParams.get('roomUrl');
    const worldUrl = searchParams.get('worldUrl');
    const universeUrl = searchParams.get('universeUrl');
    const userIdParam = searchParams.get('userId');
    const includeSensitive = searchParams.get('includeSensitive') === 'true';

    // Build where clause
    // The list is every bot that stands in a room. A Brick (game #1992) has no room URL and is never in it: a bot server
    // that only knows room bots must not be handed one. A bot server that knows Bricks reads one by its id, with `bricks=1`
    // (game #1995, see the route for one bot).
    const where: any = {
      enabled: true, // Always filter by enabled = true for list endpoint
      ...ROOM_BOTS_ONLY,
    };

    // Filter by roomUrl
    if (roomUrl) {
      try {
        const roomId = await resolveRoomIdFromPlayUri(roomUrl);
        where.roomId = roomId;
      } catch (error) {
        // Invalid roomUrl - return empty array (not error)
        const response = NextResponse.json([]);
        Object.entries(corsHeaders(request)).forEach(([key, value]) => {
          response.headers.set(key, value);
        });
        return response;
      }
    }

    // Filter by worldUrl and/or universeUrl
    // Note: roomUrl takes precedence, so if roomUrl is provided, we skip worldUrl/universeUrl filtering
    if (!roomUrl) {
      let worldSlug: string | undefined;
      let universeSlug: string | undefined;

      // Filter by worldUrl
      if (worldUrl) {
        try {
          const parsed = parsePlayUri(worldUrl);
          worldSlug = parsed.world;
          universeSlug = parsed.universe; // worldUrl includes universe
        } catch (error) {
          // Invalid worldUrl - return empty array
          const response = NextResponse.json([]);
          Object.entries(corsHeaders(request)).forEach(([key, value]) => {
            response.headers.set(key, value);
          });
          return response;
        }
      }

      // Filter by universeUrl (if not already set from worldUrl)
      if (universeUrl && !universeSlug) {
        try {
          const parsed = parsePlayUri(universeUrl);
          universeSlug = parsed.universe;
        } catch (error) {
          // Invalid universeUrl - return empty array
          const response = NextResponse.json([]);
          Object.entries(corsHeaders(request)).forEach(([key, value]) => {
            response.headers.set(key, value);
          });
          return response;
        }
      }

      // Build room filter if we have world or universe slugs
      if (worldSlug || universeSlug) {
        where.room = {};
        if (worldSlug) {
          where.room.world = {
            slug: worldSlug,
          };
          if (universeSlug) {
            where.room.world.universe = {
              slug: universeSlug,
            };
          }
        } else if (universeSlug) {
          where.room.world = {
            universe: {
              slug: universeSlug,
            },
          };
        }
      }
    }

    // Filter by userId
    if (userIdParam) {
      where.createdById = userIdParam;
    }

    // Fetch bots with relations
    const bots = await prisma.bot.findMany({
      where,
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

    // Transform bots to server format
    const transformedBots = await Promise.all(
      bots.map(async (bot) => {
        // Check permission for sensitive data
        let hasPermission = false;
        if (includeSensitive && userId) {
          hasPermission = isSuperAdmin(userEmail) || (await canManageThisBot(userId, null, bot, { creatorPasses: false }));
        }

        return transformBotToServerFormat(bot, includeSensitive, hasPermission);
      })
    );

    // Always return array (even if empty)
    const response = NextResponse.json(transformedBots);
    Object.entries(corsHeaders(request)).forEach(([key, value]) => {
      response.headers.set(key, value);
    });
    return response;
  } catch (error) {
    console.error('Error fetching bot configurations:', error);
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

// POST /api/bots/configuration
// Create or update bot configuration (upsert)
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
    }

    // Parse and validate request body
    const body = await request.json();
    const validatedData = botConfigSchema.parse(body);

    // Validate required fields
    if (!validatedData.name || !validatedData.roomUrl || !validatedData.behaviorType) {
      const response = NextResponse.json(
        { error: 'Missing required fields: name, roomUrl, behaviorType' },
        { status: 400 }
      );
      Object.entries(corsHeaders(request)).forEach(([key, value]) => {
        response.headers.set(key, value);
      });
      return response;
    }

    // Resolve roomUrl to roomId
    let roomId: string;
    try {
      roomId = await resolveRoomIdFromPlayUri(validatedData.roomUrl);
    } catch (error) {
      const errorMessage = error instanceof Error ? error.message : 'Invalid roomUrl format';
      const response = NextResponse.json(
        { error: `Invalid roomUrl: ${errorMessage}` },
        { status: 400 }
      );
      Object.entries(corsHeaders(request)).forEach(([key, value]) => {
        response.headers.set(key, value);
      });
      return response;
    }

    // Check permissions (skip if admin token)
    if (!isAdminToken && userId) {
      const existingBot = validatedData.botId
        ? await prisma.bot.findUnique({
            where: { id: validatedData.botId },
            select: { id: true, createdById: true, roomId: true, ownerId: true, deletedAt: true },
          })
        : null;

      // A Brick (game #1992) has no room, and this save always puts the bot in the room it names. Placing a Brick in a
      // room is its own issue; until then a Brick is not saved here (the bot server's saves are answered further down).
      if (existingBot && existingBot.roomId === null) {
        const response = NextResponse.json(
          { error: brickHasNoRoomText(existingBot, { userId }) },
          { status: 404 }
        );
        Object.entries(corsHeaders(request)).forEach(([key, value]) => {
          response.headers.set(key, value);
        });
        return response;
      }

      // Changing a bot that stays in its room is decided by the bot's own check (the same as PUT /api/bots/:id), so a
      // Yes on "Manage this bot" works here too. Creating a bot, or moving one to another room, needs Manage bots in
      // the room it lands in.
      const staysInItsRoom = existingBot !== null && existingBot.roomId === roomId;
      if (!staysInItsRoom && !(await canManageBots(userId, roomId))) {
        const response = NextResponse.json(
          { error: 'You do not have permission to manage Bricks in this room' },
          { status: 403 }
        );
        Object.entries(corsHeaders(request)).forEach(([key, value]) => {
          response.headers.set(key, value);
        });
        return response;
      }

      // IDOR guard: when updating an existing bot, the botId must belong to a
      // room the user can manage. The check above covers the DESTINATION room
      // when it differs — without this, a user who manages room A could submit
      // a botId from room B (CWE-639: authorization bypass via user-controlled
      // key).
      if (validatedData.botId) {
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
        const hasExistingRoomPermission = await canManageThisBot(userId, null, existingBot, { creatorPasses: false });
        if (!hasExistingRoomPermission) {
          const response = NextResponse.json(
            { error: 'You do not have permission to manage this Brick' },
            { status: 403 }
          );
          Object.entries(corsHeaders(request)).forEach(([key, value]) => {
            response.headers.set(key, value);
          });
          return response;
        }
      }
    }

    // The provider ref must name an existing provider (unchanged refs on an update are let through)
    if ('aiProviderRef' in body && validatedData.aiProviderRef) {
      const currentProvider = validatedData.botId
        ? await prisma.bot.findUnique({
            where: { id: validatedData.botId },
            select: { aiProviderRef: true, createdById: true },
          })
        : null;
      const providerError = await checkAiProviderRef(
        validatedData.aiProviderRef,
        currentProvider?.aiProviderRef,
        // A bot's maker is whoever created it; a new bot's maker is the person saving it
        { actorId: userId ?? null, makerId: validatedData.botId ? currentProvider?.createdById ?? null : userId ?? null, roomId, botId: validatedData.botId ?? null }
      );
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

    // Where the bot's images go (the Vision row) is checked like its provider: only a key's owner may pick it (#709)
    if (validatedData.behaviorConfig && 'vision' in validatedData.behaviorConfig) {
      const stored = validatedData.botId
        ? await prisma.bot.findUnique({ where: { id: validatedData.botId }, select: { behaviorConfig: true, createdById: true, aiProviderRef: true } })
        : null;
      const visionError = await checkConfigVision(validatedData.behaviorConfig, {
        storedConfig: stored?.behaviorConfig ?? null,
        actorId: userId ?? null,
        makerId: validatedData.botId ? stored?.createdById ?? null : userId ?? null,
        roomId,
        botId: validatedData.botId ?? null,
        mainRef: 'aiProviderRef' in body ? validatedData.aiProviderRef ?? null : stored?.aiProviderRef ?? null,
      });
      if (visionError) {
        const response = NextResponse.json({ error: visionError }, { status: 400 });
        Object.entries(corsHeaders(request)).forEach(([key, value]) => {
          response.headers.set(key, value);
        });
        return response;
      }
    }

    // Prepare behaviorConfig with assignedSpace
    const behaviorConfig = {
      ...(validatedData.behaviorConfig || {}),
      behaviorType: validatedData.behaviorType,
      assignedSpace: validatedData.behaviorConfig?.assignedSpace || {
        center: { x: 0, y: 0 },
        radius: 0,
      },
    };

    // Prepare data for create/update
    const data = {
      name: validatedData.name,
      description: validatedData.description ?? null,
      roomId: roomId,
      characterTextureId: validatedData.characterTextureIds?.[0] || null, // Store first texture
      enabled: validatedData.enabled ?? true,
      behaviorType: validatedData.behaviorType,
      behaviorConfig: behaviorConfig,
      chatInstructions: validatedData.chatInstructions ?? null,
      movementInstructions: validatedData.movementInstructions ?? null,
      aiProviderRef: validatedData.aiProviderRef ?? null,
      toolTimeoutSeconds: validatedData.toolTimeoutSeconds ?? null,
      maxReplyTokens: validatedData.maxReplyTokens ?? null,
      maxSteps: validatedData.maxSteps ?? null,
      companionTextureId: validatedData.companionTextureId ?? null,
      updatedById: userId ?? null,
    };

    let bot;
    let statusCode = 201;

    if (validatedData.botId) {
      // Update existing bot
      // Omitted optional fields must NOT overwrite existing values;
      // explicit null is the only way to clear them (undefined = Prisma "skip")
      const updateData = {
        ...data,
        updatedAt: new Date(),
        characterTextureId:
          'characterTextureIds' in body ? data.characterTextureId : undefined,
        enabled: 'enabled' in body ? data.enabled : undefined,
        // NOTE: no behaviorConfig conditional here — the merge block below
        // unconditionally sets it (existing config + provided overrides +
        // scalar behaviorType sync), so a conditional here would be dead code.
        description: 'description' in body ? data.description : undefined,
        chatInstructions:
          'chatInstructions' in body ? data.chatInstructions : undefined,
        movementInstructions:
          'movementInstructions' in body ? data.movementInstructions : undefined,
        aiProviderRef: 'aiProviderRef' in body ? data.aiProviderRef : undefined,
        toolTimeoutSeconds:
          'toolTimeoutSeconds' in body ? data.toolTimeoutSeconds : undefined,
        maxReplyTokens: 'maxReplyTokens' in body ? data.maxReplyTokens : undefined,
        maxSteps: 'maxSteps' in body ? data.maxSteps : undefined,
        companionTextureId:
          'companionTextureId' in body ? data.companionTextureId : undefined,
      };
      // behaviorConfig merge (always, not only when provided): the JSON
      // embeds behaviorType (required by the schema, always present in the
      // request) — if we only merged when behaviorConfig was supplied, a
      // request that changes behaviorType without behaviorConfig would leave
      // the stored JSON's embedded behaviorType stale (divergent from the
      // scalar column). Provided config still merges over the existing one;
      // assignedSpace is preserved unless the request explicitly supplies it.
      let keepPrivate = false;
      let moveOffModel = false;
      let movesRoom = false;
      let fromRef: string | null = null;
      {
        const existing = await prisma.bot.findUnique({
          where: { id: validatedData.botId },
          select: { behaviorConfig: true, roomId: true, ownerId: true, deletedAt: true, aiProviderRef: true },
        });
        // The same answer for whoever got this far with a Brick (the bot server's admin token): nothing is saved
        if (existing && existing.roomId === null) {
          const response = NextResponse.json(
            { error: brickHasNoRoomText(existing, { userId, isAdminToken }) },
            { status: 404 }
          );
          Object.entries(corsHeaders(request)).forEach(([key, value]) => {
            response.headers.set(key, value);
          });
          return response;
        }
        // A model belongs to one key (#575): a bot moved to another key, or off keys, starts on that key's check model
        moveOffModel = updateData.aiProviderRef !== undefined && updateData.aiProviderRef !== (existing?.aiProviderRef ?? null);
        // Hide bot conversations (#435): a move out of a hiding universe keeps the bot Private
        movesRoom = !!existing?.roomId && existing.roomId !== roomId;
        keepPrivate = movesRoom && (await mustStayPrivateAfterMove(validatedData.botId, roomId));
        const existingConfig = (existing?.behaviorConfig as Record<string, unknown> | null) || {};
        const provided = (validatedData.behaviorConfig || {}) as Record<string, unknown>;
        updateData.behaviorConfig = {
          ...existingConfig,
          ...provided,
          behaviorType: validatedData.behaviorType,
          assignedSpace:
            provided.assignedSpace ??
            existingConfig.assignedSpace ?? { center: { x: 0, y: 0 }, radius: 0 },
        };
        // Moving a bot off a key also moves its images off another person's key (#709)
        if (moveOffModel) {
          const withoutVision = await dropOthersVisionKey(updateData.behaviorConfig, userId ?? null);
          if (withoutVision) updateData.behaviorConfig = withoutVision as typeof updateData.behaviorConfig;
        }
        fromRef = existing?.aiProviderRef ?? null;
      }
      const botId = validatedData.botId;
      const save = (db: Prisma.TransactionClient) => db.bot.update({
        where: { id: botId },
        data: { ...updateData, ...(keepPrivate ? { hideConversations: true } : {}), ...(moveOffModel ? { aiModel: null } : {}) },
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
      // A share is never open in a place its owner did not choose (lib/map-share.ts), whichever route moves the Brick
      bot = await prisma.$transaction(async (tx) => {
        const moved = await holdForRoomSave(tx, botId, roomId, userId ?? null);
        // The Brick may have moved since this save read its room: the privacy check is made again on where it is now
        if (moved) keepPrivate = (await mustStayPrivateAfterMove(botId, roomId, tx)) || keepPrivate;
        return save(tx);
      });
      statusCode = 200;
      // What the bot runs on changed: the notices that said where it was are out of date
      if (moveOffModel) await clearBotRunsOnNotices(validatedData.botId);
      // The person whose key it left is told (#709)
      if (moveOffModel) {
        await tellKeyOwnerMovedOff({ bot: { id: bot.id, name: bot.name }, fromRef, toRef: updateData.aiProviderRef ?? null, actorId: userId ?? null });
      }
    } else {
      // Create new bot
      bot = await prisma.bot.create({
        data: {
          ...data,
          behaviorConfig: startMatchingAnswers(startWithToolCallsOn(data.behaviorConfig)),
          createdById: userId ?? null,
        },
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
    }

    // Transform to server format (include sensitive data for creator)
    const hasPermission = isAdminToken || (userId !== null ? await canManageThisBot(userId, null, bot, { creatorPasses: false }) : false);
    const transformedBot = await transformBotToServerFormat(bot, true, hasPermission);

    const response = NextResponse.json(transformedBot, { status: statusCode });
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
    console.error('Error creating/updating bot configuration:', error);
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

