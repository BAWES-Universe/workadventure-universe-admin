import { timingSafeEqual } from 'node:crypto';
import { Prisma } from '@prisma/client';
import { NextRequest, NextResponse } from 'next/server';
import { z } from 'zod';
import { viewerSchema } from '@/lib/artifact-http';
import { prisma } from '@/lib/db';

export type Tx = Prisma.TransactionClient;
export type Viewer = z.infer<typeof viewerSchema>;

export class GalleryError extends Error {
  constructor(readonly code: string, readonly status = 409) { super(code); }
}
export function unavailable(): never { throw new GalleryError('not_found', 404); }
export function invalid(): never { throw new GalleryError('invalid', 400); }
export const id = z.string().trim().min(1).max(255).regex(/^[^\u0000-\u001f]+$/);

// Same public single-line control restrictions as the #1138 pin explanation.
// Keep joiners for Arabic, accents and emoji. The limits match Artifact.title,
// Artifact.makerName and #1138's short public explanation respectively.
const line = (limit: number) => z.string().trim().max(limit).regex(/^[^\u0000-\u001f\u007f-\u009f\u2028-\u202e\u2066-\u2069]*$/);
export const title = line(120).min(1);
export const displayName = line(100).min(1);
export const description = line(280);

export const noStore = { 'Cache-Control': 'private, no-store', 'X-Robots-Tag': 'noindex' };

// One full reorder (100 ids of at most 255 characters, each up to six JSON
// bytes, plus keys) stays below the existing 1 MiB artifact form allowance.
const room = 1024 * 1024;
export async function readGallery(request: NextRequest): Promise<unknown> {
  if (request.headers.get('content-type')?.split(';')[0].trim() !== 'application/json' || !request.body) invalid();
  if (Number(request.headers.get('content-length')) > room) invalid();
  const reader = request.body.getReader();
  const chunks: Uint8Array[] = [];
  let size = 0;
  for (;;) {
    const { value, done } = await reader.read();
    if (done) break;
    size += value.length;
    if (size > room) {
      await reader.cancel();
      invalid();
    }
    chunks.push(value);
  }
  try { return JSON.parse(Buffer.concat(chunks).toString('utf8')); } catch { invalid(); }
}

export async function galleryResponse(read: () => Promise<unknown>) {
  try {
    return NextResponse.json(await read(), { headers: noStore });
  } catch (error) {
    // Never forward the submitted text, an exception or the person's identity.
    const safe = error instanceof GalleryError ? error : new GalleryError('unavailable', 503);
    return NextResponse.json({ error: safe.code }, { status: safe.status, headers: noStore });
  }
}

export function galleryRoute(handler: (viewer: Viewer, input: unknown) => Promise<unknown>) {
  return (request: NextRequest) => galleryResponse(async () => {
    const token = Buffer.from(request.headers.get('authorization')?.replace(/^Bearer\s+/i, '').trim() || '');
    const expected = Buffer.from(process.env.ADMIN_API_TOKEN || '');
    if (!expected.length || token.length !== expected.length || !timingSafeEqual(token, expected)) throw new GalleryError('unauthorized', 401);
    const parsed = z.object({ viewer: viewerSchema }).passthrough().safeParse(await readGallery(request));
    if (!parsed.success) invalid();
    const { viewer, ...input } = parsed.data;
    return handler(viewer, input);
  });
}

// A confirmed game identity. A guest or an ambiguous uuid/email can never own
// a collection. Lock through creation so account deletion cleans it up too.
export async function signedIn(tx: Tx, viewer: Viewer): Promise<string> {
  const { signedIn, identifier } = viewer.person;
  if (!signedIn || !identifier) unavailable();
  const matches = await tx.$queryRaw<{ id: string }[]>`
    SELECT id FROM users WHERE NOT is_guest AND (uuid = ${identifier} OR email = ${identifier}) FOR KEY SHARE`;
  if (matches.length !== 1) unavailable();
  return matches[0].id;
}

export async function activeAccount(tx: Tx, userId: string): Promise<boolean> {
  return !!await tx.user.findFirst({
    where: { id: userId, isGuest: false, bans: { none: { isActive: true, worldId: null, universeId: null,
      OR: [{ expiresAt: null }, { expiresAt: { gt: new Date() } }] } } },
    select: { id: true },
  });
}

export function snapshot<T>(read: (tx: Tx) => Promise<T>): Promise<T> {
  return prisma.$transaction(read, { isolationLevel: Prisma.TransactionIsolationLevel.RepeatableRead });
}
