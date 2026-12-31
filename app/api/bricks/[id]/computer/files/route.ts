import { NextRequest } from 'next/server';
import { prisma } from '@/lib/db';
import { brickJson } from '@/lib/brick-api';
import { brickOf } from '@/lib/computer';
import { asOwner, notFound, optionsFor } from '@/lib/computer-api';
import { folderAsked, folderOf, readCopy, WAIT_MS } from '@/lib/computer-browse';

export const runtime = 'nodejs';
export const dynamic = 'force-dynamic';
export const OPTIONS = optionsFor;

/** Names of a person's files, and a ticket to them: never kept by a browser or anything on the way. */
const privateJson = (request: NextRequest, body: unknown, status = 200) => {
  const response = brickJson(request, body, status);
  response.headers.set('Cache-Control', 'private, no-store');
  return response;
};

/**
 * GET /api/bricks/:id/computer/files?path=<folder>&cursor=
 * One folder of the files on a Brick's computer, for the person who holds the Brick and nobody else (a teammate of a shared Brick, a manager and a
 * super admin get the answer for a Brick that is not there). Read from the last saved copy: it never turns the computer on. Hidden files are not in
 * it, and neither are the sign-ins and keys that are recognised (lib/computer-file-secrets).
 *
 * `state` is `none` (nothing saved yet), `preparing` (the copy is being read: ask again) or `ready`. 404 `folder` for a folder that is not there.
 */
export const GET = (request: NextRequest, { params }: { params: Promise<{ id: string }> }) =>
  asOwner(request, params, async (id, ownerId) => {
    if (!(await brickOf(id, ownerId))) return notFound(request);
    const search = request.nextUrl.searchParams;
    const path = folderAsked(search.get('path'));
    if (path === null) return privateJson(request, { error: 'Folder not found', folder: false }, 404);
    const computer = await prisma.brickComputer.findUnique({ where: { botId: id }, select: { machine: true } });
    const working = computer?.machine === 'working' || computer?.machine === 'waking';
    const read = await readCopy(id, WAIT_MS, ownerId);
    if (read.state === 'none') return privateJson(request, { state: 'none', working });
    if (read.state === 'preparing') return privateJson(request, { state: 'preparing', savedAt: read.savedAt.toISOString(), working });
    const folder = folderOf(read.index, path, search.get('cursor'));
    if (!folder) return privateJson(request, { error: 'Folder not found', folder: false }, 404);
    return privateJson(request, { state: 'ready', savedAt: read.copy.savedAt.toISOString(), working, path, ...folder, cut: read.index.cut });
  });
