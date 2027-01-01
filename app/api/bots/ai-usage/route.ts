import { randomUUID } from 'node:crypto';
import { NextRequest, NextResponse } from 'next/server';
import type { Prisma } from '@prisma/client';
import { prisma } from '@/lib/db';
import { requireServiceToken } from '@/lib/service-tokens';
import { UNIVERSE_AI_REF, resolveUniverseAiProvider } from '@/lib/universe-ai';
import { readUsagePriceFacts } from '@/lib/ai-usage-cost';
import { readUsageChannel, resolveUsagePerson } from '@/lib/usage-person';
import { recordModelCall, runCallEventId } from '@/lib/meter';
import { runOfBrick } from '@/lib/brick-items';
import { taskReportKey, workUsage } from '@/lib/brick-work-usage';
import { lockSpeech, SPEECH_LOCK } from '@/lib/speech-reserved';
import { lockReplies, readReplyId, readReportId, sentReportKey } from '@/lib/reply-places';

/**
 * POST /api/bots/ai-usage
 * Track AI usage (tokens, API calls, costs)
 * 
 * Auth: Service token only
 * A report with a `reportId` of its own, and work between Bricks, is "tracked" only once its row and its copy in the books are saved (else
 * 503, and the bot server sends it again). With a `reportId`, a look-up that failed is a report that failed too: nothing is written down as a
 * guess when the same report can come again, and a reply's row is written only under its lock. A report with neither, from an older bot
 * server, stays non-blocking.
 */
export async function POST(request: NextRequest) {
  let workCall = false;
  // Whether the answer waits until the report is saved
  let saveFirst = false;
  try {
    // Require service token
    requireServiceToken(request);

    const body = await request.json();
    const {
      botId,
      userId: talkedUserId = null,
      isGuest = null,
      channel = null,
      providerId: sentProviderId,
      tokensUsed = 0,
      apiCalls = 1,
      durationSeconds = null,
      cost = null,
      latency = null,
      error = false,
      timestamp = new Date(),
      greeting = false,
      imageRead = false,
      eventId: clientEventId = null,
      runId: sentRunId = null,
      replyId: sentReplyId = null,
      reportId: sentReportId = null,
    } = body;
    workCall = typeof sentRunId === 'string' && sentRunId.startsWith('work:');
    const reportId = readReportId(sentReportId);
    saveFirst = workCall || reportId !== null;

    // A bot on Universe AI is paid for by the provider that is the Default, so that is the row the usage belongs to
    let providerId = sentProviderId;
    if (!workCall && providerId === UNIVERSE_AI_REF) {
      providerId = (await resolveUniverseAiProvider())?.providerId;
    }

    // Validate required fields
    if (!botId || !providerId) {
      return NextResponse.json(
        { error: 'botId and providerId are required' },
        { status: 400 }
      );
    }

    // Verify provider exists
    const provider = await prisma.botsAiProvider.findUnique({
      where: { providerId },
    });

    if (!provider) {
      return NextResponse.json(
        { error: 'Provider not found' },
        { status: 404 }
      );
    }

    // What the reply cost and how that was worked out (game #1173). A bot server from before it sends only `cost`, and
    // that row stays an old estimate: its `cost` is kept and no price facts are filled in.
    const facts = readUsagePriceFacts(body);

    const task = readUsageChannel(channel) === 'task';
    // A card run is service work for its recorded owner. Never count it against a caller
    // named in the request, resolve a different default at report time or accept it as a greeting.
    const work = workCall && task && !imageRead && !greeting && apiCalls === 1
      ? await workUsage({ runId: sentRunId, eventId: clientEventId, botId, providerId, keyOwnerId: provider.ownerId })
      : null;
    if (workCall && !work) return NextResponse.json({ error: 'Invalid work report' }, { status: 400 });
    // Who talked, matched to their Orbit account so the bot page can name them (#491); a guest is only counted
    const talked = !work && typeof talkedUserId === 'string' && talkedUserId ? talkedUserId.slice(0, 255) : null;
    const named = work ? { personId: work.ownerId, guest: false } : await resolveUsagePerson(talked, isGuest);
    if (reportId && 'lookupFailed' in named && named.lookupFailed) throw new Error('Could not tell who this was for');
    // A look Universe AI's vision took at an image for this bot (game: the describe call): that person's Universe AI use, never a reply.
    // A bot server also marks it a greeting, so an Orbit from before this still keeps it out of every reply count; this one stores what it is
    const image = imageRead === true;

    // This report's own id, made here: every write of this report carries it, so a write that meets the row an earlier write of the same report
    // left (its commit went through and only the answer was lost) is told so by the database, exactly
    // A goal or task call the bot server names (its run and which call of it) has the same key every time it is reported, as it has one
    // event in the books: a report sent twice is one row and one reply used
    const namedCall = task && !work && !image && greeting !== true && typeof sentRunId === 'string' && sentRunId
      && typeof clientEventId === 'string' && clientEventId
      ? taskReportKey(botId, sentRunId.slice(0, 36), clientEventId.slice(0, 200))
      : null;
    // The bot server's id for the reply, the same one it asked the limits with: its place becomes this row, and the reply counts once
    const replyId = !task && !work && !image && greeting !== true ? readReplyId(sentReplyId) : null;
    // The bot server's id for this report: sent again until it is saved, it is the same row. Goal steps and work keep their own keys
    const onceKey = work?.reportKey ?? namedCall ?? (reportId ? sentReportKey(botId, reportId) : null);
    const reportKey = onceKey ?? randomUUID();
    let runUnread = false;
    const saving = (async () => {
      // A model call a goal or task made is the usage of whoever's goal or task it is (the Brick may have been handed on since it began), whoever the bot server names (it may name nobody), so it is
      // always counted in their window and against the share goals and tasks may use. Looked up here, with the write, so a failed lookup is
      // handled like any other failure of this report and never stops it: the row is still written, as the bot server named the person
      let person = named;
      // Every step of a goal or task counts in the window its try was let in
      let countedAt = work?.countedAt ?? null;
      if (task && !work) {
        try {
          const run = typeof sentRunId === 'string' && sentRunId
            ? await prisma.brickItemRun.findFirst({ where: { id: sentRunId.slice(0, 36), item: { botId } }, select: { countedAt: true, attempts: true, item: { select: { ownerId: true } } } })
            : null;
          // A step's id begins with its try. One of an earlier try counts by its own time, not in the window the latest was let in
          const stepTry = typeof clientEventId === 'string' ? /^(\d+)\./.exec(clientEventId)?.[1] : undefined;
          countedAt = run && !(stepTry && Number(stepTry) < run.attempts) ? run.countedAt : null;
          const ownerId = run?.item.ownerId ?? (await prisma.bot.findUnique({ where: { id: botId }, select: { ownerId: true } }))?.ownerId;
          if (ownerId) person = { personId: ownerId, guest: false };
        } catch (err) {
          if (reportId) throw err;
          console.error('Error looking up whose Brick made a task call:', err);
        }
      }
      const data = {
        botId,
        providerId,
        tokensUsed,
        apiCalls,
        durationSeconds,
        // A row with price facts leaves the old column empty, so an old estimate and a real price are never both on one row
        cost: facts ? null : cost !== null ? cost : null,
        ...(facts ?? {}),
        latency,
        error,
        timestamp: timestamp ? new Date(timestamp) : new Date(),
        // Who talked (as the bot server knows them) and whose key paid; the key's owner comes from the provider row, never from the request
        talkedUserId: talked,
        keyOwnerId: provider.ownerId ?? null,
        // Direct messages or nearby chat, and the person as Orbit knows them (#491, #1159 step 6)
        channel: readUsageChannel(channel),
        talkedPersonId: person.personId,
        talkedGuest: person.guest,
        // A greeting the bot made on its own: still the payer's usage, never counted against the person it greeted
        greeting: greeting === true && !image,
        // A look at an image (see above): Universe pays for it and it is the person's use, but it is never counted as a reply anywhere
        imageRead: image,
        // The run of a goal or task the call was made for (game #2002), kept only as the bot server's word for it
        brickRunId: work?.id ?? (typeof sentRunId === 'string' && sentRunId ? sentRunId.slice(0, 36) : null),
        reportKey,
        replyId,
        countedAt,
        again: false,
      };
      // A named call may have been taken by an Orbit from before it had a key of its own, which wrote its row under a random one.
      // The books know the call by its bot, run and call id. A row the books never got has only the report's figures, which a
      // report sent again repeats; a row the books hold under another call is that call's, not this one's
      const firstTaken = async (db: Pick<typeof prisma, 'botsAiUsage' | 'meterEvent'>) => {
        const eventId = runCallEventId(botId, data.brickRunId!, (clientEventId as string).slice(0, 200));
        const event = await db.meterEvent.findUnique({ where: { eventId }, select: { sourceRef: true } });
        const rowId = event?.sourceRef?.match(/^bots_ai_usage:(\d+)$/)?.[1];
        if (rowId) return db.botsAiUsage.findUnique({ where: { id: Number(rowId) } });
        if (!timestamp) return null;
        const alike = await db.botsAiUsage.findMany({
          where: {
            botId, channel: 'task', brickRunId: data.brickRunId, timestamp: data.timestamp,
            tokensUsed: data.tokensUsed, latency: data.latency,
            inputTokens: facts?.inputTokens ?? null, outputTokens: facts?.outputTokens ?? null, costMicros: facts?.costMicros ?? null,
          },
        });
        for (const row of alike) {
          if (row.reportKey?.startsWith('t-') || row.reportKey?.startsWith('w')) continue;
          if (!(await db.meterEvent.findFirst({ where: { sourceRef: `bots_ai_usage:${row.id}` }, select: { id: true } }))) return row;
        }
        return null;
      };
      const insert = async (db: Pick<typeof prisma, 'botsAiUsage' | 'meterEvent'>, row: typeof data = data) => {
        if (!onceKey) return db.botsAiUsage.create({ data: row });
        if (namedCall) {
          const first = await firstTaken(db);
          if (first) return first;
        }
        // ON CONFLICT avoids aborting the transaction if the same report arrived concurrently.
        // Read back the original figures so a replay always copies that same row to the meter.
        await db.botsAiUsage.createMany({ data: [row], skipDuplicates: true });
        return db.botsAiUsage.findUniqueOrThrow({ where: { reportKey } });
      };
      // The reply's place, as it is before this report: whose lock the write is made under, and when the reply was asked for
      const placeName = replyId ? { botId_replyId: { botId, replyId } } : null;
      let placeHeld: { personKey: string; guest: boolean } | null = null;
      if (placeName) {
        try {
          placeHeld = await prisma.replyPlace.findUnique({ where: placeName, select: { personKey: true, guest: true } });
        } catch (err) {
          if (reportId) throw err;
          console.error('Error looking up the place of a reply:', err);
        }
      }
      const lockKey = placeHeld?.personKey ?? (person.personId ? `person:${person.personId}` : talked ? `guest:${talked}` : null);
      const guestPool = (placeHeld?.guest ?? person.guest === true) ? botId : null;
      // A reply's row takes the reply's place: written and given up in one transaction, so it is never counted as both and never as neither
      const write = async (db: Prisma.TransactionClient) => {
        if (!placeName || !replyId) return insert(db);
        const place = await db.replyPlace.findUnique({ where: placeName });
        const note = place ? null : await db.voiceNoteTurn.findFirst({ where: { scope: 'bot', botId, clientTurnId: replyId }, select: { createdAt: true } });
        const askedAt = place?.askedAt ?? note?.createdAt ?? null;
        if (error === true) {
          // A try that failed counts nothing and leaves the place alone, as the reply may be written again. Its bot server gives the
          // place back when the turn ends with nothing made
          return insert(db, { ...data, countedAt: askedAt });
        }
        const first = await db.botsAiUsage.findFirst({ where: { botId, replyId, error: false, again: false }, select: { reportKey: true, countedAt: true } });
        // A further call of a reply already counted is written for what it cost, and is not counted again
        const row = await insert(db, { ...data, countedAt: askedAt ?? first?.countedAt ?? null, again: !!first && first.reportKey !== reportKey });
        if (place) await db.replyPlace.deleteMany({ where: { botId, replyId } });
        return row;
      };
      const locked = (speech: boolean) =>
        prisma.$transaction(async (tx) => {
          if (speech) await lockSpeech(tx);
          if (replyId && lockKey) await lockReplies(tx, lockKey, guestPool);
          return write(tx);
        }, SPEECH_LOCK);
      // A row that counts as a reply (not an error, not a greeting, not a look at an image) is written under the lock every voice note reservation counts under
      // (lib/voice-note-turns.ts): a reservation reads the notes on their way and then the replies used inside one hold of it, so a row is never
      // written between those two reads and a note that was answered is never missed by one of them. Other rows are written as before
      if (error !== true && !data.greeting && !data.imageRead) {
        try {
          return await locked(true);
        } catch (err) {
          // The lock was busy for too long or no connection came in time: the row is still written, without it, so a reply never drops out of the
          // counts and the books. Written without the lock, a reservation running at that moment may miss it for that one hold. If the failure
          // came after the first write was committed (the answer to the commit was lost), this write meets the row's report key and answers with
          // the row that is there: the reply is in the counts once, exactly, whether or not anything could be looked up.
          console.error('Could not write a reply row under the speech lock, writing it without:', err);
        }
      }
      try {
        if (replyId) {
          try {
            return await locked(false);
          } catch (err) {
            // One that comes again waits for the lock: without it, two calls of one reply could each be counted as its first
            if (reportId) throw err;
            console.error('Could not write a reply row together with its place, writing them one by one:', err);
          }
          try {
            return await write(prisma as unknown as Prisma.TransactionClient);
          } catch (err) {
            console.error('Could not write a reply row with when it was asked, writing the row alone:', err);
          }
        }
        return await insert(prisma);
      } catch (err) {
        if ((err as { code?: string } | null)?.code !== 'P2002') throw err;
        const written = await prisma.botsAiUsage.findUnique({ where: { reportKey } });
        if (!written) throw err;
        return written;
      }
    })()
      // The meter's books (game #1998) copy the call from the row that was just counted.
      // (`runUnread`: the run a call was for could not be checked, so its line has no run yet. The same report again adds it)
      .then(async (row) =>
        recordModelCall({
          usageRowId: row.id,
          botId,
          // The bot server's own id for the call, when it sends one, so a report it sends twice is one event in the books
          clientEventId: typeof clientEventId === 'string' && clientEventId ? clientEventId.slice(0, 200) : null,
          // The saved row's own: one sent again may resolve the provider differently, and the row and its line name the same one
          providerId: row.providerId ?? providerId,
          sentProviderId: work?.source === 'universe-ai' ? UNIVERSE_AI_REF : sentProviderId,
          keyOwnerId: row.keyOwnerId,
          talkedUserId: row.talkedUserId,
          talkedPersonId: row.talkedPersonId,
          talkedGuest: row.talkedGuest,
          channel: row.channel,
          tokensUsed: row.tokensUsed,
          apiCalls: row.apiCalls,
          error: row.error,
          greeting: row.greeting,
          imageRead: row.imageRead,
          costBasis: row.costBasis,
          costMicros: row.costMicros,
          tokens: { input: row.inputTokens, cached: row.cachedTokens, cacheWrite: row.cacheWriteTokens, output: row.outputTokens, reasoning: row.reasoningTokens },
          occurredAt: row.timestamp,
          // The run the call was made for, in the books only when it is one of this Brick's own (the bot server's word is checked, never trusted)
          runKey: row.brickRunId,
          runId: work?.id ?? await runOfBrick(botId, row.brickRunId, () => (runUnread = true)),
        }),
      );
    if (saveFirst) {
      // The card, or the reply's place in the limits, is still held until this returns. A replay can also repair a failed
      // meter copy from the same usage row, without adding to either count.
      const receipt = await saving;
      if (!receipt || receipt.conflict || runUnread) throw new Error('Usage was not recorded');
    } else {
      void saving.catch((err) => console.error('Error tracking AI usage:', err));
    }

    return NextResponse.json({
      status: 'tracked',
    });
  } catch (error) {
    if (error instanceof Error && error.message === 'Unauthorized: Invalid service token') {
      return NextResponse.json(
        { error: 'Unauthorized' },
        { status: 401 }
      );
    }

    if (saveFirst) {
      console.error(workCall ? 'Could not record work usage' : 'Could not record usage; the bot server sends it again:', ...(workCall ? [] : [error]));
      return NextResponse.json({ error: 'Could not save usage' }, { status: 503 });
    }
    // For other errors, still return success (fire-and-forget)
    // Log the error but don't fail the request
    console.error('Error in usage tracking endpoint:', error);
    return NextResponse.json({
      status: 'tracked', // Return success even on error (fire-and-forget)
    });
  }
}

