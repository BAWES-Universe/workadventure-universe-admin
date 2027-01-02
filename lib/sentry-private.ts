/**
 * The address of a private artifact's file holds its pass (game #1994, lib/artifact-pass.ts), so nothing about a request
 * for one is traced, and an error that happens while serving one is sent without the pass.
 */
// Not the route's own name ("/af/[token]/..."): that is no pass, and an error's file names and its group keep it as it is
const PRIVATE_FILE = /\/af\/(?!\[)[^/?#\s]+/g;

function holdsVoiceRoute(value: unknown) {
  return typeof value === 'string' && /\/api\/voice\/addressed(?:[/?#\s]|$)/.test(value);
}

/** The body, outgoing request and provider errors for a voice decision are private. Drop the complete event. */
export function isVoiceEvent(event: object): boolean {
  const e = event as { request?: { url?: unknown }; transaction?: unknown; contexts?: { nextjs?: { request_path?: unknown } } };
  return [e.request?.url, e.transaction, e.contexts?.nextjs?.request_path].some(holdsVoiceRoute);
}

function holdsPrivateAddress(value: unknown): boolean {
  return typeof value === 'string' && /\/af\//.test(value);
}

/** Is this trace about a request for a private artifact's file? */
export function isPrivateFileTrace(context: { name?: string; attributes?: Record<string, unknown>; normalizedRequest?: { url?: string } }): boolean {
  if (holdsPrivateAddress(context.name) || holdsPrivateAddress(context.normalizedRequest?.url)) return true;
  return Object.values(context.attributes ?? {}).some(holdsPrivateAddress);
}

// Searches, private collections, profiles and reports arrive in request bodies.
// Never take a trace of those requests or keep their data in fetch breadcrumbs.
// A company key is typed into a decision model's Add sheet and posted to these
const DECISION_ROUTE = /\/api\/admin\/decisions(?:[/?#\s]|$)/;
const isDecisionRequest = (value: unknown) => typeof value === 'string' && DECISION_ROUTE.test(value);

const DISCOVER_ROUTE = /\/api\/(?:discover|collections|makers|admin\/discover\/(?:cases|collections))(?:[/?#]|$)/;
// A Brick's look at its computer (file names, searched words) is a request body too
const LOOK_ROUTE = /\/api\/bots\/[^/?#]+\/computer-look(?:[/?#]|$)/;
const isDiscoverRequest = (value: unknown) => typeof value === 'string' && (DISCOVER_ROUTE.test(value) || LOOK_ROUTE.test(value));

/** Linking and using a device: digits, secrets, tokens, tickets and keys travel only in these requests' bodies and headers. */
const DEVICE_ROUTE = /\/api\/(?:me\/)?devices(?:[/?#]|$)/;
const isDeviceRequest = (value: unknown) => typeof value === 'string' && DEVICE_ROUTE.test(value);
const isUntraced = (value: unknown) => isDiscoverRequest(value) || isDeviceRequest(value);

/** The sampler for Sentry.init: private files, gallery bodies and device linking stay out of traces. */
export function tracesSamplerAt(rate: number) {
  return (context: { name?: string; attributes?: Record<string, unknown>; normalizedRequest?: { url?: string }; inheritOrSampleWith: (fallback: number) => number }): number =>
    isPrivateFileTrace(context) || isUntraced(context.name) || isUntraced(context.normalizedRequest?.url)
      || [context.name, context.normalizedRequest?.url, ...Object.values(context.attributes ?? {})].some(holdsVoiceRoute)
      || [context.name, context.normalizedRequest?.url, ...Object.values(context.attributes ?? {})].some(isDecisionRequest)
      || Object.values(context.attributes ?? {}).some(isUntraced) ? 0 : context.inheritOrSampleWith(rate);
}

/** The same text with every pass taken out. */
export function withoutPass(value: string): string {
  return value.replace(PRIVATE_FILE, '/af/[pass]');
}

/** How deep an event is read. Sentry's own events are a few levels deep; this only keeps a strange one from running on. */
const MAX_DEPTH = 12;

function scrub(holder: Record<string, unknown> | unknown[], depth: number, seen: WeakSet<object>): void {
  if (seen.has(holder)) return;
  seen.add(holder);
  const entries: [string | number, unknown][] = Array.isArray(holder) ? holder.map((value, index) => [index, value]) : Object.entries(holder);
  for (const [key, value] of entries) {
    // The SDK's working notes are not part of the report: they hold the live scopes, the client and its timers. Writing
    // '[too deep to read]' into those overwrote Node's own timer list and stopped the server (30 Dec 2026)
    if (depth === 0 && key === 'sdkProcessingMetadata') continue;
    if (typeof value === 'string') {
      if (holdsPrivateAddress(value)) (holder as Record<string | number, unknown>)[key] = withoutPass(value);
    } else if (value !== null && typeof value === 'object') {
      // What is too deep to be read is not sent (it could hold a pass), rather than sent unread
      if (depth + 1 > MAX_DEPTH) (holder as Record<string | number, unknown>)[key] = '[too deep to read]';
      else scrub(value as Record<string, unknown> | unknown[], depth + 1, seen);
    }
  }
}

/**
 * For Sentry's beforeSend: the event with the pass taken out, wherever it is written.
 *
 * Not only its address and its name. Next.js reports a failure outside the route's own code through
 * Sentry.captureRequestError (instrumentation.ts), which writes the path it was asked for into
 * `contexts.nextjs.request_path`; a media file's request names the page in its Referer header; and an error's own text
 * can quote either. Every text in the event is read, so a field the SDK adds later is covered too.
 */
export function scrubPrivateAddress<E extends object>(event: E): E {
  scrub(event as Record<string, unknown>, 0, new WeakSet());
  // The one text of the SDK's notes that is sent: the trace's name, in the envelope's header. A copy: the SDK holds the other
  const record = event as { sdkProcessingMetadata?: { dynamicSamplingContext?: { transaction?: string } } };
  const metadata = record.sdkProcessingMetadata;
  const trace = metadata?.dynamicSamplingContext;
  if (trace?.transaction && holdsPrivateAddress(trace.transaction)) {
    record.sdkProcessingMetadata = { ...metadata, dynamicSamplingContext: { ...trace, transaction: withoutPass(trace.transaction) } };
  }
  return event;
}


/**
 * A key is typed into the safe form of Keys for Apps (game #2044) and posted to /api/me/apps/key-forms/:id/key, or typed on an App's page
 * and posted with the App's connect (/api/me/apps/ready-made, its `fields`); a person's own GitHub key to /api/me/apps/github/key or repo-key; a super admin's developer app secret is posted to
 * /api/admin/provider-apps/:key/setup. The key is only ever the
 * body of those requests, so an error report about it is sent without the body, the cookies and the headers, whatever the SDK captured.
 */
const KEY_ROUTE = /\/api\/me\/apps\/key-forms\/[^/?#]+\/key|\/api\/me\/apps\/github\/(?:repo-)?key(?:[/?#]|$)|\/api\/me\/apps\/ready-made(?:[/?#]|$)|\/api\/admin\/provider-apps\/[^/?#]+\/setup/;

/** What a trace's spans keep of a request: its headers, cookies and body, under the SDK's own names. */
const REQUEST_ATTRIBUTE = /^http\.request\.(?:header|body)(?:\.|$)/;

function dropRequestAttributes(data: Record<string, unknown> | undefined) {
  if (data) for (const key of Object.keys(data)) if (REQUEST_ATTRIBUTE.test(key)) delete data[key];
}

/**
 * Opening a shared page, and asking whether it was taken back, send the proof that this browser was shown it
 * (lib/artifact-seen) in the body.
 */
const SEEN_PROOF_ROUTE = /\/api\/artifacts\/[^/?#]+\/(?:open|taken-back)(?:[/?#]|$)/;

export function scrubKeyRequest<E extends object>(event: E): E {
  const request = (event as { request?: { url?: string; data?: unknown; cookies?: unknown; headers?: unknown; query_string?: unknown } }).request;
  const sensitiveRoute = (value: unknown) => isUntraced(value) || isDecisionRequest(value) || (typeof value === 'string' && (KEY_ROUTE.test(value) || SEEN_PROOF_ROUTE.test(value)));
  const contexts = (event as { contexts?: { nextjs?: { request_path?: unknown }; trace?: { data?: Record<string, unknown> } } }).contexts;
  // A trace (beforeSendTransaction) also names its route, and keeps a copy of the request on its spans
  const traced = contexts?.trace?.data;
  const sensitive = [request?.url, contexts?.nextjs?.request_path, (event as { transaction?: unknown }).transaction, traced?.['http.target'], traced?.['url.full']].some(sensitiveRoute);
  if (sensitive) {
    dropRequestAttributes(traced);
    const spans = (event as { spans?: { data?: Record<string, unknown> }[] }).spans;
    if (Array.isArray(spans)) for (const span of spans) dropRequestAttributes(span?.data);
  }
  if (request && sensitive) {
    delete request.data;
    delete request.cookies;
    delete request.headers;
    delete request.query_string;
    // The sign-in service's answer to signing in again comes in the address
    if (typeof request.url === 'string' && isDeviceRequest(request.url)) request.url = request.url.split('?')[0];
  }
  // The breadcrumbs the SDK keeps of a failed fetch carry its request body too
  const breadcrumbs = (event as { breadcrumbs?: { data?: { url?: unknown; request_body?: unknown } }[] }).breadcrumbs;
  if (Array.isArray(breadcrumbs)) for (const crumb of breadcrumbs) if (crumb?.data && sensitiveRoute(crumb.data.url)) delete crumb.data.request_body;
  return event;
}
