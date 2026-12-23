import { NextRequest } from 'next/server';
import { asVisitor, visitorAddress, visitorToken } from '@/lib/website-http';
import { WebsiteError } from '@/lib/website-brick';
import { FILE_BYTES_MAX, FORM_BYTES_EXTRA, releaseVisitorFile, reserveVisitorFile, storeVisitorFile } from '@/lib/website-visitors';

export const runtime = 'nodejs';

/** The body, read as it arrives and dropped the moment it passes the length it declared. */
async function readUpTo(request: NextRequest, length: number): Promise<Buffer> {
  const reader = request.body?.getReader();
  if (!reader) throw new WebsiteError('Send one file.', 400);
  const chunks: Uint8Array[] = [];
  let read = 0;
  for (;;) {
    const { done, value } = await reader.read();
    if (done) return Buffer.concat(chunks);
    read += value.byteLength;
    if (read > length) {
      await reader.cancel().catch(() => undefined);
      throw new WebsiteError('That file is too large.', 413, 'too_big');
    }
    chunks.push(value);
  }
}

/**
 * POST /api/website/:key/files (multipart "file") - a visitor's file, only where the owner turned files on. The token, files
 * being on, the limits and the space are all checked before the body is read; a request that does not say its length is refused.
 */
export async function POST(request: NextRequest, { params }: { params: Promise<{ key: string }> }) {
  const { key } = await params;
  return asVisitor(async () => {
    const header = request.headers.get('content-length');
    if (!header || !/^\d+$/.test(header)) throw new WebsiteError('Send one file, with its length.', 411);
    const length = Number(header);
    if (length > FILE_BYTES_MAX + FORM_BYTES_EXTRA) throw new WebsiteError('That file is too large.', 413, 'too_big');
    const hold = await reserveVisitorFile({ siteKey: key, token: visitorToken(request), declared: length, ip: visitorAddress(request) });
    let file: File;
    let bytes: Buffer;
    try {
      const body = await readUpTo(request, length);
      const form = await new Response(new Uint8Array(body), { headers: { 'content-type': request.headers.get('content-type') ?? '' } }).formData().catch(() => null);
      const sent = form?.get('file');
      if (!(sent instanceof File)) throw new WebsiteError('Send one file.', 400);
      file = sent;
      bytes = Buffer.from(await sent.arrayBuffer());
    } catch (error) {
      await releaseVisitorFile(hold.id);
      throw error;
    }
    return storeVisitorFile(hold, { name: file.name, type: file.type, bytes });
  });
}
