import { NextRequest } from 'next/server';
import * as Sentry from '@sentry/nextjs';
import { brickJson } from '@/lib/brick-api';
import type { RoomBrickRefusal } from '@/lib/room-brick-visit';

const SAID: Record<RoomBrickRefusal['reason'], [number, string]> = {
  not_found: [404, 'Brick not found'],
  no_place: [404, 'Room not found'],
  off: [409, 'Brick is switched off'],
  not_taken: [409, 'This place does not take visiting Bricks'],
  at_home: [409, 'This is its own room: it is already here'],
  out: [409, 'Someone else has it out'],
  wait: [429, 'This place said no. Ask again later'],
  too_many: [429, 'Too many asks today'],
};

/** A refusal about a room's Brick as an answer: `reason`, and the place or the person where there is one to name. */
export function roomBrickRefusal(request: NextRequest, refused: RoomBrickRefusal) {
  const [status, error] = SAID[refused.reason];
  if (status === 404) return brickJson(request, { error }, status);
  return brickJson(request, { error, reason: refused.reason, place: refused.place ?? null, by: refused.by ?? null, ...(refused.retryAt ? { retryAt: refused.retryAt.toISOString() } : {}) }, status);
}

export function roomBrickFailure(request: NextRequest, error: unknown) {
  Sentry.captureException(error, { tags: { area: 'room-bricks' } });
  console.error('[RoomBricks] failed:', error instanceof Error ? error.message : 'unknown');
  return brickJson(request, { error: 'Internal server error' }, 500);
}

export const roomUrlOf = (request: NextRequest) => new URL(request.url).searchParams.get('roomUrl')?.trim() || null;
