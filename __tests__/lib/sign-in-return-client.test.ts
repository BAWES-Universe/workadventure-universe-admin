/** Both halves of finishing an App's sign-in: the window it comes back to, and the open page of this site that finishes it. */
import { answerSignInReturns, SIGN_IN_CHANNEL } from '@/lib/sign-in-return-client';
import { GET as popupPage } from '@/app/oauth-popup-callback.html/route';

const ORIGIN = 'https://orbit.test';
const settle = () => new Promise((resolve) => setTimeout(resolve, 0));
const page = async (state: string) => (await popupPage(new Request(`${ORIGIN}/oauth-popup-callback.html?${new URLSearchParams({ oauth: 'finish', state, code: 'c' })}`))).text();

/** A same-site channel: what one end posts, every other open end hears. */
class Channel {
  static open: Channel[] = [];
  onmessage: ((event: { data: unknown }) => void) | null = null;
  posted: unknown[] = [];
  constructor(public name: string) { Channel.open.push(this); }
  postMessage(data: unknown) {
    this.posted.push(data);
    for (const other of Channel.open) if (other !== this && other.name === this.name) queueMicrotask(() => other.onmessage?.({ data }));
  }
  close() { Channel.open = Channel.open.filter((one) => one !== this); }
}

/** What one browser keeps, shared by its pages. */
const kept = new Map<string, string>();
const storage = { getItem: (key: string) => kept.get(key) ?? null, setItem: (key: string, value: string) => void kept.set(key, value), removeItem: (key: string) => void kept.delete(key), get length() { return kept.size; }, key: (index: number) => [...kept.keys()][index] ?? null };
const begunHere = (...states: string[]) => states.forEach((state) => kept.set(`universe-sign-in-begun:${state}`, JSON.stringify({ at: Date.now(), state })));

const listeners = new Set<(event: MessageEvent) => void>();
const realChannel = global.BroadcastChannel;
beforeAll(() => Object.assign(global, {
  window: { location: { origin: ORIGIN }, addEventListener: (_: string, fn: (event: MessageEvent) => void) => listeners.add(fn), removeEventListener: (_: string, fn: (event: MessageEvent) => void) => listeners.delete(fn) },
  BroadcastChannel: Channel,
  localStorage: storage,
}));
afterAll(() => { delete (global as Record<string, unknown>).window; global.BroadcastChannel = realChannel; });
beforeEach(() => { Channel.open = []; listeners.clear(); kept.clear(); begunHere('s'); });

/** Runs the return window's own script, with its timers held so a test fires them by hand. */
function run(html: string, opener: unknown = null) {
  const script = /<script>([\s\S]*)<\/script>/.exec(html)![1];
  const location = { origin: ORIGIN, pathname: '/oauth-popup-callback.html', replace: jest.fn() };
  const history = { replaceState: jest.fn() };
  const line = { textContent: '' };
  const later: { ms: number; fn: () => void }[] = [];
  let heard: (event: unknown) => void = () => {};
  const timer = (fn: () => void, ms: number) => later.push({ fn, ms });
  const close = jest.fn();
  new Function('window', 'history', 'location', 'document', 'addEventListener', 'BroadcastChannel', 'setTimeout', 'setInterval', 'clearTimeout', 'clearInterval', script)(
    { opener, close }, history, location, { getElementById: () => line }, (_: string, fn: (event: unknown) => void) => { heard = fn; }, Channel, timer, timer, () => {}, () => {},
  );
  // A one-off timer runs once; the asking one stays
  const after = (ms: number) => { const due = later.filter((one) => one.ms === ms); if (ms === 1000) due.forEach((one) => later.splice(later.indexOf(one), 1)); due.forEach((one) => one.fn()); };
  return { location, history, line, later, close, hear: (event: unknown) => heard(event), after };
}

describe('finishing a sign-in through an open page', () => {
  it('hands the code to one signed-in page only, which finishes it, and shows how it ended', async () => {
    const first = jest.fn(async () => new Response('{}'));
    const second = jest.fn(async () => new Response('{}'));
    const signedOut = jest.fn(async () => new Response('{}'));
    answerSignInReturns(signedOut, () => false);
    answerSignInReturns(first, () => true);
    answerSignInReturns(second, () => true);
    const window_ = run(await page('s'));
    for (let i = 0; i < 5; i += 1) await settle();
    // Everyone who answers is heard before one is picked
    expect(first).not.toHaveBeenCalled();
    window_.after(1000);
    for (let i = 0; i < 5; i += 1) await settle();
    expect(first).toHaveBeenCalledTimes(1);
    expect(first).toHaveBeenCalledWith('/api/me/apps/sign-in/finish', expect.objectContaining({ method: 'POST', body: '{"state":"s","code":"c"}' }));
    expect(second).not.toHaveBeenCalled();
    expect(signedOut).not.toHaveBeenCalled();
    expect(window_.location.replace).toHaveBeenCalledWith('/oauth-popup-callback.html?oauth=success');
    expect(window_.history.replaceState).toHaveBeenCalledWith(null, '', '/oauth-popup-callback.html');
  });

  it('keeps asking while no page is there, says to reload, and a page opened later finishes it', async () => {
    const window_ = run(await page('s'));
    await settle();
    window_.after(6000);
    expect(window_.line.textContent).toContain('Reload your Universe page');
    expect(window_.line.textContent).toContain('If you did not start this, close this window.');
    expect(window_.location.replace).not.toHaveBeenCalled();
    const send = jest.fn(async () => new Response('{}', { status: 502 }));
    answerSignInReturns(send, () => true);
    for (let i = 0; i < 5; i += 1) await settle();
    window_.after(1000);
    for (let i = 0; i < 5; i += 1) await settle();
    expect(send).toHaveBeenCalledTimes(1);
    expect(window_.location.replace).toHaveBeenCalledWith(expect.stringContaining('oauth=error'));
  });

  it('reaches the window that opened it, on this site only, and stops listening when the page closes', async () => {
    const send = jest.fn(async () => new Response('{}'));
    const stop = answerSignInReturns(send, () => true);
    const window_ = run(await page('s'), { postMessage: (data: unknown, origin: string) => {
      expect(origin).toBe(ORIGIN);
      listeners.forEach((fn) => fn({ origin: ORIGIN, data, source: { postMessage: (answer: unknown) => queueMicrotask(() => window_.hear({ origin: ORIGIN, data: answer, source: { postMessage: (back: unknown) => listeners.forEach((each) => each({ origin: ORIGIN, data: back, source: { postMessage: (last: unknown) => window_.hear({ origin: ORIGIN, data: last }) } } as unknown as MessageEvent)) } })) } } as unknown as MessageEvent));
    } });
    listeners.forEach((fn) => fn({ origin: 'https://evil.test', data: { type: 'universe-sign-in-return', id: 'x' } } as MessageEvent));
    for (let i = 0; i < 5; i += 1) await settle();
    window_.after(1000);
    for (let i = 0; i < 5; i += 1) await settle();
    expect(send).toHaveBeenCalledTimes(1);
    expect(window_.location.replace).toHaveBeenCalledWith('/oauth-popup-callback.html?oauth=success');
    stop();
    expect([listeners.size, Channel.open.filter((one) => one.name === SIGN_IN_CHANNEL).length]).toEqual([0, 1]);
  });

  const turns = async (window_: ReturnType<typeof run>) => {
    for (let i = 0; i < 5; i += 1) await settle();
    window_.after(1000);
    for (let i = 0; i < 5; i += 1) await settle();
  };

  it.each([['another account', 404], ['a sign-in that ran out', 401], ['a guest', 403]])('moves on from a page with %s to the one that can finish', async (_, status) => {
    const wrong = jest.fn(async () => new Response('{}', { status }));
    const right = jest.fn(async () => new Response('{}'));
    answerSignInReturns(wrong, () => true);
    const window_ = run(await page('s'));
    await turns(window_);
    expect(wrong).toHaveBeenCalledTimes(1);
    expect(window_.location.replace).not.toHaveBeenCalled();
    expect(window_.line.textContent).toContain('Reload the Universe page you started it from');
    answerSignInReturns(right, () => true);
    await turns(window_);
    expect(right).toHaveBeenCalledTimes(1);
    expect(wrong).toHaveBeenCalledTimes(1);
    expect(window_.location.replace).toHaveBeenCalledWith('/oauth-popup-callback.html?oauth=success');
  });

  it('gives the code to the page that started the sign-in, though another answered first', async () => {
    const other = jest.fn(async () => new Response('{}'));
    const starter = jest.fn(async () => new Response('{}'));
    answerSignInReturns(other, () => true);
    // A second page has its own copy of the module, as a second tab does
    let second!: typeof import('@/lib/sign-in-return-client');
    jest.isolateModules(() => {
      // eslint-disable-next-line @typescript-eslint/no-require-imports
      second = require('@/lib/sign-in-return-client');
    });
    second.noteSignInStarted('https://app.test/authorize?state=s');
    second.answerSignInReturns(starter, () => true);
    const window_ = run(await page('s'));
    await turns(window_);
    expect(starter).toHaveBeenCalledTimes(1);
    expect(other).not.toHaveBeenCalled();
  });

  it('asks a page again a little later, since it may have signed in since', async () => {
    let signedIn = false;
    const send = jest.fn(async () => new Response('{}', { status: signedIn ? 200 : 401 }));
    answerSignInReturns(send, () => true);
    const window_ = run(await page('s'));
    await turns(window_);
    expect(window_.location.replace).not.toHaveBeenCalled();
    signedIn = true;
    window_.after(10000);
    window_.after(2000);
    await turns(window_);
    expect(send).toHaveBeenCalledTimes(2);
    expect(window_.location.replace).toHaveBeenCalledWith('/oauth-popup-callback.html?oauth=success');
  });

  it('never finishes a sign-in this browser did not start, or started too long ago', async () => {
    const send = jest.fn(async () => new Response('{}'));
    answerSignInReturns(send, () => true);
    for (const [state, setUp] of [
      ['someone-elses', () => begunHere('mine')],
      ['old', () => kept.set('universe-sign-in-begun:old', JSON.stringify({ at: Date.now() - 11 * 60_000, state: 'old' }))],
    ] as const) {
      setUp();
      const window_ = run(await page(state));
      await turns(window_);
      expect(window_.location.replace).toHaveBeenCalledWith(expect.stringContaining('oauth=error'));
    }
    expect(send).not.toHaveBeenCalled();
  });

  it('asks the next page when the chosen one never says it got it, and that one then takes nothing late', async () => {
    const send = jest.fn(async () => new Response('{}'));
    const window_ = run(await page('s'));
    // A page that answers and is gone before the code reaches it
    const gone = new Channel(SIGN_IN_CHANNEL);
    gone.onmessage = (event) => {
      const message = event.data as { type: string; id: string };
      if (message.type === 'universe-sign-in-waiting') gone.postMessage({ type: 'universe-sign-in-here', id: message.id, page: 'gone' });
    };
    window_.after(2000);
    await turns(window_);
    gone.close();
    window_.after(10000);
    window_.after(1000);
    await settle();
    expect(window_.line.textContent).toContain('Reload your Universe page');
    answerSignInReturns(send, () => true);
    await turns(window_);
    expect(send).toHaveBeenCalledTimes(1);
    expect(window_.line.textContent).toBe('Finishing your sign-in…');
    expect(window_.location.replace).toHaveBeenCalledWith('/oauth-popup-callback.html?oauth=success');
  });

  it('never sends a return again once a page that took it went silent', async () => {
    const silent = jest.fn(() => new Promise<Response>(() => {}));
    const second = jest.fn(async () => new Response('{}'));
    answerSignInReturns(silent, () => true);
    const window_ = run(await page('s'));
    await turns(window_);
    window_.after(60000);
    expect(window_.close).toHaveBeenCalled();
    answerSignInReturns(second, () => true);
    window_.after(2000);
    await turns(window_);
    expect(second).not.toHaveBeenCalled();
    window_.after(500);
    expect(window_.line.textContent).toBe('Close this window.');
  });

  it('gives up after ten minutes, and nothing in the address can break out of the script', async () => {
    const html = await page('s</script><script>alert(1)');
    expect(html).not.toContain('</script><script>alert(1)');
    const window_ = run(html);
    window_.after(600000);
    expect(window_.line.textContent).toContain('start it again');
    const send = jest.fn(async () => new Response('{}'));
    answerSignInReturns(send, () => true);
    for (let i = 0; i < 5; i += 1) await settle();
    expect(send).not.toHaveBeenCalled();
  });
});
