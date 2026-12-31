import { randomBytes } from 'node:crypto';
import { NextRequest, NextResponse } from 'next/server';
import { finishSignIn, SignInError } from '@/lib/brick-device/fresh-sign-in';
import { ownOrigin } from '@/lib/origin-policy';
import { reportFailure } from '@/lib/report-failure';

export const runtime = 'nodejs';

/** A value written into the page's script: nothing in it can end the script. */
const literal = (value: unknown): string => JSON.stringify(value).replace(/</g, '\\u003c');
const text = (value: string): string => value.replace(/[&<>"]/g, (c) => `&#${c.charCodeAt(0)};`);

function page(message: string, proof: string | null, origin: string, status: number): NextResponse {
  const nonce = randomBytes(16).toString('base64');
  // Handed only to the window that opened this one, and only if it is Orbit's own page
  const script = proof
    ? `<script nonce="${nonce}">if (window.opener) { window.opener.postMessage(${literal({ type: 'universe-device-signed-in', proof })}, ${literal(origin)}); window.close(); } else { document.body.textContent = ${literal('Signed in. Go back to Universe, sign out and in once more, then scan the square again.')}; }</script>`
    : '';
  const html = `<!doctype html><html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width, initial-scale=1"><title>Sign in</title></head><body><p>${text(message)}</p>${script}</body></html>`;
  return new NextResponse(html, {
    status,
    headers: {
      'Content-Type': 'text/html; charset=utf-8',
      'Cache-Control': 'no-store',
      'Referrer-Policy': 'no-referrer',
      'Content-Security-Policy': `default-src 'none'; script-src 'nonce-${nonce}'; frame-ancestors 'none'`,
    },
  });
}

/** GET: the sign-in service's answer to signing in again. */
export async function GET(request: NextRequest) {
  const origin = ownOrigin(request);
  try {
    return page('Done. You can close this window.', await finishSignIn(request), origin, 200);
  } catch (error) {
    if (!(error instanceof SignInError)) console.error('[Devices] A sign-in could not be checked:', error instanceof Error ? error.name : 'unknown'); reportFailure('api/me/devices/confirm/callback', '[Devices] A sign-in could not be checked', error);
    return page(error instanceof SignInError ? error.message : 'The sign-in could not be checked. Close this window and try again.', null, origin, 400);
  }
}
