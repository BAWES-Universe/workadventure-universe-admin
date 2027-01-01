const LOCAL_PLAY_ORIGIN = 'http://play.workadventure.localhost';

export function getPlayOrigin(): string {
  const configured = process.env.NEXT_PUBLIC_PLAY_URL?.trim();
  if (!configured) {
    if (process.env.NODE_ENV === 'production') {
      throw new Error('NEXT_PUBLIC_PLAY_URL is required in production');
    }
    return LOCAL_PLAY_ORIGIN;
  }

  const url = new URL(configured);
  if (url.protocol !== 'http:' && url.protocol !== 'https:') {
    throw new Error('NEXT_PUBLIC_PLAY_URL must use http or https');
  }
  if (process.env.NODE_ENV === 'production' && url.protocol !== 'https:') {
    throw new Error('NEXT_PUBLIC_PLAY_URL must use https in production');
  }
  return url.origin;
}

export function requestOrigin(request: Request): string | null {
  const value = request.headers.get('origin');
  if (!value) return null;
  try {
    return new URL(value).origin;
  } catch {
    return null;
  }
}

/**
 * Orbit's own public origin (e.g. https://orbit.bawes.net).
 *
 * `new URL(request.url).origin` is NOT it: behind the reverse proxy Next.js builds that from the address it listens on, so
 * in production it reads https://localhost:3333. Anything that sends a person back to "this site" (the sign-in window's
 * return, an allow-list of openers) must anchor to the configured public address, and only fall back to the request's own
 * origin where nothing is configured (local development).
 */
export function ownOrigin(request: Request): string {
  return configuredOrigin() ?? new URL(request.url).origin;
}

/** The public address Orbit is configured with, where there is one (production always has it). */
export function configuredOrigin(): string | undefined {
  // Each configured address is tried in order: one that is not an http(s) address does not hide a valid one after it
  for (const candidate of [process.env.NEXT_PUBLIC_API_URL, process.env.ADMIN_API_URL]) {
    const configured = candidate?.trim();
    if (!configured) continue;
    try {
      const parsed = new URL(configured);
      if (parsed.protocol === 'http:' || parsed.protocol === 'https:') return parsed.origin;
    } catch {
      // not an address: try the next configured value
    }
  }
  return undefined;
}
