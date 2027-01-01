import { NextRequest, NextResponse } from 'next/server';
import { z } from 'zod';
import * as Sentry from '@sentry/nextjs';
import { Prisma } from '@prisma/client';
import { prisma } from '@/lib/db';
import { getSessionUser } from '@/lib/auth-session';
import { canManageBotMcpServers } from '@/lib/bot-permissions';
import { corsHeaders } from '@/lib/cors';
import { decryptApiKey, encryptApiKey } from '@/lib/encryption';
import { unsendableCharacter, unsendableMessage } from '@/lib/mcp/header-text';
import { keyHeaderFor, keyHeaderProblem, suggestedKeyHeader, withoutHeader } from '@/lib/mcp/key-header';
import { KEY_SAVE_LIMIT_MS } from '@/lib/mcp/test-result';
import { checkMcpApp, didNotAnswer } from '@/lib/mcp/check-app';
import { recordCheck, storedResult } from '@/lib/mcp/record-check';
import { markToolReconnected } from '@/lib/tool-signin';

export const runtime = 'nodejs';

export async function OPTIONS(request: NextRequest) {
  return NextResponse.json({}, { headers: corsHeaders(request) });
}

const json = (request: NextRequest, body: unknown, status = 200) => NextResponse.json(body, { status, headers: corsHeaders(request) });

const bodySchema = z.object({
  // Empty keeps the saved key: only the header name is changed
  key: z.string().trim().max(10_000).optional(),
  header: z.string().trim().max(200).optional(),
});

/**
 * POST /api/bots/:id/mcp-servers/:serverId/key
 * Replace the key (or token) of a Brick's own app, checked before it is saved. Body: { key?: string, header?: string }.
 * A key the app refuses, or answers with an error, is not saved, so the one in use stays. One that cannot be checked (the app lists
 * its tools to anyone, or does not answer) is saved and said to be unchecked.
 * Answers { saved, check?, success, toolCount, error?, status?, errorBody? }; 409 for an app lent to the Brick (it is changed on its
 * own page) or one changed while this ran.
 */
export async function POST(request: NextRequest, { params }: { params: Promise<{ id: string; serverId: string }> }) {
  const received = Date.now();
  try {
    const { id: botId, serverId } = await params;

    const sessionUser = await getSessionUser(request);
    const userId = sessionUser?.id ?? null;
    if (!userId) {
      const token = request.headers.get('authorization')?.replace(/^Bearer\s+/i, '').trim();
      const expected = process.env.ADMIN_API_TOKEN;
      if (!token || !expected || token !== expected) return json(request, { error: 'Unauthorized' }, 401);
    } else {
      const bot = await prisma.bot.findUnique({ where: { id: botId }, select: { id: true, createdById: true, roomId: true, ownerId: true, deletedAt: true } });
      if (!bot) return json(request, { error: 'Brick not found' }, 404);
      const actor = await prisma.user.findUnique({ where: { id: userId }, select: { email: true } });
      if (!(await canManageBotMcpServers(userId, actor?.email ?? null, bot))) return json(request, { error: 'Forbidden' }, 403);
    }

    const parsed = bodySchema.safeParse(await request.json().catch(() => null));
    if (!parsed.success) return json(request, { error: 'Invalid request data' }, 400);

    const row = await prisma.botMcpServer.findUnique({ where: { id: serverId } });
    if (!row || row.botId !== botId) return json(request, { error: 'App not found' }, 404);
    if (row.connectionId) return json(request, { error: 'This app is changed on its own page in Apps, for every Brick that uses it' }, 409);
    if (row.authType !== 'api-key' && row.authType !== 'bearer') return json(request, { error: 'This app has no key to replace' }, 400);

    // A key is not sent over a connection that others on the way can read
    if (!URL.canParse(row.serverUrl) || new URL(row.serverUrl).protocol !== 'https:') {
      return json(request, { error: 'This App’s address doesn’t start with https://, so a key can’t be sent to it.', code: 'needs-https' }, 400);
    }

    const key = parsed.data.key || null;
    if (key) {
      const bad = unsendableCharacter(key);
      if (bad) return json(request, { error: unsendableMessage(row.authType === 'bearer' ? 'the access token' : 'the key', bad) }, 400);
    }
    if (!key && !row.authConfig) return json(request, { error: 'Paste the key first' }, 400);

    // A bearer token always goes as Authorization: only an API key has a header name to choose
    const current = keyHeaderFor(row.serverUrl, row.keyHeader);
    const header = row.authType === 'api-key' ? parsed.data.header || current : null;
    if (header) {
      const problem = keyHeaderProblem(header);
      if (problem) return json(request, { error: problem }, 400);
    }
    const headerChanged = header !== null && header.toLowerCase() !== current.toLowerCase();
    const changed = !!key || headerChanged;

    const saved = row.headers as Record<string, string> | null;
    // An extra header of the key's name would be sent in its place: saving the key here replaces it. One under the name the key
    // had until now can hold the old key, so it goes too
    const headers = changed && header ? withoutHeader(withoutHeader(saved, header), headerChanged ? current : header) : saved;
    // Written only when one was really taken out
    const removed = Object.keys(headers ?? {}).length !== Object.keys(saved ?? {}).length;
    // The address's own name is not stored, so it keeps following the address
    const keyHeader = header === null ? row.keyHeader : header === suggestedKeyHeader(row.serverUrl) ? null : header;
    const authConfig = key ? encryptApiKey(key) : row.authConfig;

    // Fails early, with words, when the saved key cannot be read any more
    if (!key && authConfig) {
      try {
        decryptApiKey(authConfig);
      } catch {
        return json(request, { error: 'The saved key can’t be read any more. Paste it again.' }, 400);
      }
    }

    const result = await checkMcpApp({ serverUrl: row.serverUrl, authType: row.authType, authConfig, headers, keyHeader });
    const answer = {
      check: result.check,
      success: result.success,
      toolCount: result.toolCount,
      error: result.error ?? null,
      status: result.status ?? null,
      errorBody: result.errorBody ?? null,
    };
    // Refused, or the app answered with an error that may be about the key: the one in use stays, as it cannot be read back.
    // Only an app that did not answer at all has a new key saved unchecked.
    if (changed && (result.check === 'refused' || (!result.success && !didNotAnswer(result)))) return json(request, { saved: false, ...answer });

    // A check that ran this long writes nothing: the page that asked may already have been told it was not saved
    if (changed && Date.now() - received >= KEY_SAVE_LIMIT_MS) return json(request, { ...answer, saved: false, success: false });

    // Written with the key itself: from here on, what was seen of the one before it is old news, even if the rest below is cut off
    const savedAt = new Date();
    const written = await prisma.botMcpServer.updateMany({
      // Extra headers saved while the key was being checked were not part of the check
      where: { id: serverId, botId, serverUrl: row.serverUrl, authType: row.authType, authConfig: row.authConfig, keyHeader: row.keyHeader, headers: { equals: saved ?? Prisma.AnyNull } },
      data: { authConfig, keyHeader, ...(removed ? { headers: headers ?? {} } : {}), ...(changed ? { reconnectedAt: savedAt, lastWorkedAt: null } : {}) },
    });
    if (written.count !== 1) return json(request, { error: 'This App was changed while it was being saved. Reload it and try again.' }, 409);
    if (changed) await markToolReconnected(serverId, userId, savedAt);
    // Dated just after this key was saved, so a key saved after it is newer than all of this
    await recordCheck(botId, serverId, result, new Date(savedAt.getTime() + 1));
    // Kept only while this key is still the one saved
    // The key is saved by now: a failure to keep what the check found is not a failure to save it
    await prisma.botMcpServer
      .updateMany({ where: { id: serverId, botId, serverUrl: row.serverUrl, authConfig, keyHeader }, data: { lastTestedAt: new Date(), lastTestResult: storedResult(result) } })
      .catch((error) => {
        Sentry.captureException(error, { tags: { area: 'tool-signin' } });
        console.error('[ToolSignIn] Could not keep what the check of a new key found:', error instanceof Error ? error.message : 'unknown');
      });

    return json(request, { saved: true, ...answer });
  } catch (error) {
    Sentry.captureException(error, { tags: { area: 'tool-signin' } });
    console.error('Error replacing an app key:', error instanceof Error ? error.message : 'unknown');
    return json(request, { error: 'Internal server error' }, 500);
  }
}
