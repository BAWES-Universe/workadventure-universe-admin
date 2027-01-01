import { NextRequest, NextResponse } from 'next/server';
import { testGitHub } from '@/lib/github/check';
import { testReadyMade } from '@/lib/app-adapter/ready-made';
import { prisma } from '@/lib/db';
import { getSessionUser } from '@/lib/auth-session';
import { canManageBotMcpServers } from '@/lib/bot-permissions';
import { managesConnection } from '@/lib/app-team-access';
import { ensureFreshOAuthConfig } from '@/lib/mcp/oauth-refresh';
import { checkMcpApp, type CheckedResult } from '@/lib/mcp/check-app';
import { credentialMatch, testRevision } from '@/lib/mcp/credential-stamp';
import { recordCheck, storedResult } from '@/lib/mcp/record-check';
import { corsHeaders } from '@/lib/cors';
import { WITH_CONNECTION, effectiveServer } from '@/lib/app-connections';

export const runtime = 'nodejs';

/**
 * OPTIONS /api/bots/:id/mcp-servers/:serverId/test
 * Handle CORS preflight
 */
export async function OPTIONS(request: NextRequest) {
  return NextResponse.json({}, { headers: corsHeaders(request) });
}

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
 * POST /api/bots/[id]/mcp-servers/[serverId]/test
 * Test an app: whether it answers, and whether it accepts what this App sends (lib/mcp/check-app.ts), with the stored
 * credentials (decrypted server-side only). What it finds is kept where the bot server keeps what it sees.
 * Gated by canManageBotMcpServers (room bot manager or super admin).
 */
export async function POST(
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

    // Fetch the MCP server record (includes encrypted authConfig)
    const row = await prisma.botMcpServer.findUnique({
      where: { id: serverId },
      include: WITH_CONNECTION,
    });

    if (!row || row.botId !== botId) {
      return NextResponse.json({ error: 'App not found' }, { status: 404, headers: corsHeaders(request) });
    }
    // An app with a key (game #2044) is not an app link: there is nothing here to connect to, and its key is checked only when it is typed or replaced
    if (row.connection?.kind === 'direct') {
      return NextResponse.json({ error: 'App not found' }, { status: 404, headers: corsHeaders(request) });
    }
    // An app lent by someone else, or a universe's own, is tested only by whoever manages the app itself: the test uses the lender's
    // sign-in and may renew their token. Same answer as the sign-in start (the admin token is a trusted internal call)
    if (!isAdminToken && row.connection && !(await managesConnection(userId!, row.connection))) {
      return NextResponse.json({ error: 'Forbidden' }, { status: 403, headers: corsHeaders(request) });
    }
    // A grant on a person's connection is tested with the connection's link and sign-in (game #2001); the result is the Brick's
    const server = effectiveServer(row);

    const revision = testRevision(server);
    const requested = request.headers.get('x-mcp-test-revision');
    if (requested && requested !== revision) {
      return NextResponse.json({ stale: true }, { status: 409, headers: corsHeaders(request) });
    }

    // Renew the access token before testing (#187). A connection whose token has
    // expired is tested — and reported — on a live token, and a connection that
    // cannot be renewed reports that, instead of failing with a bare 401 that says
    // nothing about the fix.
    const startedAt = new Date();
    let authConfigForTest = server.authConfig;
    let reconnectReason: string | null = null;
    if (server.authType === 'oauth' && server.authConfig) {
      const outcome = await ensureFreshOAuthConfig({
        serverId,
        connectionId: server.connectionId,
        authConfig: server.authConfig,
        serverUrl: server.serverUrl,
      });
      if (outcome.authConfig) authConfigForTest = outcome.authConfig;
      if (outcome.status === 'reconnect_required') {
        reconnectReason = outcome.reason ?? 'the stored credentials are no longer usable';
      }
    }

    const result: CheckedResult = row.connection?.source === 'ready_made'
      ? // A ready-made app's link needs the provider key, which only Orbit holds: tested through the adapter
        await testReadyMade(row.connection)
      : row.connection?.source === 'github'
      ? // A person's GitHub is answered by Orbit itself, with their own token (game #2041)
        await testGitHub(row.connection.id)
      : reconnectReason
      ? {
          success: false as const,
          toolCount: 0,
          toolNames: [] as string[],
          error: `Reconnect required: ${reconnectReason}`,
        }
      : await checkMcpApp({
          serverUrl: server.serverUrl,
          authType: server.authType,
          authConfig: authConfigForTest,
          headers: server.headers as Record<string, string> | null,
          keyHeader: server.keyHeader,
        });

    // A refresh may have renewed the same sign-in. Check its identity, then pin every write to the exact
    // configuration just read, including the grant's connection. A later reconnect or a newer Test wins.
    const again = await prisma.botMcpServer.findUnique({ where: { id: serverId }, include: WITH_CONNECTION }).catch((dbError) => {
      console.error('Failed to read the app again after its test:', dbError);
      return undefined;
    });
    let current = false;
    if (again && testRevision(effectiveServer(again)) === revision) {
      const match = credentialMatch(again);
      try {
        const saved = await prisma.botMcpServer.updateMany({
          where: { ...match.server, OR: [{ lastTestedAt: null }, { lastTestedAt: { lte: startedAt } }] },
          data: { lastTestedAt: startedAt, lastTestResult: { ...storedResult(result), testRevision: revision } },
        });
        current = saved.count === 1;
      } catch (dbError) {
        // The page can still use this answer after checking the revision on its own fresh read.
        console.error('Failed to persist MCP test result:', dbError);
        current = true;
      }
      if (current) await recordCheck(botId, serverId, result, startedAt, match);
    }

    // The field shapes are for the owner's "what others may ask for" page only (lib/app-share-owner.ts), not for this answer
    // `testedAt` lets the page show this answer even where it could not be kept; not for what was replaced meanwhile
    return NextResponse.json(
      { ...result, tools: undefined, probe: undefined, called: undefined, refusedOnCall: undefined, refusedAtDoor: undefined, onCall: undefined, ...(current ? { testedAt: startedAt.toISOString(), testRevision: revision } : {}) },
      { headers: corsHeaders(request) }
    );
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
    console.error('Error testing MCP server connection:', error);
    return NextResponse.json(
      { success: false, toolCount: 0, toolNames: [], error: 'Internal server error' },
      { status: 500, headers: corsHeaders(request) }
    );
  }
}
