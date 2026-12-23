import { prisma } from '@/lib/db';
import { checkOutboundUrl } from '@/lib/mcp/outbound-guard';
import { isAppKey } from '@/lib/provider-apps/key';
import { LOGO_HOST } from '@/lib/provider-apps/values';
import { reportFailure } from '@/lib/report-failure';

/**
 * An App's logo, fetched by Orbit and given to the game from Orbit's own address, so the game never names or reaches the provider's host.
 * Only the logo host the list names; a picture type only; a small size only; a redirect is followed by hand, a few hops, each to a public
 * https address (a logo that sends us somewhere else is not used).
 */

export const LOGO_MAX_BYTES = 256 * 1024;
const TYPES = new Set(['image/png', 'image/jpeg', 'image/webp', 'image/gif', 'image/svg+xml']);
const MAX_HOPS = 3;
/** Kept in memory so a page of 50 cards does not ask the provider 50 times (the answer is also cached by the browser and any cache in front). */
let keepMs = process.env.JEST_WORKER_ID ? 0 : 6 * 60 * 60_000;
const MAX_KEPT = 300;
// By App, with the address the logo was read from: a read of the list that gives the App a new logo (or its first) is followed at once
const kept = new Map<string, { at: number; url: string | null; logo: Logo | null }>();

export interface Logo {
  bytes: Uint8Array;
  contentType: string;
}

export function forgetLogos(): void {
  kept.clear();
}

/** Tests only: how long a logo is kept (0 in a test worker unless set). */
export function keepLogosForTests(ms: number): void {
  keepMs = ms;
  kept.clear();
}

type Fetch = typeof fetch;

/** The provider could not answer right now (too many requests, busy, timed out): not a verdict on the logo, so it is not kept. */
const TRANSIENT = Symbol('transient');

/** A status that says "try again later", not "there is no such logo". */
const isTransient = (status: number): boolean => status === 408 || status === 425 || status === 429 || status >= 500;

async function download(first: string, doFetch: Fetch): Promise<Logo | null | typeof TRANSIENT> {
  let url = first;
  for (let hop = 0; hop <= MAX_HOPS; hop += 1) {
    const parsed = new URL(url);
    if (parsed.protocol !== 'https:' || parsed.username || parsed.password) return null;
    // The first address is the logo host; a hop after it only has to be a public https address
    if (hop === 0 ? parsed.hostname !== LOGO_HOST : !(await checkOutboundUrl(url)).allowed) return null;
    const response = await doFetch(url, { redirect: 'manual', signal: AbortSignal.timeout(5_000), headers: { accept: 'image/*' } });
    // An answer that is not used is let go at once, so its connection is not held open until it times out
    const drop = async <T>(value: T): Promise<T> => {
      await response.body?.cancel().catch(() => undefined);
      return value;
    };
    if (response.status >= 300 && response.status < 400) {
      const next = response.headers.get('location');
      await drop(null);
      if (!next) return null;
      url = new URL(next, url).toString();
      continue;
    }
    if (!response.ok) return drop(isTransient(response.status) ? TRANSIENT : null);
    const contentType = (response.headers.get('content-type') ?? '').split(';')[0].trim().toLowerCase();
    if (!TYPES.has(contentType)) return drop(null);
    const declared = Number(response.headers.get('content-length'));
    if (Number.isFinite(declared) && declared > LOGO_MAX_BYTES) return drop(null);
    const reader = response.body?.getReader();
    if (!reader) return drop(null);
    const chunks: Uint8Array[] = [];
    let total = 0;
    for (;;) {
      const { done, value } = await reader.read();
      if (done) break;
      total += value.byteLength;
      if (total > LOGO_MAX_BYTES) {
        await reader.cancel().catch(() => undefined);
        return null;
      }
      chunks.push(value);
    }
    if (total === 0) return null;
    const bytes = new Uint8Array(total);
    let at = 0;
    for (const chunk of chunks) {
      bytes.set(chunk, at);
      at += chunk.byteLength;
    }
    return { bytes, contentType };
  }
  return null;
}

/** The logo of a listed App, or null (not listed, no logo, not a picture, too big, not reachable). Never throws. */
export async function logoOf(key: string, doFetch: Fetch = fetch): Promise<Logo | null> {
  return (await logoResult(key, doFetch)).logo;
}

/**
 * The logo, and whether a missing one is only for now. What is kept is a logo, or a verdict that does not change (not listed, no logo, not a
 * picture, too big); a failure of the provider (busy, too many requests, no answer) is never kept, so the next ask tries again.
 */
export async function logoResult(key: string, doFetch: Fetch = fetch): Promise<{ logo: Logo | null; transient: boolean }> {
  if (!isAppKey(key)) return { logo: null, transient: false };
  let logo: Logo | null | typeof TRANSIENT = null;
  let url: string | null = null;
  try {
    // The App's row is read each time (one row by its key); only the picture is kept, and only while the row still names the same address
    url = (await prisma.providerApp.findUnique({ where: { key }, select: { logoUrl: true } }))?.logoUrl ?? null;
    const hit = kept.get(key);
    if (hit && hit.url === url && Date.now() - hit.at < keepMs) return { logo: hit.logo, transient: false };
    if (url) logo = await download(url, doFetch);
  } catch (error) {
    console.error('[ProviderApps] Could not read a logo:', error instanceof Error ? error.message : 'unknown');
    reportFailure('lib/provider-apps/logo', '[ProviderApps] Could not read a logo', error);
    return { logo: null, transient: true };
  }
  if (logo === TRANSIENT) return { logo: null, transient: true };
  if (kept.size >= MAX_KEPT) kept.clear();
  kept.set(key, { at: Date.now(), url, logo });
  return { logo, transient: false };
}
