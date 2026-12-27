import { timingSafeEqual } from 'node:crypto';
import type { NextRequest } from 'next/server';
import { z } from 'zod';
import { optedOut, serverOptedOut } from '@/lib/artifact-analytics/record';
import { receiveRender } from '@/lib/artifact-analytics/render';
import { viewerSchema } from '@/lib/artifact-http';
import { getSessionId } from '@/lib/auth-token';
import { ownOrigin } from '@/lib/origin-policy';

export const runtime = 'nodejs';

const receipt = z.object({ renderToken: z.string() }).strict();
const gameReceipt = receipt.extend({ viewer: viewerSchema });
// WHATWG Fetch's keepalive body budget. Bound the actual bytes even without a Content-Length.
// https://github.com/whatwg/fetch/blob/main/fetch.bs#L6207
const MAX_BYTES = 64 * 1024;

async function bodyOf(request: NextRequest): Promise<unknown> {
  if (Number(request.headers.get('content-length')) > MAX_BYTES || !request.body) return null;
  const reader = request.body.getReader();
  const chunks: Uint8Array[] = [];
  let length = 0;
  for (;;) {
    const { value, done } = await reader.read();
    if (done) break;
    length += value.byteLength;
    if (length > MAX_BYTES) {
      await reader.cancel();
      return null;
    }
    chunks.push(value);
  }
  return JSON.parse(Buffer.concat(chunks).toString('utf8'));
}

async function report(request: NextRequest, id: string): Promise<void> {
  if (request.headers.get('content-type')?.split(';')[0].trim().toLowerCase() !== 'application/json') return;
  const auth = request.headers.get('authorization');
  const admin = process.env.ADMIN_API_TOKEN;
  if (auth && admin) {
    // As with /open, the pusher sends its server token directly. Bearer also works.
    const expected = Buffer.from(admin);
    const provided = Buffer.from(auth.replace(/^Bearer\s+/i, '').trim());
    if (expected.length === provided.length && timingSafeEqual(expected, provided)) {
      const parsed = gameReceipt.safeParse(await bodyOf(request));
      if (parsed.success) await receiveRender(id, parsed.data.renderToken, { surface: 'game', person: parsed.data.viewer.person }, serverOptedOut(request.headers));
      return;
    }
  }

  // The public host uses no-referrer, so the browser may send a null Origin. Require positive same-origin
  // evidence in that case. The locked frame has an opaque origin and cannot supply either proof.
  const origin = request.headers.get('origin');
  const site = request.headers.get('sec-fetch-site');
  if (site && site !== 'same-origin') return;
  if (origin && origin !== 'null' ? origin !== ownOrigin(request) : site !== 'same-origin') return;
  const sessionId = getSessionId(request);
  if (auth && !sessionId) return;
  const parsed = receipt.safeParse(await bodyOf(request));
  if (parsed.success) await receiveRender(id, parsed.data.renderToken, { surface: 'public', sessionId }, optedOut(request.headers));
}

/** The host never waits for this. The answer reveals nothing about an App, its viewer or a previous report. */
export async function POST(request: NextRequest, context: { params: Promise<{ id: string }> }) {
  try {
    await report(request, (await context.params).id);
  } catch {
    // Bad body, stale session, unavailable database or missing key. No retries or logs containing secrets.
  }
  return new Response(null, { status: 204, headers: { 'Cache-Control': 'no-store' } });
}
