import * as Sentry from '@sentry/nextjs';
import { prisma } from '@/lib/db';
import { noteToolWorked, reportToolSignIn } from '@/lib/tool-signin';
import { didNotAnswer, type CheckedResult } from '@/lib/mcp/check-app';

/** A Test's answer as it is kept on the row (`lastTestResult`). The page reads it back through lib/mcp/app-status.ts. */
export function storedResult(result: CheckedResult) {
  return {
    success: result.success,
    toolCount: result.toolCount,
    toolNames: result.toolNames,
    ...(result.incomplete ? { incomplete: true } : {}),
    ...(result.note ? { note: result.note } : {}),
    ...(result.check ? { check: result.check } : {}),
    error: result.error || null,
    // Captured from the failure path (#186) so a stored result names the cause instead of only the status text
    status: result.status ?? null,
    statusText: result.statusText ?? null,
    errorCode: result.errorCode ?? null,
    wwwAuthenticate: result.wwwAuthenticate ?? null,
    errorBody: result.errorBody ?? null,
    // Judged on the whole answer, of which only the beginning is kept: the page reads this and does not judge the beginning again
    ...(typeof result.downOnly === 'boolean' ? { downOnly: result.downOnly } : {}),
  };
}

/**
 * What a Test found goes into the same state the bot server writes (lib/tool-signin.ts), so a page never says two things: accepted
 * clears a lost sign-in, refused marks one (and tells the person who connected it), an answer of any kind ends "didn't answer".
 * `startedAt` is when the Test began: anything seen after that is newer and stays. Never throws: the Test itself has finished.
 */
export async function recordCheck(botId: string, serverId: string, result: CheckedResult, startedAt: Date): Promise<void> {
  try {
    if (result.check === 'accepted' && result.proof === 'call') {
      await noteToolWorked(botId, serverId, startedAt, undefined, true);
    } else if (result.check === 'accepted') {
      // Only the list: it clears what a list met, never a refusal met on a real call, and is not a moment the key was seen working
      await reportToolSignIn(botId, serverId, { state: 'ok', at: startedAt, acceptedTest: true });
    } else if (result.check === 'refused') {
      const status = result.status === 403 ? 403 : 401;
      // A list that opens to a refused call is met on a real call; one refused at the door is not
      await reportToolSignIn(botId, serverId, { state: 'expired', at: startedAt, status, onCall: !!result.onCall });
    } else if (result.success || (typeof result.status === 'number' && !didNotAnswer(result))) {
      // It answered (well, or with an error of its own), but nothing shows whether the key is accepted: only "didn't answer" is over
      const row = await prisma.botMcpServer.findFirst({ where: { id: serverId, botId }, select: { connectionId: true } });
      if (!row) return;
      const earlier = { noAnswerAt: { lte: startedAt } };
      if (row.connectionId) await prisma.appConnection.updateMany({ where: { id: row.connectionId, ...earlier }, data: { noAnswerAt: null } });
      else await prisma.botMcpServer.updateMany({ where: { id: serverId, botId, ...earlier }, data: { noAnswerAt: null } });
    }
  } catch (error) {
    Sentry.captureException(error, { tags: { area: 'tool-signin' } });
    console.error('[ToolSignIn] Could not record what the Test found:', error instanceof Error ? error.message : 'unknown');
  }
}
