/**
 * A page (an artifact of the kinds `app` and `page`) is shown in a frame that holds its own address and nothing else, so
 * an ordinary link to a website would be stopped there. This small script, added to the file as it is served, opens such a
 * link in a new tab instead. A link to a part of the same page stays in the page, and a link that already names another
 * tab is left as it is.
 *
 * It is part of what is served, never of what was written: it goes on when a page is stored and comes off when the page is
 * read back (Code view, downloads, edits).
 */
const OPEN_TAG = '<script data-universe-links>';

const OPENER = `${OPEN_TAG}addEventListener("click", function (event) {
  var link = (event.composedPath ? event.composedPath() : [event.target]).find(function (node) {
    return (node.localName === "a" || node.localName === "area") && (node.hasAttribute("href") || node.hasAttribute("xlink:href"));
  });
  if (!link) return;
  var target = (link.getAttribute("target") || "").toLowerCase();
  if (target && target !== "_self" && target !== "_parent" && target !== "_top") return;
  var to;
  try {
    to = new URL(link.getAttribute("href") || link.getAttribute("xlink:href"), document.baseURI);
  } catch (error) {
    return;
  }
  if (to.protocol !== "http:" && to.protocol !== "https:") return;
  if (to.href.split(/[?#]/)[0] === location.href.split(/[?#]/)[0]) return;
  link.setAttribute("target", "_blank");
  link.setAttribute("rel", "noopener noreferrer");
}, true);</script>`;

/** The page without the script, whichever wording of it the file was stored with. Only one at the very end is taken off. */
export function withoutLinkOpener(html: string): string {
  const at = html.lastIndexOf(OPEN_TAG);
  if (at < 0 || !html.endsWith('</script>') || html.indexOf('</script>', at) !== html.length - '</script>'.length) return html;
  return html.slice(0, at);
}

export function withLinkOpener(html: string): string {
  return withoutLinkOpener(html) + OPENER;
}
