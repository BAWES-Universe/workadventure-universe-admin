import { randomBytes } from 'node:crypto';
import { NextRequest, NextResponse } from 'next/server';
import { ConfirmError, finishConfirmation } from '@/lib/account/fresh-sign-in';
import { ownOrigin } from '@/lib/origin-policy';

export const runtime = 'nodejs';

/** A value written into the page's script: nothing in it can end the script. */
const literal = (value: unknown): string => JSON.stringify(value).replace(/</g, '\\u003c');
const text = (value: string): string => value.replace(/[&<>"]/g, (c) => `&#${c.charCodeAt(0)};`);

function page(message: string, post: { type: string; purpose: string; proof: string } | null, origin: string, status: number): NextResponse {
  const nonce = randomBytes(16).toString('base64');
  // Handed only to the window that opened this one, and only if it is Orbit's own page. With no such window (an app on an
  // iPhone home screen, or a sign-in company that cuts the link), this same tab goes back to the page with the proof after
  // the `#`, which no server sees. It only works from the session that asked, for what it was asked for, once
  const back = post && `${origin}/admin/you#${new URLSearchParams({ confirmed: post.proof, purpose: post.purpose })}`;
  const script = post
    ? `<script nonce="${nonce}">if (window.opener) { window.opener.postMessage(${literal(post)}, ${literal(origin)}); window.close(); } else { window.location.replace(${literal(back)}); }</script>`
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

/** GET /api/me/account/confirm/callback - the identity provider's answer to signing in again. */
export async function GET(request: NextRequest) {
  const origin = ownOrigin(request);
  try {
    const { proof, purpose } = await finishConfirmation(request);
    return page('Done. You can close this window.', { type: 'universe-account-confirmed', purpose, proof }, origin, 200);
  } catch (error) {
    if (!(error instanceof ConfirmError)) console.error('[Account] A sign-in could not be checked:', error instanceof Error ? error.message : 'unknown');
    return page(error instanceof ConfirmError ? error.message : 'The sign-in could not be checked. Close this window and try again.', null, origin, 400);
  }
}
