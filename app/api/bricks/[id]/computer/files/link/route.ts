import { NextRequest } from 'next/server';
import { brickJson } from '@/lib/brick-api';
import { brickOf } from '@/lib/computer';
import { asOwner, notFound, optionsFor } from '@/lib/computer-api';
import { downloads, filesFor, folderAsked, mintTicket, readCopy, WAIT_MS } from '@/lib/computer-browse';
import { shownPath } from '@/lib/computer-file-secrets';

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
 * POST /api/bricks/:id/computer/files/link   { kind: "file" | "folder", path }
 * A ticket for one download, for the person who holds the Brick: `{ ticket }`, which the browser posts to `.../download` within five minutes.
 * `path` is from the computer's home folder ("" is home, for a folder). `{ state: "preparing" }` while the copy is being read, or while as many
 * downloads are running as this person or this server takes; 404 when there is nothing there to give (also for what is left out: a hidden file,
 * a sign-in or key that was recognised, a way out of the folder).
 */
export const POST = (request: NextRequest, { params }: { params: Promise<{ id: string }> }) =>
  asOwner(request, params, async (id, ownerId) => {
    if (!(await brickOf(id, ownerId))) return notFound(request);
    const body = (await request.json().catch(() => null)) as { kind?: unknown; path?: unknown } | null;
    const kind = body?.kind;
    if (kind !== 'file' && kind !== 'folder') return privateJson(request, { error: 'kind is file or folder' }, 400);
    // A file's own name may hold a backslash, which a folder asked for may not: it is checked as the list checks names
    const path = kind === 'file' ? (typeof body?.path === 'string' && shownPath(body.path) ? body.path : null) : folderAsked(body?.path);
    const gone = () => privateJson(request, { error: 'File not found' }, 404);
    if (path === null || (kind === 'file' && path === '')) return gone();
    const read = await readCopy(id, WAIT_MS, ownerId);
    if (read.state === 'none') return gone();
    if (read.state === 'preparing') return privateJson(request, { state: 'preparing' });
    if (filesFor(read.index, kind, path).length === 0) return gone();
    if (!downloads.free(ownerId)) return privateJson(request, { state: 'preparing' });
    return privateJson(request, { state: 'ready', ticket: mintTicket({ botId: id, userId: ownerId, kind, path }) });
  });
