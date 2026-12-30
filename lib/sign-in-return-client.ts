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

/** What this browser started, shared by its pages: nothing else is finished here. */
const BEGUN = 'universe-sign-in-begun:';
type Begun = { at: number; state?: string };
let begunByThisPage: Begun[] = [];

const fresh = (one: Begun | null): one is Begun => !!one && Date.now() - one.at < STARTED_FOR_MS;

/** Each start is kept under its own key, so two pages starting at once never write over each other. Old ones are removed. */
function keptStarts(): Begun[] {
  const found: Begun[] = [];
  try {
    const keys = Array.from({ length: localStorage.length }, (_, index) => localStorage.key(index));
    for (const key of keys) {
      if (!key?.startsWith(BEGUN)) continue;
      let one: Begun | null = null;
      try {
        one = JSON.parse(localStorage.getItem(key) ?? 'null') as Begun | null;
      } catch {
        // Not one of ours
      }
      if (fresh(one)) found.push(one);
      else localStorage.removeItem(key);
    }
  } catch {
    // No storage: what this page remembers
  }
  return found;
}

function begun(): Begun[] {
  return [...keptStarts(), ...begunByThisPage.filter(fresh)];
}

/**
 * A page calls this as it opens an App's sign-in, with the sign-in address. Only a sign-in noted here is finished by this
 * browser, and by this page before any other.
 */
export function noteSignInStarted(authorizeUrl: string): void {
  startedAt = Date.now();
  let state = '';
  try {
    state = new URL(authorizeUrl).searchParams.get('state') ?? '';
  } catch {
    // Not an address: nothing will match it
  }
  const one: Begun = { at: startedAt, state };
  begunByThisPage = [...begunByThisPage, one].slice(-10);
  try {
    keptStarts();
    localStorage.setItem(BEGUN + Math.random().toString(36).slice(2), JSON.stringify(one));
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

type FromWindow = { type?: unknown; id?: unknown; page?: unknown; state?: unknown; code?: unknown; until?: unknown };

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
    // Heard too late: the window has stopped waiting for this page and may have handed it to another
    if (typeof message.until === 'number' && Date.now() > message.until) return;
    taken.add(id);
    // Another browser's sign-in, opened here: it is never finished as whoever is signed in to this one
    if (!begun().some((one) => one.state === state)) {
      reply({ type: 'universe-sign-in-finished', id, page, ok: false, again: false });
      return;
    }
    // Said before anything is sent: the window asks another page only when this is never said
    reply({ type: 'universe-sign-in-got', id, page });
    void send('/api/me/apps/sign-in/finish', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ state, code }) })
      // Signed out (401), a guest (403) or somebody else's sign-in (404): nothing was used, so another open page may still finish it
      .then((response) => ({ ok: response.ok, again: [401, 403, 404].includes(response.status) }), () => ({ ok: false, again: false }))
      .then(({ ok, again }) => {
        if (ok) forgetStarted();
        // Nothing was used: this page may be asked again for the same return
        if (again) taken.delete(id);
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
