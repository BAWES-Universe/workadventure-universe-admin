import Page from '@/app/a/[id]/page';
import { openByLink } from '@/lib/artifact-service';
import { ArtifactError } from '@/lib/artifacts';
import { after } from 'next/server';
import { headers } from 'next/headers';
import { LinkNotAvailable, PublicArtifact } from '@/components/public-artifact';

jest.mock('next/headers', () => ({ headers: jest.fn() }));
jest.mock('next/server', () => ({ ...jest.requireActual('next/server'), after: jest.fn() }));
jest.mock('@/lib/artifact-service', () => ({ openByLink: jest.fn() }));
jest.mock('@/lib/db', () => ({ prisma: {} }));
jest.mock('@/lib/artifact-analytics/facts', () => ({ recordFact: jest.fn().mockResolvedValue(undefined), onDiscoverNow: jest.fn().mockResolvedValue(undefined) }));

const id = '74df9535-52ff-42ca-9031-e0887f84d409';
const params = Promise.resolve({ id });
const view = { title: 'hidden title', kind: 'app' as const, version: 3, content: null, makerName: 'nobody@example.test', byName: null, url: 'https://hidden.example.test/page.html' };
const tick = () => new Promise<void>((resolve) => setImmediate(resolve));

describe.each(['opened', 'preview', 'open_refused'])('public page, artifact_%s', (event) => {
  it.each(['unreachable', 'slow', '500', 'no key'])('preserves the response with PostHog %s', async (outage) => {
    const previousEnv = process.env;
    const previousFetch = global.fetch;
    process.env = { ...previousEnv, POSTHOG_API_KEY: 'test', POSTHOG_HOST: 'https://metrics.example.test', ENCRYPTION_KEY: 'ab'.repeat(32) };
    if (outage === 'no key') delete process.env.POSTHOG_API_KEY;
    const network = jest.fn();
    global.fetch = network;
    let finish: () => void = () => undefined;
    const slow = new Promise<Response>((resolve) => { finish = () => resolve(new Response()); });
    if (outage === 'slow') network.mockReturnValue(slow);
    else if (outage === '500') network.mockResolvedValue(new Response('error', { status: 500 }));
    else network.mockRejectedValue(new Error('offline'));
    const tasks: (() => Promise<void>)[] = [];
    (after as jest.Mock).mockImplementation((task) => { tasks.push(task); });
    (headers as jest.Mock).mockResolvedValue(new Headers({ 'user-agent': event === 'preview' ? 'Slackbot' : 'Mozilla/5.0' }));
    if (event === 'open_refused') jest.mocked(openByLink).mockRejectedValue(new ArtifactError('not_found', 404, 'gone'));
    else jest.mocked(openByLink).mockResolvedValue(view);

    try {
      const page = await Page({ params });
      expect(page.type).toBe(event === 'open_refused' ? LinkNotAvailable : PublicArtifact);
      expect(page.props.view).toEqual(event === 'open_refused' ? undefined : view);
      expect(network).not.toHaveBeenCalled();
      expect(tasks).toHaveLength(1);
      await tasks[0]();
      await tick();
      expect(network).toHaveBeenCalledTimes(outage === 'no key' ? 0 : 1);
      if (outage !== 'no key') {
        const payload = network.mock.calls[0][1].body;
        expect(JSON.parse(payload).event).toBe('artifact_' + event);
        for (const privateValue of [id, view.title, view.makerName, view.url]) expect(payload).not.toContain(privateValue);
      }
    } finally {
      finish();
      await tick();
      global.fetch = previousFetch;
      process.env = previousEnv;
    }
  });
});
