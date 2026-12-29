import { NextRequest, NextResponse } from 'next/server';
import * as Sentry from '@sentry/nextjs';
import { prisma } from '@/lib/db';
import { brickOf } from '@/lib/computer';
import { downloadName, downloads, fileStream, filesFor, READ_MAX_MS, readCopy, readTicket, spendTicket, untilStalled, zipStream } from '@/lib/computer-browse';

export const runtime = 'nodejs';
export const dynamic = 'force-dynamic';

const no = (status: number, words: string, more: Record<string, string> = {}) =>
  new NextResponse(words, { status, headers: { 'Content-Type': 'text/plain; charset=utf-8', 'Cache-Control': 'no-store', ...more } });
const busy = () => no(503, 'Busy preparing other downloads. Go back and try again in a moment.', { 'Retry-After': '30' });
const ranOut = () => no(401, 'This download link has run out. Go back and tap Download again.');

/** RFC 8187: `'`, `(`, `)` and `*` are not plain characters of an extended value. */
const extended = (name: string) => encodeURIComponent(name).replace(/['()*]/g, (char) => `%${char.charCodeAt(0).toString(16).toUpperCase()}`);

/**
 * POST /api/bricks/:id/computer/files/download   (a form: `ticket`)
 * The bytes of one download. The ticket (`.../link`) is the sign-in: short-lived, used once, for one person, one Brick and one path, and it is in
 * the form's body, never in an address. Who holds the Brick is asked again here. Always a download of plain bytes, never a page. 503 when this
 * person or this server already has as many downloads running as it takes (lib/computer-browse).
 */
export async function POST(request: NextRequest, { params }: { params: Promise<{ id: string }> }) {
  let done: (() => void) | null = null;
  let sending = false;
  try {
    const { id } = await params;
    const form = await request.formData().catch(() => null);
    const given = form?.get('ticket');
    const ticket = readTicket(given);
    if (!ticket || ticket.botId !== id) return ranOut();
    const brick = await brickOf(id, ticket.userId);
    const account = await prisma.user.findUnique({ where: { id: ticket.userId }, select: { isGuest: true } });
    if (!brick || !account || account.isGuest) return no(404, 'File not found');
    done = downloads.take(ticket.userId);
    if (!done) return busy();
    // A browser that gives up while the copy is still being read gives its place back at once
    request.signal.addEventListener('abort', done, { once: true });
    if (!spendTicket(given as string)) return ranOut();
    // The copy may have to be read again (another server, or a list that was dropped from memory)
    const read = await readCopy(id, READ_MAX_MS, ticket.userId);
    // Nobody is waiting for it any more: the place is given back below, and nothing is opened
    if (request.signal.aborted) return ranOut();
    if (read.state === 'preparing') return busy();
    if (read.state !== 'ready') return no(404, 'File not found');
    const files = filesFor(read.index, ticket.kind, ticket.path);
    if (files.length === 0) return no(404, 'File not found');
    const bot = await prisma.bot.findUnique({ where: { id }, select: { name: true } });
    const last = ticket.path.slice(ticket.path.lastIndexOf('/') + 1);
    const name = downloadName(ticket.kind === 'file' ? last : `${last || `${bot?.name ?? 'Brick'} computer`}.zip`);
    const stream = ticket.kind === 'file' ? fileStream(id, read.copy, files[0]) : zipStream(read.copy, files, ticket.path);
    // The place is given back when the stream closes: sent whole, failed, or stopped by the browser
    stream.once('close', done);
    stream.on('error', (error) => Sentry.captureException(error, { tags: { area: 'computer', step: 'file_download' } }));
    const response = new Response(untilStalled(stream), {
      headers: {
        'Content-Type': ticket.kind === 'file' ? 'application/octet-stream' : 'application/zip',
        ...(ticket.kind === 'file' ? { 'Content-Length': String(files[0].size) } : {}),
        'Content-Disposition': `attachment; filename*=UTF-8''${extended(name)}`,
        'Cache-Control': 'private, no-store',
        'X-Content-Type-Options': 'nosniff',
      },
    });
    sending = true;
    // From here the stream owns the place: it gives it back when it closes
    request.signal.removeEventListener('abort', done);
    return response;
  } catch (error) {
    Sentry.captureException(error, { tags: { area: 'computer', step: 'file_download' } });
    console.error('[Computer] A download failed:', error instanceof Error ? error.message : 'unknown');
    return no(500, 'Couldn’t download. Go back and try again.');
  } finally {
    if (!sending) done?.();
  }
}
