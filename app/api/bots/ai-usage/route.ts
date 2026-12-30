import { createHash, randomUUID } from 'node:crypto';
import { NextRequest, NextResponse } from 'next/server';
import { prisma } from '@/lib/db';
import { requireServiceToken } from '@/lib/service-tokens';
import { UNIVERSE_AI_REF, resolveUniverseAiProvider } from '@/lib/universe-ai';
import { readUsagePriceFacts } from '@/lib/ai-usage-cost';
import { readUsageChannel, resolveUsagePerson } from '@/lib/usage-person';
import { recordModelCall } from '@/lib/meter';
import { runOfBrick } from '@/lib/brick-items';
import { workUsage } from '@/lib/brick-work-usage';
import { lockSpeech, SPEECH_LOCK } from '@/lib/speech-reserved';

/** The report key of the reply to one message of one Brick: the same message is the same key, so it is counted once. */
function replyKey(botId: string, messageId: string): string {
  const hex = createHash('sha256').update(`${botId}\n${messageId}`).digest('hex');
  return `${hex.slice(0, 8)}-${hex.slice(8, 12)}-${hex.slice(12, 16)}-${hex.slice(16, 20)}-${hex.slice(20, 32)}`;
}

/** The job a reply says it is part of, when it is that person's on that Brick (the bot server's word is checked, never trusted). */
async function jobOfReply(botId: string, personId: string | null, jobId: unknown): Promise<string | null> {
  if (!personId || typeof jobId !== 'string' || !jobId || jobId.length > 64) return null;
  const job = await prisma.computerJob.findFirst({ where: { id: jobId, botId, personId, hands: true }, select: { id: true } }).catch(() => null);
  return job?.id ?? null;
}

/**
 * POST /api/bots/ai-usage
 * Track AI usage (tokens, API calls, costs)
 * 
 * Auth: Service token only
 * Work cards wait for a receipt. Other replies stay non-blocking.
 */
export async function POST(request: NextRequest) {
  let workCall = false;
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
      // A call that is part of answering and not the answer (the Brick's loop books each call as it ends): cost and tokens, never a reply
      notReply = false,
      // The message this row is the reply to. One reply a message: the same message reported twice is one row
      replyTo = null,
      // The computer job that message is part of, for a Brick that works on its computer
      jobId: sentJobId = null,
    } = body;
    workCall = typeof sentRunId === 'string' && sentRunId.startsWith('work:');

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
    // A look Universe AI's vision took at an image for this bot (game: the describe call): that person's Universe AI use, never a reply.
    // A bot server also marks it a greeting, so an Orbit from before this still keeps it out of every reply count; this one stores what it is
    const image = imageRead === true;

    // This report's own id, made here and never taken from the request: every write of this report carries it, so a write that meets the row an
    // earlier write of the same report left (its commit went through and only the answer was lost) is told so by the database, exactly
    // A reply's report names the message it answers, so a report of the same message again (a bot server that restarted) meets the same row
    // So does the report of one call that is part of answering, which the bot server sends again under the same id when it may not have arrived
    // A card run's report has the key its card gives it
    const reportKey =
      work?.reportKey ??
      (typeof replyTo === 'string' && replyTo && notReply !== true
        ? replyKey(botId, replyTo)
        : notReply === true && typeof clientEventId === 'string' && clientEventId
          ? replyKey(botId, `call:${clientEventId}`)
          : randomUUID());
    const saving = (async () => {
      // A model call a goal or task made is the usage of the Brick's owner whoever the bot server names (it may name nobody), so it is
      // always counted in their window and against the share goals and tasks may use. Looked up here, with the write, so a failed lookup is
      // handled like any other failure of this report and never stops it: the row is still written, as the bot server named the person
      let person = named;
      if (task && !work) {
        try {
          const brick = await prisma.bot.findUnique({ where: { id: botId }, select: { ownerId: true } });
          if (brick?.ownerId) person = { personId: brick.ownerId, guest: false };
        } catch (err) {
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
        // ...and a call that is part of answering is marked the same way, so no reply count takes it for a reply
        greeting: (greeting === true || notReply === true) && !image,
        notReply: notReply === true && !image,
        // A look at an image (see above): Universe pays for it and it is the person's use, but it is never counted as a reply anywhere
        imageRead: image,
        // The run of a goal or task the call was made for (game #2002), kept only as the bot server's word for it
        brickRunId: work?.id ?? (typeof sentRunId === 'string' && sentRunId ? sentRunId.slice(0, 36) : null),
        reportKey,
      };
      const insert = async (db: Pick<typeof prisma, 'botsAiUsage'>) => {
        if (!work) return db.botsAiUsage.create({ data });
        // ON CONFLICT avoids aborting the transaction if the same report arrived concurrently.
        // Read back the original figures so a replay always copies that same row to the meter.
        await db.botsAiUsage.createMany({ data: [data], skipDuplicates: true });
        return db.botsAiUsage.findUniqueOrThrow({ where: { reportKey } });
      };
      // A row that counts as a reply (not an error, not a greeting, not a look at an image) is written under the lock every voice note reservation counts under
      // (lib/voice-note-turns.ts): a reservation reads the notes on their way and then the replies used inside one hold of it, so a row is never
      // written between those two reads and a note that was answered is never missed by one of them. Other rows are written as before
      if (error !== true && !data.greeting && !data.imageRead) {
        try {
          return await prisma.$transaction(async (tx) => {
            await lockSpeech(tx);
            return insert(tx);
          }, SPEECH_LOCK);
        } catch (err) {
          // The lock was busy for too long or no connection came in time: the row is still written, without it, so a reply never drops out of the
          // counts and the books. Written without the lock, a reservation running at that moment may miss it for that one hold. If the failure
          // came after the first write was committed (the answer to the commit was lost), this write meets the row's report key and answers with
          // the row that is there: the reply is in the counts once, exactly, whether or not anything could be looked up.
          // A reply already reported (the same message twice) is not a lock problem: the row that is there is read below
          if ((err as { code?: string } | null)?.code !== 'P2002') console.error('Could not write a reply row under the speech lock, writing it without:', err);
        }
      }
      try {
        return await insert(prisma);
      } catch (err) {
        if ((err as { code?: string } | null)?.code !== 'P2002') throw err;
        const written = await prisma.botsAiUsage.findUnique({ where: { reportKey } });
        if (!written) throw err;
        return written;
      }
    })()
      // The meter's books (game #1998) copy the call from the row that was just counted.
      .then(async (row) =>
        recordModelCall({
          usageRowId: row.id,
          botId,
          // The bot server's own id for the call, when it sends one, so a report it sends twice is one event in the books
          clientEventId: typeof clientEventId === 'string' && clientEventId ? clientEventId.slice(0, 200) : null,
          providerId,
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
          runId: work?.id ?? await runOfBrick(botId, row.brickRunId),
          replyFor: typeof replyTo === 'string' && replyTo && notReply !== true ? await jobOfReply(botId, row.talkedPersonId, sentJobId) : null,
        }),
      );
    if (work) {
      // The card still holds its place until this returns. A replay can also repair a failed
      // meter copy from the same usage row, without adding to either count.
      const receipt = await saving;
      if (!receipt || receipt.conflict) throw new Error('Work usage was not recorded');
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

    if (workCall) {
      console.error('Could not record work usage');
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

