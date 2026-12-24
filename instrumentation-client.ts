import * as Sentry from "@sentry/nextjs";
import { scrubDeviceSecret } from "./lib/sentry-private";

Sentry.init({
  dsn: process.env.NEXT_PUBLIC_SENTRY_DSN_ADMIN || process.env.NEXT_PUBLIC_SENTRY_DSN,
  environment: process.env.NEXT_PUBLIC_SENTRY_ENVIRONMENT || "development",
  tracesSampleRate: parseFloat(process.env.NEXT_PUBLIC_SENTRY_TRACES_SAMPLE_RATE || "0.1"),
  // The secret of a device being linked sits after the # of an address: never in a report
  beforeSend: (event) => scrubDeviceSecret(event),
  beforeSendTransaction: (event) => scrubDeviceSecret(event),
  beforeBreadcrumb: (breadcrumb) => scrubDeviceSecret(breadcrumb),
  debug: false,
});