import { NextRequest, NextResponse } from 'next/server';
import type { Prisma } from '@prisma/client';
import { getSessionUser } from '@/lib/auth-session';
import { isSuperAdmin } from '@/lib/super-admin';
import { prisma } from '@/lib/db';
import { GrantKeyUsed, GrantRefused, changeGrant, endGrantNow, markGrantBilled, recordGrant, runningExtra } from '@/lib/meter-grants';
import { chatBar } from '@/lib/meter-usage';
import { answerRequests } from '@/lib/meter-requests';
import { repliesPerWindowFor } from '@/lib/credit-replies';
import { getUniverseAiReplyLimits } from '@/lib/bot-limits';
import { wakeWaitingItems } from '@/lib/brick-items';
import { personUsage } from '@/lib/meter-person';

export const runtime = 'nodejs';

/** The furthest ahead extra usage may end: one year. Every grant ends. */
const MAX_AHEAD = 366 * 24 * 60 * 60 * 1000;

const AMOUNTS: Record<string, { multiplier: number | null; noLimit: boolean }> = {
  double: { multiplier: 2, noLimit: false },
  five: { multiplier: 5, noLimit: false },
  none: { multiplier: null, noLimit: true },
};

async function asSuperAdmin(request: NextRequest) {
  const user = await getSessionUser(request);
  return user && isSuperAdmin(user.email) ? user : null;
}

const refuse = () => NextResponse.json({ error: 'Unauthorized: Super admin access required' }, { status: 403 });

const endsAtOf = (value: unknown, now: Date): Date | null => {
  if (typeof value !== 'string') return null;
  const date = new Date(value);
  if (Number.isNaN(date.getTime())) return null;
  return date > now && date.getTime() - now.getTime() <= MAX_AHEAD ? date : null;
};

/**
 * An ask for more replies is answered only once the person has replies again: a multiple of an allowance of none is still none, and
 * a smaller multiple can leave them all used.
 */
async function answerRepliesIfBack(personId: string, grantKey: string, now: Date, askedUntil: Date, tx: Prisma.TransactionClient): Promise<void> {
  const bar = await chatBar(personId, now, await runningExtra(personId, now, tx), tx);
  if (!bar.unavailable && bar.left > 0) await answerRequests(personId, grantKey, now, askedUntil, 'replies', tx);
}

/** GET /api/admin/users/:id/extra-usage - what this person uses, whether they asked for more and the extra usage running for them. */
export async function GET(request: NextRequest, { params }: { params: Promise<{ id: string }> }) {
  const viewer = await asSuperAdmin(request);
  if (!viewer) return refuse();
  const { id } = await params;
  try {
    const person = await prisma.user.findUnique({ where: { id }, select: { id: true, isGuest: true } });
    if (!person || person.isGuest) return NextResponse.json({ error: 'Person not found' }, { status: 404 });
    return NextResponse.json(await personUsage(id, new Date(), viewer.id));
  } catch (error) {
    console.error('[ExtraUsage] Could not read:', error instanceof Error ? error.message : 'unknown');
    return NextResponse.json({ error: 'Internal server error' }, { status: 500 });
  }
}

/**
 * POST /api/admin/users/:id/extra-usage { grantKey, amount: double | five | none, endsAt, settlement: gift | to_bill, note? } - gives
 * extra usage from now until `endsAt`. `grantKey` makes it once (the sheet makes one when it opens, so a double tap gives it once).
 * Giving it answers whatever the person asked for. Nothing is charged here: "to_bill" only records what was agreed outside.
 */
export async function POST(request: NextRequest, { params }: { params: Promise<{ id: string }> }) {
  const admin = await asSuperAdmin(request);
  if (!admin) return refuse();
  const { id } = await params;
  let body: Record<string, unknown>;
  try {
    const raw = await request.json();
    if (typeof raw !== 'object' || raw === null || Array.isArray(raw)) throw new Error('shape');
    body = raw as Record<string, unknown>;
  } catch {
    return NextResponse.json({ error: 'Invalid JSON body' }, { status: 400 });
  }
  const amount = typeof body.amount === 'string' ? AMOUNTS[body.amount] : undefined;
  if (!amount) return NextResponse.json({ error: 'amount must be double, five or none' }, { status: 400 });
  if (body.settlement !== 'gift' && body.settlement !== 'to_bill') return NextResponse.json({ error: 'settlement must be gift or to_bill' }, { status: 400 });
  if (typeof body.grantKey !== 'string' || !body.grantKey) return NextResponse.json({ error: 'grantKey is required' }, { status: 400 });
  if (body.note !== undefined && body.note !== null && typeof body.note !== 'string') return NextResponse.json({ error: 'note must be text' }, { status: 400 });
  // A grant key belongs to one person: the same key for someone else is a different grant, so it is refused rather than reused
  const key = `${id}:${body.grantKey}`;
  // Never cut short: two long keys sharing their first part would otherwise become one stored key
  if (key.length > 255) return NextResponse.json({ error: 'grantKey is too long' }, { status: 400 });
  const { settlement } = body;
  try {
    // Read before the transaction, so it never waits on a second connection while holding one
    const repliesBase = amount.noLimit ? 1 : await repliesPerWindowFor(id, (await getUniverseAiReplyLimits()).signedIn, new Date());
    // One key is settled one at a time, from before anything about time is judged to the end: a try that got no answer and is sent
    // again waits for the first to finish, then finds what it saved. So "was it saved?" always has an answer before a new grant is
    // given, and a key that was saved answers as saved even when the end date has passed since. The write is made in the same
    // transaction that holds the lock, so a try that runs out of time is undone whole and nothing of it can land late.
    const outcome = await prisma.$transaction(
      async (tx) => {
        await tx.$executeRaw`SELECT pg_advisory_xact_lock(hashtext(${`grant:${key}`}))`;
        const now = new Date();
        const person = await tx.user.findUnique({ where: { id }, select: { id: true, isGuest: true } });
        if (!person || person.isGuest) return { status: 404 as const };
        const saved = await tx.meterGrant.findUnique({ where: { grantKey: key }, select: { startsAt: true, endsAt: true } });
        // The admin was told, by the read-only check, that nothing was saved under this key and has gone on with another: a try that only now arrives
        // is refused, so the two can never both be given
        if (!saved && (await tx.meterGrantClosedKey.findUnique({ where: { grantKey: key }, select: { grantKey: true } }))) return { status: 409 as const };
        // What was saved stands, with the times it was saved with; a new grant needs an end in the future
        const endsAt = saved ? saved.endsAt : endsAtOf(body.endsAt, now);
        if (!endsAt) return { status: 400 as const };
        const result = await recordGrant(
          {
            grantKey: key,
            personId: id,
            settlement,
            multiplier: amount.multiplier,
            noLimit: amount.noLimit,
            startsAt: saved ? saved.startsAt : now,
            endsAt,
            givenById: admin.id,
            note: typeof body.note === 'string' ? body.note : null,
          },
          tx,
        );
        // The ask is answered in this same transaction, so a grant that is saved has always answered what it was for, and a retry has nothing
        // left to answer. A new grant answers every ask made up to now (one made while it was being recorded waits for this lock); a replay
        // answers only what was asked before that grant began, never a newer ask.
        const answeredAt = new Date();
        const askedUntil = result.recorded ? answeredAt : result.grant.startsAt;
        await answerRequests(id, key, answeredAt, askedUntil, 'computer', tx);
        // Extra usage also raises their reply window (lib/reply-limits.ts), so it answers an ask for more replies too. Not for
        // someone whose exception gives them none: twice none is still none, and their ask keeps waiting
        if (repliesBase > 0) {
          await answerRequests(id, key, answeredAt, askedUntil, 'replies', tx);
          // The share goals and tasks may use grows with the window, so it answers an ask for more of that too
          await answerRequests(id, key, answeredAt, askedUntil, 'tasks', tx);
        }
        return result;
      },
      { timeout: 30_000, maxWait: 10_000 },
    );
    if ('status' in outcome) {
      if (outcome.status === 409) return NextResponse.json({ error: 'That try was dropped after it was checked. Give it again.', code: 'key_closed' }, { status: 409 });
      return NextResponse.json({ error: outcome.status === 404 ? 'Person not found' : 'endsAt must be a date in the future, within a year' }, { status: outcome.status });
    }
    const { recorded } = outcome;
    await wakeWaitingItems(id);
    return NextResponse.json({ recorded, usage: await personUsage(id, new Date(), admin.id) }, { status: recorded ? 201 : 200 });
  } catch (error) {
    // Something is saved under this key, with other figures than these (changed since, most likely): not a refusal, so the sheet
    // never reads it as "nothing was given" and gives again
    if (error instanceof GrantKeyUsed) {
      return NextResponse.json({ error: error.message, code: 'key_used', usage: await personUsage(id, new Date(), admin.id).catch(() => null) }, { status: 409 });
    }
    if (error instanceof GrantRefused) return NextResponse.json({ error: error.message }, { status: 400 });
    console.error('[ExtraUsage] Could not give:', error instanceof Error ? error.message : 'unknown');
    return NextResponse.json({ error: 'Internal server error' }, { status: 500 });
  }
}

/**
 * PATCH /api/admin/users/:id/extra-usage { grantKey, action: change | end | billed, amount?, endsAt?, note? } - "Change" a running
 * extra usage's amount, end or note; "End it now"; or "Mark as billed" for extra usage that was to be billed (a gift is never owed).
 */
export async function PATCH(request: NextRequest, { params }: { params: Promise<{ id: string }> }) {
  const viewer = await asSuperAdmin(request);
  if (!viewer) return refuse();
  const { id } = await params;
  let body: Record<string, unknown>;
  try {
    const raw = await request.json();
    if (typeof raw !== 'object' || raw === null || Array.isArray(raw)) throw new Error('shape');
    body = raw as Record<string, unknown>;
  } catch {
    return NextResponse.json({ error: 'Invalid JSON body' }, { status: 400 });
  }
  const now = new Date();
  if (typeof body.grantKey !== 'string' || !body.grantKey) return NextResponse.json({ error: 'grantKey is required' }, { status: 400 });
  try {
    // Only this person's extra usage can be touched through this person's page
    const grant = await prisma.meterGrant.findUnique({ where: { grantKey: body.grantKey }, select: { personId: true } });
    if (!grant || grant.personId !== id) return NextResponse.json({ error: 'That extra usage was not found' }, { status: 404 });
    if (body.action === 'billed') {
      const result = await markGrantBilled(body.grantKey, now);
      if (result === 'not_billable') return NextResponse.json({ error: 'A gift is never owed, so it cannot be marked billed' }, { status: 400 });
    } else if (body.action === 'end') {
      await endGrantNow(body.grantKey, now);
    } else if (body.action === 'change') {
      const change: { multiplier?: number | null; noLimit?: boolean; endsAt?: Date; note?: string | null } = {};
      if (body.amount !== undefined) {
        const amount = typeof body.amount === 'string' ? AMOUNTS[body.amount] : undefined;
        if (!amount) return NextResponse.json({ error: 'amount must be double, five or none' }, { status: 400 });
        change.multiplier = amount.multiplier;
        change.noLimit = amount.noLimit;
      }
      if (body.endsAt !== undefined) {
        const endsAt = endsAtOf(body.endsAt, now);
        if (!endsAt) return NextResponse.json({ error: 'endsAt must be a date in the future, within a year' }, { status: 400 });
        change.endsAt = endsAt;
      }
      if (body.note !== undefined) {
        if (body.note !== null && typeof body.note !== 'string') return NextResponse.json({ error: 'note must be text' }, { status: 400 });
        change.note = body.note as string | null;
      }
      const grantKey = body.grantKey;
      // A bigger amount can bring the replies back, which answers the ask for them in the same write. A new end or note cannot
      await prisma.$transaction(
        async (tx) => {
          await changeGrant(grantKey, change, now, tx);
          if (body.amount !== undefined) {
            const answeredAt = new Date();
            await answerRepliesIfBack(id, grantKey, answeredAt, answeredAt, tx);
          }
        },
        { timeout: 30_000, maxWait: 10_000 },
      );
    } else {
      return NextResponse.json({ error: 'action must be change, end or billed' }, { status: 400 });
    }
    if (body.action === 'change') await wakeWaitingItems(id);
    return NextResponse.json({ usage: await personUsage(id, new Date(), viewer.id) });
  } catch (error) {
    if (error instanceof GrantRefused) return NextResponse.json({ error: error.message }, { status: 400 });
    console.error('[ExtraUsage] Could not change:', error instanceof Error ? error.message : 'unknown');
    return NextResponse.json({ error: 'Internal server error' }, { status: 500 });
  }
}
