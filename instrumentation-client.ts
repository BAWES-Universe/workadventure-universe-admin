import * as Sentry from "@sentry/nextjs";
import { withoutCredentials } from "./lib/sentry-credentials";
import { scrubKeyRequest, scrubPrivateAddress } from "./lib/sentry-private";
import { cleanSentryRequest, withoutConsoleLines } from "./lib/sentry-request";

Sentry.init({
  dsn: process.env.NEXT_PUBLIC_SENTRY_DSN_ADMIN || process.env.NEXT_PUBLIC_SENTRY_DSN,
  environment: process.env.NEXT_PUBLIC_SENTRY_ENVIRONMENT || "development",
  tracesSampleRate: parseFloat(process.env.NEXT_PUBLIC_SENTRY_TRACES_SAMPLE_RATE || "0.1"),
  beforeBreadcrumb: withoutConsoleLines,
  // The browser's errors and traces go through the same rules as the server's
  beforeSend: (event) => withoutCredentials(cleanSentryRequest(scrubKeyRequest(scrubPrivateAddress(event)))),
  beforeSendTransaction: (event) => withoutCredentials(cleanSentryRequest(scrubKeyRequest(scrubPrivateAddress(event)))),
  debug: false,
});