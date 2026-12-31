import * as Sentry from "@sentry/nextjs";
import { withoutCredentials } from "./lib/sentry-credentials";
import { isVoiceEvent, scrubKeyRequest, scrubPrivateAddress, tracesSamplerAt } from "./lib/sentry-private";
import { cleanSentryRequest, withoutConsoleLines } from "./lib/sentry-request";
import { keepAllowlisted } from "./lib/report-failure";

Sentry.init({
  dsn: process.env.SENTRY_DSN_ADMIN || process.env.SENTRY_DSN,
  environment: process.env.SENTRY_ENVIRONMENT || "development",
  // The address of a private artifact's file is its key (game #1994): no request for one is traced, and an error
  // while serving one is sent without it
  tracesSampler: tracesSamplerAt(parseFloat(process.env.SENTRY_TRACES_SAMPLE_RATE || "0.1")),
  beforeBreadcrumb: withoutConsoleLines,
  // Nothing about a voice check leaves at all. Errors and traces alike: a request goes out with its method, path and a few harmless
  // headers, nothing more
  beforeSend: (event) => isVoiceEvent(event) ? null : keepAllowlisted(withoutCredentials(cleanSentryRequest(scrubKeyRequest(scrubPrivateAddress(event))))),
  beforeSendTransaction: (event) => isVoiceEvent(event) ? null : withoutCredentials(cleanSentryRequest(scrubKeyRequest(scrubPrivateAddress(event)))),
  debug: false,
});