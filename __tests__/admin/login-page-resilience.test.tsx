/** @jest-environment jsdom */

import React from 'react';
import { act, render, screen } from '@testing-library/react';
import LoginPage from '@/app/admin/login/page';

const PLAY_ORIGIN = 'http://play.workadventure.localhost';

jest.mock('next/navigation', () => ({ useRouter: () => ({ replace: jest.fn(), push: jest.fn() }), useSearchParams: () => new URLSearchParams() }));

const fetchMock = jest.fn<Promise<Response>, [string, RequestInit?]>();
const postMessage = jest.fn();

function gameSends(accessToken: string) {
  const nonce = (postMessage.mock.calls.at(-1)?.[0] as { nonce: string }).nonce;
  act(() => {
    window.dispatchEvent(new MessageEvent('message', { data: { version: 2, nonce, type: 'orbit-auth-token-v2', accessToken }, origin: PLAY_ORIGIN, source: window }));
  });
}

const wait = (ms: number) => act(async () => { await jest.advanceTimersByTimeAsync(ms); });

describe('signing in when Orbit does not answer properly', () => {
  beforeEach(() => {
    jest.useFakeTimers();
    fetchMock.mockReset();
    postMessage.mockReset();
    window.sessionStorage.clear();
    global.fetch = fetchMock as unknown as typeof fetch;
    // Inside the game's frame: a parent that isn't us, and a way to post to it.
    Object.defineProperty(window, 'self', { value: {}, configurable: true });
    window.postMessage = postMessage as unknown as typeof window.postMessage;
    if (!('randomUUID' in crypto)) Object.assign(crypto, { randomUUID: () => 'nonce-' + Math.random().toString(16).slice(2).padEnd(16, '0') });
  });

  afterEach(() => {
    jest.useRealTimers();
  });

  it('says the answer was invalid, not a parse error, when it is not JSON', async () => {
    fetchMock.mockResolvedValue({ ok: false, status: 502, json: async () => { throw new SyntaxError('Unexpected token <'); } } as unknown as Response);
    render(<LoginPage />);
    await wait(0);
    gameSends('token');
    await wait(0);
    expect(screen.getByText(/Invalid login response/)).toBeTruthy();
    expect(screen.queryByText(/Unexpected token/)).toBeNull();
  });

  it('asks the game again when the connection drops while the answer is read', async () => {
    fetchMock.mockResolvedValue({ ok: true, status: 200, json: async () => { throw new TypeError('network error'); } } as unknown as Response);
    render(<LoginPage />);
    await wait(0);
    gameSends('token');
    await wait(2_000);
    expect(postMessage).toHaveBeenCalledTimes(2);
    expect(screen.queryByText(/Invalid login response/)).toBeNull();
  });

  it('gives up on a call that never answers, and asks the game again', async () => {
    fetchMock.mockImplementation((_url, init) => new Promise((_resolve, reject) => {
      init?.signal?.addEventListener('abort', () => reject(Object.assign(new Error('aborted'), { name: 'AbortError' })));
    }));
    render(<LoginPage />);
    await wait(0);
    expect(postMessage).toHaveBeenCalledTimes(1);
    gameSends('token');
    await wait(29_000);
    expect(postMessage).toHaveBeenCalledTimes(1);
    await wait(1_000);
    await wait(2_000);
    expect(postMessage).toHaveBeenCalledTimes(2);
  });
});
