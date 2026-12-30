import { NextRequest, NextResponse } from 'next/server';
import * as Sentry from '@sentry/nextjs';
import { brickJson, brickOwner } from '@/lib/brick-api';
import { corsHeaders } from '@/lib/cors';
import { readWorkRecord, deleteWorkRecord } from '@/lib/brick-work-cards';

export const runtime = 'nodejs';
type Context = { params: Promise<{ id: string }> };

export async function OPTIONS(request: NextRequest) {
  return NextResponse.json({}, { headers: corsHeaders(request, 'GET, DELETE, OPTIONS') });
}

async function record(request: NextRequest, context: Context, remove: boolean) {
  const reply = (data: unknown, status = 200) => {
    const response = brickJson(request, data, status);
    response.headers.set('Cache-Control', 'private, no-store');
    return response;
  };
  try {
    const owner = await brickOwner(request);
    if (owner.response) return owner.response;
    const { id } = await context.params;
    if (remove) {
      const deleted = await deleteWorkRecord(owner.userId, id);
      if (deleted === 'open') return reply({ error: 'Stop this job before deleting it' }, 409);
      if (deleted) return reply({ ok: true });
    } else {
      const view = await readWorkRecord(owner.userId, id);
      if (view) return reply({ record: view });
    }
    return reply({ error: 'Not found' }, 404);
  } catch {
    Sentry.captureMessage('Brick work record unavailable', { tags: { area: 'brick-work' } });
    return reply({ error: 'Internal server error' }, 500);
  }
}

export async function GET(request: NextRequest, context: Context) {
  return record(request, context, false);
}

export async function DELETE(request: NextRequest, context: Context) {
  return record(request, context, true);
}
