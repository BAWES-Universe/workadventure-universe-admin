import * as Sentry from "@sentry/nextjs";
import { scrubBrowserEvent } from "./lib/sentry-browser";
import { withoutConsoleLines } from "./lib/sentry-request";

Sentry.init({
  dsn: process.env.NEXT_PUBLIC_SENTRY_DSN_ADMIN || process.env.NEXT_PUBLIC_SENTRY_DSN,
  environment: process.env.NEXT_PUBLIC_SENTRY_ENVIRONMENT || "development",
  tracesSampleRate: parseFloat(process.env.NEXT_PUBLIC_SENTRY_TRACES_SAMPLE_RATE || "0.1"),
  // The browser's errors and traces go through the same rules as the server's
  beforeBreadcrumb: withoutConsoleLines,
  beforeSend: scrubBrowserEvent,
  beforeSendTransaction: scrubBrowserEvent,
  debug: false,
});