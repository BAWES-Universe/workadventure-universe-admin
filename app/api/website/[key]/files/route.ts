import { NextRequest } from 'next/server';
import { getClientIp } from '@/lib/utils';
import { asVisitor, visitorToken } from '@/lib/website-http';
import { WebsiteError } from '@/lib/website-brick';
import { FILE_BYTES_MAX, addVisitorFile } from '@/lib/website-visitors';

export const runtime = 'nodejs';

/** POST /api/website/:key/files (multipart "file") - a visitor's file, only where the owner turned files on. */
export async function POST(request: NextRequest, { params }: { params: Promise<{ key: string }> }) {
  const { key } = await params;
  return asVisitor(async () => {
    // Refused from its length before any of it is read into memory
    if (Number(request.headers.get('content-length') ?? 0) > FILE_BYTES_MAX + 64 * 1024) throw new WebsiteError('That file is too large.', 413, 'too_big');
    const form = await request.formData().catch(() => null);
    const file = form?.get('file');
    if (!(file instanceof File)) throw new WebsiteError('Send one file.', 400);
    if (file.size > FILE_BYTES_MAX) throw new WebsiteError('That file is too large.', 413, 'too_big');
    return addVisitorFile({ siteKey: key, token: visitorToken(request), name: file.name, type: file.type, bytes: Buffer.from(await file.arrayBuffer()), ip: getClientIp(request) });
  });
}
