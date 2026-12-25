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
const OPENER = `<script data-universe-links>function universeDrawn(ask) {
  if (parent !== window) parent.postMessage({ universe: "universe-artifact-drawn", ask: ask }, "*");
}
addEventListener("load", function () {
  universeDrawn();
});
addEventListener("message", function (event) {
  if (event.source === parent && event.data && event.data.universe === "universe-artifact-drawn?" && document.readyState === "complete") universeDrawn(event.data.ask);
});
addEventListener("click", function (event) {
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
    to = new URL(href, document.baseURI);
  } catch (error) {
    return;
  }
  if (to.protocol === "javascript:" || to.protocol === "data:" || to.protocol === "blob:") return;
  if ((to.protocol === "http:" || to.protocol === "https:") && to.href.split(/[?#]/)[0] === location.href.split(/[?#]/)[0]) return;
  link.setAttribute("target", "_blank");
  link.setAttribute("rel", "noopener noreferrer");
}, true);</script>`;

/**
 * Every wording of the script a stored file may hold. When the script changes, the one before it stays in this list:
 * only an exact one is ever taken off, so nothing a page wrote itself is cut.
 */
const WORDINGS: readonly string[] = [OPENER];

/**
 * Where the script goes: right after the doctype, or at the very start of a page without one. Nothing a page wrote can
 * be open there (a textarea, a comment, a script at the end of a file would swallow it), and the doctype stays first.
 */
function pageStart(html: string): number {
  const first = html.startsWith('\uFEFF') ? 1 : 0;
  let at = first;
  // Past what may stand before a doctype: space, comments and the odd `<!…>`, `<?…>` or `</ …>` a browser reads as one.
  // One step at a time, so a long file costs one pass
  for (;;) {
    while ('\t\n\f\r '.includes(html[at] ?? 'x')) at++;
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
      if (!end) return first;
      at = end.index + end[0].length;
      continue;
    }
    const odd = /<(?:!(?!doctype)|\?|\/(?![a-z]))/iy;
    odd.lastIndex = at;
    if (!odd.test(html)) break;
    const end = html.indexOf('>', at + 2);
    if (end < 0) return first;
    at = end + 1;
  }
  const doctype = /<!doctype[^>]*>/iy;
  doctype.lastIndex = at;
  return doctype.test(html) ? doctype.lastIndex : first;
}

/**
 * The page as it was written. One copy of the script comes off: the one where it was put, or else the first, which an
 * edit made to the stored file as it is may have pushed down. A page that quotes the script keeps its quote.
 */
export function withoutLinkOpener(html: string): string {
  const start = pageStart(html);
  for (const wording of WORDINGS) {
    const at = html.startsWith(wording, start) ? start : html.indexOf(wording);
    if (at >= 0) return html.slice(0, at) + html.slice(at + wording.length);
  }
  return html;
}

/** The page as it is served. What it is given is left whole. */
export function withLinkOpener(html: string): string {
  const at = pageStart(html);
  return html.startsWith(OPENER, at) ? html : html.slice(0, at) + OPENER + html.slice(at);
}
