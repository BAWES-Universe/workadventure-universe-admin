/**
 * A report about to be sent still holds `sdkProcessingMetadata`, the SDK's working notes: the live scopes, their client
 * and the client's one-minute timer. A cleaner that writes into them writes into the running app. Past twelve levels it
 * wrote '[too deep to read]' over Node's own list of timers, and Orbit then threw
 * "Cannot create property '_idlePrev' on string" for ever and served nobody (30 Dec 2026).
 */
import { scrubBrowserEvent } from '@/lib/sentry-browser';
import { scrubPrivateAddress } from '@/lib/sentry-private';

type Hook = (event: object) => object | null;
type Hooks = { beforeSend: Hook; beforeSendTransaction: Hook };

let mockHooks: Hooks;
jest.mock('@sentry/nextjs', () => ({ init: (options: Hooks) => { mockHooks = options; } }));

const PASS = 'q3J8mZ0kV1xY2wT4uS6rP8oN0lK2jH4gF6dS8aQ0zX1';

/** A timer's two neighbours in the list Node keeps of all timers of one length. */
type Linked = { _idlePrev: Linked; _idleNext: Linked };

/** Every entry of the list a timer is in, with its neighbours as they are now. */
function links(timer: NodeJS.Timeout): [Linked, Linked, Linked][] {
  const found: [Linked, Linked, Linked][] = [];
  const first = timer as unknown as Linked;
  let at = first;
  do {
    found.push([at, at._idlePrev, at._idleNext]);
    at = at._idleNext;
  } while (at !== first);
  return found;
}

/** The hooks each runtime really starts Sentry with. */
function hooksOf(config: string): Hooks {
  jest.isolateModules(() => {
    jest.requireActual(config);
  });
  return mockHooks;
}

const setups: [string, Hook][] = [
  ['the server, errors', (event) => hooksOf('../../sentry.server.config').beforeSend(event)],
  ['the server, traces', (event) => hooksOf('../../sentry.server.config').beforeSendTransaction(event)],
  ['the edge, traces', (event) => hooksOf('../../sentry.edge.config').beforeSendTransaction(event)],
  ['the browser', (event) => scrubBrowserEvent(event)],
  ['the pass cleaner on its own', (event) => scrubPrivateAddress(event)],
];

describe('cleaning a report never writes into the running app', () => {
  it.each(setups)('leaves the live timers alone: %s', (_name, clean) => {
    // A busy moment: many one-minute timers, the length of the Sentry client's own
    const timers = Array.from({ length: 30 }, () => setTimeout(() => {}, 60_000));
    const before = links(timers[15]);
    const clientTimer = timers[15];
    const scope = { _client: { _clientReportInterval: clientTimer } };
    const metadata = { capturedSpanScope: scope, capturedSpanIsolationScope: scope };
    try {
      clean({ type: 'transaction', transaction: 'GET /admin', sdkProcessingMetadata: metadata });
      const changed = before.filter(([node, prev, next]) => node._idlePrev !== prev || node._idleNext !== next);
      expect(changed).toHaveLength(0);
    } finally {
      // Put back what was overwritten, so a failure here is reported and not turned into a crashed test worker
      for (const [node, prev, next] of before) Object.assign(node, { _idlePrev: prev, _idleNext: next });
      timers.forEach(clearTimeout);
    }
  });

  it('still takes a private file’s pass out of the trace’s name in the envelope header, on a copy', () => {
    const context = { transaction: `GET /af/${PASS}/2/index.html`, trace_id: 'abc' };
    const metadata = { dynamicSamplingContext: context };
    const event = scrubPrivateAddress({ message: 'boom', sdkProcessingMetadata: metadata });
    expect(event.sdkProcessingMetadata.dynamicSamplingContext).toEqual({ transaction: 'GET /af/[pass]/2/index.html', trace_id: 'abc' });
    // What the SDK still holds is as it was
    expect(context.transaction).toContain(PASS);
  });
});
