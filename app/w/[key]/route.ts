import { NextRequest, NextResponse } from 'next/server';
import { allowedSites, langOf, publicConfig } from '@/lib/website-visitors';

export const runtime = 'nodejs';
export const dynamic = 'force-dynamic';

/**
 * GET /w/:key?site=https://example.com&lang=en - the chat in the bubble (item 73), a page on Universe's own address that only
 * the owner's listed sites may frame. No cookie and no session. The script and the styles are public/brick-panel.*.
 */
export async function GET(request: NextRequest, { params }: { params: Promise<{ key: string }> }) {
  const { key } = await params;
  const site = request.nextUrl.searchParams.get('site');
  try {
    const config = await publicConfig(key, site);
    if (!config) return page('', "default-src 'none'; frame-ancestors 'none'", 404);
    const lang = langOf(request.nextUrl.searchParams.get('lang'));
    const data = JSON.stringify({ ...config, key, site, lang, full: request.nextUrl.searchParams.get('full') === '1' }).replace(/</g, '\\u003c');
    const policy = [
      "default-src 'none'",
      "script-src 'self'",
      "style-src 'self'",
      "img-src 'self' data:",
      // Its own address, and the server that writes the replies
      `connect-src 'self' ${new URL(config.botServerUrl).origin}`,
      "base-uri 'none'",
      "form-action 'none'",
      `frame-ancestors ${(await allowedSites(key)).join(' ')}`,
    ].join('; ');
    const html = `<!doctype html>
<html lang="${lang}" dir="${lang === 'ar' ? 'rtl' : 'ltr'}">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1, viewport-fit=cover">
<meta name="robots" content="noindex, nofollow">
<title>${escapeHtml(config.name)}</title>
<link rel="stylesheet" href="/brick-panel.css">
</head>
<body>
<div id="panel"></div>
<script type="application/json" id="brick">${data}</script>
<script src="/brick-panel.js" defer></script>
</body>
</html>`;
    return page(html, policy, 200);
  } catch (error) {
    console.error('[WebsiteBrick] Could not serve the panel:', error instanceof Error ? error.message : 'unknown');
    return page('', "default-src 'none'; frame-ancestors 'none'", 503);
  }
}

const escapeHtml = (value: string) => value.replace(/[&<>"']/g, (c) => `&#${c.charCodeAt(0)};`);

const page = (html: string, policy: string, status: number) =>
  new NextResponse(html, { status, headers: { 'Content-Type': 'text/html; charset=utf-8', 'Content-Security-Policy': policy, 'Cache-Control': 'no-store' } });
