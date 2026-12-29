/**
 * @jest-environment node
 *
 * The holder page of an artifact's frame, in a real browser. Skipped unless BROWSER_TEST=yes (it needs a Chromium:
 * `npx playwright install chromium`); .github/workflows/browser-tests.yml runs it.
 */
import { createServer, type Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import { renderToStaticMarkup } from 'react-dom/server';
import { ArtifactBox } from '@/components/public-artifact';
import { pagePolicy } from '@/lib/artifact-pass';
import type { PublicView } from '@/lib/artifact-service';

const inBrowser = process.env.BROWSER_TEST === 'yes' ? describe : describe.skip;

const PAGE = '<!doctype html><p id="said">Still</p><script>document.getElementById("said").textContent = "Opened"</script>';

async function serve(answer: (path: string) => { policy?: string; body: string }): Promise<{ server: Server; origin: string }> {
  const server = createServer((request, response) => {
    const { policy, body } = answer(request.url ?? '/');
    response.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8', ...(policy ? { 'Content-Security-Policy': policy } : {}) });
    response.end(body);
  });
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  return { server, origin: `http://127.0.0.1:${(server.address() as AddressInfo).port}` };
}

inBrowser("an artifact on Orbit's own page", () => {
  const before = process.env.NEXT_PUBLIC_PLAY_URL;
  const servers: Server[] = [];

  afterAll(() => {
    for (const server of servers) server.close();
    if (before === undefined) delete process.env.NEXT_PUBLIC_PLAY_URL;
    else process.env.NEXT_PUBLIC_PLAY_URL = before;
  });

  it('opens a private page, with Orbit inside the game and the page sent as Orbit sends it', async () => {
    let orbitOrigin = '';
    const game = await serve(() => ({ body: `<!doctype html><iframe id="orbit" src="${orbitOrigin}/admin" style="width:800px;height:700px"></iframe>` }));
    process.env.NEXT_PUBLIC_PLAY_URL = game.origin;
    const orbit = await serve((path) => {
      const folder = `${orbitOrigin}/af/pass/1/`;
      if (path.startsWith('/af/')) return { policy: pagePolicy(folder), body: PAGE };
      const view = { title: 'Menu', kind: 'app', version: 1, makerName: 'Omar', content: null, url: `${folder}index.html` } as unknown as PublicView;
      return { policy: `frame-ancestors 'self' ${game.origin}`, body: `<!doctype html>${renderToStaticMarkup(<ArtifactBox view={view} />)}` };
    });
    orbitOrigin = orbit.origin;
    servers.push(game.server, orbit.server);

    const { chromium } = await import('playwright');
    const browser = await chromium.launch();
    try {
      const page = await browser.newPage();
      await page.goto(game.origin);
      const artifact = page.frameLocator('#orbit').frameLocator('iframe[data-artifact-frame]').frameLocator('iframe');
      await artifact.getByText('Opened').waitFor({ timeout: 10_000 });
    } finally {
      await browser.close();
    }
  }, 30_000);
});
