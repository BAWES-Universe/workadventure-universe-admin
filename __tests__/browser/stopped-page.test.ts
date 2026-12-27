/**
 * @jest-environment node
 *
 * A page that tries to go to another website, in a real browser: on the shared link page (framed directly) and on Orbit's
 * own pages (held). Skipped unless BROWSER_TEST=yes, as held-page.test.tsx. BROWSER_ENGINE picks another browser than
 * Chromium (`firefox`, or `webkit`, which is Safari's engine).
 */
import { createServer, type Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import path from 'node:path';
import type { Browser, Page } from 'playwright';
import { heldPageDocument, sharedPageLeftScript, sharedPagePolicy } from '@/lib/shared-page-policy';
import { withLinkOpener } from '@/lib/page-links';

const inBrowser = process.env.BROWSER_TEST === 'yes' ? describe : describe.skip;

const PAGE_SANDBOX = 'allow-scripts allow-forms allow-popups allow-popups-to-escape-sandbox';

async function serve(answer: (url: string) => { type?: string; policy?: string; body: string; wait?: number }): Promise<{ server: Server; origin: string }> {
  const server = createServer((request, response) => {
    const { type = 'text/html; charset=utf-8', policy, body, wait = 0 } = answer(request.url ?? '/');
    setTimeout(() => {
      response.writeHead(200, { 'Content-Type': type, ...(policy ? { 'Content-Security-Policy': policy } : {}) });
      response.end(body);
    }, wait);
  });
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  return { server, origin: `http://127.0.0.1:${(server.address() as AddressInfo).port}` };
}

/** The screen's own component, with React, as a browser runs it. */
async function bundle(): Promise<string> {
  const { build } = await import('esbuild');
  const root = path.resolve(__dirname, '../..');
  const built = await build({
    stdin: {
      contents: `
        import { createElement } from 'react';
        import { createRoot } from 'react-dom/client';
        import { ArtifactPageFrame } from '@/components/artifact-frame';
        createRoot(document.getElementById('root')).render(createElement(ArtifactPageFrame, { ...window.frameProps, again: () => { window.askedAgain = (window.askedAgain || 0) + 1; } }));
      `,
      resolveDir: root,
      loader: 'js',
    },
    bundle: true,
    write: false,
    jsx: 'automatic',
    tsconfig: path.join(root, 'tsconfig.json'),
    define: { 'process.env.NODE_ENV': '"production"' },
  });
  return built.outputFiles[0].text;
}

inBrowser('a page that tries to go to another website', () => {
  const servers: Server[] = [];
  let browser: Browser;
  let script = '';
  let body = '';
  let asked = 0;
  let other = '';
  let files = '';
  let orbit = '';

  beforeAll(async () => {
    script = await bundle();
    const elsewhere = await serve((url) => {
      // A browser may ask for a tab's icon after the test that opened the tab is over
      if (url !== '/favicon.ico') asked++;
      return { body: 'Another website' };
    });
    const bucket = await serve(() => ({ policy: `sandbox ${PAGE_SANDBOX.replace('allow-forms ', '')}; default-src 'none'; script-src 'unsafe-inline'`, body: withLinkOpener(body) }));
    const site = await serve((url) => {
      if (url.startsWith('/bundle.js')) return { type: 'text/javascript', body: script, wait: 400 };
      const held = url === '/held';
      const address = `${files}/page/index.html`;
      const props = { title: 'Menu', url: address, sandbox: held ? `${PAGE_SANDBOX} allow-same-origin` : PAGE_SANDBOX, className: 'frame', ...(held ? { held: heldPageDocument(address, 'Menu', PAGE_SANDBOX) } : {}) };
      return {
        ...(held ? {} : { policy: sharedPagePolicy(files) }),
        body:
          `<!doctype html><style>#root,.frame{display:block;width:600px;height:500px;border:0}</style>` +
          (held ? '' : `<script>${sharedPageLeftScript(address)}</script><iframe class="early" sandbox="${PAGE_SANDBOX}" src="${address}"></iframe>`) +
          `<div id="root"></div><script>window.frameProps=${JSON.stringify(props).replace(/</g, '\\u003c')}</script><script src="/bundle.js"></script>`,
      };
    });
    other = elsewhere.origin;
    files = bucket.origin;
    orbit = site.origin;
    servers.push(elsewhere.server, bucket.server, site.server);
    const engines = await import('playwright');
    browser = await engines[(process.env.BROWSER_ENGINE || 'chromium') as 'chromium' | 'firefox' | 'webkit'].launch();
  }, 60_000);

  afterAll(async () => {
    await browser?.close();
    for (const server of servers) server.close();
  });

  async function open(where: '/held' | '/shared', page: string): Promise<Page> {
    body = page;
    asked = 0;
    const tab = await (await browser.newContext()).newPage();
    await tab.goto(`${orbit}${where}`);
    return tab;
  }
  const artifact = (tab: Page, where: '/held' | '/shared') =>
    where === '/held' ? tab.frameLocator('iframe[data-artifact-frame]').frameLocator('iframe') : tab.frameLocator('iframe[data-artifact-frame]');

  it('tells the shared page that it is drawn, once it has loaded', async () => {
    body = '<p>Dinner</p>';
    const context = await browser.newContext();
    await context.addInitScript(() => {
      addEventListener('message', (event) => {
        const frame = document.querySelector('iframe[data-artifact-frame]') as HTMLIFrameElement | null;
        if (event.data?.universe === 'universe-artifact-drawn' && event.source === frame?.contentWindow) {
          const heard = window as unknown as { drawn: boolean; answered: unknown };
          heard.drawn = true;
          heard.answered = event.data.ask;
        }
      });
    });
    const tab = await context.newPage();
    await tab.goto(`${orbit}/shared`);
    await tab.waitForFunction(() => (window as unknown as { drawn?: boolean }).drawn, undefined, { timeout: 10_000 });
    // A window that started listening late asks, and is answered again
    await tab.evaluate(() => {
      (window as unknown as { drawn: boolean }).drawn = false;
      document.querySelector<HTMLIFrameElement>('iframe[data-artifact-frame]')?.contentWindow?.postMessage({ universe: 'universe-artifact-drawn?', ask: 7 }, '*');
    });
    await tab.waitForFunction(() => (window as unknown as { drawn?: boolean }).drawn, undefined, { timeout: 10_000 });
    // The answer names the question, so an earlier one's answer cannot be taken for it
    expect(await tab.evaluate(() => (window as unknown as { answered?: unknown }).answered)).toBe(7);
    await context.close();
  }, 30_000);

  it('changes nothing of what a page shows, whatever it leaves unfinished', async () => {
    const tab = await open('/shared', '<!doctype html><html lang="ar" dir="rtl"><body><p>Dinner</p><textarea>Notes');
    const page = artifact(tab, '/shared');
    await expect(page.locator('textarea').inputValue()).resolves.toBe('Notes');
    await expect(page.locator('html').evaluate((html) => [document.compatMode, html.getAttribute('dir'), html.getAttribute('lang')])).resolves.toEqual(['CSS1Compat', 'rtl', 'ar']);
    await tab.context().close();
  }, 30_000);

  it('does not disturb a page that counts its scripts, uses the same names or reads its head', async () => {
    const tab = await open(
      '/shared',
      `<!doctype html><html lang="ar"><head data-theme="night"><script type="application/json">{"dish":"Dinner"}</script><script>
const universeDrawn = 1, drawn = 2, own = 3, holder = 4, parent = 5, URL = 6, here = 7;
addEventListener("DOMContentLoaded", () => {
  document.getElementById("out").textContent = JSON.parse(document.scripts[0].textContent).dish + " " + document.head.dataset.theme + " " + document.scripts.length;
});
</script></head><body><p id="out">Loading</p><a href="${other}/menu">Menu</a></body></html>`
    );
    const page = artifact(tab, '/shared');
    await page.locator('#out', { hasText: 'Dinner night 2' }).waitFor();
    // Its links still open in a new tab
    const popup = tab.context().waitForEvent('page');
    await page.getByRole('link', { name: 'Menu' }).click();
    expect((await popup).url()).toBe(`${other}/menu`);
    await tab.context().close();
  }, 30_000);

  describe.each(['/held', '/shared'] as const)('on %s', (where) => {
    it('is stopped, and the screen names the other website until the page is asked for again', async () => {
      const tab = await open(where, `<p>Dinner</p><script>setTimeout(() => (location.href = "${other}/next"), 800)</script>`);
      await tab.getByTestId('artifactLeft').waitFor();
      expect(await tab.getByTestId('artifactLeftSite').textContent()).toBe(new URL(other).host);
      expect(await tab.getByTestId('artifactLeftOpen').getAttribute('href')).toBe(`${other}/`);
      expect((await tab.getByTestId('artifactLeftOpen').textContent())?.trim()).toBe(`Open ${new URL(other).host}'s homepage`);
      expect(asked).toBe(0);
      body = '<p>Dinner</p>';
      await tab.getByTestId('artifactLeftBack').click();
      await artifact(tab, where).getByText('Dinner').waitFor();
      expect(await tab.getByTestId('artifactLeft').count()).toBe(0);
      // The page that gave the address is asked for a new one: a private page's is made for one drawing
      expect(await tab.evaluate(() => (window as unknown as { askedAgain?: number }).askedAgain)).toBe(1);
      await tab.context().close();
    }, 30_000);

    it('opens a link in a new tab, keeps a link to a part of itself, and shows no screen for either', async () => {
      const tab = await open(where, `<a href="#below">Below</a> <a href="${other}/next">Go</a><p id="below">Down here</p>`);
      const shown = artifact(tab, where);
      await shown.getByRole('link', { name: 'Below' }).click();
      expect(tab.context().pages()).toHaveLength(1);
      const opened = tab.context().waitForEvent('page');
      await shown.getByRole('link', { name: 'Go' }).click();
      await (await opened).getByText('Another website').waitFor();
      await shown.getByText('Down here').waitFor();
      expect(await tab.getByTestId('artifactLeft').count()).toBe(0);
      await tab.context().close();
    }, 30_000);

    it('has nothing to open for an address that is no website', async () => {
      const tab = await open(where, '<script>setTimeout(() => (location.href = "data:text/html,x"), 800)</script>');
      await tab.getByTestId('artifactLeft').waitFor();
      expect(await tab.getByTestId('artifactLeftOpen').count()).toBe(0);
      await tab.context().close();
    }, 30_000);
  });

  describe.each(['/held', '/shared'] as const)('on %s, further', (where) => {
    it('keeps the page for a mail or phone address, from a link or its script', async () => {
      const tab = await open(where, `<a href="mailto:a@example.test">Mail</a> <a href="">Again</a><p>Dinner</p><button onclick="location.href='tel:+100'">Call</button>`);
      const shown = artifact(tab, where);
      await shown.getByRole('button', { name: 'Call' }).click();
      await shown.getByRole('link', { name: 'Again' }).click();
      await shown.getByText('Dinner').waitFor();
      expect(tab.context().pages()).toHaveLength(1);
      await shown.getByRole('link', { name: 'Mail' }).click();
      await tab.waitForTimeout(500);
      await shown.getByText('Dinner').waitFor();
      expect(await tab.getByTestId('artifactLeft').count()).toBe(0);
      expect(asked).toBe(0);
      await tab.context().close();
    }, 30_000);

    // Apart from the mail link: with no mail app, Firefox goes nowhere else after one, whatever policy is around it
    it('keeps what the page made itself', async () => {
      const tab = await open(where, `<button onclick="location.href=window.URL.createObjectURL(new Blob(['<p>Made here</p><img src=${other}/x.png>'],{type:'text/html'}))">Make</button>`);
      const shown = artifact(tab, where);
      await shown.getByRole('button', { name: 'Make' }).click();
      await shown.getByText('Made here').waitFor();
      expect(asked).toBe(0);
      await tab.context().close();
    }, 30_000);

    it('is stopped at another page of the file host, and names no website for it', async () => {
      const tab = await open(where, '<script>setTimeout(() => (location.href = "/another/index.html"), 800)</script>');
      await tab.getByTestId('artifactLeft').waitFor();
      expect(await tab.getByTestId('artifactLeftSite').count()).toBe(0);
      expect(await tab.getByTestId('artifactLeftOpen').count()).toBe(0);
      await tab.context().close();
    }, 30_000);
  });

  it('cannot be kept from saying so by the name a script gives itself', async () => {
    const tab = await open('/held', `<script>setTimeout(() => (location.href = "${other}/next"), 800)\n//# sourceURL=${orbit}/extension:x</script>`);
    await tab.getByTestId('artifactLeft').waitFor();
    await tab.context().close();
  }, 30_000);

  it('is heard on the shared page although it left before the screen’s code had started', async () => {
    const tab = await open('/shared', `<meta http-equiv="refresh" content="0;url=${other}/next">`);
    await tab.getByTestId('artifactLeft').waitFor();
    expect(asked).toBe(0);
    await tab.context().close();
  }, 30_000);
});
