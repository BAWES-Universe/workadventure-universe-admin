import { NextRequest, NextResponse } from 'next/server';
import * as Sentry from '@sentry/nextjs';
import { requireServiceToken } from '@/lib/service-tokens';
import { prisma } from '@/lib/db';
import { resolveUsagePerson } from '@/lib/usage-person';
import { billSaid, runningBills, takeBillToSay } from '@/lib/bills';

/**
 * The bill a Brick tells its owner about, once. The bot server asks only for a message the owner sent in their own direct chat.
 * POST /api/bots/:id/bill { userId } answers { bill: { billKey, until, price, priceCents } } when there is one to say, else { bill: null }.
 * PUT /api/bots/:id/bill { userId, billKey, priceCents } says the line reached the chat.
 * GET /api/bots/:id/bill?userId= lists the owner's running bills, so the Brick can bring up "Request assistance" when they question one.
 *
 * Anyone but the Brick's owner is never told anything. Auth: service token only.
 */
async function ownerId(botId: string, userId: unknown): Promise<string | null> {
  if (typeof userId !== 'string' || !userId) return null;
  const bot = await prisma.bot.findUnique({ where: { id: botId }, select: { ownerId: true } });
  if (!bot?.ownerId) return null;
  const person = await resolveUsagePerson(userId.slice(0, 255), false);
  return person.personId === bot.ownerId ? person.personId : null;
}

async function ownerOf(request: NextRequest, botId: string): Promise<{ personId: string; body: Record<string, unknown> } | null> {
  const body = (await request.json().catch(() => null)) as Record<string, unknown> | null;
  const personId = body ? await ownerId(botId, body.userId) : null;
  return body && personId ? { personId, body } : null;
}

function failed(error: unknown): NextResponse {
  if (error instanceof Error && error.message === 'Unauthorized: Invalid service token') return NextResponse.json({ error: 'Unauthorized' }, { status: 401 });
  Sentry.captureException(error, { tags: { area: 'bills' } });
  console.error('[Bills] Failed:', error instanceof Error ? error.message : 'unknown');
  return NextResponse.json({ error: 'Internal server error' }, { status: 500 });
}

export async function GET(request: NextRequest, { params }: { params: Promise<{ id: string }> }) {
  try {
    requireServiceToken(request);
    const personId = await ownerId((await params).id, request.nextUrl.searchParams.get('userId'));
    const bills = personId ? await runningBills(personId) : [];
    return NextResponse.json({ bills: bills.map(({ grantKey, lotId, until, price }) => ({ ...(grantKey ? { grantKey } : {}), ...(lotId ? { lotId } : {}), until, price })) });
  } catch (error) {
    return failed(error);
  }
}

export async function POST(request: NextRequest, { params }: { params: Promise<{ id: string }> }) {
  try {
    requireServiceToken(request);
    const owner = await ownerOf(request, (await params).id);
    return NextResponse.json({ bill: owner ? await takeBillToSay(owner.personId) : null });
  } catch (error) {
    return failed(error);
  }
}

export async function PUT(request: NextRequest, { params }: { params: Promise<{ id: string }> }) {
  try {
    requireServiceToken(request);
    const owner = await ownerOf(request, (await params).id);
    if (!owner) return NextResponse.json({ ok: false }, { status: 404 });
    const { billKey, priceCents } = owner.body;
    if (typeof billKey !== 'string' || !billKey || typeof priceCents !== 'number' || !Number.isSafeInteger(priceCents)) return NextResponse.json({ error: 'billKey and priceCents are required' }, { status: 400 });
    await billSaid(owner.personId, billKey, priceCents);
    return NextResponse.json({ ok: true });
  } catch (error) {
    return failed(error);
  }
}
