import { clearAppCheckReferences } from '@/lib/brick-check-clear';
import { NextRequest, NextResponse } from 'next/server';
import { prisma } from '@/lib/db';
import { Prisma } from '@prisma/client';
import { getSessionUser } from '@/lib/auth-session';
import { markToolReconnected, syncToolSignInNotices } from '@/lib/tool-signin';
import { canManageBotMcpServers } from '@/lib/bot-permissions';
import { encryptApiKey, decryptApiKey } from '@/lib/encryption';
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

/** How many times a save is re-merged onto a config that changed under it. */
const SAVE_ATTEMPTS = 3;

const addressOf = (url: string): string => (URL.canParse(url) ? new URL(url).href : url);

/**
 * Overlay a saved OAuth config onto the stored one (a partial update such as scopes-only
 * is supported). Changing either endpoint URL means switching providers, so the stored
 * tokens are cleared rather than carried over, and so they are when the app's own address
 * changed (`moved`). A client secret stays with the token address it was given for.
 */
function mergeOAuthConfig(storedEncrypted: string | null, incomingRaw: string, moved: boolean) {
  const existingParsed = storedEncrypted ? JSON.parse(decryptApiKey(storedEncrypted)) : {};
  const incomingParsed = JSON.parse(incomingRaw);
  if (incomingParsed.tokenUrl && existingParsed.tokenUrl && addressOf(incomingParsed.tokenUrl) !== addressOf(existingParsed.tokenUrl) && incomingParsed.clientSecret === undefined) {
    incomingParsed.clientSecret = null;
  }
  if (
    moved ||
    (storedEncrypted && incomingParsed.authorizeUrl && incomingParsed.authorizeUrl !== existingParsed.authorizeUrl) ||
    (storedEncrypted && incomingParsed.tokenUrl && incomingParsed.tokenUrl !== existingParsed.tokenUrl)
  ) {
    incomingParsed.accessToken = null;
    incomingParsed.refreshToken = null;
    incomingParsed.expiresAt = null;
  }
  // This identity is assigned here, never by the form. Each retry compares against the exact row it will replace.
  delete incomingParsed.signedInAt;
  const merged = { ...existingParsed, ...incomingParsed };
  const newTokens = replacesTokens(existingParsed, merged);
  if (newTokens) {
    const prior = typeof existingParsed.signedInAt === 'number' ? existingParsed.signedInAt : 0;
    merged.signedInAt = Math.max(Date.now(), prior + 1);
  }
  return { from: storedEncrypted, authConfig: encryptApiKey(JSON.stringify(merged)), newTokens };
}

/** Automatic refresh follows its own path and keeps the original sign-in identity. */
function replacesTokens(before: Record<string, unknown>, after: Record<string, unknown>): boolean {
  return (before.accessToken ?? null) !== (after.accessToken ?? null) || (before.refreshToken ?? null) !== (after.refreshToken ?? null);
}

/**
 * PATCH /api/bots/[id]/mcp-servers/[serverId]
 * Update an MCP server. Re-encrypts authConfig if changed.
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

    // A saved key or sign-in was given for one address: it is never sent to another one, so a new address asks for it again
    const moved = validatedData.serverUrl !== undefined && addressOf(validatedData.serverUrl) !== addressOf(existing.serverUrl);
    const keptSecret = validatedData.authConfig === undefined && !!existing.authConfig;
    const effectiveType = validatedData.authType ?? existing.authType;
    if (moved && keptSecret && effectiveType === existing.authType && (effectiveType === 'api-key' || effectiveType === 'bearer')) {
      return NextResponse.json(
        { error: `The address changed, so paste the ${effectiveType === 'bearer' ? 'access token' : 'key'} again.` },
        { status: 400, headers: corsHeaders(request) }
      );
    }

    // A key is not sent over a connection that others on the way can read: neither a new one, nor to a new address
    const address = validatedData.serverUrl ?? existing.serverUrl;
    if ((effectiveType === 'api-key' || effectiveType === 'bearer') && (moved || validatedData.authConfig) && !(URL.canParse(address) && new URL(address).protocol === 'https:')) {
      return NextResponse.json(
        { error: 'This App’s address doesn’t start with https://, so a key can’t be sent to it.', code: 'needs-https' },
        { status: 400, headers: corsHeaders(request) }
      );
    }

    // An extra header can hold a key too: it goes to a new address only when the save names it
    const oldHeaders = Object.keys((existing.headers as Record<string, string> | null) ?? {}).length;
    if (moved && validatedData.headers === undefined && oldHeaders > 0) {
      return NextResponse.json({ error: 'The address changed, so enter the extra headers again.' }, { status: 400, headers: corsHeaders(request) });
    }

    // Build update data
    const updateData: Record<string, unknown> = {};
    // Keep each merge together with the configuration it read and the decision to reset prior observations.
    let oauth: ReturnType<typeof mergeOAuthConfig> | undefined;
    if (validatedData.name !== undefined) updateData.name = validatedData.name;
    // The same address written another way is not rewritten: a token renewal under way keeps what it renews only while the
    // address reads as it did (lib/mcp/oauth-refresh.ts)
    if (moved) updateData.serverUrl = validatedData.serverUrl;
    // Determine effective auth type after update (existing + incoming changes)
    const effectiveAuthType = validatedData.authType ?? existing.authType;

    // If the effective auth type is OAuth and authConfig is being updated, validate required fields
    // Skip full validation for partial updates on existing OAuth servers (e.g., scopes-only)
    // — the merge logic later handles putting it together with the stored config.
    if (
      effectiveAuthType === 'oauth' &&
      validatedData.authConfig !== undefined &&
      validatedData.authConfig !== null &&
      validatedData.authConfig.trim()
    ) {
      // Always parse the incoming authConfig — needed for field-level validation below.
      let parsedConfig: Record<string, unknown>;
      try {
        parsedConfig = JSON.parse(validatedData.authConfig);
      } catch {
        return NextResponse.json(
          { error: 'authConfig must be valid JSON for OAuth authentication' },
          { status: 400, headers: corsHeaders(request) }
        );
      }

      if (!(existing.authType === 'oauth' && existing.authConfig)) {
        // Full replacement (non-OAuth→OAuth or first-time OAuth) — require all standard fields
        const requiredFields = ['clientId', 'authorizeUrl', 'tokenUrl'];
        for (const field of requiredFields) {
          if (!parsedConfig[field] || typeof parsedConfig[field] !== 'string' || !parsedConfig[field].toString().trim()) {
            return NextResponse.json(
              { error: `OAuth '${field}' is required and must be a non-empty string` },
              { status: 400, headers: corsHeaders(request) }
            );
          }
        }
        // SSRF: ensure OAuth URLs don't point to internal/private addresses
        for (const urlField of ['authorizeUrl', 'tokenUrl'] as const) {
          if (!isAllowedServerUrl(parsedConfig[urlField] as string)) {
            return NextResponse.json(
              { error: `OAuth '${urlField}' must not point to internal or private addresses` },
              { status: 400, headers: corsHeaders(request) }
            );
          }
        }
        // clientSecret is optional — public OAuth clients (PKCE) have no secret
        if (parsedConfig.clientSecret !== undefined && parsedConfig.clientSecret !== null) {
          if (typeof parsedConfig.clientSecret !== 'string' || !parsedConfig.clientSecret.toString().trim()) {
            return NextResponse.json(
              { error: `OAuth 'clientSecret' must be a non-empty string if provided` },
              { status: 400, headers: corsHeaders(request) }
            );
          }
        }
      } else {
        // Partial update on existing OAuth server — validate only provided fields
        if (parsedConfig.authorizeUrl !== undefined) {
          if (typeof parsedConfig.authorizeUrl !== 'string' || !parsedConfig.authorizeUrl.toString().trim()) {
            return NextResponse.json(
              { error: `OAuth 'authorizeUrl' must be a non-empty string` },
              { status: 400, headers: corsHeaders(request) }
            );
          }
          try {
            const url = new URL(parsedConfig.authorizeUrl as string);
            if (url.protocol !== 'http:' && url.protocol !== 'https:') {
              throw new Error();
            }
          } catch {
            return NextResponse.json(
              { error: `OAuth 'authorizeUrl' must be a valid URL with http or https protocol` },
              { status: 400, headers: corsHeaders(request) }
            );
          }
          if (!isAllowedServerUrl(parsedConfig.authorizeUrl as string)) {
            return NextResponse.json(
              { error: `OAuth 'authorizeUrl' must not point to internal or private addresses` },
              { status: 400, headers: corsHeaders(request) }
            );
          }
        }
        if (parsedConfig.tokenUrl !== undefined) {
          if (typeof parsedConfig.tokenUrl !== 'string' || !parsedConfig.tokenUrl.toString().trim()) {
            return NextResponse.json(
              { error: `OAuth 'tokenUrl' must be a non-empty string` },
              { status: 400, headers: corsHeaders(request) }
            );
          }
          try {
            const url = new URL(parsedConfig.tokenUrl as string);
            if (url.protocol !== 'http:' && url.protocol !== 'https:') {
              throw new Error();
            }
          } catch {
            return NextResponse.json(
              { error: `OAuth 'tokenUrl' must be a valid URL with http or https protocol` },
              { status: 400, headers: corsHeaders(request) }
            );
          }
          if (!isAllowedServerUrl(parsedConfig.tokenUrl as string)) {
            return NextResponse.json(
              { error: `OAuth 'tokenUrl' must not point to internal or private addresses` },
              { status: 400, headers: corsHeaders(request) }
            );
          }
        }
        if (parsedConfig.clientId !== undefined) {
          if (typeof parsedConfig.clientId !== 'string' || !parsedConfig.clientId.toString().trim()) {
            return NextResponse.json(
              { error: `OAuth 'clientId' must be a non-empty string` },
              { status: 400, headers: corsHeaders(request) }
            );
          }
        }
        if (parsedConfig.clientSecret !== undefined && parsedConfig.clientSecret !== null) {
          if (typeof parsedConfig.clientSecret !== 'string' || !parsedConfig.clientSecret.toString().trim()) {
            return NextResponse.json(
              { error: `OAuth 'clientSecret' must be a non-empty string if provided` },
              { status: 400, headers: corsHeaders(request) }
            );
          }
        }
      }
    }

    if (validatedData.authType !== undefined) {
      updateData.authType = validatedData.authType;
      if (validatedData.authType === 'none') {
        updateData.authConfig = null;
      }
    }

    if (validatedData.enabled !== undefined) updateData.enabled = validatedData.enabled;

    if (validatedData.headers !== undefined) updateData.headers = validatedData.headers;

    // Handle authConfig based on effective auth type
    if (validatedData.authConfig === undefined) {
      // authConfig not in the request body
      if (validatedData.authType !== undefined && validatedData.authType !== existing.authType) {
        // Auth type changed without providing new config
        if (validatedData.authType === 'bearer' || validatedData.authType === 'api-key' || validatedData.authType === 'oauth') {
          return NextResponse.json(
            { error: `authConfig is required when changing authType to '${validatedData.authType}'` },
            { status: 400, headers: corsHeaders(request) }
          );
        }
        // Switching to 'none' — clear the secret
        updateData.authConfig = null;
      }
      else if (moved && existing.authType === 'oauth' && existing.authConfig) {
        // A sign-in's tokens were for the old address: they go, the app's own details stay
        oauth = mergeOAuthConfig(existing.authConfig, '{}', true);
      }
      // else: keep existing authConfig (unchanged)
    } else if (validatedData.authConfig === null || validatedData.authConfig === '') {
      // Explicitly clearing authConfig
      updateData.authConfig = null;
    } else if (effectiveAuthType !== 'none') {
      try {
        // For existing OAuth servers, merge partial updates with the stored config
        // (e.g., frontend sends { scopes: "new" }, merged with existing endpoints/tokens)
        if (existing.authConfig && existing.authType === 'oauth' && effectiveAuthType === 'oauth') {
          oauth = mergeOAuthConfig(existing.authConfig, validatedData.authConfig, moved);
        } else if (effectiveAuthType === 'oauth') {
          oauth = mergeOAuthConfig(null, validatedData.authConfig, false);
        } else {
          updateData.authConfig = encryptApiKey(validatedData.authConfig);
        }
      } catch (encError) {
        console.error('Failed to encrypt authConfig:', encError);
        return NextResponse.json(
          { error: 'Failed to encrypt auth configuration' },
          { status: 500, headers: corsHeaders(request) }
        );
      }
    } else {
      // authConfig provided but effectiveAuthType is 'none' — store it only
      // if authType isn't being explicitly cleared to 'none' at the same time
      if (validatedData.authType !== 'none') {
        try {
          updateData.authConfig = encryptApiKey(validatedData.authConfig);
        } catch (encError) {
          console.error('Failed to encrypt authConfig:', encError);
          return NextResponse.json(
            { error: 'Failed to encrypt auth configuration' },
            { status: 500, headers: corsHeaders(request) }
          );
        }
      }
    }

    // What was found with the old key, address or headers says nothing about the new ones: the page shows "not checked" until a Test or a use
    const headersChanged =
      validatedData.headers !== undefined && JSON.stringify(Object.entries(validatedData.headers).sort()) !== JSON.stringify(Object.entries((existing.headers as Record<string, string> | null) ?? {}).sort());
    // Taking the saved key or sign-in out counts too: what worked with it says nothing now
    const cleared = validatedData.authConfig === null && !!existing.authConfig;
    const movedOrSignInChanged = moved || (validatedData.authType !== undefined && validatedData.authType !== existing.authType);
    const reset = { lastTestResult: Prisma.DbNull, lastTestedAt: null, lastWorkedAt: null };
    const reconnect = cleared || movedOrSignInChanged || headersChanged || (effectiveAuthType !== 'oauth' && !!validatedData.authConfig);
    if (reconnect) Object.assign(updateData, reset);

    let updated;
    if (oauth && oauth.from !== null) {
      // The merge started from the stored config as it was read, tokens included. A token
      // refresh can store a new pair in the meantime (the bots poll this connection), and an
      // unguarded write would put the old, possibly already spent, tokens back. So the write
      // only lands if the stored config is still the one merged from; otherwise the save is
      // merged again onto what is there now (#193 review).
      let saved = false;
      for (let attempt = 0; attempt < SAVE_ATTEMPTS; attempt += 1) {
        const result = await prisma.botMcpServer.updateMany({
          where: { id: serverId, authConfig: oauth.from, serverUrl: existing.serverUrl },
          data: { ...updateData, authConfig: oauth.authConfig, ...(oauth.newTokens ? reset : {}) },
        });
        if (result.count === 1) {
          saved = true;
          break;
        }
        const current = await prisma.botMcpServer.findUnique({
          where: { id: serverId },
          select: { authType: true, authConfig: true, serverUrl: true },
        });
        if (!current?.authConfig || current.authType !== 'oauth' || current.serverUrl !== existing.serverUrl) break;
        oauth = mergeOAuthConfig(current.authConfig, validatedData.authConfig ?? '{}', moved);
      }
      if (!saved) {
        return NextResponse.json(
          { error: 'This connection was changed while it was being saved. Reload it and try again.' },
          { status: 409, headers: corsHeaders(request) }
        );
      }
      updated = await prisma.botMcpServer.findUnique({ where: { id: serverId } });
      if (!updated) {
        return NextResponse.json({ error: 'App not found' }, { status: 404, headers: corsHeaders(request) });
      }
    } else {
      if (oauth) {
        updateData.authConfig = oauth.authConfig;
        if (oauth.newTokens) Object.assign(updateData, reset);
      }
      // A key or extra headers were typed for the address as it was read here: an address another save has put in its place
      // since never gets them
      const guarded = !!validatedData.authConfig || validatedData.headers !== undefined;
      try {
        updated = await prisma.botMcpServer.update({
          where: { id: serverId, ...(guarded ? { serverUrl: existing.serverUrl } : {}) },
          data: updateData,
        });
      } catch (error) {
        if (!guarded || (error as { code?: string }).code !== 'P2025') throw error;
        return NextResponse.json(
          { error: 'This App was changed while it was being saved. Reload it and try again.' },
          { status: 409, headers: corsHeaders(request) }
        );
      }
    }

    // A new key or token is a new connection: remember who made it and clear a lost sign-in at once (game #1819). So is
    // pointing the tool at another address or turning its sign-in off: what failed was the old one. A save that only
    // changes settings (a name, headers, an OAuth scope) keeps the connection, so it is not one.
    if (reconnect || oauth?.newTokens) {
      await markToolReconnected(serverId, userId);
    }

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