import * as Sentry from '@sentry/nextjs';
import { NextResponse } from 'next/server';

/** A failed call from the bot server. The words of a correction are never logged: only what kind of failure it was. */
export function correctionsBotFailed(error: unknown): NextResponse {
  if (error instanceof Error && error.message === 'Unauthorized: Invalid service token') return NextResponse.json({ error: 'Unauthorized' }, { status: 401 });
  Sentry.captureException(error, { tags: { area: 'brick-corrections' } });
  console.error('[Corrections] Request from a bot server failed:', error instanceof Error ? error.name : 'unknown');
  return NextResponse.json({ error: 'Internal server error' }, { status: 500 });
}
