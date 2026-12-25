import { textUpTo } from '@/lib/bounded-body';
import { GITHUB_API } from '@/lib/github/app';

/** One answer from GitHub's API: the status, the parsed JSON (or text), and the headers that matter. */
export interface GitHubAnswer<T = unknown> {
  status: number;
  ok: boolean;
  data: T;
  /** Set when GitHub sent the person somewhere else (a log's download address). */
  location: string | null;
  /**
   * GitHub is limiting how often it is asked (429, or a 403 that says so: no requests left this hour, a Retry-After, or its secondary
   * limit). Not a no about the token or the repository: ask again later.
   */
  rateLimited?: boolean;
}

/** Whether an answer is GitHub's rate limit rather than a refusal (GitHub REST, "Troubleshooting": 403 or 429 with these signs). */
export function isRateLimited(status: number, headers: Pick<Headers, 'get'>, data: unknown): boolean {
  if (status === 429) return true;
  if (status !== 403) return false;
  if (headers.get('x-ratelimit-remaining') === '0' || headers.get('retry-after')) return true;
  const message = typeof data === 'object' && data && typeof (data as { message?: unknown }).message === 'string' ? (data as { message: string }).message : typeof data === 'string' ? data : '';
  return /rate limit/i.test(message);
}

export const GITHUB_TIMEOUT_MS = 20_000;

/** The most read of an answer about who a token belongs to. */
export const GITHUB_WHO_MAX = 100_000;

export type FetchLike = typeof fetch;

/**
 * Calls GitHub's REST API with a token. Only ever api.github.com: the path is joined to it, never a full address from a caller, so
 * a token is never sent anywhere else. Redirects are not followed (a log download address would carry the token to another host).
 */
export async function gitHubRequest<T = unknown>(
  token: string | null,
  path: string,
  /** `maxBytes`: an answer longer than this is not read on and counts as no answer (`ok` false). */
  init: { method?: string; body?: unknown; accept?: string; basicAuth?: { user: string; password: string }; maxBytes?: number } = {},
  fetchImpl: FetchLike = fetch,
): Promise<GitHubAnswer<T>> {
  if (!path.startsWith('/')) throw new Error('A GitHub path starts with /');
  // The address is asked exactly as given: a `.` or `..` segment (or one written %2e) would move it to another repository once the
  // address is read, while the token chosen for this one goes along
  const asked = path.split('?')[0];
  if (new URL(`${GITHUB_API}${path}`).pathname !== asked) throw new Error('A GitHub path may not step out of itself');
  const headers: Record<string, string> = {
    Accept: init.accept ?? 'application/vnd.github+json',
    'X-GitHub-Api-Version': '2022-11-28',
    'User-Agent': 'BAWES-Universe-Orbit',
  };
  if (init.basicAuth) headers.Authorization = `Basic ${Buffer.from(`${init.basicAuth.user}:${init.basicAuth.password}`).toString('base64')}`;
  else if (token) headers.Authorization = `Bearer ${token}`;
  if (init.body !== undefined) headers['Content-Type'] = 'application/json';
  const response = await fetchImpl(`${GITHUB_API}${path}`, {
    method: init.method ?? 'GET',
    headers,
    body: init.body !== undefined ? JSON.stringify(init.body) : undefined,
    redirect: 'manual',
    signal: AbortSignal.timeout(GITHUB_TIMEOUT_MS),
  });
  const read = response.status === 204 ? '' : init.maxBytes === undefined ? await response.text() : await textUpTo(response, init.maxBytes);
  const text = read ?? '';
  let data: unknown = text;
  if (text) {
    try {
      data = JSON.parse(text);
    } catch {
      data = text;
    }
  }
  return {
    status: response.status,
    ok: read !== null && response.status >= 200 && response.status < 300,
    data: data as T,
    location: response.headers.get('location'),
    ...(isRateLimited(response.status, response.headers, data) ? { rateLimited: true } : {}),
  };
}

/** GitHub's own message in an error answer, short. */
export function gitHubMessage(answer: GitHubAnswer): string {
  const data = answer.data as { message?: unknown; errors?: unknown } | string | null;
  let message = typeof data === 'object' && data && typeof data.message === 'string' ? data.message : typeof data === 'string' ? data : '';
  if (typeof data === 'object' && data && Array.isArray(data.errors)) {
    const details = (data.errors as { message?: unknown; code?: unknown; field?: unknown }[])
      .map((error) => (typeof error?.message === 'string' ? error.message : [error?.field, error?.code].filter((part) => typeof part === 'string').join(' ')))
      .filter(Boolean);
    if (details.length) message = `${message}${message ? ': ' : ''}${details.join('; ')}`;
  }
  return (message || `HTTP ${answer.status}`).slice(0, 500);
}
