import type { NextRequest } from 'next/server';
import { brickJson, brickOwner } from '@/lib/brick-api';

export function reply(request: NextRequest, body: unknown, status = 200) {
  const response = brickJson(request, body, status);
  response.headers.set('Cache-Control', 'private, no-store');
  response.headers.set('X-Robots-Tag', 'noindex');
  return response;
}

export function preflight(request: NextRequest) {
  return reply(request, {});
}

export async function signedIn(request: NextRequest, run: (viewer: string) => Promise<ReturnType<typeof reply>>) {
  try {
    if (request.method === 'POST' && (!request.headers.get('authorization') ||
      request.headers.get('content-type')?.split(';')[0].trim() !== 'application/json')) {
      return reply(request, { ok: false }, 401);
    }
    const account = await brickOwner(request);
    if (account.userId === undefined) return account.response;
    return await run(account.userId);
  } catch {
    return reply(request, { ok: false, retry: true }, 503);
  }
}
