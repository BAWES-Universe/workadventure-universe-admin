import { getDomain } from 'tldts';

/**
 * The site an address belongs to: the name someone registered ("acme.com" for auth.acme.com), with hosts that rent names to anyone
 * (workers.dev, vercel.app) counted as separate sites. An address by number is its own site. Null for something that is not an address.
 */
function siteOf(address: string): string | null {
  try {
    const { hostname } = new URL(address);
    return getDomain(hostname, { allowPrivateDomains: true }) ?? (hostname.toLowerCase() || null);
  } catch {
    return null;
  }
}

export function sameSite(a: string, b: string): boolean {
  const site = siteOf(a);
  return !!site && site === siteOf(b);
}
