import { NextRequest, NextResponse } from 'next/server';
import { changeCheckRecord, forgetCheckRecords, forgetSchema, wordsSchema } from '@/lib/brick-check-actions';
import { itemsFailed, itemsRefused } from '@/lib/brick-item-api';
import { requireServiceToken } from '@/lib/service-tokens';

export const runtime = 'nodejs';

type Context = { params: Promise<{ id: string; itemId: string }> };

/** Owner's words, via the bot server in that owner's own conversation. */
export async function PATCH(request: NextRequest, { params }: Context) {
  try {
    requireServiceToken(request);
    const input = wordsSchema.safeParse(await request.json().catch(() => null));
    if (!input.success) return NextResponse.json({ error: 'Invalid input data' }, { status: 400 });
    const { id, itemId } = await params;
    const result = await changeCheckRecord({ via: 'words', userId: input.data.userId, botId: id }, itemId, input.data);
    return result.ok ? NextResponse.json({ record: result.record }) : itemsRefused(result);
  } catch (error) {
    return itemsFailed(error, 'Changing a check item');
  }
}

/** Forget what this check kept, optionally for the one App of the named delivery. */
export async function DELETE(request: NextRequest, { params }: Context) {
  try {
    requireServiceToken(request);
    const input = forgetSchema.safeParse(await request.json().catch(() => null));
    if (!input.success) return NextResponse.json({ error: 'Invalid input data' }, { status: 400 });
    const { id, itemId } = await params;
    const result = await forgetCheckRecords(id, itemId, input.data);
    return result.ok ? NextResponse.json({ forgotten: true }) : itemsRefused(result);
  } catch (error) {
    return itemsFailed(error, 'Forgetting check items');
  }
}
