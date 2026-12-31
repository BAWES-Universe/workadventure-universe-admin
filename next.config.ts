import type { NextConfig } from "next";
import { withSentryConfig } from "@sentry/nextjs";
import { getPlayOrigin } from "./lib/origin-policy";

const playOrigin = getPlayOrigin();
const frameAncestors = `frame-ancestors 'self' ${playOrigin};`;

const nextConfig: NextConfig = {
  outputFileTracingIncludes: { "/*": ["./node_modules/@fontsource/inter/files/inter-latin-*-normal.woff2", "./node_modules/@fontsource/noto-sans-arabic/files/noto-sans-arabic-arabic-*-normal.woff2"] },
  // Old addresses, answered before anything renders. The pages at these addresses redirect while rendering, which
  // trips React's development timings ("cannot have a negative time stamp"); these run first.
  async redirects() {
    return [
      { source: '/', destination: '/admin', permanent: false },
      // Links and bookmarks from the first Orbit shell land on Space.
      { source: '/admin/places', destination: '/admin/space', permanent: false },
      // The game's "Edit my profile" opens this address: your profile on You, ready to edit.
      { source: '/admin/profile', destination: '/admin/you?edit=profile', permanent: false },
    ];
  },
  // Headers for security
  async headers() {
    return [
      {
        // Allow profile pages to be embedded in iframes (used by WorkAdventure visit cards)
        // This must come BEFORE the general /api/:path* rule to take precedence
        // We set X-Frame-Options to SAMEORIGIN to override the general rule's DENY
        // The route handler sets CSP frame-ancestors for cross-origin support (CSP takes precedence in modern browsers)
        source: '/api/profile/:path*',
        headers: [
          {
            key: 'X-Content-Type-Options',
            value: 'nosniff',
          },
          {
            key: 'X-Frame-Options',
            value: 'SAMEORIGIN', // Override general rule's DENY - CSP will handle cross-origin
          },
          {
            key: 'X-XSS-Protection',
            value: '1; mode=block',
          },
          {
            key: 'Referrer-Policy',
            value: 'strict-origin-when-cross-origin',
          },
        ],
      },
      {
        // General API routes - profile routes are handled above with more specific rule
        // Note: We need to be careful here - if a route matches both this and the profile rule,
        // Next.js will merge headers. The profile rule should take precedence due to order.
        source: '/api/:path*',
        headers: [
          {
            key: 'X-Content-Type-Options',
            value: 'nosniff',
          },
          {
            key: 'X-Frame-Options',
            value: 'DENY',
          },
          {
            key: 'X-XSS-Protection',
            value: '1; mode=block',
          },
          {
            key: 'Referrer-Policy',
            value: 'strict-origin-when-cross-origin',
          },
        ],
      },
      {
        // Allow admin pages to be embedded in iframes (needed for WorkAdventure integration)
        // We explicitly don't set X-Frame-Options here (or set it to empty) to allow cross-origin embedding
        // Content-Security-Policy with frame-ancestors provides better security control
        source: '/admin/:path*',
        headers: [
          {
            key: 'Content-Security-Policy',
            value: frameAncestors,
          },
          // Explicitly remove X-Frame-Options by not setting it (Next.js won't add default if we define headers)
        ],
      },
      {
        // The public page of a shared artifact (Orbit #650): never kept, never listed, never framed
        source: '/a/:path*',
        headers: [
          { key: 'X-Robots-Tag', value: 'noindex, nofollow' },
          { key: 'Cache-Control', value: 'no-store' },
          { key: 'Referrer-Policy', value: 'no-referrer' },
          // Its Content-Security-Policy (never framed, and which frames it may hold) is set per request in middleware.ts: it
          // names the address the artifacts are served from, which only the running server knows
        ],
      },
      {
        // Public images the game loads cross-origin: the tab favicon is redrawn on a canvas (red dot while in a
        // proximity bubble), which needs CORS headers or the canvas is tainted.
        source: '/assets/:path*',
        headers: [
          {
            key: 'Access-Control-Allow-Origin',
            value: '*',
          },
        ],
      },
      {
        // Also handle root /admin path
        source: '/admin',
        headers: [
          {
            key: 'Content-Security-Policy',
            value: frameAncestors,
          },
        ],
      },
    ];
  },
};

export default withSentryConfig(nextConfig, {
  org: "bawes-co",
  project: "universe-admin",
  // The release's own version (issue #89); unset elsewhere, where the plugin picks one
  release: { name: process.env.RELEASE_VERSION || undefined },
  authToken: process.env.SENTRY_AUTH_TOKEN_ADMIN || process.env.SENTRY_AUTH_TOKEN,
  telemetry: false,
  widenClientFileUpload: true,
  disableLogger: true,
  tunnelRoute: "/monitoring",
});
