import * as Sentry from "@sentry/nextjs";
import { withoutInviteToken } from "./lib/sentry-scrub";
import { withoutCredentials } from "./lib/sentry-credentials";
import { scrubKeyRequest, scrubPrivateAddress } from "./lib/sentry-private";
import { cleanSentryRequest, withoutConsoleLines } from "./lib/sentry-request";

Sentry.init({
  dsn: process.env.NEXT_PUBLIC_SENTRY_DSN_ADMIN || process.env.NEXT_PUBLIC_SENTRY_DSN,
  environment: process.env.NEXT_PUBLIC_SENTRY_ENVIRONMENT || "development",
  tracesSampleRate: parseFloat(process.env.NEXT_PUBLIC_SENTRY_TRACES_SAMPLE_RATE || "0.1"),
  beforeBreadcrumb: (breadcrumb) => withoutConsoleLines(withoutInviteToken(breadcrumb)),
  // The browser's errors and traces go through the same rules as the server's. Only the browser ever holds an invitation's token
  beforeSend: (event) => withoutCredentials(cleanSentryRequest(scrubKeyRequest(scrubPrivateAddress(withoutInviteToken(event))))),
  beforeSendTransaction: (event) => withoutCredentials(cleanSentryRequest(scrubKeyRequest(scrubPrivateAddress(withoutInviteToken(event))))),
  debug: false,
});