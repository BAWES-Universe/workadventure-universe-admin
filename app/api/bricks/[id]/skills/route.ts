import { NextRequest, NextResponse } from 'next/server';
import * as Sentry from '@sentry/nextjs';
import { z } from 'zod';
import { prisma } from '@/lib/db';
import { brickJson, brickOwner } from '@/lib/brick-api';
import { ownsBrick } from '@/lib/brick';
import { corsHeaders } from '@/lib/cors';
import { addSkill, addUniverseSkill, cancelDraft, lookAt, removeSkill, setSkillOn, skillOf, skillsOf, teachSkill } from '@/lib/brick-skills';

export const runtime = 'nodejs';

export async function OPTIONS(request: NextRequest) {
  return NextResponse.json({}, { headers: corsHeaders(request) });
}

const id = z.string().min(1).max(64);
/**
 * GitHub is asked without a sign-in, so its small hourly allowance for this server is everybody's: one person's links take only a
 * part of it. Kept in this process.
 */
const LINKS_PER_HOUR = 10;
const linkLooks = new Map<string, number[]>();
function mayLook(userId: string, now: number = Date.now()): boolean {
  const recent = (linkLooks.get(userId) ?? []).filter((at) => at > now - 60 * 60_000);
  if (recent.length >= LINKS_PER_HOUR) return false;
  linkLooks.set(userId, [...recent, now]);
  if (linkLooks.size > 10_000) linkLooks.delete(linkLooks.keys().next().value!);
  return true;
}

/** A ZIP of a skill is small (its text is at most 400 KB unpacked); this is room to spare, in base64. */
const MAX_ZIP_CHARS = 1_400_000;

const changeSchema = z.discriminatedUnion('action', [
  z.object({ action: z.literal('look'), link: z.string().min(1).max(500) }).strict(),
  z.object({ action: z.literal('zip'), data: z.string().min(1).max(MAX_ZIP_CHARS) }).strict(),
  z.object({ action: z.literal('file'), text: z.string().min(1).max(200_000) }).strict(),
  z.object({ action: z.literal('add'), id }).strict(),
  z.object({ action: z.literal('cancel'), id }).strict(),
  z.object({ action: z.literal('on'), id, on: z.boolean() }).strict(),
  z.object({ action: z.literal('remove'), id }).strict(),
  z.object({ action: z.literal('universe'), name: z.string().min(1).max(64), language: z.enum(['en', 'ar']).optional() }).strict(),
  z.object({ action: z.literal('teach'), title: z.string().trim().min(1).max(80), steps: z.string().trim().min(1).max(4000) }).strict(),
]);

/** Only its owner: for anyone else the answer is the same as for a Brick that does not exist. */
async function ownBrick(request: NextRequest, botId: string): Promise<{ refused: NextResponse; userId?: undefined } | { refused?: undefined; userId: string }> {
  const owner = await brickOwner(request);
  if (owner.response) return { refused: owner.response };
  const brick = await prisma.bot.findUnique({ where: { id: botId }, select: { roomId: true, ownerId: true, deletedAt: true } });
  return brick && ownsBrick(brick, owner.userId) ? { userId: owner.userId } : { refused: brickJson(request, { error: 'Brick not found' }, 404) };
}

function failed(request: NextRequest, error: unknown) {
  Sentry.captureException(error, { tags: { area: 'bricks' } });
  console.error('Error with a Brick skill:', error);
  return brickJson(request, { error: 'Internal server error' }, 500);
}

const gone = (request: NextRequest) => brickJson(request, { error: 'Skill not found' }, 404);

/**
 * GET /api/bricks/:id/skills          the Skills screen
 * GET /api/bricks/:id/skills?skill=:s one skill, or a draft being checked, with every file
 */
export async function GET(request: NextRequest, { params }: { params: Promise<{ id: string }> }) {
  try {
    const { id: botId } = await params;
    const { refused } = await ownBrick(request, botId);
    if (refused) return refused;
    const skill = request.nextUrl.searchParams.get('skill');
    if (!skill) return brickJson(request, await skillsOf(botId));
    const found = await skillOf(botId, skill);
    return found ? brickJson(request, found) : gone(request);
  } catch (error) {
    return failed(request, error);
  }
}

/** POST /api/bricks/:id/skills: look at one, add it, switch it on or off, remove it, take one from Universe, or save a taught one. */
export async function POST(request: NextRequest, { params }: { params: Promise<{ id: string }> }) {
  try {
    const { id: botId } = await params;
    const { refused, userId } = await ownBrick(request, botId);
    if (refused) return refused;
    const parsed = changeSchema.safeParse(await request.json().catch(() => null));
    if (!parsed.success) return brickJson(request, { error: 'Invalid input data', details: parsed.error.issues }, 400);
    const change = parsed.data;
    switch (change.action) {
      case 'look':
      case 'zip':
      case 'file': {
        if (change.action === 'look' && !mayLook(userId)) return brickJson(request, { error: 'link_busy' }, 429);
        const looked = await lookAt(
          botId,
          change.action === 'look' ? { link: change.link } : change.action === 'zip' ? { zip: Buffer.from(change.data, 'base64') } : { files: [{ path: 'SKILL.md', text: change.text }] },
        );
        return looked.ok ? brickJson(request, { id: looked.value.id }) : brickJson(request, { error: looked.problem }, 422);
      }
      case 'add': {
        const added = await addSkill(botId, change.id);
        if (added === 'full') return brickJson(request, { error: 'full' }, 409);
        if (added !== 'added') return gone(request);
        break;
      }
      case 'cancel':
        await cancelDraft(botId, change.id);
        break;
      case 'on':
        if (!(await setSkillOn(botId, change.id, change.on))) return gone(request);
        break;
      case 'remove':
        if (!(await removeSkill(botId, change.id))) return gone(request);
        break;
      case 'universe': {
        const added = await addUniverseSkill(botId, change.name, change.language);
        if (added === 'full') return brickJson(request, { error: 'full' }, 409);
        if (added !== 'added') return gone(request);
        break;
      }
      case 'teach':
        if ((await teachSkill(botId, change.title, change.steps)) === 'full') return brickJson(request, { error: 'full' }, 409);
        break;
    }
    return brickJson(request, await skillsOf(botId));
  } catch (error) {
    return failed(request, error);
  }
}
