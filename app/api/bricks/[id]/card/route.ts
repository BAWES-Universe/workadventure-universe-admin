import { NextRequest, NextResponse } from 'next/server';
import * as Sentry from '@sentry/nextjs';
import { z } from 'zod';
import { prisma } from '@/lib/db';
import { brickJson, brickOwner } from '@/lib/brick-api';
import { ownsBrick } from '@/lib/brick';
import { CARD_TRY_MAX, CARD_WORK_MAX, ownerCard, saveCard, visitorCard } from '@/lib/brick-card';
import { corsHeaders } from '@/lib/cors';

export const runtime = 'nodejs';

export async function OPTIONS(request: NextRequest) {
  return NextResponse.json({}, { headers: corsHeaders(request) });
}

const notFound = (request: NextRequest) => brickJson(request, { error: 'Brick not found' }, 404);

async function ownBrick(id: string, userId: string) {
  const brick = await prisma.bot.findUnique({ where: { id }, select: { roomId: true, ownerId: true, deletedAt: true, behaviorConfig: true } });
  return brick && ownsBrick(brick, userId) ? brick : null;
}

/**
 * GET /api/bricks/:id/card
 * What a visiting Brick's card shows: { description, tryFirst, work: [{ id, title, kind }] }, for someone signed in who
 * may see the room it visits. With `?edit=1`, its owner's page "On its card": { tryFirst, work: [id], pieces }.
 */
export async function GET(request: NextRequest, { params }: { params: Promise<{ id: string }> }) {
  try {
    const { id } = await params;
    const viewer = await brickOwner(request);
    if (viewer.response) return viewer.response;
    if (request.nextUrl.searchParams.get('edit') === '1') {
      const brick = await ownBrick(id, viewer.userId);
      return brick ? brickJson(request, await ownerCard(id, viewer.userId, brick.behaviorConfig)) : notFound(request);
    }
    const card = await visitorCard(id, viewer.userId);
    return card ? brickJson(request, card) : notFound(request);
  } catch (error) {
    console.error('Error reading a Brick card:', error);
    Sentry.captureException(error);
    return brickJson(request, { error: 'Internal server error' }, 500);
  }
}

const choiceSchema = z
  .object({
    tryFirst: z.string().trim().max(CARD_TRY_MAX).nullable(),
    work: z.array(z.string().min(1).max(64)).max(CARD_WORK_MAX),
    seenPublic: z.array(z.string().min(1).max(64)).max(CARD_WORK_MAX).optional(),
  })
  .strict();

/**
 * PUT /api/bricks/:id/card
 * Its owner saves what is on the card: { tryFirst, work: [artifact id], seenPublic? }, up to three, published ones only.
 */
export async function PUT(request: NextRequest, { params }: { params: Promise<{ id: string }> }) {
  try {
    const { id } = await params;
    const owner = await brickOwner(request);
    if (owner.response) return owner.response;
    if (!(await ownBrick(id, owner.userId))) return notFound(request);
    const parsed = choiceSchema.safeParse(await request.json().catch(() => null));
    if (!parsed.success) return brickJson(request, { error: 'Invalid input data', details: parsed.error.issues }, 400);
    const saved = await saveCard(id, owner.userId, parsed.data);
    return saved.ok ? brickJson(request, { ok: true }) : brickJson(request, { error: saved.error }, saved.status);
  } catch (error) {
    console.error('Error saving a Brick card:', error);
    Sentry.captureException(error);
    return brickJson(request, { error: 'Internal server error' }, 500);
  }
}
