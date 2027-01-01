import { NextRequest, NextResponse } from 'next/server';
import * as Sentry from '@sentry/nextjs';
import { brickJson, brickOwner } from '@/lib/brick-api';
import { corsHeaders } from '@/lib/cors';
import { stopWork } from '@/lib/brick-work-cards';

export const runtime = 'nodejs';
type Context = { params: Promise<{ id: string }> };

export async function OPTIONS(request: NextRequest) {
  return NextResponse.json({}, { headers: corsHeaders(request, 'POST, OPTIONS') });
}

/** The owner presses Stop on a job card or on the Bricks page. */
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
    const status = await stopWork(owner.userId, id);
    return status ? reply({ status }) : reply({ error: 'Not found' }, 404);
  } catch {
    Sentry.captureMessage('Brick work stop unavailable', { tags: { area: 'brick-work' } });
    return reply({ error: 'Internal server error' }, 500);
  }
}
