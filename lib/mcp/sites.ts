import { getDomain } from 'tldts';

/**
 * Token and sign-in addresses a company keeps on a second domain of its own, listed one by one: the rest of those domains can be rented
 * by anyone. And the one address on a company's domain that runs anyone's code.
 */
const HOSTS: Record<string, string> = {
  'oauth2.googleapis.com': 'google.com',
  'www.googleapis.com': 'google.com',
  'api.dropboxapi.com': 'dropbox.com',
  'open.tiktokapis.com': 'tiktok.com',
  'script.google.com': 'script.google.com',
};

/**
 * The site an address belongs to: the name someone registered ("acme.com" for auth.acme.com), with hosts that rent names to anyone
 * (workers.dev, vercel.app) counted as separate sites. An address by number is its own site. Null for something that is not an address.
 */
function siteOf(address: string): string | null {
  try {
    const { hostname } = new URL(address);
    const host = hostname.toLowerCase();
    return HOSTS[host] ?? getDomain(host, { allowPrivateDomains: true }) ?? (host || null);
  } catch {
    return null;
  }
}

export function sameSite(a: string, b: string): boolean {
  const site = siteOf(a);
  return !!site && site === siteOf(b);
}
