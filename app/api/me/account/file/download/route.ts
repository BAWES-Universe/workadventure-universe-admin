import { Readable } from 'node:stream';
import { NextRequest, NextResponse } from 'next/server';
import { getSessionUser } from '@/lib/auth-session';
import { takeProof } from '@/lib/account/fresh-sign-in';
import { fileState, openFile } from '@/lib/account/file';
import { fromOrbit, readBody, reply, SIGN_IN_AGAIN } from '@/lib/account/route';

export const runtime = 'nodejs';

/** POST /api/me/account/file/download {proof} - the caller's own file, only after signing in again. Never a public address. */
export async function POST(request: NextRequest) {
  if (!fromOrbit(request)) return reply({ error: 'Origin not allowed' }, 403);
  const user = await getSessionUser(request);
  if (!user) return reply({ error: 'Unauthorized' }, 401);
  // Looked at first, so a sign-in is not used up on a file that is not there
  if ((await fileState(user.id)).status !== 'ready') return reply({ error: 'There is no file to download. Make a new one.' }, 404);
  const { proof } = await readBody(request);
  if (!(await takeProof(request, user.id, 'download', proof))) return reply(SIGN_IN_AGAIN, 403);
  try {
    const file = await openFile(user.id);
    if (!file) return reply({ error: 'There is no file to download. Make a new one.' }, 404);
    return new NextResponse(Readable.toWeb(Readable.from(file.body, { objectMode: false })) as ReadableStream<Uint8Array>, {
      headers: {
        'Content-Type': 'application/zip',
        'Content-Disposition': 'attachment; filename="universe-my-data.zip"',
        'Content-Length': String(file.bytes),
        'Cache-Control': 'private, no-store',
      },
    });
  } catch (error) {
    console.error('[Account] A data file could not be opened:', error instanceof Error ? error.message : 'unknown');
    return reply({ error: 'The file could not be opened. Try again.' }, 502);
  }
}
