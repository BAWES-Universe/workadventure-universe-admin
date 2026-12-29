/**
 * What the browser's Sentry sends (instrumentation-client.ts). The same rules as the server's: no private artifact
 * pass (lib/sentry-private.ts), a request cut down to its method, path and a few headers (lib/sentry-request.ts), no
 * credential, no email address, and no token of an emailed invitation, which only the browser ever holds. Console
 * lines are not kept at all (withoutConsoleLines): a page logs names and answers, and every one of them would travel
 * with the next error. The other breadcrumbs are cleaned here, with the event they travel in. Not when they are noted:
 * masking an email first leaves what stands in front of it (o'neil@…, a password in an address) where the later rules
 * no longer know it.
 */
import { withoutCredentials } from './sentry-credentials';
import { scrubKeyRequest, scrubPrivateAddress } from './sentry-private';
import { cleanSentryRequest } from './sentry-request';
import { withoutInviteToken } from './sentry-scrub';

export function scrubBrowserEvent<E extends object>(event: E): E {
  return withoutCredentials(cleanSentryRequest(scrubKeyRequest(scrubPrivateAddress(withoutInviteToken(event)))));
}
