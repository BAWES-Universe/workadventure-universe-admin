/** Mail, phone and message apps: a link or a script may open them beside a page, which stays where it is. */
const APPS = 'mailto: tel: sms: whatsapp:';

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
  // `blob:` is what a page made itself: it keeps the page's own lock
  return `frame-ancestors 'none'; frame-src ${["'self'", origin].filter(Boolean).join(' ')} blob: ${APPS};`;
}

/** Text that is safe inside a quoted value. */
const quoted = (text: string): string => text.replace(/&/g, '&amp;').replace(/"/g, '&quot;').replace(/</g, '&lt;').replace(/>/g, '&gt;');

/** What tells a page of Orbit's that an artifact tried to go to another website (see components/artifact-frame.tsx). */
export const ARTIFACT_LEFT = 'universe-artifact-left';

/**
 * Hands `report` the address the browser stopped an artifact's frame from going to. Every stop counts, one for a frame a
 * browser extension put there included: a script can give itself an extension's name, so the name cannot be believed.
 */
const onStopped = (report: string): string =>
  `addEventListener("securitypolicyviolation",function(event){` +
  `if(String(event.effectiveDirective||event.violatedDirective).indexOf("frame-src")!==0)return;` +
  `var to=String(event.blockedURI);${report}})`;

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
 * artifact's address and nothing else, and which tells the page around it when the artifact tried to go elsewhere. The
 * game holds its artifact frames the same way.
 */
export function heldPageDocument(address: string, title: string, sandbox: string): string {
  return (
    `<!doctype html><html><head><meta charset="utf-8">` +
    `<meta http-equiv="Content-Security-Policy" content="${quoted(onlyThePage(address))}">` +
    `<style>html,body{margin:0;height:100%;overflow:hidden}iframe{display:block;width:100%;height:100%;border:0}</style>` +
    `<script>${onStopped(`parent.postMessage({universe:"${ARTIFACT_LEFT}",to:to},"*")`)}</script>` +
    `</head><body><iframe title="${quoted(title)}" src="${quoted(address)}" sandbox="${quoted(sandbox)}" referrerpolicy="no-referrer"></iframe>` +
    `</body></html>`
  );
}

/** What an artifact's frame may hold: its own address, the apps, and what the page made itself (`blob:`, under its own lock). */
const onlyThePage = (address: string): string => {
  const source = sourceOf(address);
  return source === "'none'" ? `frame-src ${source}` : `frame-src ${source} blob: ${APPS}`;
};

/**
 * For the shared link page, which frames the artifact itself. It goes in the page before the frame does, so a page that
 * leaves at once is heard although Orbit's own code has not started yet. It also narrows that page's frames to the one
 * artifact: the header can name only the whole file host.
 */
export function sharedPageLeftScript(address: string): string {
  const policy = JSON.stringify(onlyThePage(address)).replace(/</g, '\\u003c');
  return (
    `(function(){var rule=document.createElement("meta");rule.httpEquiv="Content-Security-Policy";rule.content=${policy};` +
    `document.head.appendChild(rule);` +
    onStopped(`window.artifactLeftFor=to;dispatchEvent(new Event("${ARTIFACT_LEFT}"))`) +
    `})()`
  );
}
