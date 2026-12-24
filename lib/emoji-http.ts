/**
 * What the emoji routes share. The game's server calls /api/emojis (ADMIN_API_TOKEN) and names the person it acts for;
 * Orbit's own screens call /api/admin/universes/[id]/emojis with a session.
 */
import { NextRequest, NextResponse } from 'next/server';
import * as Sentry from '@sentry/nextjs';
import { z } from 'zod';
import { personSchema } from '@/lib/artifact-http';
import { MAX_EMOJI_UPLOAD_BYTES } from '@/lib/emoji';
import { EmojiError } from '@/lib/emoji-service';
import { findUserByIdentifier } from '@/lib/user-identifier';

export const gameAsksSchema = z.object({ universeId: z.string().trim().min(1).max(255), person: personSchema }).strict();
export const gameAddsSchema = gameAsksSchema.extend({ name: z.string().max(200) });

export function fromGame(request: NextRequest): boolean {
  const token = request.headers.get('authorization')?.replace(/^Bearer\s+/i, '').trim();
  const expected = process.env.ADMIN_API_TOKEN;
  return !!token && !!expected && token === expected;
}

/** The account the game named: signed in and not a guest, else null (who may still see and use emojis). */
export async function gameUserId(person: z.infer<typeof personSchema>): Promise<string | null> {
  if (!person.signedIn || !person.identifier) return null;
  const user = await findUserByIdentifier(person.identifier);
  return user && !user.isGuest ? user.id : null;
}

const tooLarge = () => new EmojiError('too_big', 413, `Use a picture under ${MAX_EMOJI_UPLOAD_BYTES / 1024 / 1024} MB.`);

/** An upload: a form with the picture in `picture`, and the other fields as they came. */
export async function readEmojiForm(request: NextRequest): Promise<{ fields: FormData; picture: Buffer }> {
  // The room the form's own boundaries and fields take beside the picture
  if (Number(request.headers.get('content-length')) > MAX_EMOJI_UPLOAD_BYTES + 64 * 1024) throw tooLarge();
  let fields: FormData;
  try {
    fields = await request.formData();
  } catch {
    throw new EmojiError('not_a_picture', 400, 'Send a form with a picture.');
  }
  const file = fields.get('picture');
  if (!file || typeof file === 'string') throw new EmojiError('not_a_picture', 400, 'Choose a picture.');
  if (file.size > MAX_EMOJI_UPLOAD_BYTES) throw tooLarge();
  return { fields, picture: Buffer.from(await file.arrayBuffer()) };
}

export function emojiFailed(error: unknown, what: string): NextResponse {
  if (error instanceof EmojiError) return NextResponse.json({ error: error.code, message: error.message }, { status: error.status });
  if (error instanceof z.ZodError || error instanceof SyntaxError) {
    return NextResponse.json({ error: 'invalid_request', message: 'Invalid request.' }, { status: 400 });
  }
  console.error(`Error: ${what}`, error instanceof Error ? error.message : 'unknown');
  Sentry.captureException(error);
  return NextResponse.json({ error: 'failed', message: `Failed to ${what}.` }, { status: 500 });
}
