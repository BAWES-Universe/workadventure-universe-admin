/**
 * An App's sign-in window comes back with something only the person who started the sign-in may finish, so the window hands
 * it to an open page of this site, which finishes it with the person's own session. Any signed-in page will do (the one that
 * opened the window, another tab, or one reloaded since): Orbit refuses anyone but the person who started it. The window asks
 * who is there and hands the code to one page at a time, the one that started a sign-in first; a page that is signed out, or on
 * another account, says so and the next one is asked.
 */
export const SIGN_IN_CHANNEL = 'universe-sign-in';

type Send = (path: string, init: RequestInit) => Promise<Response>;

const STARTED = 'universe-sign-in-started';
/** As long as a sign-in itself lasts. */
const STARTED_FOR_MS = 10 * 60_000;
let startedAt = 0;

/** A page calls this as it opens an App's sign-in, so what comes back is finished here before any other open page. */
export function noteSignInStarted(): void {
  startedAt = Date.now();
  try {
    sessionStorage.setItem(STARTED, String(startedAt));
  } catch {
    // No storage: this page remembers until it is reloaded
  }
}

function startedOne(): boolean {
  let at = startedAt;
  try {
    at = Math.max(at, Number(sessionStorage.getItem(STARTED)) || 0);
  } catch {
    // No storage: what this page remembers
  }
  return Date.now() - at < STARTED_FOR_MS;
}

function forgetStarted(): void {
  startedAt = 0;
  try {
    sessionStorage.removeItem(STARTED);
  } catch {
    // Nothing kept there
  }
}

type FromWindow = { type?: unknown; id?: unknown; page?: unknown; state?: unknown; code?: unknown };

/** Starts answering sign-in windows of this site; the returned function stops. */
export function answerSignInReturns(send: Send, signedIn: () => boolean): () => void {
  const page = Math.random().toString(36).slice(2);
  const taken = new Set<string>();

  const hear = (data: unknown, reply: (answer: object) => void): void => {
    const message = data as FromWindow | null;
    if (typeof message?.id !== 'string') return;
    const { id, state, code } = message;
    if (message.type === 'universe-sign-in-waiting') {
      if (signedIn()) reply({ type: 'universe-sign-in-here', id, page, started: startedOne() });
      return;
    }
    if (message.type !== 'universe-sign-in-return' || message.page !== page || taken.has(id)) return;
    if (typeof state !== 'string' || typeof code !== 'string') return;
    taken.add(id);
    void send('/api/me/apps/sign-in/finish', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ state, code }) })
      // Signed out (401) or somebody else's sign-in (404): nothing was used, so another open page may still finish it
      .then((response) => ({ ok: response.ok, again: response.status === 401 || response.status === 404 }), () => ({ ok: false, again: false }))
      .then(({ ok, again }) => {
        if (ok) forgetStarted();
        reply({ type: 'universe-sign-in-finished', id, page, ok, again });
      });
  };

  const onMessage = (event: MessageEvent) => {
    if (event.origin !== window.location.origin) return;
    const source = event.source as Window | null;
    hear(event.data, (answer) => source?.postMessage(answer, window.location.origin));
  };
  window.addEventListener('message', onMessage);
  const channel = typeof BroadcastChannel === 'function' ? new BroadcastChannel(SIGN_IN_CHANNEL) : null;
  if (channel) {
    channel.onmessage = (event: MessageEvent) => hear(event.data, (answer) => channel.postMessage(answer));
    // A window already waiting asks again at once, not at its next try
    channel.postMessage({ type: 'universe-sign-in-page-ready' });
  }
  return () => {
    window.removeEventListener('message', onMessage);
    channel?.close();
  };
}
