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
 * Every wording of the script a stored file may end with. When the script changes, the one before it stays in this list:
 * only an exact one is ever taken off, so nothing a page wrote itself is cut.
 */
const WORDINGS: readonly string[] = [OPENER];

export function withoutLinkOpener(html: string): string {
  const wording = WORDINGS.find((one) => html.endsWith(one));
  return wording ? html.slice(0, -wording.length) : html;
}

export function withLinkOpener(html: string): string {
  return withoutLinkOpener(html) + OPENER;
}
