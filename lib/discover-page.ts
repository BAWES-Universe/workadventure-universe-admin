import { publicCollection } from './discover-collections';
import { publicMaker } from './discover-makers';
import { GalleryError, noStore } from './discover-gallery';

// Standalone, script-free visitor views. Neither the Orbit shell nor its
// signed-in profile are part of a maker address.
const headings = {
  en: { unavailable: 'This link is not available', failed: 'This could not be loaded', retry: 'Try again in a moment.',
    pinned: 'Pinned', work: 'Work', collections: 'Collections', brick_template: 'Brick template',
    app: 'App', page: 'Page', markdown: 'Doc', svg: 'Picture' },
  ar: { unavailable: 'هذا الرابط غير متاح', failed: 'تعذّر التحميل', retry: 'حاول مرة أخرى بعد قليل.',
    pinned: 'مثبّت', work: 'الأعمال', collections: 'المجموعات', brick_template: 'قالب بريك',
    app: 'تطبيق', page: 'صفحة', markdown: 'مستند', svg: 'صورة' },
};
const escape = (s: string) => s.replaceAll('&', '&amp;').replaceAll('<', '&lt;').replaceAll('>', '&gt;')
  .replaceAll('"', '&quot;').replaceAll("'", '&#39;');

const styles = `
*{box-sizing:border-box}body{margin:0;background:#0c0b18;color:#faf9ff;font:1rem/1.5 system-ui,sans-serif}
main{max-width:65rem;margin:auto;padding:clamp(1rem,5vw,3rem);overflow-wrap:anywhere}
header{display:flex;align-items:center;gap:1rem}h1,h2,p{margin:0}h2{font-size:1.25rem;margin-block:1.6rem .75rem}
.avatar{position:relative;flex:none;width:4rem;height:4rem;border-radius:1rem;overflow:hidden;background:#222034}
.avatar img{position:absolute;left:-4rem;top:0;width:12rem;height:16rem;image-rendering:pixelated}
section{display:grid;grid-template-columns:repeat(auto-fill,minmax(min(100%,12rem),1fr));gap:1rem}
a{color:inherit;text-decoration:none}a:hover,a:focus-visible{color:#c6b9ff;text-decoration:underline}
article,.collection{display:grid;align-content:start;gap:.35rem;min-width:0}
.tile,.collection{padding:1rem;border-radius:1rem;border:1px solid #39364b;background:#211d39}
.tile{display:flex;align-items:center;justify-content:center;aspect-ratio:5/3;font-weight:700;color:#d1c4ff}
.brick_template{background:#681c42;color:#ffe3ef}small,p{color:#cecbdc}
`;
type Words = typeof headings.en;

function card(w: Words, kind: string, id: string, version: number, title: string, credit?: string | null) {
  const tile = kind === 'brick_template' || kind === 'app' || kind === 'markdown' || kind === 'svg' ? kind : 'page';
  const content = `<div class="tile ${tile}">${w[tile]}</div><strong dir="auto">${escape(title)}</strong>`;
  // Public pages open at the version the card was approved at: the link opens that version, or says it is not available any more. The version
  // is in the PATH so that an Orbit from before it answers 404 (a query it does not know it would ignore, and open another version). Templates open in the game's authenticated look-before-use flow, never via a running Brick's address.
  const target = tile === 'brick_template' ? content : `<a href="/a/${encodeURIComponent(id)}/v/${encodeURIComponent(String(version))}">${content}</a>`;
  return `<article>${target}${credit ? `<small dir="auto">${escape(credit)}</small>` : ''}</article>`;
}

type Items = Awaited<ReturnType<typeof publicCollection>>['entries'];
function grid(w: Words, items: Items) {
  return `<section>${items.map(item => card(w, item.artifactKind ?? item.kind, item.subjectId, item.version, item.title,
    [item.makerName, item.brickName].filter(Boolean).join(' · '))).join('')}</section>`;
}

async function content(w: Words, page: { handle: string } | { id: string }) {
  if ('id' in page) {
    const collection = await publicCollection(page.id);
    return { title: collection.title, html: `<h1 dir="auto">${escape(collection.title)}</h1><p dir="auto">${escape(collection.intro)}</p>
      <h2>${w.work}</h2>${grid(w, collection.entries)}` };
  }
  const maker = await publicMaker(page.handle);
  const { name, bio, pin, picture, items, collections } = maker;
  const layers = picture.map(url => `<img alt="" src="${escape(url)}">`).join('');
  const top = `<header><div class="avatar">${layers}</div><div><h1 dir="auto">${escape(name)}</h1><p dir="auto">${escape(bio)}</p></div></header>`;
  const pinned = pin ? `<h2>${w.pinned}</h2><section>${card(w, pin.kind, pin.artifactId, pin.version, pin.title, pin.why)}</section>` : '';
  const work = items.length ? `<h2>${w.work}</h2>${grid(w, items)}` : '';
  const rows = collections.map(c => `<a class="collection" href="/collections/${encodeURIComponent(c.id)}">
    <strong dir="auto">${escape(c.title)}</strong><small dir="auto">${escape(c.intro)}</small></a>`).join('');
  return { title: name, html: top + pinned + work + (rows ? `<h2>${w.collections}</h2><section>${rows}</section>` : '') };
}

export async function galleryPage(request: Request, page: { handle: string } | { id: string }) {
  const lang = /^ar\b/i.test(request.headers.get('accept-language') || '') ? 'ar' : 'en';
  let status = 200;
  const words = headings[lang];
  let body: { title: string; html: string };
  try {
    body = await content(words, page);
  } catch (error) {
    status = error instanceof GalleryError ? error.status : 503;
    const title = status === 503 ? words.failed : words.unavailable;
    body = { title, html: `<h1>${title}</h1>${status === 503 ? `<p>${words.retry}</p>` : ''}` };
  }
  return new Response(`<!doctype html><html lang="${lang}" dir="${lang === 'ar' ? 'rtl' : 'ltr'}"><head>
    <meta charset="utf-8"><meta name="robots" content="noindex"><meta name="viewport" content="width=device-width,initial-scale=1">
    <title>${escape(body.title)}</title><style>${styles}</style></head><body><main>${body.html}</main></body></html>`,
  { status, headers: {
    ...noStore, 'Content-Type': 'text/html; charset=utf-8', 'Referrer-Policy': 'no-referrer', 'Vary': 'Accept-Language',
    'Content-Security-Policy': "default-src 'none'; img-src http: https:; style-src 'unsafe-inline'; frame-ancestors 'none'; base-uri 'none'; form-action 'none'",
  } });
}
