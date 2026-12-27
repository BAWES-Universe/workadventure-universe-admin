import { NextRequest, NextResponse } from 'next/server';
import { Readable } from 'node:stream';
import * as Sentry from '@sentry/nextjs';
import { archiveById, openArchive, verifyDownloadToken } from '@/lib/computer-archives';
import { SavedCopyMissing } from '@/lib/agent37/saved-copies';

export const runtime = 'nodejs';
export const dynamic = 'force-dynamic';

/**
 * GET /api/computer/archives/:id/download
 * What a computer fetches when a copy of a Brick's folder is restored onto it (cold storage, lib/computer-cold.ts): the copy, decrypted, as a tar.gz.
 * Auth: a key made for this one copy and one computer that runs out after a short while (never a login). It is read to its end and checked there:
 * a copy that was changed or cut short ends the connection with an error instead of a clean finish, so the computer never keeps half a copy.
 * Only a copy that was written whole (stored) or proved (verified) is given. A copy whose object is gone from the bucket answers 404 (about the copy); a bucket that cannot be read answers 500 (about the way).
 */
export async function GET(request: NextRequest, { params }: { params: Promise<{ id: string }> }) {
  try {
    const { id } = await params;
    const bearer = /^Bearer (\S+)$/.exec(request.headers.get('authorization') ?? '')?.[1];
    const key = verifyDownloadToken(bearer, id);
    if (!key) return NextResponse.json({ error: 'Unauthorized' }, { status: 401, headers: { 'Cache-Control': 'no-store' } });
    const archive = await archiveById(id);
    if (!archive || (archive.state !== 'stored' && archive.state !== 'verified')) return NextResponse.json({ error: 'Not found' }, { status: 404, headers: { 'Cache-Control': 'no-store' } });
    let opened;
    try {
      opened = await openArchive(archive);
    } catch (error) {
      // A copy whose object is gone is about that copy: 404, so a return may go on to an older one. Any other failure to open it (the bucket is down) says nothing about the copy and stays a 500
      if (error instanceof SavedCopyMissing) {
        console.error('[Computer] A copy is in the books but not in the bucket');
        Sentry.captureMessage('A stored computer copy is not in the bucket', { level: 'error', tags: { area: 'computer', step: 'archive_missing' }, extra: { archiveId: id } });
        return NextResponse.json({ error: 'Not found' }, { status: 404, headers: { 'Cache-Control': 'no-store' } });
      }
      throw error;
    }
    const stream = opened.stream;
    stream.on('error', (error) => {
      Sentry.captureException(error, { tags: { area: 'computer', step: 'archive_download' }, extra: { archiveId: id } });
      console.error('[Computer] A copy failed its check while it was sent:', error instanceof Error ? error.message : 'unknown');
    });
    return new Response(Readable.toWeb(stream) as ReadableStream, {
      status: 200,
      headers: { 'Content-Type': 'application/gzip', 'Content-Length': String(opened.bytes), 'Cache-Control': 'private, no-store' },
    });
  } catch (error) {
    Sentry.captureException(error, { tags: { area: 'computer', step: 'archive_download' } });
    console.error('[Computer] A copy could not be sent:', error instanceof Error ? error.message : 'unknown');
    return NextResponse.json({ error: 'Internal server error' }, { status: 500, headers: { 'Cache-Control': 'no-store' } });
  }
}
