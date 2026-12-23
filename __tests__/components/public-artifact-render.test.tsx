/** @jest-environment jsdom */

import { act, fireEvent, render } from '@testing-library/react';
import { PublicArtifact } from '@/components/public-artifact';
import { SESSION_STORAGE_KEY } from '@/lib/client-auth';

const url = 'https://assets.example.test/first/index.html';
const view = { title: 'App', kind: 'app' as const, version: 2, content: null, makerName: 'Maker', byName: null, url };
const receipt = { renderToken: 'only-for-host', signedIn: false };
const entry = { name: url, initiatorType: 'iframe', responseStatus: 200 };
const sent = jest.fn();
const resources = jest.fn();
const paints = new Map<number, FrameRequestCallback>();
const paint = () => {
  const tasks = Array.from(paints.values());
  paints.clear();
  for (const task of tasks) task(0);
};
const settle = () => { paint(); paint(); };
// What the frame's current document says its address is: the one asked for, an address it moved to, or unreadable (another origin).
let where: string | 'unreadable' = url;
const mount = (markdown = false, opening = receipt) => {
  const app = markdown ? { ...view, kind: 'markdown' as const, content: '# Hi', url: null } : view;
  const { container, unmount } = render(<PublicArtifact view={app} artifactId="demo" opening={opening} universeUrl="https://universe.example.test" />);
  const frame = container.querySelector('iframe')!;
  if (!markdown) {
    Object.defineProperty(frame, 'contentWindow', {
      configurable: true,
      get: () => ({ get location() { if (where === 'unreadable') throw new DOMException('Blocked a frame', 'SecurityError'); return { href: where }; } }),
    });
  }
  return { container, frame, unmount };
};
let navigation: string;
let activationStart: number;
let visible: string;
let ready: string;
beforeEach(() => {
  window.sessionStorage.clear();
  global.fetch = sent.mockReset().mockResolvedValue({});
  resources.mockReset().mockReturnValue([entry]);
  navigation = 'navigate';
  where = url;
  activationStart = 0;
  visible = 'visible';
  ready = 'interactive';
  paints.clear();
  let serial = 0;
  Object.defineProperties(performance, {
    getEntriesByName: { configurable: true, value: resources },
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

it('reports one verified visible frame from the host only after paint, without sending a token into the App', () => {
  sessionStorage.setItem(SESSION_STORAGE_KEY, 'orb_sess_v2_' + 'b'.repeat(64));
  const { frame, container } = mount();
  expect(frame.getAttribute('sandbox')).toBe('allow-scripts allow-forms allow-popups allow-popups-to-escape-sandbox');
  expect(frame.getAttribute('src')).toBe(url);
  expect(container.innerHTML).not.toContain(receipt.renderToken);
  fireEvent.load(frame);
  paint();
  expect(sent).not.toHaveBeenCalled();
  paint();
  fireEvent.load(frame);
  settle();
  expect(resources).toHaveBeenCalledWith(url, 'resource');
  expect(sent).toHaveBeenCalledTimes(1);
  expect(sent).toHaveBeenCalledWith('/api/artifacts/demo/render', {
    method: 'POST', mode: 'same-origin', redirect: 'error', credentials: 'omit', referrerPolicy: 'no-referrer',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ renderToken: receipt.renderToken }),
  });
});

it('handles a load before hydration with a session only when this opening used a bearer', () => {
  const token = 'orb_sess_v2_' + 'c'.repeat(64);
  sessionStorage.setItem(SESSION_STORAGE_KEY, token);
  ready = 'complete';
  mount(false, { ...receipt, signedIn: true });
  settle();
  expect(sent.mock.calls[0][1].headers.Authorization).toBe('Bearer ' + token);
});

it.each([
  ['missing', []], ['failed', [{ ...entry, responseStatus: 404 }]], ['opaque', [{ ...entry, responseStatus: 0 }]],
  ['empty', [{ ...entry, responseStatus: 204 }]], ['retry', [entry, entry]],
  ['wrong resource', [{ ...entry, name: url + 'different' }]], ['prefetch', [{ ...entry, initiatorType: 'link' }]],
])('never mistakes a %s load or a message from the App for a render', (_, values) => {
  resources.mockReturnValue(values);
  const { frame } = mount();
  fireEvent.load(frame);
  window.dispatchEvent(new MessageEvent('message', { data: { rendered: true, artifactHeight: 100 } }));
  settle();
  expect(sent).not.toHaveBeenCalled();
});

it.each([['replaced itself before its first load', url + 'replacement'], ['moved to another origin', 'unreadable']])('never counts a frame that %s, although the original address answered 200', (_, current) => {
  where = current;
  const { frame } = mount();
  fireEvent.load(frame);
  settle();
  expect(sent).not.toHaveBeenCalled();
});

it.each(['no load', 'hidden', 'offscreen', 'transparent', 'closed', 'error', 'second load', 'hidden during paint', 'pagehide', 'reload', 'prerender', 'activated preload'])('rejects %s', (scenario) => {
  if (scenario === 'hidden') visible = 'hidden';
  if (scenario === 'activated preload') activationStart = 1;
  if (scenario === 'reload') navigation = 'reload';
  if (scenario === 'prerender') Object.defineProperty(document, 'prerendering', { value: true });
  const { frame, unmount } = mount();
  if (scenario === 'offscreen') frame.getBoundingClientRect = () => new DOMRect(-500, 0, 300, 300);
  if (scenario === 'transparent') frame.style.opacity = '0';
  if (scenario !== 'no load') fireEvent.load(frame);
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
  const say = async (source: Window | null) => {
    await act(async () => { window.dispatchEvent(new MessageEvent('message', { source, data: { artifactHeight: 480 } })); });
    settle();
  };
  await say(window);
  expect(sent).not.toHaveBeenCalled();
  await say(frame.contentWindow);
  expect(sent).toHaveBeenCalledTimes(1);
});

it('never retries a failed report', async () => {
  sent.mockRejectedValue(new Error('offline'));
  const { frame } = mount();
  fireEvent.load(frame);
  settle();
  await Promise.resolve();
  fireEvent.load(frame);
  settle();
  expect(sent).toHaveBeenCalledTimes(1);
});

it('does not downgrade a signed opening to anonymous when its session is missing', () => {
  const { frame } = mount(false, { ...receipt, signedIn: true });
  fireEvent.load(frame);
  settle();
  expect(sent).not.toHaveBeenCalled();
});
