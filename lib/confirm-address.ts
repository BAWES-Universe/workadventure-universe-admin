/**
 * Where a person confirms their address: they sign in again, which is enough with Google, and otherwise the sign-in
 * service emails them a link. Only Authentik has such a page here, told apart by the shape of its issuer; any other
 * sign-in service: null.
 */
export function confirmAddressUrl(): string | null {
  try {
    const issuer = new URL(process.env.OIDC_ISSUER ?? '');
    if (issuer.protocol !== 'https:' && issuer.protocol !== 'http:') return null;
    if (!/^\/application\/o\/[^/]+\/?$/.test(issuer.pathname)) return null;
    // Through the sign-in address, not straight to the page: that one is a dead end once their sign-in has ended
    return `${issuer.origin}/flows/-/default/authentication/?next=${encodeURIComponent('/if/flow/verify-email/')}`;
  } catch {
    return null;
  }
}
