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
  // Past what may stand before a doctype: space, comments and `<?…>`. One step at a time, so a long file costs one pass
  for (;;) {
    while ('\t\n\f\r '.includes(html[at] ?? 'x')) at++;
    const comment = html.startsWith('<!--', at);
    if (!comment && !html.startsWith('<?', at)) break;
    const end = html.indexOf(comment ? '-->' : '>', at + 2);
    if (end < 0) return first;
    at = end + (comment ? 3 : 1);
  }
  const doctype = /<!doctype[^>]*>/iy;
  doctype.lastIndex = at;
  return doctype.test(html) ? doctype.lastIndex : first;
}

/** Taken off wherever it stands: an edit made to the stored file as it is may have put something in front of it. */
export function withoutLinkOpener(html: string): string {
  return WORDINGS.reduce((page, wording) => page.split(wording).join(''), html);
}

export function withLinkOpener(html: string): string {
  const page = withoutLinkOpener(html);
  const at = pageStart(page);
  return page.slice(0, at) + OPENER + page.slice(at);
}
