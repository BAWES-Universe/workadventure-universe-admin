import { NextRequest, NextResponse } from 'next/server';
import { prisma } from '@/lib/db';
import { getSessionUser } from '@/lib/auth-session';
import { CARD_STAMPS, visibleStamps, type Stamp } from '@/lib/passport';
import { universeColour } from '@/lib/universe-colour';
import { stampNameLength } from '@/lib/stamps';
import { PLAY_ORIGIN } from '@/lib/play-origin';
import { meOriginAllowed, meRespond } from '@/lib/me-route';
import { reportFailure } from '@/lib/report-failure';

export const dynamic = 'force-dynamic';

async function getProfileData(request: NextRequest, uuid: string, limit: number) {
  const user = await prisma.user.findUnique({
    where: { uuid },
    select: { id: true, name: true },
  });
  
  if (!user) {
    return null;
  }
  
  const visitCard = await (prisma as any).visitCard.findUnique({
    where: { userId: user.id },
    select: { bio: true, links: true },
  });
  // The passport is an extra: if it can't be read, the card is still bio and links.
  // The card in the game has no Orbit session of its own, so a friends-only passport shows there only when the browser sends one.
  const viewer = await getSessionUser(request).catch(() => null);
  const stamps = await visibleStamps(viewer?.id ?? null, user.id, limit).catch((error) => {
    console.error('[Profile] Passport failed:', error);
    reportFailure('api/profile/[uuid]', '[Profile] Passport failed', error);
    return [] as Stamp[];
  });
  
  // Someone with a passport but no card yet still shows their stamps; someone with neither has no profile.
  if (!visitCard && stamps.length === 0) {
    return null;
  }
  
  return {
    name: user.name ?? undefined,
    bio: visitCard?.bio ?? undefined,
    // Web links only, so an old javascript: or data: address never runs for whoever opens the profile.
    links: ((visitCard?.links || []) as Array<{ label: string; url: string }>).filter((link) => /^https?:\/\//i.test(link.url)),
    stamps,
  };
}

function escapeHtml(text: string | null | undefined): string {
  if (!text) return '';
  return text
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&#039;');
}

const EARTH_ICON = `<svg class="stamp-icon" xmlns="http://www.w3.org/2000/svg" width="18" height="18" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M21.54 15H17a2 2 0 0 0-2 2v4.54"/><path d="M7 3.34V5a3 3 0 0 0 3 3a2 2 0 0 1 2 2c0 1.1.9 2 2 2a2 2 0 0 0 2-2c0-1.1.9-2 2-2h3.17"/><path d="M11 21.95V18a2 2 0 0 0-2-2a2 2 0 0 1-2-2v-1a2 2 0 0 0-2-2H2.05"/><circle cx="12" cy="12" r="10"/></svg>`;
const TILTS = [-4, 3, -2, 4, -3, 2];

/** One stamp per world, tilted a little, in its universe's colour. */
function renderStamps(stamps: Stamp[]): string {
  if (stamps.length === 0) return '';
  return `<ul class="stamps" aria-label="Passport">${stamps
    .map(
      (stamp, index) => {
        const long = stampNameLength(stamp.world);
        return `<li class="stamp" style="--c: ${universeColour(stamp.universe.id)}; --r: ${TILTS[index % TILTS.length]}deg">
        ${EARTH_ICON}
        <strong${long ? ` data-long="${long}"` : ''}>${escapeHtml(stamp.world)}</strong>
        <em>${stamp.visits} ${stamp.visits === 1 ? 'visit' : 'visits'}</em>
      </li>`;
      },
    )
    .join('')}</ul>`;
}

const LINK_ICON = `<svg class="link-icon" fill="none" stroke="currentColor" viewBox="0 0 24 24" aria-hidden="true"><path stroke-linecap="round" stroke-linejoin="round" stroke-width="2" d="M10 6H6a2 2 0 00-2 2v10a2 2 0 002 2h10a2 2 0 002-2v-4M14 4h6m0 0v6m0-6L10 14"/></svg>`;

/**
 * Someone's profile: their words and links. Embedded (the game's card under their avatar and name), it sits straight
 * on the game's dark panel with no name of its own and no page colour: it declares a dark scheme, as the panel is,
 * so the browser never paints the frame white behind it. On its own it is a small dark page with the name.
 * Someone who has written nothing and added no links gets no line saying so: the embedded card is then empty and
 * zero high, so the game's popup simply ends under their name.
 */
function renderHTML(data: { name?: string; bio?: string; links: Array<{ label: string; url: string }>; stamps: Stamp[] }, isEmbedded: boolean) {
  const name = escapeHtml(data.name);
  const bio = escapeHtml(data.bio);
  const links = data.links ?? [];
  const empty = !data.bio && links.length === 0 && data.stamps.length === 0;
  // Nothing to show inside the game's card: no padding either, or the card would leave an empty band.
  const hideBody = isEmbedded && empty;

  return `<!DOCTYPE html>
<html lang="en">
<head>
  <meta charset="utf-8"/>
  <meta name="viewport" content="width=device-width, initial-scale=1"/>
  <meta name="color-scheme" content="dark"/>
  <title>${name || 'Profile'}</title>
  <style>
    * { margin: 0; padding: 0; box-sizing: border-box; }
    :root { color-scheme: dark; }
    html, body { background: ${isEmbedded ? 'transparent' : '#0f172a'}; }
    body { font-family: Inter, system-ui, -apple-system, 'Segoe UI', sans-serif; color: #fff; -webkit-font-smoothing: antialiased; }
    .profile { display: grid; gap: 14px; ${isEmbedded ? 'padding: 18px 16px;' : 'max-width: 28rem; margin: 0 auto; padding: 32px 20px;'} }
    h1 { font-size: 22px; font-weight: 700; letter-spacing: -0.01em; }
    .bio { font-size: 15px; line-height: 1.5; color: rgb(255 255 255 / 0.82); white-space: pre-wrap; overflow-wrap: anywhere; ${isEmbedded ? 'text-align: center;' : ''} }
    .links { display: grid; gap: 8px; }
    .links-title { font-size: 11px; font-weight: 600; letter-spacing: 0.08em; text-transform: uppercase; color: rgb(255 255 255 / 0.55); }
    .link-item { display: flex; align-items: center; justify-content: space-between; gap: 12px; min-height: 44px; padding: 10px 14px; border-radius: 12px; background: rgb(255 255 255 / 0.08); border: 1px solid rgb(255 255 255 / 0.1); color: #fff; text-decoration: none; font-size: 15px; font-weight: 500; transition: background 160ms, border-color 160ms; }
    .link-item:hover { background: rgb(255 255 255 / 0.14); border-color: rgb(255 255 255 / 0.18); }
    .link-item:focus-visible { outline: 2px solid #8b5cf6; outline-offset: 2px; }
    .link-label { min-width: 0; overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }
    .link-icon { flex: none; width: 16px; height: 16px; color: rgb(255 255 255 / 0.6); }
    .stamps { list-style: none; display: grid; grid-template-columns: repeat(3, minmax(0, 1fr)); gap: 10px; padding: 8px 6px 6px; }
    .stamp { position: relative; display: grid; justify-items: center; align-content: center; gap: 2px; min-height: 96px; padding: 8px 6px; text-align: center; border-radius: 18px; border: 2px dashed color-mix(in srgb, var(--c) 70%, transparent); background: radial-gradient(circle at 50% 30%, color-mix(in srgb, var(--c) 22%, transparent), transparent 70%); transform: rotate(var(--r)); min-width: 0; }
    .stamp::after { content: ''; position: absolute; inset: 4px; border-radius: 14px; border: 1px solid color-mix(in srgb, var(--c) 35%, transparent); pointer-events: none; }
    .stamp-icon { width: 18px; height: 18px; color: #2dd4bf; }
    .stamp strong { max-width: 100%; margin-top: 2px; font-size: 13px; font-weight: 700; letter-spacing: 0.02em; text-transform: uppercase; overflow-wrap: anywhere; }
    .stamp strong[data-long='long'] { font-size: 10px; letter-spacing: 0; }
    .stamp strong[data-long='longer'] { font-size: 9px; letter-spacing: 0; }
    .stamp em { font-style: normal; font-size: 11px; font-weight: 700; color: color-mix(in srgb, var(--c) 75%, white); }
    @media (prefers-reduced-motion: reduce) { .link-item { transition: none; } }
  </style>
  ${isEmbedded ? `
  <script>
    function notifySize() {
      if (!document.body) return;
      const height = document.body.scrollHeight;
      const width = document.body.scrollWidth;
      window.parent.postMessage({ type: 'cvIframeSize', data: { h: height, w: width } }, '*');
    }

    function initResizeObserver() {
      if (!document.body) {
        // Wait for body to be available
        setTimeout(initResizeObserver, 10);
        return;
      }

      try {
        const observer = new ResizeObserver(notifySize);
        observer.observe(document.body);
        notifySize(); // Initial size notification
      } catch (error) {
        console.error('ResizeObserver error:', error);
        // Fallback: just notify on load
        window.addEventListener('load', notifySize);
        setTimeout(notifySize, 100);
      }
    }

    if (document.readyState === 'loading') {
      document.addEventListener('DOMContentLoaded', initResizeObserver);
    } else {
      initResizeObserver();
    }

    window.addEventListener('load', notifySize);

    // Inside the game, a plain click on a link the game can show opens it in the game's window, and that link has no
    // new-tab icon. The game says which links (it checks each page as it does a chat link); every other link, and a
    // Ctrl, Cmd, Shift or middle click, opens a new tab.
    var GAME_ORIGIN = ${JSON.stringify(PLAY_ORIGIN)};
    var openHere = [];

    function askAboutLinks() {
      // No backslashes in here: this script is written inside a template string, which would drop them.
      var urls = Array.prototype.filter
        .call(document.querySelectorAll('a.link-item'), function (link) { return link.protocol === 'https:'; })
        .map(function (link) { return link.href; })
        .slice(0, 10);
      if (urls.length > 0) window.parent.postMessage({ type: 'cvCheckLinks', urls: urls }, GAME_ORIGIN);
    }

    window.addEventListener('message', function (event) {
      if (event.source !== window.parent || event.origin !== GAME_ORIGIN) return;
      var data = event.data;
      if (!data || data.type !== 'cvLinks' || !Array.isArray(data.openHere)) return;
      openHere = data.openHere.filter(function (url) { return typeof url === 'string'; });
      document.querySelectorAll('a.link-item').forEach(function (link) {
        var icon = link.querySelector('.link-icon');
        if (icon) icon.style.display = openHere.indexOf(link.href) === -1 ? '' : 'none';
      });
    });

    document.addEventListener('click', function (event) {
      var link = event.target instanceof Element ? event.target.closest('a.link-item') : null;
      if (!link || openHere.indexOf(link.href) === -1) return;
      if (event.button !== 0 || event.ctrlKey || event.metaKey || event.shiftKey || event.altKey) return;
      event.preventDefault();
      window.parent.postMessage({ type: 'cvOpenLink', url: link.href }, GAME_ORIGIN);
    });

    if (document.readyState === 'loading') {
      document.addEventListener('DOMContentLoaded', askAboutLinks);
    } else {
      askAboutLinks();
    }
  </script>
  ` : ''}
</head>
<body>
  ${hideBody ? '' : `<main class="profile">
    ${!isEmbedded && name ? `<h1>${name}</h1>` : ''}
    ${bio ? `<p class="bio">${bio}</p>` : ''}
    ${links.length > 0 ? `
      <nav class="links" aria-label="Links">
        ${isEmbedded ? '' : '<p class="links-title">Links</p>'}
        ${links.map((link) => `
          <a href="${escapeHtml(link.url)}" target="_blank" rel="noopener noreferrer" class="link-item">
            <span class="link-label">${escapeHtml(link.label)}</span>
            ${LINK_ICON}
          </a>
        `).join('')}
      </nav>
    ` : ''}
    ${renderStamps(data.stamps)}
  </main>`}
</body>
</html>`;
}

/**
 * The card as data, for the game, which draws it itself and keeps it while the player is in the game (game #1585):
 * each stamp comes with its colour and how long its name is, so the game never works those out on its own. Asked with
 * the player's sign-in, so a friends-only passport shows to their friends.
 */
function cardData(data: NonNullable<Awaited<ReturnType<typeof getProfileData>>>) {
  return {
    ...data,
    stamps: data.stamps.map((stamp) => ({
      ...stamp,
      colour: universeColour(stamp.universe.id),
      long: stampNameLength(stamp.world) ?? null,
    })),
  };
}

const jsonRespond = (request: NextRequest, body: unknown, status = 200) => meRespond(request, body, status, 'GET, OPTIONS');

export async function OPTIONS(request: NextRequest) {
  return jsonRespond(request, {}, request.headers.get('origin') && meOriginAllowed(request) ? 204 : 403);
}

export async function GET(
  request: NextRequest,
  { params }: { params: Promise<{ uuid: string }> }
) {
  const { uuid: uuidRaw } = await params;
  const uuid = decodeURIComponent(uuidRaw);
  
  const isEmbeddedRequest = request.nextUrl.searchParams.get('embed') === 'true';
  const data = await getProfileData(request, uuid, isEmbeddedRequest ? CARD_STAMPS : 6);
  
  if (!data) {
    const accept = request.headers.get('accept') || '';
    if (accept.includes('text/html')) {
      return new NextResponse(
        `<!DOCTYPE html><html><head><title>Not Found</title></head><body><h1>Profile not found</h1></body></html>`,
        { status: 404, headers: { 'Content-Type': 'text/html' } }
      );
    }
    return jsonRespond(request, { error: 'Visit card not found' }, 404);
  }
  
  // Check if client wants HTML (browser request) or JSON (API request)
  const accept = request.headers.get('accept') || '';
  const searchParams = request.nextUrl.searchParams;
  const isEmbedded = searchParams.get('embed') === 'true';
  
  // Serve HTML if Accept header includes text/html or if it's a direct browser request
  if (accept.includes('text/html') || (!accept.includes('application/json') && !request.headers.get('x-requested-with'))) {
    // Create response with CSP for iframe embedding
    // Note: We cannot remove X-Frame-Options here because Next.js config headers are applied AFTER route handlers
    // The config rule /api/:path* sets DENY, which will override our deletion.
    // Instead, we rely on the more specific /api/profile/:path* config rule to set SAMEORIGIN,
    // and the CSP frame-ancestors directive for cross-origin support.
    const response = new NextResponse(renderHTML(data, isEmbedded), {
      headers: { 
        'Content-Type': 'text/html; charset=utf-8',
        'Content-Security-Policy': "frame-ancestors 'self' http://play.workadventure.localhost https://play.workadventure.localhost http://play.bawes.localhost https://play.bawes.localhost http://play.bawes.net https://play.bawes.net *;",
      },
    });
    return response;
  }
  
  // Otherwise serve JSON
  return jsonRespond(request, cardData(data));
}
