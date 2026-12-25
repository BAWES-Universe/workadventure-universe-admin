import * as Sentry from "@sentry/nextjs";
import { withoutInviteToken } from "./lib/sentry-scrub";

Sentry.init({
  dsn: process.env.NEXT_PUBLIC_SENTRY_DSN_ADMIN || process.env.NEXT_PUBLIC_SENTRY_DSN,
  environment: process.env.NEXT_PUBLIC_SENTRY_ENVIRONMENT || "development",
  tracesSampleRate: parseFloat(process.env.NEXT_PUBLIC_SENTRY_TRACES_SAMPLE_RATE || "0.1"),
  debug: false,
  beforeSend: (event) => withoutInviteToken(event),
  beforeSendTransaction: (event) => withoutInviteToken(event),
  beforeBreadcrumb: (breadcrumb) => withoutInviteToken(breadcrumb),
});