import { clearAppCheckReferences } from '@/lib/brick-check-clear';
import { NextRequest, NextResponse } from 'next/server';
import { prisma } from '@/lib/db';
import { getSessionUser } from '@/lib/auth-session';
import { syncToolSignInNotices } from '@/lib/tool-signin';
import { canManageBotMcpServers } from '@/lib/bot-permissions';
import { z } from 'zod';
import { corsHeaders } from '@/lib/cors';
import { isAllowedServerUrl } from '@/lib/mcp/outbound-guard';
import { headerProblem } from '@/lib/mcp/header-text';
import { endApprovalsForServers } from '@/lib/bot-actions';

export const runtime = 'nodejs';

/**
 * OPTIONS /api/bots/:id/mcp-servers/:serverId
 * Handle CORS preflight
 */
export async function OPTIONS(request: NextRequest) {
  return NextResponse.json({}, { headers: corsHeaders(request) });
}

// Validation schema for updating an MCP server (all fields optional)
const updateMcpServerSchema = z.object({
  name: z.string().min(1, 'name cannot be empty').max(255).optional(),
  serverUrl: z.string().url('serverUrl must be a valid URL').refine(
    (url) => isAllowedServerUrl(url),
    { message: 'Server URL must not point to internal or private addresses' }
  ).optional(),
  authType: z.enum(['none', 'bearer', 'api-key', 'oauth']).optional(),
  authConfig: z.string().trim().optional().nullable().transform(val => val === '' ? null : val),
  headers: z.record(z.string(), z.string()).refine(
    (headers) => {
      const reserved = ['authorization', 'proxy-authorization', 'cookie', 'set-cookie', 'x-api-key'];
      return !Object.keys(headers).some((key) => reserved.includes(key.toLowerCase()));
    },
    { message: 'Headers must not include reserved credentials: Authorization, Proxy-Authorization, Cookie, Set-Cookie, X-API-Key' }
  ).optional(),
  enabled: z.boolean().optional(),
}).superRefine((data, ctx) => {
  if (data.authType !== undefined && data.authType !== 'none') {
    // If authType is being set to bearer/api-key and authConfig is also in the request but empty
    if (data.authConfig !== undefined && (!data.authConfig || !data.authConfig.trim())) {
      ctx.addIssue({
        code: z.ZodIssueCode.custom,
        path: ['authConfig'],
        message: `authConfig must be non-empty when authType is '${data.authType}'`,
      });
    }
  }
  if (data.authType === 'oauth' && data.authConfig && data.authConfig.trim()) {
    // Validate the OAuth config JSON — for full replacements, require the
    // standard fields; partial updates (scopes-only from connected server)
    // will be merged server-side and are validated by the PATCH handler.
    try {
      const parsed = JSON.parse(data.authConfig);
      // If the config has none of the endpoint fields, it's a partial update
      // that will be merged with the stored config — no full validation needed.
      const hasEndpointFields = parsed.authorizeUrl || parsed.tokenUrl || parsed.clientId;
      if (hasEndpointFields) {
        const required = ['clientId', 'authorizeUrl', 'tokenUrl'];
        for (const field of required) {
          if (!parsed[field] || typeof parsed[field] !== 'string' || !parsed[field].toString().trim()) {
            ctx.addIssue({
              code: z.ZodIssueCode.custom,
              path: ['authConfig'],
              message: `OAuth '${field}' is required and must be a non-empty string`,
            });
            return;
          }
        }
        // SSRF: ensure OAuth URLs don't point to internal/private addresses
        for (const urlField of ['authorizeUrl', 'tokenUrl'] as const) {
          if (!isAllowedServerUrl(parsed[urlField])) {
            ctx.addIssue({
              code: z.ZodIssueCode.custom,
              path: ['authConfig'],
              message: `OAuth '${urlField}' must not point to internal or private addresses`,
            });
            return;
          }
        }
        // If clientSecret is provided, it must be a non-empty string
        if (parsed.clientSecret !== undefined && parsed.clientSecret !== null) {
          if (typeof parsed.clientSecret !== 'string' || !parsed.clientSecret.toString().trim()) {
            ctx.addIssue({
              code: z.ZodIssueCode.custom,
              path: ['authConfig'],
              message: `OAuth 'clientSecret' must be a non-empty string if provided`,
            });
            return;
          }
        }
      }
    } catch {
      ctx.addIssue({
        code: z.ZodIssueCode.custom,
        path: ['authConfig'],
        message: 'authConfig must be valid JSON for OAuth authentication',
      });
    }
  }
});

/**
 * Check if the current user has access to a bot.
 * Returns the bot on success, throws on failure.
 */
async function getAuthorizedBot(botId: string, actorUserId: string): Promise<{ id: string }> {
  const bot = await prisma.bot.findUnique({
    where: { id: botId },
    select: { id: true, createdById: true, roomId: true, ownerId: true, deletedAt: true },
  });

  if (!bot) {
    throw new Error('NotFound');
  }

  const actorUser = await prisma.user.findUnique({
    where: { id: actorUserId },
    select: { email: true },
  });

  if (!(await canManageBotMcpServers(actorUserId, actorUser?.email ?? null, bot))) {
    throw new Error('Forbidden');
  }

  return { id: bot.id };
}

/**
 * PATCH /api/bots/[id]/mcp-servers/[serverId]
 * Update a name or switch. Changing a credential or destination requires Check and Connect.
 */
export async function PATCH(
  request: NextRequest,
  { params }: { params: Promise<{ id: string; serverId: string }> }
) {
  try {
    const { id: botId, serverId } = await params;

    // Get user from various auth methods (session token, ADMIN_API_TOKEN)
    const sessionUser = await getSessionUser(request);
    let userId: string | null = null;
    let isAdminToken = false;

    if (sessionUser) {
      userId = sessionUser.id;
    } else {
      const authHeader = request.headers.get('authorization');
      if (authHeader && authHeader.startsWith('Bearer ')) {
        const token = authHeader.replace('Bearer ', '').trim();
        const expectedToken = process.env.ADMIN_API_TOKEN;
        if (expectedToken && token === expectedToken) {
          isAdminToken = true;
        }
      }
    }

    if (!userId && !isAdminToken) {
      return NextResponse.json({ error: 'Unauthorized' }, { status: 401, headers: corsHeaders(request) });
    }

    // Admin token skips ownership check (trusted internal call)
    if (!isAdminToken) {
      await getAuthorizedBot(botId, userId!);
    }

    // Fetch existing server
    const existing = await prisma.botMcpServer.findUnique({
      where: { id: serverId },
    });

    if (!existing || existing.botId !== botId) {
      return NextResponse.json({ error: 'App not found' }, { status: 404, headers: corsHeaders(request) });
    }

    const body = await request.json();
    const validatedData = updateMcpServerSchema.parse(body);
    // A key, token or extra header with text that cannot be sent is named here, in words (the sign-in kind is the one in the save, or the stored one)
    const unsendable = headerProblem({
      authType: validatedData.authType ?? existing.authType,
      authValue: validatedData.authConfig,
      headers: validatedData.headers,
    });
    if (unsendable) {
      return NextResponse.json({ error: unsendable }, { status: 400, headers: corsHeaders(request) });
    }

    // A Brick's grant on a person's connection (game #2001) keeps only what is the Brick's own: its switch. The app's name,
    // link, sign-in, key and headers are changed on the app's own page, for every Brick at once.
    if (existing.connectionId) {
      const own = Object.keys(validatedData).filter((key) => (validatedData as Record<string, unknown>)[key] !== undefined);
      if (own.some((key) => key !== 'enabled')) {
        return NextResponse.json(
          { error: 'This app is changed on its own page in Apps, for every Brick that uses it' },
          { status: 409, headers: corsHeaders(request) }
        );
      }
    }

    if (!existing.connectionId && (validatedData.serverUrl !== undefined || validatedData.authType !== undefined ||
      validatedData.authConfig !== undefined || validatedData.headers !== undefined)) {
      const ref = new URLSearchParams({ botId, serverId });
      return NextResponse.json(
        { error: 'Check and approve the new address or sign-in details in Apps.', check: '/apps/check#' + ref },
        { status: 409, headers: corsHeaders(request) }
      );
    }

    const updated = await prisma.botMcpServer.update({
      where: { id: serverId },
      data: { name: validatedData.name, enabled: validatedData.enabled },
    });

    return NextResponse.json({
      id: updated.id,
      botId: updated.botId,
      name: updated.name,
      serverUrl: updated.serverUrl,
      authType: updated.authType,
      enabled: updated.enabled,
      headers: updated.headers,
      lastTestedAt: updated.lastTestedAt,
      lastTestResult: updated.lastTestResult,
      createdAt: updated.createdAt,
      updatedAt: updated.updatedAt,
    }, { headers: corsHeaders(request) });
  } catch (error) {
    if (error instanceof Error && error.message === 'Unauthorized') {
      return NextResponse.json({ error: 'Unauthorized' }, { status: 401, headers: corsHeaders(request) });
    }
    if (error instanceof Error && error.message === 'Forbidden') {
      return NextResponse.json({ error: 'Forbidden' }, { status: 403, headers: corsHeaders(request) });
    }
    if (error instanceof Error && error.message === 'NotFound') {
      return NextResponse.json({ error: 'Brick not found' }, { status: 404, headers: corsHeaders(request) });
    }
    if (error instanceof z.ZodError) {
      return NextResponse.json(
        { error: 'Invalid input data', details: error.issues },
        { status: 400, headers: corsHeaders(request) }
      );
    }
    console.error('Error updating MCP server:', error);
    return NextResponse.json({ error: 'Internal server error' }, { status: 500, headers: corsHeaders(request) });
  }
}

/**
 * DELETE /api/bots/[id]/mcp-servers/[serverId]
 * Delete an MCP server. Returns 204.
 */
export async function DELETE(
  request: NextRequest,
  { params }: { params: Promise<{ id: string; serverId: string }> }
) {
  try {
    const { id: botId, serverId } = await params;

    // Get user from various auth methods (session token, ADMIN_API_TOKEN)
    const sessionUser = await getSessionUser(request);
    let userId: string | null = null;
    let isAdminToken = false;

    if (sessionUser) {
      userId = sessionUser.id;
    } else {
      const authHeader = request.headers.get('authorization');
      if (authHeader && authHeader.startsWith('Bearer ')) {
        const token = authHeader.replace('Bearer ', '').trim();
        const expectedToken = process.env.ADMIN_API_TOKEN;
        if (expectedToken && token === expectedToken) {
          isAdminToken = true;
        }
      }
    }

    if (!userId && !isAdminToken) {
      return NextResponse.json({ error: 'Unauthorized' }, { status: 401, headers: corsHeaders(request) });
    }

    // Admin token skips ownership check (trusted internal call)
    if (!isAdminToken) {
      await getAuthorizedBot(botId, userId!);
    }

    // Fetch existing server to verify ownership
    const existing = await prisma.botMcpServer.findUnique({
      where: { id: serverId },
    });

    if (!existing || existing.botId !== botId) {
      return NextResponse.json({ error: 'App not found' }, { status: 404, headers: corsHeaders(request) });
    }

    // A direct App and a connection grant both have a server id that a check may have used.
    await prisma.$transaction(async (tx) => {
      await clearAppCheckReferences(tx, [{ id: serverId, botId }]);
      if (existing.connectionId) await endApprovalsForServers(tx, [serverId]);
      await tx.botMcpServer.delete({ where: { id: serverId } });
    });

    // A card about a connection that is gone has nothing left to reconnect (game #1819)
    await syncToolSignInNotices(botId);

    return new NextResponse(null, { status: 204, headers: corsHeaders(request) });
  } catch (error) {
    if (error instanceof Error && error.message === 'Unauthorized') {
      return NextResponse.json({ error: 'Unauthorized' }, { status: 401, headers: corsHeaders(request) });
    }
    if (error instanceof Error && error.message === 'Forbidden') {
      return NextResponse.json({ error: 'Forbidden' }, { status: 403, headers: corsHeaders(request) });
    }
    if (error instanceof Error && error.message === 'NotFound') {
      return NextResponse.json({ error: 'Brick not found' }, { status: 404, headers: corsHeaders(request) });
    }
    console.error('Error deleting MCP server:', error);
    return NextResponse.json({ error: 'Internal server error' }, { status: 500, headers: corsHeaders(request) });
  }
}