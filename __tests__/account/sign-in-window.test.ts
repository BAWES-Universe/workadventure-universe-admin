/** Where the proof of signing in again goes: to the window that asked, or, when there is none, back to the page in this tab. */
import { NextRequest } from 'next/server';

jest.mock('@/lib/account/fresh-sign-in', () => ({
  ConfirmError: class extends Error {},
  finishConfirmation: jest.fn(async () => ({ proof: 'proof-123', purpose: 'delete' })),
}));

import { GET } from '@/app/api/me/account/confirm/callback/route';

const run = async (opener: { postMessage: jest.Mock } | null) => {
  process.env.NEXT_PUBLIC_API_URL = 'https://orbit.test';
  const html = await (await GET(new NextRequest('https://orbit.test/api/me/account/confirm/callback?state=s&code=c'))).text();
  const script = /<script nonce="[^"]+">(.*)<\/script>/.exec(html)![1];
  const window = { opener, close: jest.fn(), location: { replace: jest.fn() } };
  new Function('window', script)(window);
  return window;
};

describe('signing in again', () => {
  it('hands the proof to the window that opened this one', async () => {
    const opener = { postMessage: jest.fn() };
    const window = await run(opener);
    expect(opener.postMessage).toHaveBeenCalledWith({ type: 'universe-account-confirmed', purpose: 'delete', proof: 'proof-123' }, 'https://orbit.test');
    expect(window.close).toHaveBeenCalled();
    expect(window.location.replace).not.toHaveBeenCalled();
  });

  it('goes back to the page in the same tab when there is no such window', async () => {
    const window = await run(null);
    expect(window.location.replace).toHaveBeenCalledWith('https://orbit.test/admin/you#confirmed=proof-123&purpose=delete');
  });
});
