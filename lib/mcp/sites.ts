import { getDomain } from 'tldts';

/**
 * Sign-in addresses a company keeps on a second domain of its own, listed by host and the start of the path: the rest of those domains
 * and hosts takes other people's content.
 */
const SECOND_DOMAINS: ReadonlyArray<{ host: string; path: string; site: string }> = [
  { host: 'oauth2.googleapis.com', path: '/', site: 'google.com' },
  { host: 'www.googleapis.com', path: '/oauth2/', site: 'google.com' },
  { host: 'api.dropboxapi.com', path: '/oauth2/', site: 'dropbox.com' },
  { host: 'open.tiktokapis.com', path: '/v2/oauth/', site: 'tiktok.com' },
];

/** The one host on a company's domain that runs anyone's code: a site of its own. */
const OWN_SITE = new Set(['script.google.com']);

/**
 * The site an address belongs to: the name someone registered ("acme.com" for auth.acme.com), with hosts that rent names to anyone
 * (workers.dev, vercel.app) counted as separate sites. An address by number is its own site. Null for something that is not an address.
 */
function siteOf(address: string): string | null {
  try {
    const { hostname, pathname } = new URL(address);
    // A name written with a dot at its end is the same name
    const host = hostname.toLowerCase().replace(/\.+$/, '');
    if (OWN_SITE.has(host)) return host;
    // An encoded slash could be read by the server as a step to somewhere else, so such a path is not a listed one
    const second = SECOND_DOMAINS.find((one) => one.host === host && pathname.startsWith(one.path) && !/%2f|%5c/i.test(pathname));
    return second?.site ?? getDomain(host, { allowPrivateDomains: true }) ?? (host || null);
  } catch {
    return null;
  }
}

export function sameSite(a: string, b: string): boolean {
  const site = siteOf(a);
  return !!site && site === siteOf(b);
}
