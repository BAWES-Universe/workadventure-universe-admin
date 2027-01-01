import { NextRequest, NextResponse } from 'next/server';
import { z } from 'zod';
import { deliveredChecks } from '@/lib/brick-check-actions';
import { itemsFailed, itemsRefused } from '@/lib/brick-item-api';
import { requireServiceToken } from '@/lib/service-tokens';

export const runtime = 'nodejs';

// Match the existing service identity and delivery columns. An invalid exact selector must never become a list request.
const query = z.object({
  userId: z.string().trim().min(1).max(320),
  eventId: z.string().trim().min(1).max(255).optional(),
  runId: z.string().uuid().optional(),
}).strict();

export async function GET(request: NextRequest, { params }: { params: Promise<{ id: string }> }) {
  try {
    requireServiceToken(request);
    const input = query.safeParse(Object.fromEntries(request.nextUrl.searchParams));
    if (!input.success) return NextResponse.json({ error: 'Invalid input data' }, { status: 400 });
    const { id } = await params;
    const { userId, ...lookup } = input.data;
    const result = await deliveredChecks(id, userId, lookup);
    return result.ok ? NextResponse.json({ messages: result.messages }) : itemsRefused(result);
  } catch (error) {
    return itemsFailed(error, 'Reading delivered checks');
  }
}
