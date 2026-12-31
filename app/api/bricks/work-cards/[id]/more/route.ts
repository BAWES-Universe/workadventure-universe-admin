import { NextRequest, NextResponse } from 'next/server';
import * as Sentry from '@sentry/nextjs';
import { brickJson, brickOwner } from '@/lib/brick-api';
import { corsHeaders } from '@/lib/cors';
import { askMoreForWork } from '@/lib/brick-work-cards';
import { BrickAskDenied } from '@/lib/meter-requests';

export const runtime = 'nodejs';
type Context = { params: Promise<{ id: string }> };

export async function OPTIONS(request: NextRequest) {
  return NextResponse.json({}, { headers: corsHeaders(request, 'POST, OPTIONS') });
}

/** "Ask for more" on a job card that stopped for want of replies. Nothing is charged or given by asking. */
export async function POST(request: NextRequest, context: Context) {
  const reply = (data: unknown, status = 200) => {
    const response = brickJson(request, data, status);
    response.headers.set('Cache-Control', 'private, no-store');
    return response;
  };
  try {
    const owner = await brickOwner(request);
    if (owner.response) return owner.response;
    const { id } = await context.params;
    const asked = await askMoreForWork(owner.userId, id);
    if (asked === null) return reply({ error: 'Not found' }, 404);
    return asked ? reply({ asked: true }) : reply({ error: 'There is nothing to ask for now' }, 409);
  } catch (error) {
    // The Brick stopped being theirs, or was switched off, between the two reads
    if (error instanceof BrickAskDenied) return reply({ error: 'Not found' }, 404);
    Sentry.captureMessage('Brick work ask unavailable', { tags: { area: 'brick-work' } });
    return reply({ error: 'Internal server error' }, 500);
  }
}
