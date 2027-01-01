import { NextRequest, NextResponse } from 'next/server';
import { z } from 'zod';
import { getSessionUser } from '@/lib/auth-session';
import { UploadsError, changeWorldUpload, listWorldUploads } from '@/lib/world-uploads';

/** The largest picture a replace accepts. */
const MAX_PICTURE_BYTES = 10 * 1024 * 1024;

const changeSchema = z.discriminatedUnion('type', [
  z.object({ type: z.literal('delete'), id: z.string().min(1) }),
  z.object({
    type: z.literal('modify'),
    id: z.string().min(1),
    name: z.string().trim().min(1).max(200),
    tags: z.array(z.string().trim().min(1).max(100)).max(50),
    depthOffset: z.number().int(),
    collisionGrid: z.array(z.array(z.number().int().min(0).max(1)).max(100)).max(100).optional(),
  }),
  z.object({
    type: z.literal('replace'),
    id: z.string().min(1),
    fileName: z.string().min(1).max(100).regex(/^[^/\\]+\.(png|jpe?g|webp)$/i),
  }),
]);

function failed(error: unknown) {
  if (error instanceof UploadsError) return NextResponse.json({ error: error.message }, { status: error.status });
  console.error('World uploads:', error);
  return NextResponse.json({ error: 'That didn’t work. Please try again.' }, { status: 500 });
}

/** The world's uploads this person may change: all of them for a map editor, otherwise only their own. */
export async function GET(request: NextRequest, { params }: { params: Promise<{ id: string }> }) {
  try {
    const sessionUser = await getSessionUser(request);
    if (!sessionUser) return NextResponse.json({ error: 'Unauthorized' }, { status: 401 });
    const { id } = await params;
    return NextResponse.json(await listWorldUploads(sessionUser, id));
  } catch (error) {
    return failed(error);
  }
}

/** Renames, replaces or deletes one upload. Sent as a form: `change` as JSON, and `file` for a new picture. */
export async function POST(request: NextRequest, { params }: { params: Promise<{ id: string }> }) {
  try {
    const sessionUser = await getSessionUser(request);
    if (!sessionUser) return NextResponse.json({ error: 'Unauthorized' }, { status: 401 });
    const { id } = await params;

    const form = await request.formData().catch(() => null);
    let body: unknown;
    try {
      body = JSON.parse(String(form?.get('change') ?? ''));
    } catch {
      body = undefined;
    }
    const change = changeSchema.safeParse(body);
    if (!change.success) return NextResponse.json({ error: 'Invalid request' }, { status: 400 });

    const file = form?.get('file');
    if (change.data.type === 'replace') {
      if (!(file instanceof Blob)) return NextResponse.json({ error: 'Choose a picture.' }, { status: 400 });
      if (file.size > MAX_PICTURE_BYTES) {
        return NextResponse.json({ error: 'That picture is too large.' }, { status: 413 });
      }
    }
    await changeWorldUpload(sessionUser, id, change.data, file instanceof Blob ? file : undefined);
    return NextResponse.json({ done: true });
  } catch (error) {
    return failed(error);
  }
}
