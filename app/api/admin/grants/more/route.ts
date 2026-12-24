import { NextRequest, NextResponse } from 'next/server';
import { prisma } from '@/lib/db';
import { NOT_SYSTEM_USER } from '@/lib/system-user';
import { wokaLayersForMany } from '@/lib/woka-avatar';
import { readBody, refuseUnauthorized, superAdminOf } from '@/lib/grants-route';
import { decisionInput } from '@/lib/extra-grants-input';
import { decideExtra, ExtraGiftError, pendingExtraRequests } from '@/lib/extra-gifts';
import { ownOrigin, requestOrigin } from '@/lib/origin-policy';

export const runtime = 'nodejs';

const reply = (body: unknown, status = 200) =>
  NextResponse.json(body, { status, headers: { 'Cache-Control': 'no-store' } });

/** As in the Grants picker, only names and avatars identify people. Chat destinations stay on the server. */
export async function GET(request: NextRequest) {
  if (!(await superAdminOf(request))) return refuseUnauthorized();
  try {
    const pending = await pendingExtraRequests();
    if (!pending.length) return reply({ requests: [] });
    const ids = [...new Set(pending.map(row => row.personId))];
    const accounts = await prisma.user.findMany({
      where: { AND: [NOT_SYSTEM_USER, { isGuest: false, id: { in: ids } }] },
      select: { id: true, name: true },
    });
    const names = new Map(accounts.map(person => [person.id, person.name?.trim() || 'Someone']));
    const wokas = await wokaLayersForMany(accounts.map(person => person.id)).catch(() => new Map<string, string[]>());
    const requests = pending.flatMap(({ id, personId, product, requestedAt, shared, told }) => {
      const name = names.get(personId);
      return name ? [{ id, personId, product, requestedAt, name, woka: wokas.get(personId) ?? [], ...(shared ? { shared } : {}), ...(told ? { told } : {}) }] : [];
    });
    return reply({ requests });
  } catch {
    console.error('[Grants] Could not list pending requests.');
    return reply({ error: 'Couldn’t load requests. Try again.' }, 503);
  }
}

/** Answers derive the recipient from the pending request. An unsolicited gift names one person or everyone. */
export async function POST(request: NextRequest) {
  const admin = await superAdminOf(request);
  if (!admin || (request.headers.has('origin') && requestOrigin(request) !== ownOrigin(request))) return refuseUnauthorized();
  const body = decisionInput.safeParse(await readBody(request));
  if (!body.success) return reply({ error: 'Choose a request, one person or everyone.' }, 400);
  try {
    const { given, duplicate, expiresAt } = await decideExtra({ actorId: admin.id, ...body.data });
    return reply({ given, duplicate, expiresAt });
  } catch (error) {
    if (error instanceof ExtraGiftError) return reply({ error: error.message }, 409);
    console.error('[Grants] Could not confirm a one-time gift decision.');
    return reply({ error: 'Couldn’t confirm this change. Try again with the same request.' }, 503);
  }
}
