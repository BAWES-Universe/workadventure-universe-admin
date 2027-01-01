import { NextRequest, NextResponse } from 'next/server';
import { readBody, refuseUnauthorized, refusal, serverError, superAdminOf } from '@/lib/grants-route';
import { endPersonExtra, GiveRefused, givePersonExtra, isGiveKind } from '@/lib/people-extra';
import { ExtraAlreadyRunning, ExtraKeyUsed } from '@/lib/limit-extras';

export const runtime = 'nodejs';

/**
 * POST /api/admin/people/:id/extra { grantKey, what, amount, endsAt, again? } - gives one person more of one limit until a day (super admin).
 * `what` is replies, computer, apps, instant or voice; `amount` is what was typed (replies, dollars or minutes). `grantKey` makes it
 * once: the sheet makes one when it opens. The same figures again are refused with `code: 'already'`; `again: true` gives them anyway.
 */
export async function POST(request: NextRequest, { params }: { params: Promise<{ id: string }> }) {
  const admin = await superAdminOf(request);
  if (!admin) return refuseUnauthorized();
  const body = await readBody(request);
  if (!body) return NextResponse.json({ error: 'Invalid JSON body' }, { status: 400 });
  const { grantKey, what, amount, endsAt } = body;
  if (typeof grantKey !== 'string' || !grantKey || grantKey.length > 200) return NextResponse.json({ error: 'grantKey is required' }, { status: 400 });
  if (!isGiveKind(what)) return NextResponse.json({ error: 'what must be replies, computer, apps, instant or voice' }, { status: 400 });
  if (typeof amount !== 'string' || typeof endsAt !== 'string') return NextResponse.json({ error: 'amount and endsAt are required' }, { status: 400 });
  const { id } = await params;
  try {
    await givePersonExtra({ grantKey, personId: id, what, amount, endsAt, again: body.again === true }, admin);
    return NextResponse.json({ ok: true }, { status: 201 });
  } catch (error) {
    if (error instanceof GiveRefused) return NextResponse.json({ error: error.message }, { status: 400 });
    if (error instanceof ExtraAlreadyRunning) return NextResponse.json({ error: error.message, code: 'already' }, { status: 409 });
    if (error instanceof ExtraKeyUsed) return NextResponse.json({ error: error.message }, { status: 409 });
    return refusal(error) ?? serverError('give the extra', error);
  }
}

/** DELETE /api/admin/people/:id/extra { key } - "End it now": the extra stops at once; money given here is taken back as far as unused (super admin). */
export async function DELETE(request: NextRequest, { params }: { params: Promise<{ id: string }> }) {
  const admin = await superAdminOf(request);
  if (!admin) return refuseUnauthorized();
  const body = await readBody(request);
  if (!body || typeof body.key !== 'string' || !body.key) return NextResponse.json({ error: 'key is required' }, { status: 400 });
  const { id } = await params;
  try {
    if (!(await endPersonExtra(id, body.key, admin))) return NextResponse.json({ error: 'That extra has already ended.' }, { status: 404 });
    console.info(`[LimitExtra] Ended by ${admin.id} for ${id}`);
    return NextResponse.json({ ok: true });
  } catch (error) {
    return serverError('end the extra', error);
  }
}
