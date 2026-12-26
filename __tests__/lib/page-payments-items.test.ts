/** @jest-environment node */
import { createPagePaymentsHost, type PayLine } from '@/lib/page-payments-host';

/** A page with items on the public share link (item 46): the list it may show, "Your order", and only then a checkout. */
describe('buying from a page with items', () => {
  const menu = { currency: 'KWD', exponent: 3, seller: 'Dana', items: [{ id: 'i1', name: 'Cedar', amount: '3.000', amountMinor: 3000, soldOut: false }, { id: 'i2', name: 'Sea salt', amount: '4.500', amountMinor: 4500, soldOut: false }] };
  const setUp = (start: { status: number; body: unknown } = { status: 200, body: { orderId: 'o1', checkoutUrl: 'https://pay.example.test/c1', app: 'Pay' } }, order?: { status: string }) => {
    const sent: Record<string, unknown>[] = [];
    const told: Record<string, unknown>[] = [];
    const frame = { postMessage: (message: Record<string, unknown>) => told.push(message) } as unknown as Window;
    const fetch = jest.fn(async (url: RequestInfo | URL, init?: RequestInit) => {
      if (order && String(url).includes('?order=')) return { ok: true, status: 200, json: async () => order } as Response;
      if (init?.method !== 'POST') return { ok: true, status: 200, json: async () => ({ enabled: true, menu }) } as Response;
      sent.push(JSON.parse(String(init.body)));
      return { ok: start.status < 300, status: start.status, json: async () => start.body } as Response;
    });
    const host = createPagePaymentsHost({ artifactId: 'a1', frame: () => frame, fetch, storage: null, tabStorage: null, indexedDB: null, randomId: (length) => 'k'.repeat(length), version: 2 });
    let line: PayLine | undefined;
    host.subscribe((next) => (line = next));
    const say = async (data: Record<string, unknown>) => {
      host.onMessage({ source: frame, data: { universe: 'use-app', app: 'pay', session: 's1', ...data } });
      await new Promise((resolve) => setTimeout(resolve, 20));
    };
    return { host, sent, told, say, line: () => line as PayLine };
  };

  it('tells the page what it sells, with prices and what is sold out', async () => {
    const { say, told, sent, host } = setUp();
    await say({ request: 'm1', menu: true });
    expect(told).toEqual([{ universe: 'app-result', status: 'menu', request: 'm1', session: 's1', currency: 'KWD', items: [{ id: 'i1', name: 'Cedar', price: '3.000', soldOut: false }, { id: 'i2', name: 'Sea salt', price: '4.500', soldOut: false }] }]);
    expect(sent).toEqual([]);
    host.destroy();
  });

  it('shows the order first and starts a checkout only on Continue to pay, with the total the buyer saw', async () => {
    const { say, sent, told, line, host } = setUp();
    await say({ request: 'r1', items: [{ id: 'i1', qty: 1 }, { id: 'i2', qty: 2 }] });
    expect(line().basket?.picked).toEqual([{ id: 'i1', qty: 1 }, { id: 'i2', qty: 2 }]);
    expect(sent).toEqual([]);
    host.confirmBasket('Reception', 'maya@example.test');
    await new Promise((resolve) => setTimeout(resolve, 20));
    expect(sent).toEqual([{ intentId: 'k'.repeat(24), shownVersion: 2, recoveryCode: 'k'.repeat(43), basket: { items: [{ id: 'i1', qty: 1 }, { id: 'i2', qty: 2 }], total: 12000, currency: 'KWD', note: 'Reception', contact: 'maya@example.test' } }]);
    expect(told.at(-1)).toMatchObject({ status: 'started', request: 'r1' });
    expect(line().basket).toBeFalsy();
    host.destroy();
  });

  it('tells the page cancelled when the buyer goes back, and makes nothing', async () => {
    const { say, sent, told, line, host } = setUp();
    await say({ request: 'r1', items: [{ id: 'i1', qty: 1 }] });
    host.cancelBasket();
    expect(told.at(-1)).toMatchObject({ status: 'cancelled', request: 'r1' });
    expect(line().basket).toBeFalsy();
    expect(sent).toEqual([]);
    host.destroy();
  });

  it('never opens an order for an unknown item, nothing picked, or a price the page sends', async () => {
    for (const items of [[{ id: 'i9', qty: 1 }], [{ id: 'i1', qty: 0 }], [{ id: 'i1', qty: 1.5 }], 'all']) {
      const { say, told, line, host } = setUp();
      await say({ request: 'r1', items });
      expect(line().basket).toBeFalsy();
      expect(told.at(-1)).toMatchObject({ status: 'unavailable' });
      host.destroy();
    }
  });

  it('shows the order again when an item sold out or a price changed meanwhile', async () => {
    const { say, line, host } = setUp({ status: 409, body: { code: 'price_changed' } });
    await say({ request: 'r1', items: [{ id: 'i1', qty: 1 }] });
    host.confirmBasket('', '');
    await new Promise((resolve) => setTimeout(resolve, 20));
    expect(line().basket?.problem).toBe('price_changed');
    host.destroy();
  });

  it('has what the buyer wrote there again when the order is shown again', async () => {
    const { say, line, host } = setUp({ status: 409, body: { code: 'price_changed' } });
    await say({ request: 'r1', items: [{ id: 'i1', qty: 1 }] });
    host.confirmBasket('Reception', 'maya@example.test');
    await new Promise((resolve) => setTimeout(resolve, 20));
    expect(line().basket).toMatchObject({ problem: 'price_changed', note: 'Reception', contact: 'maya@example.test' });
    // Back to change the order: the next one still has it
    host.cancelBasket('Ring twice', 'maya@example.test');
    await say({ request: 'r2', items: [{ id: 'i2', qty: 1 }] });
    expect(line().basket).toMatchObject({ note: 'Ring twice', contact: 'maya@example.test' });
    host.destroy();
  });

  it('keeps what an earlier order was given when the next one is left blank, so it can still be taken back', async () => {
    jest.useFakeTimers();
    try {
      const { host, sent, say, line } = setUp(undefined, { status: 'paid' });
      // `say` and the order's first look both wait on timers, which this test moves itself
      const buy = async (request: string, note: string, contact: string) => {
        const said = say({ request, items: [{ id: 'i1', qty: 1 }] });
        await jest.advanceTimersByTimeAsync(20);
        await said;
        host.confirmBasket(note, contact);
        await jest.advanceTimersByTimeAsync(5_000);
        expect(line().paid).toBeTruthy();
      };
      await buy('r1', 'Reception', 'maya@example.test');
      await buy('r2', '', '');
      expect(host.savedWords()).toEqual({ note: 'Reception', contact: 'maya@example.test' });
      await host.leaveContact('', '');
      expect(sent.at(-1)).toMatchObject({ reach: { contact: '', note: '' } });
      host.destroy();
    } finally {
      jest.useRealTimers();
    }
  });

  it('shows what went with the order after paying, and sends a contact cleared then as empty', async () => {
    const { say, sent, host } = setUp();
    await say({ request: 'r1', items: [{ id: 'i1', qty: 1 }] });
    host.confirmBasket('Reception', 'maya@example.test');
    await new Promise((resolve) => setTimeout(resolve, 20));
    expect(host.savedWords()).toEqual({ note: 'Reception', contact: 'maya@example.test' });
    await host.leaveContact('', 'Reception');
    expect(sent.at(-1)).toMatchObject({ reach: { contact: '', note: 'Reception' } });
    host.destroy();
  });
});

describe('the list and the order, when the page under them changes', () => {
  const menu = { currency: 'KWD', exponent: 3, seller: null, items: [{ id: 'i1', name: 'Cedar', amount: '3.000', amountMinor: 3000, soldOut: false }] };
  const frameOf = (told: Record<string, unknown>[]) => ({ postMessage: (message: Record<string, unknown>) => told.push(message) }) as unknown as Window;

  it('does not open an order again for a page that is gone', async () => {
    const told: Record<string, unknown>[] = [];
    const frame = frameOf(told);
    let answer: (menu: unknown) => void = () => undefined;
    let asked = 0;
    const fetch = jest.fn(async (_url: RequestInfo | URL, init?: RequestInit) => {
      if (init?.method === 'POST') return { ok: false, status: 409, json: async () => ({ code: 'price_changed' }) } as Response;
      asked += 1;
      // The first list is read at once; the one asked after the refusal is held
      const body = asked === 1 ? Promise.resolve({ menu }) : new Promise((resolve) => (answer = resolve));
      return { ok: true, status: 200, json: () => body } as unknown as Response;
    });
    const host = createPagePaymentsHost({ artifactId: 'a1', frame: () => frame, fetch, storage: null, tabStorage: null, indexedDB: null, randomId: (length) => 'k'.repeat(length), version: 2 });
    let line: PayLine | undefined;
    host.subscribe((next) => (line = next));
    const wait = () => new Promise((resolve) => setTimeout(resolve, 20));
    const say = async (data: Record<string, unknown>) => {
      host.onMessage({ source: frame, data: { universe: 'use-app', app: 'pay', ...data } });
      await wait();
    };
    await say({ session: 's1', request: 'r1', items: [{ id: 'i1', qty: 1 }] });
    host.confirmBasket('', '');
    await wait();
    // A reload: the new page speaks while the list is still being read
    await say({ session: 's2', request: 'r2', items: [{ id: 'i1', qty: 1 }] });
    answer({ menu });
    await wait();
    expect(line?.basket).toBeFalsy();
    // Nothing is left busy: the new page can order
    await say({ session: 's2', request: 'r3', menu: true });
    await say({ session: 's2', request: 'r4', items: [{ id: 'i1', qty: 1 }] });
    expect(told.filter((message) => message.status === 'busy').map((message) => message.request)).toEqual(['r2']);
    host.destroy();
  });

  it('gives up a list whose body never ends', async () => {
    jest.useFakeTimers();
    try {
      const told: Record<string, unknown>[] = [];
      const frame = frameOf(told);
      const fetch = jest.fn(async () => ({ ok: true, status: 200, json: () => new Promise(() => undefined) }) as unknown as Response);
      const host = createPagePaymentsHost({ artifactId: 'a1', frame: () => frame, fetch, storage: null, tabStorage: null, indexedDB: null });
      host.onMessage({ source: frame, data: { universe: 'use-app', app: 'pay', session: 's1', request: 'm1', menu: true } });
      await jest.advanceTimersByTimeAsync(10 * 60_000);
      expect(told).toEqual([{ universe: 'app-result', status: 'unavailable', request: 'm1', session: 's1' }]);
      host.destroy();
    } finally {
      jest.useRealTimers();
    }
  });
});
