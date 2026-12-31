import { discoverPage } from './discover-browse';
import { publicCollection, withFaces } from './discover-collections';
import { collectionForAnyone, readShowcase } from './showcase';
import { COVER_TONES, coverTone } from './discover-cover';
import { publicMaker } from './discover-makers';
import { GalleryError, noStore } from './discover-gallery';
import { getPlayOrigin, ownOrigin } from './origin-policy';

// Standalone, script-free visitor views. Neither the Orbit shell nor its
// signed-in profile are part of a maker address.
const headings = {
  en: { goneCollection: 'This collection isn’t available', goneMaker: 'This maker page isn’t available',
    goneWhy: 'The link may be old, or its maker made it private.', explore: 'Explore Discover', now: 'On Discover now',
    collectionBy: 'Collection by {name}', collection: 'Collection', team: 'Collection by the Universe team',
    failed: 'Something went wrong on our side', retry: 'The page didn’t load this time. Try again in a moment.', again: 'Try again',
    withBrick: '{person} with {brick}', pinned: 'Pinned', work: 'Work', collections: 'Collections', brick_template: 'Brick template',
    app: 'App', page: 'Page', markdown: 'Doc', svg: 'Picture',
    goneShowcase: 'This Showcase isn’t available', goneShowcaseWhy: 'The link may be old, or the Showcase was closed.',
    showcaseOf: '{name} Showcase', offer: 'Offer your work', everything: 'Everything' },
  ar: { goneCollection: 'هذه المجموعة غير متاحة', goneMaker: 'صفحة الصانع هذه غير متاحة',
    goneWhy: 'قد يكون الرابط قديمًا، أو أن صاحبها جعلها خاصة.', explore: 'تصفّح «اكتشف»', now: 'الآن في «اكتشف»',
    collectionBy: 'مجموعة من {name}', collection: 'مجموعة', team: 'مجموعة من فريق Universe',
    failed: 'حدث خطأ من جهتنا', retry: 'لم تُحمّل الصفحة هذه المرة. حاول مرة أخرى بعد قليل.', again: 'حاول مجددًا',
    withBrick: '{person} مع {brick}', pinned: 'مثبّت', work: 'الأعمال', collections: 'المجموعات', brick_template: 'قالب بريك',
    app: 'تطبيق', page: 'صفحة', markdown: 'مستند', svg: 'صورة',
    goneShowcase: 'هذا المعرض غير متاح', goneShowcaseWhy: 'قد يكون الرابط قديمًا، أو أن المعرض أُغلق.',
    showcaseOf: 'معرض {name}', offer: 'اعرض عملك', everything: 'كل الأعمال' },
};
const escape = (s: string) => s.replaceAll('&', '&amp;').replaceAll('<', '&lt;').replaceAll('>', '&gt;')
  .replaceAll('"', '&quot;').replaceAll("'", '&#39;');

const styles = `
*{box-sizing:border-box}body{margin:0;background:#0c0b18;color:#faf9ff;font:1rem/1.5 system-ui,sans-serif}
.offer{display:inline-flex;align-items:center;justify-content:center;min-height:48px;margin-top:1rem;padding:0 1.5rem;border-radius:999px;background:linear-gradient(135deg,#8629fc,#4156f6);font-weight:650}
.offer:hover,.offer:focus-visible{color:#fff;text-decoration:none;filter:brightness(1.1)}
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

/** The one credit: the person with the Brick that made it, or whichever of the two may be named. A template is credited to its maker alone. */
function creditLine(w: Words, kind: string, makerName: string | null, brickName: string | null) {
  if (kind === 'brick_template') return makerName;
  if (makerName && brickName) return w.withBrick.replace('{person}', () => makerName).replace('{brick}', () => brickName);
  return makerName ?? brickName;
}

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
    creditLine(w, item.kind, item.makerName, item.brickName))).join('')}</section>`;
}

export type ShowcaseAddress = { showcase: string; collectionId?: string };

/** A universe's Showcase, or one of its collections, as anyone with the link sees it. */
export async function publicShowcase({ showcase, collectionId }: ShowcaseAddress) {
  const view = await readShowcase(showcase, { person: { signedIn: false }, inChat: false });
  if (!view && collectionId) {
    // A private universe's "Anyone" collection stands alone: nothing about the universe, its name included
    const alone = await collectionForAnyone(showcase, collectionId);
    if (alone) return { view: undefined, collection: { id: collectionId, ...alone }, items: alone.items };
  }
  if (!view?.open) throw new GalleryError('not_found', 404);
  if (!collectionId) return { view, collection: undefined, items: view.entries };
  const collection = view.collections.find(one => one.id === collectionId);
  if (!collection) throw new GalleryError('not_found', 404);
  const byId = new Map(view.entries.map(item => [item.entryId, item]));
  return { view, collection, items: collection.entryIds.flatMap(entryId => byId.get(entryId) ?? []) };
}

async function showcaseContent(w: Words, page: ShowcaseAddress) {
  const { view, collection, items } = await publicShowcase(page);
  const name = view ? w.showcaseOf.replace('{name}', () => view.universeName) : '';
  const title = collection ? collection.title : name;
  const intro = collection ? collection.intro : view!.intro;
  const base = `/showcase/${encodeURIComponent(page.showcase)}`;
  // Offering happens in Universe, signed in: the game reads this part of its address once it has loaded. A private universe takes
  // offers from its members, inside it
  const offer = `${getPlayOrigin()}/#discover=1&showcase=${encodeURIComponent(page.showcase)}${collection ? `&collection=${encodeURIComponent(collection.id)}` : ''}`;
  const rows = collection || !view ? '' : view.collections.map(c => `<a class="collection" href="${base}/${encodeURIComponent(c.id)}">
    <strong dir="auto">${escape(c.title)}</strong><small dir="auto">${escape(c.intro)}</small></a>`).join('');
  const head = `${collection && view ? `<p><a href="${base}" dir="auto">${escape(name)}</a></p>` : ''}<h1 dir="auto">${escape(title)}</h1><p dir="auto">${escape(intro)}</p>
    ${view ? `<a class="offer" href="${escape(offer)}">${w.offer}</a>` : ''}`;
  const list = items.length ? `<h2>${collection ? w.work : w.everything}</h2>${grid(w, items)}` : '';
  return {
    title,
    preview: items.length ? { by: name || w.collection, path: `${base}${collection ? `/${encodeURIComponent(collection.id)}` : ''}/cover.png` } : undefined,
    html: head + (rows ? `<h2>${w.collections}</h2><section>${rows}</section>` : '') + list,
  };
}

type Page = { handle: string } | { id: string } | ShowcaseAddress;

async function content(w: Words, page: Page) {
  if ('showcase' in page) return showcaseContent(w, page);
  if ('id' in page) {
    const collection = await publicCollection(page.id);
    const owner = collection.ownerName;
    const by = collection.curated ? w.team : owner ? w.collectionBy.replace('{name}', () => owner) : w.collection;
    return { title: collection.title, preview: collection.entries.length ? { by, path: `/collections/${encodeURIComponent(page.id)}/cover.png` } : undefined, html: `<h1 dir="auto">${escape(collection.title)}</h1><p dir="auto">${escape(collection.intro)}</p>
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

// The two pages a visitor gets instead: one for a link that leads nowhere, one for our own failure. They are drawn as approved on 30 Dec.
const emptyStyles = `
body{background:radial-gradient(700px 420px at 50% 8%,#241650 0,#0f0b1e 60%,#0a0814 100%) fixed #0a0814;min-height:100vh}
main{max-width:46rem;padding:20px}
.logo{display:flex;align-items:center;gap:9px;font-weight:700;font-size:18px}
.middle{text-align:center;padding:34px 6px 0}.middle.tall{padding-top:100px}
.middle h1{font-size:clamp(27px,5vw,38px);line-height:1.18;letter-spacing:-.015em;margin-top:24px}
.middle p{color:#ffffffbd;margin-top:10px}
.button{display:flex;align-items:center;justify-content:center;height:50px;margin:24px auto 0;max-width:20rem;border-radius:999px;background:linear-gradient(135deg,#8629fc,#4156f6);font-weight:650}
.button:hover,.button:focus-visible{color:#fff;text-decoration:none;filter:brightness(1.1)}
.empty{position:relative;display:grid;grid-template-columns:1fr 1fr;gap:9px;width:128px;height:128px;margin:0 auto}
.empty i{border:2px dashed #a78bfa80;border-radius:17px;background:#8b5cf614}
.empty b{position:absolute;left:16px;top:14px;width:96px;height:96px;background:url(/images/discover/cat.png) 50% 0/300% 400% no-repeat;image-rendering:pixelated}
.oops{position:relative;width:170px;height:128px;margin:0 auto}
.oops u{position:absolute;left:25px;right:25px;bottom:0;height:20px;border-radius:50%;background:#00000073;filter:blur(5px)}
.oops img{position:absolute;left:35px;top:14px;width:100px;height:100px;object-fit:contain;image-rendering:pixelated;transform:rotate(-14deg)}
.oops svg{position:absolute;right:6px;top:0;color:#fbbf24}
h2{font-size:15px;margin-block:38px 12px}
.cards{display:flex;gap:12px}.cd{flex:1;min-width:0;display:block}.cd:hover{text-decoration:none}
.cd strong{display:block;margin-top:9px;font-size:14.5px;white-space:nowrap;overflow:hidden;text-overflow:ellipsis}
.by{display:flex;align-items:center;gap:6px;margin-top:4px;font-size:12.5px;line-height:1.35;color:#ffffffb8}
.face{position:relative;flex:none;width:19px;height:19px;border-radius:50%;overflow:hidden;background:#ffffff1f}
.face img{position:absolute;left:-100%;top:0;width:300%;height:400%;image-rendering:pixelated}
.cover{position:relative;display:flex;flex-direction:column;align-items:center;justify-content:center;gap:8%;aspect-ratio:16/11;border-radius:13px;overflow:hidden;box-shadow:inset 0 0 0 1px #ffffff24;background:radial-gradient(circle,#ffffff12 1px,transparent 1px) 0 0/9px 9px,var(--base);color:var(--ink);container-type:inline-size}
.cover bdi{width:88%;text-align:center;white-space:nowrap;overflow:hidden;text-overflow:ellipsis;font:700 clamp(11px,9cqi,22px)/1.25 monospace}
.pixels{display:grid;grid-template-columns:repeat(4,1fr);gap:3px;width:72%}.pixels i{aspect-ratio:3;border-radius:2px;background:var(--tile)}.pixels i.lit{background:#17c77a}
.shape{display:flex;align-items:center;justify-content:space-evenly;width:32%;aspect-ratio:1.2;background:var(--tile);box-shadow:inset 0 9cqi #ffffff38,inset 0 -4cqi #0002}
.shape i{width:6%;aspect-ratio:.4;margin-top:20%;background:#211a33}
.cover small{color:var(--ink);font-size:12px}
${COVER_TONES.map((t, i) => `.tone-${i}{--base:${t.base};--ink:${t.ink};--tile:${t.tile}}`).join('')}
`;

const logo = `<div class="logo"><svg viewBox="0 0 105 141" width="16" height="22" aria-hidden="true"><g transform="translate(-13 -60)"><path fill="#826625" d="M49.06 96.06L13 60H83.15Z"/><path fill="#4D3A16" d="M83.16 130.16L48.08 95.08L83.16 60L118.23 95.08Z"/><path fill="#F47026" d="M13.03 200.3L50.09 163.24L83.19 200.3Z"/><path fill="#EE2528" d="M118.23 165.23L48.08 95.08L13.01 130.16L83.15 200.3Z"/></g></svg>Universe</div>`;
const lost = '<div class="empty" aria-hidden="true"><i></i><i></i><i></i><i></i><b></b></div>';
const broken = `<div class="oops" aria-hidden="true"><u></u><img alt="" src="/images/discover/brick-amber.png"><svg viewBox="0 0 24 24" width="38" height="38" fill="none" stroke="currentColor" stroke-width="2.4" stroke-linecap="round"><path d="M4 14l3 1M10 4l1 4M18 6l-3 4"/></svg></div>`;

function cover(w: Words, format: keyof Words, title: string) {
  const tone = coverTone(title);
  const shape = format === 'brick_template'
    ? '<span class="shape"><i></i><i></i></span>'
    : format === 'app'
    ? `<span class="pixels">${[0, 1, 2, 3, 4, 5, 6, 7].map(i => `<i${i === tone + 2 ? ' class="lit"' : ''}></i>`).join('')}</span>`
    : `<small>${w[format]}</small>`;
  return `<span class="cover tone-${tone}" aria-hidden="true">${shape}<bdi>${escape(title)}</bdi></span>`;
}

/** Three things anyone can open now. A page that leads nowhere still has somewhere to go; with nothing to show, the strip is left out. */
async function onDiscoverNow(w: Words, universe: string) {
  try {
    const { items } = await discoverPage({ shelf: 'new', limit: 3 }, null);
    if (!items.length) return '';
    const list = items.map(item => ({ ...item, makerPicture: undefined as string[] | undefined }));
    // A face only helps: without it the name still stands
    const faced = await withFaces([{ id: 'discover', ownerName: null, entries: list }]).then(r => r[0].entries, () => list);
    const cards = faced.slice(0, 3).map(item => {
      const format = item.kind === 'brick_template' ? 'brick_template' : item.artifactKind === 'app' || item.artifactKind === 'markdown' || item.artifactKind === 'svg' ? item.artifactKind : 'page';
      const href = item.kind === 'brick_template' ? universe : `/a/${encodeURIComponent(item.subjectId)}/v/${encodeURIComponent(String(item.version))}`;
      const credit = creditLine(w, item.kind, item.makerName, item.brickName);
      const face = item.makerPicture?.map(url => `<img alt="" src="${escape(url)}">`).join('');
      return `<a class="cd" href="${escape(href)}">${cover(w, format, item.title)}<strong dir="auto">${escape(item.title)}</strong>${
        credit ? `<span class="by">${face ? `<span class="face" aria-hidden="true">${face}</span>` : ''}<bdi>${escape(credit)}</bdi></span>` : ''}</a>`;
    });
    return `<h2>${w.now}</h2><div class="cards">${cards.join('')}</div>`;
  } catch {
    return '';
  }
}

/** What a chat app shows under a pasted link: the collection's name, who it is by, and its covers. */
function linkPreview(title: string, by: string, picture: string) {
  const tags: [string, string][] = [['og:site_name', 'Universe'], ['og:title', title], ['og:description', by], ['og:image', picture],
    ['og:image:width', '1200'], ['og:image:height', '630']];
  return tags.map(([name, value]) => `<meta property="${name}" content="${escape(value)}">`).join('') + '<meta name="twitter:card" content="summary_large_image">';
}

export async function galleryPage(request: Request, page: Page) {
  const lang = /^ar\b/i.test(request.headers.get('accept-language') || '') ? 'ar' : 'en';
  let status = 200;
  const words = headings[lang];
  let body: { title: string; html: string; styles?: string; preview?: { by: string; path: string } };
  try {
    body = await content(words, page);
  } catch (error) {
    status = error instanceof GalleryError ? error.status : 503;
    if (status === 503) {
      body = { title: words.failed, styles: emptyStyles, html: `${logo}<div class="middle tall">${broken}<h1>${words.failed}</h1><p>${words.retry}</p><a class="button" href="">${words.again}</a></div>` };
    } else {
      // Gone, private and deleted are one page: it never says which, so a private collection stays private
      const title = 'showcase' in page ? words.goneShowcase : 'id' in page ? words.goneCollection : words.goneMaker;
      const why = 'showcase' in page ? words.goneShowcaseWhy : words.goneWhy;
      // Universe opens on Discover: the game reads this part of its address once it has loaded
      const universe = `${getPlayOrigin()}/#discover=1`;
      body = { title, styles: emptyStyles, html: `${logo}<div class="middle">${lost}<h1>${title}</h1><p>${why}</p><a class="button" href="${escape(universe)}">${words.explore}</a></div>${await onDiscoverNow(words, universe)}` };
    }
  }
  return new Response(`<!doctype html><html lang="${lang}" dir="${lang === 'ar' ? 'rtl' : 'ltr'}"><head>
    <meta charset="utf-8"><meta name="robots" content="noindex"><meta name="viewport" content="width=device-width,initial-scale=1">
    <title>${escape(body.title)}</title>${body.preview ? linkPreview(body.title, body.preview.by, ownOrigin(request) + body.preview.path) : ''}<style>${styles}${body.styles ?? ''}</style></head><body><main>${body.html}</main></body></html>`,
  { status, headers: {
    ...noStore, 'Content-Type': 'text/html; charset=utf-8', 'Referrer-Policy': 'no-referrer', 'Vary': 'Accept-Language',
    'Content-Security-Policy': "default-src 'none'; img-src 'self' http: https:; style-src 'unsafe-inline'; frame-ancestors 'none'; base-uri 'none'; form-action 'none'",
  } });
}
