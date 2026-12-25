/**
 * What the browser's Sentry sends (instrumentation-client.ts). The same rules as the server's: no private artifact
 * pass (lib/sentry-private.ts), a request cut down to its method, path and a few headers (lib/sentry-request.ts), no
 * credential, no email address. Console lines are not kept at all: a page logs names
 * and answers, and every one of them would travel with the next error.
 */
import { withoutCredentials } from './sentry-credentials';
import { scrubKeyRequest, scrubPrivateAddress } from './sentry-private';
import { cleanSentryRequest } from './sentry-request';

export function withoutConsoleBreadcrumbs<B extends { category?: string }>(breadcrumb: B): B | null {
  return breadcrumb.category === 'console' ? null : withoutCredentials(scrubPrivateAddress(breadcrumb));
}

export function scrubBrowserEvent<E extends object>(event: E): E {
  return withoutCredentials(cleanSentryRequest(scrubKeyRequest(scrubPrivateAddress(event))));
}
