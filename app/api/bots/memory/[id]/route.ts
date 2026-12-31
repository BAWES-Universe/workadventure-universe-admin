import { NextRequest, NextResponse } from 'next/server';
import { prisma } from '@/lib/db';
import { requireServiceToken, validateServiceToken } from '@/lib/service-tokens';
import { botContentReadDenied } from '@/lib/access-scope';
import { corsHeaders } from '@/lib/cors';
import { accountForSave, adoptEmailRows, botServerAsker, forgetsHeardOf, sameAccount, saveMemoryRow, takeItemForgets, withoutForgottenFor, withoutForgottenOne } from '@/lib/bot-memory-person';
import { dropForgottenFrom, forgetNotice, forgetsNotHeard, isBotHidden, memoryTally, takeForgets } from '@/lib/bot-privacy';
import { isPurged } from '@/lib/brick-purge';
import { storable } from '@/lib/storable-text';
import { isSetAsideId, matchesSavedIds, storedPlayerId } from '@/lib/player-id';
import { reportFailure } from '@/lib/report-failure';

export const runtime = 'nodejs';

/**
 * OPTIONS /api/bots/memory/:botId
 * Handle CORS preflight
 */
export async function OPTIONS(request: NextRequest) {
  return NextResponse.json({}, { headers: corsHeaders(request) });
}

/**
 * GET /api/bots/memory/:botId
 * Return all memory entries for a bot (for restore on startup).
 *
 * Auth: BOT_SERVICE_TOKEN (the bot server), or ADMIN_API_TOKEN / super admin session. The latter two get only the tally
 * for a bot that hides its conversations.
 *
 * Query params (optional):
 * - userUuid: return only memory for this user
 *
 * Response: { memories: [...] } — same shape as POST accepts (read instead of write).
 * Returns 200 with { memories: [] } when bot has no memories.
 */
export async function GET(
  request: NextRequest,
  { params }: { params: Promise<{ id: string }> }
) {
  const arrived = performance.now();
  try {
    const isServiceToken = validateServiceToken(request);
    const { id: botId } = await params;
    if (!isServiceToken) {
      const denied = await botContentReadDenied(request, botId, corsHeaders(request));
      if (denied) return denied;
      // Hide bot conversations (#435): whoever is not the bot server gets the tally, never the contents: a person,
      // a super admin, and the deployment admin token alike (#444). The bot server reads everything back with its
      // own service token.
      if (await isBotHidden(botId)) {
        return NextResponse.json({ memories: [], private: true, ...(await memoryTally(botId)) }, { status: 200, headers: corsHeaders(request) });
      }
    }
    const { searchParams } = new URL(request.url);
    const userUuidFilter = searchParams.get('userUuid');

    const where: { botId: string; userUuid?: string | { in: string[] } } = { botId };
    if (userUuidFilter) {
      // Asked for by email, they are found under the saved id too
      const stored = storedPlayerId(userUuidFilter);
      where.userUuid = stored === userUuidFilter ? userUuidFilter : { in: [userUuidFilter, stored] };
    }
    // Before the rows are read, so what they hold is as of `heard`: a Forget after this look is told the next time
    const from = isServiceToken ? forgetsHeardOf(searchParams.get('forgetsHeard'), searchParams.get('forgetsHeldMs'), arrived) : undefined;
    const numbered = from ? await forgetsNotHeard(botId, await botServerAsker(botId, matchesSavedIds(request)), from) : undefined;

    // A restore that fails would have the bot server start everybody afresh, so this one answers from what is there
    if (isServiceToken) await adoptEmailRows(botId).catch((error: unknown) => {
      console.error('Error moving earlier memory to the saved id:', error instanceof Error ? error.message : 'unknown');
      reportFailure('api/bots/memory/[id]', 'Error moving earlier memory to the saved id', error);
    });

    const rows = await prisma.botsMemory.findMany({
      where,
      orderBy: { updatedAt: 'desc' },
      include: { user: { select: { uuid: true, email: true } } },
    });

    // A row kept as history is shown to people, never handed to a bot server: it would come back as a second person
    const inUse = isServiceToken ? rows.filter((row) => !isSetAsideId(row.userUuid)) : rows;
    const restored = inUse.map((row) => {
      const rawEmotions = (row.emotions as Record<string, unknown> | null) || {};
      const lastEmotionMs = row.lastEmotionUpdate
        ? row.lastEmotionUpdate.getTime()
        : undefined;
      const emotions =
        Object.keys(rawEmotions).length > 0 || lastEmotionMs !== undefined
          ? { ...rawEmotions, ...(lastEmotionMs !== undefined && { lastEmotionUpdate: lastEmotionMs }) }
          : null;

      return {
        userUuid: row.userUuid,
        userId: row.userId ?? null,
        userName: row.userName ?? null,
        isGuest: row.isGuest,
        memories: row.memories ?? null,
        emotions,
      };
    });

    // What a person forgot stays gone, also in a row that was restored with it still in (game #2003). Taken out while each
    // row still has its own id, which is what a Forget written by the release before names
    const filtered = await withoutForgottenFor(botId, restored);
    // The bot server gets one row for each person: the release before this one may have saved somebody under their email
    // again while this one was going out (#505). The newest, with what only the other one holds
    const people = new Map<string, (typeof filtered)[number]>();
    for (const memory of isServiceToken ? filtered : []) {
      const userUuid = storedPlayerId(memory.userUuid);
      const newer = people.get(userUuid);
      people.set(
        userUuid,
        newer
          ? !sameAccount(newer, memory)
            ? newer
            : { ...newer, userId: newer.userId ?? memory.userId, userName: newer.userName ?? memory.userName, memories: newer.memories ?? memory.memories, emotions: newer.emotions ?? memory.emotions }
          : { ...memory, userUuid },
      );
    }
    const kept = isServiceToken ? [...people.values()] : filtered;
    // A bot server from before #505 looks an account up by the address or own id it knows them by: hand that back to that
    // bot server alone, so it still finds what it saved and does not write a fresh memory over it. One that matches saved
    // ids gets the saved id, the same one a Forget names
    const named = new Map(
      rows.flatMap((row) => {
        const known = [row.user?.email, row.user?.uuid].find((ref) => ref && ref !== row.userUuid && storedPlayerId(ref) === row.userUuid);
        return known ? [[row.userUuid, known] as const] : [];
      }),
    );
    const memories = isServiceToken && !matchesSavedIds(request) ? kept.map((memory) => ({ ...memory, userUuid: named.get(memory.userUuid) ?? memory.userUuid })) : kept;

    return NextResponse.json(
      { memories, ...(numbered ? { forgetsHeard: numbered.heard, ...(numbered.forget ? { forget: numbered.forget } : {}) } : {}) },
      { status: 200, headers: corsHeaders(request) }
    );
  } catch (error: unknown) {
    if (error instanceof Error && error.message?.includes('Unauthorized')) {
      return NextResponse.json(
        { error: 'Unauthorized', details: 'Invalid or missing token' },
        { status: 401, headers: corsHeaders(request) }
      );
    }
    console.error('Error in GET /api/bots/memory/:botId:', error);
    reportFailure('api/bots/memory/[id]', 'Error in GET /api/bots/memory/:botId', error);
    return NextResponse.json(
      { error: 'Internal server error' },
      { status: 500, headers: corsHeaders(request) }
    );
  }
}

/**
 * POST /api/bots/memory/:botId
 * Enhanced memory save - supports immediate emotion saves and full memory storage
 * 
 * Auth: BOT_SERVICE_TOKEN
 * 
 * Request body:
 * {
 *   "memories": [...],  // Array of memory entries (for periodic saves)
 *   "memory" | "memories" | "memoryData": {...},  // Full memory object (for immediate saves)
 *   "emotions": {...},  // Emotion data
 *   "timestamp": 1704067200000,
 *   "saveType": "immediate" | "periodic"  // Metadata only - full memory is always stored when provided
 * }
 * 
 * Note: saveType is metadata for logging/analytics. The full memory_data JSONB is always
 * stored when provided, regardless of saveType value.
 */
export async function POST(
  request: NextRequest,
  { params }: { params: Promise<{ id: string }> }
) {
  // Before anything is awaited: a whole Forget reported from here on still holds for this save (saveMemoryRow), also one
  // reported while the body was still coming in
  const arrived = performance.now();
  try {
    requireServiceToken(request);

    const { id: botId } = await params;
    // One character the database refuses would otherwise fail every save of this person for as long as the line is kept
    const body = storable(await request.json());

    const {
      memories,
      timestamp,
      saveType = 'periodic', // Default to periodic for backward compatibility
    } = body;

    // Both immediate and periodic saves can include full memory data
    // saveType is just metadata - we always store full memory when provided
    if (!memories && !body.emotions) {
      return NextResponse.json(
        { error: 'memories or emotions required' },
        { status: 400, headers: corsHeaders(request) }
      );
    }

    // Validate that memories array has userUuid if provided
    if (memories && Array.isArray(memories)) {
      for (const memory of memories) {
        if (!memory.userUuid) {
          return NextResponse.json(
            { error: 'userUuid is required for each memory entry' },
            { status: 400, headers: corsHeaders(request) }
          );
        }
      }
    }

    // Validate userUuid for immediate emotion updates
    if (saveType === 'immediate' && body.emotions && !body.userUuid) {
      return NextResponse.json(
        { error: 'userUuid is required for immediate emotion updates' },
        { status: 400, headers: corsHeaders(request) }
      );
    }

    // A Brick that was deleted for good keeps nothing, and nothing a bot server still holds for it is written back (audit F08). The save is
    // answered as done, so the bot server does not try it again.
    if (await isPurged(botId)) {
      return NextResponse.json({ status: 'saved', saveType, gone: true }, { headers: corsHeaders(request) });
    }

    // What the release before #505 wrote under an email is moved first, so a save that carries only a part keeps the rest
    await adoptEmailRows(botId);

    // Saved under an id that is never their email (#505); `sentAs` finds their account
    const sent = (Array.isArray(memories) ? memories : []).map((memory: any) => ({ ...memory, sentAs: memory.userUuid, userUuid: storedPlayerId(String(memory.userUuid)) }));

    // People the owner asked the bot to forget (#435): their entries are not saved, and the bot server is told to drop
    // them from what it keeps in memory. A bot that nobody asked to forget anything has no rows here, so this changes
    // nothing for it. If the rows cannot be read, the save fails and the bot server tries again, rather than saving
    // someone who should be forgotten.
    const forgetting = await takeForgets(botId);
    const forgets = (userUuid: unknown) => forgetting.everyone || (typeof userUuid === 'string' && forgetting.userUuids.has(userUuid));

    // Process each memory entry
    // What a person forgot one thing at a time is taken out of what is saved (game #2003): the bot server may still hold it
    const memoryEntries = await withoutForgottenFor(
      botId,
      sent.filter((memory) => !forgets(memory.sentAs) && !forgets(memory.userUuid)),
    );
    
    // Awaited: "saved" is answered only once it is written, so the bot server keeps what failed and sends it again, and its
    // next save cannot be overtaken by this one. A failure answers as an error, which the bot server retries.
    const written: string[] = [];
    // What became of each numbered save, under the id the bot server sent: `stored` is the newer number it lost to
    const rows: Array<{ userUuid: string; revision: number; committed: boolean; stored?: number }> = [];
    // What it had heard of the Forgets when it made what it sends: one reported since holds against this save
    const from = forgetsHeardOf(body.forgetsHeard, body.forgetsHeldMs, arrived);
    const report = (userUuid: unknown, data: unknown, committed: boolean, stored?: number) => {
      const revision = (data as { revision?: unknown } | null | undefined)?.revision;
      if (typeof revision === 'number') rows.push({ userUuid: String(userUuid), revision, committed, ...(stored !== undefined ? { stored } : {}) });
    };
    // An immediate save says how one person feels at the top and may carry their numbered copy in the list too: the two are
    // written together, or the second write is refused as a different copy under the same number
    const urgent = saveType === 'immediate' && body.emotions && body.userUuid ? body : undefined;
    try {
      for (const entry of memoryEntries) {
        const memory =
          urgent && entry.sentAs === urgent.userUuid && typeof entry.memories?.revision === 'number'
            ? {
                ...entry,
                emotions: urgent.emotions,
                lastEmotionUpdate: Date.now(),
                userId: entry.userId || urgent.userId,
                userName: entry.userName || urgent.userName,
                isGuest: entry.isGuest ?? urgent.isGuest,
              }
            : entry;
        const {
          userUuid,      // REQUIRED - WorkAdventure UUID
          sentAs,        // The id as the bot server sent it
          userId,        // Optional - User.id if authenticated
          userName,      // Optional - Display name
          isGuest,       // Optional - true if not authenticated
          isLogged,      // Alternative field from bot server
          memories: memoryData,
          emotions,
          lastEmotionUpdate,
        } = memory;

        if (!userUuid) {
          console.warn('Skipping memory entry without userUuid');
          continue; // Skip invalid entries
        }

        // Purged while this save was running: nothing more is written
        if (await isPurged(botId)) break;

        // Determine if user is logged in
        const userIsLogged = isGuest === false || isLogged === true;

        // Try to match userUuid to User table
        let finalUserId: string | null = userId || null;
        let finalIsGuest = true;

        // Check if userUuid looks like an email
        const isEmail = sentAs.includes('@');

        // Only try to match if user is logged in (isGuest = false) OR if userUuid is an email
        // (emails are always from authenticated users, even if isGuest flag is wrong)
        if (!isGuest || isEmail) {
          try {
            let user = null;
            
            if (isEmail) {
              // OIDC case: Look up by email
              user = await prisma.user.findUnique({
                where: { email: sentAs },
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
                  console.warn('User UUID not found in database, treating as guest');
                }
              }
            }
          } catch (err) {
            // Database error during lookup - log but continue as guest
            // The kind of failure only: a database error can quote what was looked up
            console.error('Error looking up user:', err instanceof Error ? err.name : 'unknown', (err as { code?: string } | null)?.code ?? '');
            reportFailure('api/bots/memory/[id]', 'Error looking up user', err);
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

        // Always store userUuid (even for guests with no match)
        // This allows us to track ephemeral guest sessions
        // Under the lock every Forget takes, taking out what was forgotten as it is now (game #2003)
        let newer: number | undefined;
        const saved = await saveMemoryRow(botId, userUuid, memoryData, async (tx, clean) => {
          const account = await accountForSave(tx, botId, userUuid, finalUserId);
          const row = await tx.botsMemory.upsert({
            where: {
              botId_userUuid: {
                botId: botId,
                userUuid: userUuid,
              },
            },
            update: {
              userId: account,
              userName: userName || undefined,
              isGuest: finalIsGuest,
              memories: (clean as typeof memoryData) || undefined,
              emotions: emotions || undefined,
              lastEmotionUpdate: lastEmotionUpdate ? new Date(lastEmotionUpdate) : undefined,
              updatedAt: new Date(),
            },
            create: {
              botId,
              userUuid,
              userId: account ?? null,
              userName: userName || null,
              isGuest: finalIsGuest,
              memories: (clean as typeof memoryData) || null,
              emotions: emotions || null,
              lastEmotionUpdate: lastEmotionUpdate ? new Date(lastEmotionUpdate) : null,
            },
          });
          return row;
        }, arrived, (stored) => (newer = stored), emotions, from, finalUserId, { userName, isGuest: finalIsGuest, lastEmotionUpdate: lastEmotionUpdate ? new Date(lastEmotionUpdate) : undefined });
        // Purged while this save was running: nothing was written, and nothing more is
        if (saved === null) break;
        if (saved !== false) written.push(userUuid);
        report(sentAs, memoryData, saved !== false, newer);
      }

      // Handle immediate emotion updates (if emotions provided directly)
      // IMPORTANT: Always store full memory data when provided, regardless of saveType
      // saveType is just metadata for logging/analytics, not a signal to skip storing full memory
      const storedUuid = body.userUuid ? storedPlayerId(String(body.userUuid)) : '';
      if (saveType === 'immediate' && body.emotions && body.userUuid && !forgets(body.userUuid) && !forgets(storedUuid)) {
        // Try to match userUuid to User table
        let finalUserId: string | null = body.userId || null;
        let finalIsGuest = true;

        // Check if userUuid looks like an email
        const isEmail = body.userUuid.includes('@');

        // Only try to match if user is logged in (isGuest = false) OR if userUuid is an email
        // (emails are always from authenticated users, even if isGuest flag is wrong)
        if (body.isGuest === false || isEmail) {
          try {
            let user = null;
            
            if (isEmail) {
              // OIDC case: Look up by email
              user = await prisma.user.findUnique({
                where: { email: body.userUuid },
                select: { id: true, uuid: true },
              });
            } else {
              // Normal case: Look up by UUID
              user = await prisma.user.findUnique({
                where: { uuid: body.userUuid },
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
                  console.warn('User UUID not found in database, treating as guest');
                }
              }
            }
          } catch (err) {
            // Database error during lookup - log but continue as guest
            // The kind of failure only: a database error can quote what was looked up
            console.error('Error looking up user:', err instanceof Error ? err.name : 'unknown', (err as { code?: string } | null)?.code ?? '');
            reportFailure('api/bots/memory/[id]', 'Error looking up user', err);
            finalIsGuest = true;
          }
        } else {
          // Guest user (isGuest = true and not an email) - no lookup needed
          finalIsGuest = true;
        }

        // If userId was explicitly provided, trust it (but still set isGuest correctly)
        if (body.userId) {
          finalUserId = body.userId;
          // If userId provided, user is authenticated
          if (!finalIsGuest) {
            // Already set to false above
          } else {
            // userId provided but lookup failed - trust the userId
            finalIsGuest = false;
          }
        }

        // Extract full memory data if provided (bot sends full memory object even with immediate saves)
        // Check for memory data in various possible formats:
        // 1. First check the memories array for matching userUuid (most common format)
        // 2. Then check top-level fields: body.memories, body.memory, body.memoryData
        let fullMemoryData = null;
        
        // Check memories array first (bot often sends full memory in array format)
        if (Array.isArray(memories) && memories.length > 0) {
          const matchingMemory = memories.find((m: any) => m.userUuid === body.userUuid);
          if (matchingMemory && matchingMemory.memories) {
            fullMemoryData = matchingMemory.memories;
          }
        }
        
        // Fallback to top-level fields if not found in array
        if (!fullMemoryData) {
          fullMemoryData = body.memories || body.memory || body.memoryData || null;
        }

        fullMemoryData = (await withoutForgottenOne(botId, storedUuid, fullMemoryData)) as typeof fullMemoryData;

        // Under the lock every Forget takes, taking out what was forgotten as it is now (game #2003)
        let newer: number | undefined;
        const savedNow = await saveMemoryRow(botId, storedUuid, fullMemoryData, async (tx, clean) => {
          const account = await accountForSave(tx, botId, storedUuid, finalUserId);
          const row = await tx.botsMemory.upsert({
            where: {
              botId_userUuid: {
                botId: botId,
                userUuid: storedUuid,
              },
            },
            update: {
              // Always update emotions when provided
              emotions: body.emotions,
              // Always update full memory data when provided (regardless of saveType)
              memories: clean !== null ? (clean as typeof fullMemoryData) : undefined,
              userId: account,
              userName: body.userName || undefined,
              isGuest: finalIsGuest,
              lastEmotionUpdate: new Date(),
              updatedAt: new Date(),
            },
            create: {
              botId,
              userUuid: storedUuid,
              userId: account ?? null,
              userName: body.userName || null,
              isGuest: finalIsGuest,
              // Store full memory data if provided, otherwise null
              memories: clean as typeof fullMemoryData,
              emotions: body.emotions,
              lastEmotionUpdate: new Date(),
            },
          });
          return row;
        }, arrived, (stored) => (newer = stored), body.emotions, from, finalUserId, { userName: body.userName, isGuest: finalIsGuest });
        if (savedNow !== null && savedNow !== false) written.push(storedUuid);
        if (savedNow !== null) report(body.userUuid, fullMemoryData, savedNow !== false, newer);
      }
    } finally {
      // A Forget pressed while this save was running (#495): the check above was made before the first person was
      // written, so take out what was just written for anyone forgotten since. A failure here is only logged: what was
      // written stays written.
      try {
        await dropForgottenFrom(botId, written);
      } catch (err) {
        console.error('Error checking for a Forget after a memory save:', err instanceof Error ? err.message : 'unknown');
        reportFailure('api/bots/memory/[id]', 'Error checking for a Forget after a memory save', err);
      }
    }

    // Only when someone asked the bot to forget: the people to drop from what it keeps in memory.
    // A bot server from before #505 knows some of these people by the email it sent them under
    // A mood save names its person at the top, with or without the list
    const named = [...sent.map((memory) => String(memory.sentAs)), ...(body.userUuid ? [String(body.userUuid)] : [])];
    const emails = new Map(named.filter((id) => storedPlayerId(id) !== id).map((id) => [storedPlayerId(id), id]));
    const asker = await botServerAsker(botId, matchesSavedIds(request), emails);
    // Looked at after the writes, so whatever refused one of them is in it
    const numbered = from ? await forgetsNotHeard(botId, asker, from) : undefined;
    const forget = numbered ? numbered.forget : forgetNotice(forgetting, asker);
    const forgetItems = await takeItemForgets(botId, asker);
    return NextResponse.json(
      {
        status: 'saved',
        saveType,
        // Also empty: a bot server counts a numbered save as taken only when its row here says so
        ...(rows.length > 0 || [...sent.map((memory) => memory.memories), urgent?.memories || urgent?.memory || urgent?.memoryData].some((data) => typeof data?.revision === 'number') ? { rows } : {}),
        ...(forget ? { forget } : {}),
        ...(numbered ? { forgetsHeard: numbered.heard } : {}),
        ...(forgetItems.length > 0 ? { forgetItems } : {}),
      },
      { headers: corsHeaders(request) }
    );
  } catch (error: any) {
    if (error.message === 'Unauthorized: Invalid service token') {
      return NextResponse.json(
        { error: 'Unauthorized' },
        { status: 401, headers: corsHeaders(request) }
      );
    }

    console.error('Error saving memory:', error);
    reportFailure('api/bots/memory/[id]', 'Error saving memory', error);
    return NextResponse.json(
      { error: 'Internal server error' },
      { status: 500, headers: corsHeaders(request) }
    );
  }
}
