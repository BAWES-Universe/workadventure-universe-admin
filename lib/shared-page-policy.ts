/**
 * The Content-Security-Policy of the shared page (/a/:id): never framed itself, and the frames it holds are only its own
 * (a document's, drawn from its text) or the address the artifacts' files are served from. A document that somehow sent
 * its frame elsewhere is stopped by this too. It is read when a request comes in (middleware), not when Orbit is built, so
 * it follows the address the running server is given.
 */
export function sharedPagePolicy(artifactsPublicUrl: string | undefined = process.env.ARTIFACTS_PUBLIC_URL): string {
  let origin: string | undefined;
  try {
    origin = artifactsPublicUrl ? new URL(artifactsPublicUrl).origin : undefined;
  } catch {
    origin = undefined;
  }
  return `frame-ancestors 'none'; frame-src ${["'self'", origin].filter(Boolean).join(' ')};`;
}

/** Text that is safe inside a quoted value. */
const quoted = (text: string): string => text.replace(/&/g, '&amp;').replace(/"/g, '&quot;').replace(/</g, '&lt;').replace(/>/g, '&gt;');

/** The one address, written as a policy source. `;` and `,` would end it, so they are written as codes. */
function sourceOf(address: string): string {
  try {
    const url = new URL(address);
    if (url.protocol !== 'https:' && url.protocol !== 'http:') return "'none'";
    return url.origin + url.pathname.replace(/;/g, '%3B').replace(/,/g, '%2C');
  } catch {
    return "'none'";
  }
}

/**
 * The page an artifact's frame is held in on Orbit's own pages. Those are reached without a new request, so the header of
 * the shared page cannot cover them: the artifact sits in a small page whose policy lets its one frame hold the
 * artifact's address and nothing else. The game holds its artifact frames the same way.
 */
export function heldPageDocument(address: string, title: string, sandbox: string): string {
  return (
    `<!doctype html><html><head><meta charset="utf-8">` +
    `<meta http-equiv="Content-Security-Policy" content="${quoted(`frame-src ${sourceOf(address)}`)}">` +
    `<style>html,body{margin:0;height:100%;overflow:hidden}iframe{display:block;width:100%;height:100%;border:0}</style>` +
    `</head><body><iframe title="${quoted(title)}" src="${quoted(address)}" sandbox="${quoted(sandbox)}" referrerpolicy="no-referrer"></iframe>` +
    `</body></html>`
  );
}
