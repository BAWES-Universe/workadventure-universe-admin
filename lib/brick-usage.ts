import { z } from 'zod';
import { type NextRequest } from 'next/server';
import { json, readBody, serviceRoute } from '@/lib/bot-action-api';
import { prisma } from '@/lib/db';
import { requestExtraUsage } from '@/lib/meter-ask';
import { BrickAskDenied } from '@/lib/meter-requests';

// Reuse the same game identity and bound as the Brick offers route. This value comes from the DM, never from tool arguments.
export const ownerBody = z.object({ personId: z.string().trim().min(1).max(320) }).strict();
export const askBody = ownerBody.extend({ category: z.enum(['apps', 'computer']) });
export const sideBody = ownerBody.extend({ action: z.enum(['read', 'set']) });

const notOwner = { status: 'not_owner' } as const;
const unreadable = { status: 'unreadable' } as const;

export type BrickUsageContext = { params: Promise<{ id: string }> };

/** The service authenticates the conversation. Orbit checks the current account, Brick and owner independently. */
export async function brickUsageRoute<T extends z.ZodType<{ personId: string }>>(
  request: NextRequest, context: BrickUsageContext, schema: T,
  run: (brickId: string, ownerId: string, input: z.infer<T>) => Promise<unknown>,
) {
  return serviceRoute(request, 'checking Brick usage', async () => {
    const body = await readBody(request, schema);
    if (body.response) return body.response;
    const { id } = await context.params;
    const { personId } = body.data;
    try {
      // As in resolveUsagePerson, an OIDC email is matched only as an email, a game uuid only as a uuid.
      const identity = personId.includes('@') ? { email: personId } : { uuid: personId };
      const brick = await prisma.bot.findFirst({
        where: { id, enabled: true, deletedAt: null, roomId: null, visitOfBotId: null, owner: { isGuest: false, ...identity } },
        select: { ownerId: true },
      });
      if (!brick?.ownerId) return json(request, notOwner);
      return json(request, await run(id, brick.ownerId, body.data));
    } catch (error) {
      // Never send a database error containing usage or identity details to logging or to the caller.
      return json(request, error instanceof BrickAskDenied ? notOwner : unreadable);
    }
  });
}

export function askThroughBrick(brickId: string, ownerId: string, input: z.infer<typeof askBody>) {
  return requestExtraUsage(ownerId, input.category, brickId);
}

/** The first delivered explanation belongs to the Brick, including after its computer is replaced. No device or session key. */
export async function sideBySide(brickId: string, ownerId: string, input: z.infer<typeof sideBody>) {
  const where = { id: brickId, ownerId, enabled: true, deletedAt: null, roomId: null, visitOfBotId: null, owner: { isGuest: false } };
  if (input.action === 'set') {
    await prisma.bot.updateMany({ where: { ...where, sideBySideToldAt: null }, data: { sideBySideToldAt: new Date() } });
  }
  const brick = await prisma.bot.findFirst({ where, select: { sideBySideToldAt: true } });
  if (!brick) return notOwner;
  return { status: 'ok', toldAt: brick.sideBySideToldAt?.toISOString() ?? null };
}

/**
 * Only whether the owner's credit books have these kinds of entries. A bill records an external agreement, never proof of
 * payment. A starting lot, gift or replacement cannot establish a purchase. Spent or expired credit still counts as history.
 */
export async function usageFacts(_brickId: string, ownerId: string) {
  const [facts] = await prisma.$queryRaw<{ starting: boolean; extra: boolean; billing: boolean; purchase: boolean }[]>`
    WITH lots AS (SELECT source, period_key FROM credit_lots WHERE person_id = ${ownerId}),
      grants AS (SELECT settlement FROM meter_grants WHERE person_id = ${ownerId} AND cancelled_at IS NULL)
    SELECT EXISTS (SELECT FROM lots WHERE source = 'default' AND period_key = 'once') AS starting,
      EXISTS (SELECT FROM lots WHERE source IN ('gift', 'replacement')) OR
        EXISTS (SELECT FROM grants WHERE settlement = 'gift') AS extra,
      EXISTS (SELECT FROM lots WHERE source = 'manual_billing') OR
        EXISTS (SELECT FROM grants WHERE settlement = 'to_bill') AS billing,
      EXISTS (SELECT FROM lots WHERE source = 'purchase') AS purchase`;
  return { status: 'ok', starting: facts.starting, extra: facts.extra, billing: facts.billing, purchase: facts.purchase };
}
