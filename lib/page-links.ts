/**
 * A page (an artifact of the kinds `app` and `page`) is shown in a frame that holds its own address and nothing else, so
 * an ordinary link to a website would be stopped there. This small script, added to the file as it is served, opens such a
 * link (and a mail, phone or message link) in a new tab instead. A link to a part of the same page stays in the page, and a link that already names another
 * tab is left as it is. The script also tells the window holding the page that it has loaded (`universe-artifact-drawn`),
 * and again when asked (`universe-artifact-drawn?`), with the
 * question's `ask` so the window can tell which of its questions is answered: the window cannot see that for itself on a file of another origin.
 *
 * It is part of what is served, never of what was written: it goes on when a page is stored and comes off when the page is
 * read back (Code view, downloads, edits).
 */
const OPENER = `<script data-universe-links>(function () {
var own = document.currentScript;
if (own) own.remove();
var page = window, doc = document, holder = page.parent, here = page.location, Address = page.URL, later = page.setTimeout.bind(page);
function drawn(ask) {
  if (holder !== page) holder.postMessage({ universe: "universe-artifact-drawn", ask: ask }, "*");
}
page.addEventListener("load", function () {
  later(function () {
    drawn();
  });
});
page.addEventListener("message", function (event) {
  if (event.source === holder && event.data && event.data.universe === "universe-artifact-drawn?" && doc.readyState === "complete") drawn(event.data.ask);
});
page.addEventListener("click", function (event) {
  var link = (event.composedPath ? event.composedPath() : [event.target]).find(function (node) {
    return (node.localName === "a" || node.localName === "area") && (node.hasAttribute("href") || node.hasAttribute("xlink:href"));
  });
  if (!link) return;
  var target = (link.getAttribute("target") || "").toLowerCase();
  if (target && target !== "_self" && target !== "_parent" && target !== "_top") return;
  var href = link.getAttribute("href");
  if (href === null) href = link.getAttribute("xlink:href");
  if (!href) return;
  var to;
  try {
    to = new Address(href, doc.baseURI);
  } catch (error) {
    return;
  }
  if (to.protocol === "javascript:" || to.protocol === "data:" || to.protocol === "blob:") return;
  if ((to.protocol === "http:" || to.protocol === "https:") && to.href.split(/[?#]/)[0] === here.href.split(/[?#]/)[0]) return;
  link.setAttribute("target", "_blank");
  link.setAttribute("rel", "noopener noreferrer");
}, true);
})();</script>`;

/**
 * Every wording of the script a stored file may hold. When the script changes, the one before it stays in this list:
 * only an exact one is ever taken off, so nothing a page wrote itself is cut.
 */
const WORDINGS: readonly string[] = [OPENER];

const SPACE = '\t\n\f\r ';

/**
 * Past what may stand between the opening tags: space, comments and the odd `<!…>`, `<?…>` or `</ …>` a browser reads
 * as one. -1 for one that never ends. One step at a time, so a long file costs one pass.
 */
function pastNotes(html: string, from: number): number {
  let at = from;
  for (;;) {
    while (SPACE.includes(html[at] ?? 'x')) at++;
    if (html.startsWith('<!--', at)) {
      // A browser ends a comment at `-->` or `--!>`. `<!-->` and `<!--->` are whole ones; a `--!>` ends one only when both
      // its dashes come after the `<!--`, so `<!--!>` and `<!---!>` are still open
      const closer = /--!?>/g;
      closer.lastIndex = at + 2;
      let end = closer.exec(html);
      while (end && end[0] === '--!>' && end.index < at + 4) {
        closer.lastIndex = end.index + 1;
        end = closer.exec(html);
      }
      if (!end) return -1;
      at = end.index + end[0].length;
      continue;
    }
    const odd = /<(?:!(?!doctype)|\?|\/(?![a-z]))/iy;
    odd.lastIndex = at;
    if (!odd.test(html)) return at;
    const end = html.indexOf('>', at + 2);
    if (end < 0) return -1;
    at = end + 1;
  }
}

/** Where the start tag `<name …>` at `from` ends, or -1 if there is none. A `>` inside a quoted value does not end it. */
function tagEnd(html: string, from: number, name: string): number {
  if (html[from] !== '<' || html.slice(from + 1, from + 1 + name.length).toLowerCase() !== name) return -1;
  let at = from + 1 + name.length;
  if (!`${SPACE}/>`.includes(html[at] ?? 'x')) return -1;
  const skip = (over: string) => {
    while (over.includes(html[at] ?? 'x')) at++;
  };
  while (at < html.length) {
    skip(`${SPACE}/`);
    if (html[at] === '>') return at + 1;
    // An attribute's name takes its first character whatever it is, then runs to a space, `/`, `>` or `=`
    for (at++; at < html.length && !`${SPACE}/>=`.includes(html[at]); at++);
    skip(SPACE);
    if (html[at] !== '=') continue;
    at++;
    skip(SPACE);
    const quote = html[at];
    if (quote === '"' || quote === "'") {
      const close = html.indexOf(quote, at + 1);
      if (close < 0) return -1;
      at = close + 1;
    } else {
      while (at < html.length && !`${SPACE}>`.includes(html[at])) at++;
    }
  }
  return -1;
}

/**
 * Where the script goes: after the doctype, `<html>` and `<head>` tags a page opens with, or at its very start. So it is
 * the first thing in the head: nothing a page wrote can be open there (a textarea, a comment, a script at the end of a
 * file would swallow it), the doctype stays first and the tags keep their attributes.
 */
function openerPlace(html: string): number {
  let place = html.startsWith('\uFEFF') ? 1 : 0;
  let at = pastNotes(html, place);
  if (at < 0) return place;
  const doctype = /<!doctype[^>]*>/iy;
  doctype.lastIndex = at;
  if (doctype.test(html)) place = at = doctype.lastIndex;
  for (const name of ['html', 'head']) {
    const next = pastNotes(html, at);
    if (next < 0) break;
    const end = tagEnd(html, next, name);
    if (end >= 0) place = at = end;
  }
  return place;
}

/** The most the script adds to a stored page, in bytes: how far past its recorded size a stored page is read. */
export const LINK_OPENER_BYTES = Math.max(...WORDINGS.map((one) => Buffer.byteLength(one)));

/**
 * The page as it was written. The script comes off only where it is put, ahead of everything the page holds, so nothing a
 * page wrote can be taken for it: a page that quotes the script keeps its quote.
 */
export function withoutLinkOpener(html: string): string {
  const at = openerPlace(html);
  const wording = WORDINGS.find((one) => html.startsWith(one, at));
  return wording ? html.slice(0, at) + html.slice(at + wording.length) : html;
}

/**
 * The page as it is stored: the script is added even to a page written with a copy of it in that very place, so that
 * reading it back, which takes one off, gives every letter that was written. Such a page runs it twice when served from
 * the file itself, which changes nothing a reader sees.
 */
export function storedWithLinkOpener(html: string): string {
  const at = openerPlace(html);
  return html.slice(0, at) + OPENER + html.slice(at);
}

/** The page as it is served: with the script once, whether or not it has it already. What it is given is left whole. */
export function withLinkOpener(html: string): string {
  return html.startsWith(OPENER, openerPlace(html)) ? html : storedWithLinkOpener(html);
}
