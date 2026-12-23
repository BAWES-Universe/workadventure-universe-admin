import { NextRequest, NextResponse } from 'next/server';
import { Readable } from 'node:stream';
import * as Sentry from '@sentry/nextjs';
import { prisma } from '@/lib/db';
import { brickOf } from '@/lib/computer';
import { downloadName, fileStream, filesFor, readCopy, readTicket, zipStream } from '@/lib/computer-browse';

export const runtime = 'nodejs';
export const dynamic = 'force-dynamic';

/** How long a download waits for a copy that has to be read again (another server, or a list that was dropped from memory). */
const DOWNLOAD_WAIT_MS = 10 * 60_000;

const no = (status: number, words: string) => new NextResponse(words, { status, headers: { 'Content-Type': 'text/plain; charset=utf-8', 'Cache-Control': 'no-store' } });

/** RFC 8187: `'`, `(`, `)` and `*` are not plain characters of an extended value. */
const extended = (name: string) => encodeURIComponent(name).replace(/['()*]/g, (char) => `%${char.charCodeAt(0).toString(16).toUpperCase()}`);

/**
 * POST /api/bricks/:id/computer/files/download   (a form: `ticket`)
 * The bytes of one download. The ticket (`.../link`) is the sign-in: short-lived, for one person, one Brick and one path, and it is in the form's
 * body, never in an address. Who holds the Brick is asked again here. Always a download of plain bytes, never a page.
 */
export async function POST(request: NextRequest, { params }: { params: Promise<{ id: string }> }) {
  try {
    const { id } = await params;
    const form = await request.formData().catch(() => null);
    const ticket = readTicket(form?.get('ticket'));
    if (!ticket || ticket.botId !== id) return no(401, 'This download link has run out. Go back and tap Download again.');
    const brick = await brickOf(id, ticket.userId);
    const account = await prisma.user.findUnique({ where: { id: ticket.userId }, select: { isGuest: true } });
    if (!brick || !account || account.isGuest) return no(404, 'File not found');
    const read = await readCopy(id, DOWNLOAD_WAIT_MS);
    if (read.state !== 'ready') return no(404, 'File not found');
    const files = filesFor(read.index, ticket.kind, ticket.path);
    if (files.length === 0) return no(404, 'File not found');
    const bot = await prisma.bot.findUnique({ where: { id }, select: { name: true } });
    const last = ticket.path.slice(ticket.path.lastIndexOf('/') + 1);
    const name = downloadName(ticket.kind === 'file' ? last : `${last || `${bot?.name ?? 'Brick'} computer`}.zip`);
    const stream = ticket.kind === 'file' ? fileStream(id, read.copy, files[0]) : zipStream(read.copy, files, ticket.path);
    stream.on('error', (error) => Sentry.captureException(error, { tags: { area: 'computer', step: 'file_download' } }));
    return new Response(Readable.toWeb(stream) as ReadableStream, {
      headers: {
        'Content-Type': ticket.kind === 'file' ? 'application/octet-stream' : 'application/zip',
        ...(ticket.kind === 'file' ? { 'Content-Length': String(files[0].size) } : {}),
        'Content-Disposition': `attachment; filename*=UTF-8''${extended(name)}`,
        'Cache-Control': 'private, no-store',
        'X-Content-Type-Options': 'nosniff',
      },
    });
  } catch (error) {
    Sentry.captureException(error, { tags: { area: 'computer', step: 'file_download' } });
    console.error('[Computer] A download failed:', error instanceof Error ? error.message : 'unknown');
    return no(500, 'Couldn’t download. Go back and try again.');
  }
}
