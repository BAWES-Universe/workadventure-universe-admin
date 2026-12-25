/** @jest-environment jsdom */

import { act, fireEvent, render } from '@testing-library/react';
import { PublicArtifact } from '@/components/public-artifact';
import { SESSION_STORAGE_KEY } from '@/lib/client-auth';

const url = 'https://assets.example.test/first/index.html';
const view = { title: 'App', kind: 'app' as const, version: 2, content: null, makerName: 'Maker', url };
const receipt = { renderToken: 'only-for-host', signedIn: false };
const DRAWN = 'universe-artifact-drawn';
const sent = jest.fn();
const paints = new Map<number, FrameRequestCallback>();
const paint = () => {
  const tasks = Array.from(paints.values());
  paints.clear();
  for (const task of tasks) task(0);
};
const settle = () => { paint(); paint(); };
const mount = (markdown = false, opening = receipt) => {
  const app = markdown ? { ...view, kind: 'markdown' as const, content: '# Hi', url: null } : view;
  const { container, unmount } = render(<PublicArtifact view={app} artifactId="demo" opening={opening} universeUrl="https://universe.example.test" />);
  const frame = container.querySelector('iframe')!;
  return { container, frame, unmount };
};
/** What the page in a frame posts to the page around it. */
const say = async (source: Window | null, data: unknown = { universe: DRAWN }) => {
  await act(async () => { window.dispatchEvent(new MessageEvent('message', { source, data })); });
};
/** The frame loads, and the page in it says it was drawn. */
/** What the page posted to itself and has not yet had back (jsdom would deliver it without saying who sent it). */
let notes: unknown[];
const caughtUp = async () => {
  for (const note of notes.splice(0)) await say(window, note);
};
/** The frame loads, and the page around it has caught up with what was said before. */
const load = async (frame: HTMLIFrameElement) => {
  fireEvent.load(frame);
  await caughtUp();
};
const draw = async (frame: HTMLIFrameElement) => {
  await load(frame);
  await say(frame.contentWindow);
};
let navigation: string;
let activationStart: number;
let visible: string;
let ready: string;
beforeEach(() => {
  window.sessionStorage.clear();
  global.fetch = sent.mockReset().mockResolvedValue({});
  navigation = 'navigate';
  activationStart = 0;
  visible = 'visible';
  ready = 'interactive';
  paints.clear();
  notes = [];
  jest.spyOn(window, 'postMessage').mockImplementation((note: unknown) => { notes.push(note); });
  let serial = 0;
  Object.defineProperties(performance, {
    getEntriesByType: { configurable: true, value: () => [{ type: navigation, activationStart }] },
  });
  Object.defineProperties(document, {
    visibilityState: { configurable: true, get: () => visible },
    readyState: { configurable: true, get: () => ready },
    prerendering: { configurable: true, value: false },
  });
  jest.spyOn(window, 'requestAnimationFrame').mockImplementation((task) => { paints.set(++serial, task); return serial; });
  jest.spyOn(window, 'cancelAnimationFrame').mockImplementation((id) => { paints.delete(id); });
  jest.spyOn(HTMLIFrameElement.prototype, 'getBoundingClientRect').mockReturnValue(new DOMRect(0, 0, 640, 480));
});
afterEach(() => { jest.restoreAllMocks(); });

it('reports one visible frame whose page says it was drawn, after paint, without sending a token into the App', async () => {
  sessionStorage.setItem(SESSION_STORAGE_KEY, 'orb_sess_v2_' + 'b'.repeat(64));
  const { frame, container } = mount();
  expect(frame.getAttribute('sandbox')).toBe('allow-scripts allow-forms allow-popups allow-popups-to-escape-sandbox');
  expect(frame.getAttribute('src')).toBe(url);
  expect(container.innerHTML).not.toContain(receipt.renderToken);
  await draw(frame);
  paint();
  expect(sent).not.toHaveBeenCalled();
  paint();
  await say(frame.contentWindow);
  settle();
  expect(sent).toHaveBeenCalledTimes(1);
  expect(sent).toHaveBeenCalledWith('/api/artifacts/demo/render', {
    method: 'POST', mode: 'same-origin', redirect: 'error', credentials: 'omit', referrerPolicy: 'no-referrer',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ renderToken: receipt.renderToken }),
  });
});

it('asks a page that loaded before anyone was listening, with a session only when this opening used a bearer', async () => {
  const token = 'orb_sess_v2_' + 'c'.repeat(64);
  sessionStorage.setItem(SESSION_STORAGE_KEY, token);
  ready = 'complete';
  const asked = jest.fn();
  const real = Object.getOwnPropertyDescriptor(HTMLIFrameElement.prototype, 'contentWindow')!;
  const spied = new WeakSet<Window>();
  jest.spyOn(HTMLIFrameElement.prototype, 'contentWindow', 'get').mockImplementation(function (this: HTMLIFrameElement) {
    const inner = real.get!.call(this) as Window;
    if (inner && !spied.has(inner)) {
      spied.add(inner);
      inner.postMessage = asked;
    }
    return inner;
  });
  const { frame } = mount(false, { ...receipt, signedIn: true });
  expect(asked).toHaveBeenCalledWith({ universe: DRAWN + '?' }, '*');
  await say(frame.contentWindow);
  settle();
  expect(sent.mock.calls[0][1].headers.Authorization).toBe('Bearer ' + token);
});

it.each([
  ['another window', () => window, { universe: DRAWN }],
  ['no window', () => null, { universe: DRAWN }],
  ['other words from the page', (frame: HTMLIFrameElement) => frame.contentWindow, { rendered: true, artifactHeight: 100 }],
  ['a bare string from the page', (frame: HTMLIFrameElement) => frame.contentWindow, DRAWN],
])('never takes a load alone, or %s, for a render', async (_, source, data) => {
  const { frame } = mount();
  await load(frame);
  await say(source(frame), data);
  settle();
  expect(sent).not.toHaveBeenCalled();
});

it('asks the page that has loaded, and forgets what was said in that window before it', async () => {
  const { frame } = mount();
  const asked = jest.fn();
  frame.contentWindow!.postMessage = asked;
  // Said by a page that was replaced before it finished loading: heard before the load, or still arriving after it
  await say(frame.contentWindow);
  fireEvent.load(frame);
  await say(frame.contentWindow);
  settle();
  expect(sent).not.toHaveBeenCalled();
  asked.mockClear();
  await caughtUp();
  settle();
  expect(sent).not.toHaveBeenCalled();
  expect(asked).toHaveBeenCalledWith({ universe: DRAWN + '?' }, '*');
  await say(frame.contentWindow);
  settle();
  expect(sent).toHaveBeenCalledTimes(1);
});

it.each(['no load', 'hidden', 'offscreen', 'transparent', 'closed', 'error', 'second load', 'hidden during paint', 'pagehide', 'reload', 'prerender', 'activated preload'])('rejects %s', async (scenario) => {
  if (scenario === 'hidden') visible = 'hidden';
  if (scenario === 'activated preload') activationStart = 1;
  if (scenario === 'reload') navigation = 'reload';
  if (scenario === 'prerender') Object.defineProperty(document, 'prerendering', { value: true });
  const { frame, unmount } = mount();
  if (scenario === 'offscreen') frame.getBoundingClientRect = () => new DOMRect(-500, 0, 300, 300);
  if (scenario === 'transparent') frame.style.opacity = '0';
  if (scenario !== 'no load') await load(frame);
  await say(frame.contentWindow);
  if (scenario === 'error') fireEvent.error(frame);
  if (scenario === 'second load') fireEvent.load(frame);
  if (scenario === 'pagehide') window.dispatchEvent(new Event('pagehide'));
  if (scenario === 'closed') unmount();
  paint();
  if (scenario === 'hidden during paint') visible = 'hidden';
  paint();
  expect(sent).not.toHaveBeenCalled();
});

it('uses the existing measured height of a locked inline document and ignores other windows', async () => {
  const { frame } = mount(true);
  expect(frame.srcdoc).toContain("default-src 'none'");
  expect(frame.srcdoc).toContain("script-src 'sha256-");
  const measure = async (source: Window | null) => {
    await say(source, { artifactHeight: 480 });
    settle();
  };
  await measure(window);
  expect(sent).not.toHaveBeenCalled();
  await measure(frame.contentWindow);
  expect(sent).toHaveBeenCalledTimes(1);
});

it('never retries a failed report', async () => {
  sent.mockRejectedValue(new Error('offline'));
  const { frame } = mount();
  await draw(frame);
  settle();
  await Promise.resolve();
  await say(frame.contentWindow);
  settle();
  expect(sent).toHaveBeenCalledTimes(1);
});

it('does not downgrade a signed opening to anonymous when its session is missing', async () => {
  const { frame } = mount(false, { ...receipt, signedIn: true });
  await draw(frame);
  settle();
  expect(sent).not.toHaveBeenCalled();
});
