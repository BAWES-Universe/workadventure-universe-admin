import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { NextRequest } from 'next/server';
import { z } from 'zod';
import { discoverRoute, viewerSchema } from '@/lib/discover-http';
import { scrubKeyRequest, tracesSamplerAt } from '@/lib/sentry-private';

describe('Discover transport', () => {
  const url = 'https://orbit.example.test/api/discover/page';
  const send = (body: string, token = process.env.ADMIN_API_TOKEN!) =>
    new NextRequest(url, {
      method: 'POST',
      body,
      headers: { Authorization: token },
    });
  const request = { viewer: { person: { signedIn: false }, inChat: false }, search: 'Private search' };
  const schema = z.object({ viewer: viewerSchema, search: z.string() }).strict();

  it('requires the game token even to browse as a guest, enforces the streamed limit and rejects extra fields', async () => {
    const read = jest.fn(async () => ({ items: [] }));
    const route = discoverRoute(schema, read);
    expect((await route(send(JSON.stringify(request), 'not-the-game'))).status).toBe(401);
    expect((await route(send(JSON.stringify({ ...request, userId: 'sara' })))).status).toBe(400);
    expect((await route(send(JSON.stringify({ ...request, search: 'x'.repeat(65536) })))).status).toBe(400);
    expect(read).not.toHaveBeenCalled();
    const ok = await route(send(JSON.stringify(request), 'Bearer ' + process.env.ADMIN_API_TOKEN));
    expect(ok.status).toBe(200);
    expect(ok.headers.get('cache-control')).toBe('no-store');
  });

  it('answers a built app, which passes no params for an address with no id', async () => {
    const read = jest.fn(async () => ({ items: [] }));
    const route = discoverRoute(schema, read) as unknown as (request: NextRequest, context: { params: undefined }) => Promise<Response>;
    const response = await route(send(JSON.stringify(request), 'Bearer ' + process.env.ADMIN_API_TOKEN), { params: undefined });
    expect(response.status).toBe(200);
    expect(read).toHaveBeenCalledWith(expect.anything(), null, {}, expect.anything());
  });

  it('does not echo or log search text on failure', async () => {
    const log = jest.spyOn(console, 'error').mockImplementation(() => undefined);
    try {
      const route = discoverRoute(schema, async ({ search }) => {
        throw new Error(search);
      });
      const response = await route(send(JSON.stringify(request)));
      expect(response.status).toBe(500);
      expect(await response.text()).not.toContain(request.search);
      expect(log).not.toHaveBeenCalled();
    } finally {
      log.mockRestore();
    }
  });

  it.each(['artifacts/a1/open', 'artifacts/a1/taken-back'])('sends no body of %s, which holds a page proof', (route) => {
    const path = '/api/' + route;
    const event = scrubKeyRequest({
      request: { url: path, data: '{"seen":"proof"}', headers: {}, cookies: {}, query_string: '' },
      breadcrumbs: [{ data: { url: path, request_body: '{"seen":"proof"}' } }],
    });
    expect(event).toEqual({ request: { url: path }, breadcrumbs: [{ data: { url: path } }] });
  });

  it.each(['discover/page', 'discover/report', 'admin/discover/cases', 'collections/add', 'makers/profile'])('scrubs errors and does not trace %s', (route) => {
    const path = '/api/' + route;
    const event = scrubKeyRequest({
      request: { url: path, data: request, headers: { Authorization: 'secret' }, cookies: {}, query_string: 'private' },
      breadcrumbs: [{ data: { url: path, request_body: request } }],
    });
    expect(event).toEqual({ request: { url: path }, breadcrumbs: [{ data: { url: path } }] });
    expect(tracesSamplerAt(1)({ normalizedRequest: { url: path }, inheritOrSampleWith: () => 1 })).toBe(0);
  });

  it('keeps every schema statement within the 5 s Discover lock window, and no lock rides along a table scan', () => {
    const body = (name: string) => readFileSync(join(process.cwd(), 'prisma/migrations', name, 'migration.sql'), 'utf8').replace(/--.*$/gm, '').trim();
    for (const name of ['20261217110000_discover_browse', '20261217111000_discover_facts_actions', '20261217112000_discover_facts_actions_validate']) {
      const sql = body(name);
      expect(sql.startsWith("SET lock_timeout = '5s';")).toBe(true);
      expect(sql.endsWith('RESET lock_timeout;')).toBe(true);
      expect(sql.match(/\b(?:SET|RESET)\b/gi)).toHaveLength(2);
    }
    // The constraint swap is a catalog change only, and the scan runs alone, where it blocks no writer.
    const swap = body('20261217111000_discover_facts_actions');
    expect(swap).toContain('NOT VALID');
    expect(swap).not.toMatch(/VALIDATE/i);
    expect(body('20261217110000_discover_browse')).not.toMatch(/artifact_facts|VALIDATE/i);
    expect(body('20261217112000_discover_facts_actions_validate').replace(/SET lock_timeout = '5s';|RESET lock_timeout;/g, '').trim())
      .toBe('ALTER TABLE "artifact_facts" VALIDATE CONSTRAINT "artifact_facts_action";');
  });
});
