import { runInNewContext } from 'node:vm';
import { NextRequest } from 'next/server';
import { POST as make } from '@/app/api/artifacts/route';
import { POST as change } from '@/app/api/artifacts/[id]/change/route';
import { POST as pictureRoute } from '@/app/api/artifacts/[id]/versions/[number]/picture/route';
import { DELETE as remove } from '@/app/api/artifacts/[id]/route';
import { checkBotAccess } from '@/lib/bot-access';
import { loadBotPrivacy } from '@/lib/bot-privacy';
import {
  analyse,
  captureSettings,
  encoded,
  fallbackFor,
  firstWords,
  heldStill,
  previewKey,
  selected,
  typeset,
  pictureDocument,
  pictureKeyFor,
  takePicture,
} from '@/lib/artifact-picture';
import sharp from 'sharp';
import { publicLine } from '@/lib/artifact-http';
import { pictureFields, renderStill, stagePictures } from '@/lib/version-previews';
import { resetPruneClock } from '@/lib/artifact-service';
import { addBot, addUser, db, fakeFiles } from '../../helpers/artifacts-db';

jest.mock('@/lib/db', () => ({ prisma: jest.requireActual('../../helpers/artifacts-db').fakePrisma }));
jest.mock('@/lib/artifact-storage', () => ({ artifactFiles: jest.requireActual('../../helpers/artifacts-db').fakeFiles }));
jest.mock('@/lib/bot-access', () => ({ checkBotAccess: jest.fn() }));
jest.mock('@/lib/bot-privacy', () => ({ loadBotPrivacy: jest.fn() }));
jest.mock('@/lib/auth-session', () => ({ getSessionUser: jest.fn() }));

/**
 * The picture of a page on its chat card: taken once by a service of its own, kept beside the version's file, given only
 * to someone who may open the page, and gone when the page is.
 */

const NEARBY = { kind: 'nearby', ref: 'bubble-1' };
const person = (id: string) => ({ signedIn: true, identifier: `uuid-${id}`, name: id });
const viewer = (id: string, inChat = true) => ({ person: person(id), inChat, chat: NEARBY });

type Handler = (request: NextRequest, context: { params: Promise<Record<string, string>> }) => Promise<Response>;

async function call(
  handler: unknown,
  body: unknown,
  params: { id?: string; number?: string } = {},
  method = 'POST',
  token = 'admin',
  media: File[] = [],
) {
  const headers: Record<string, string> = { Authorization: `Bearer ${token}` };
  let payload: BodyInit = JSON.stringify(body);
  if (media.length) {
    const form = new FormData();
    form.append('request', JSON.stringify(body));
    for (const file of media) form.append('media', file, file.name);
    payload = form;
  } else {
    headers['Content-Type'] = 'application/json';
  }
  const request = new NextRequest('http://localhost:3333/api/artifacts', { method, headers, body: payload });
  const response = await (handler as Handler)(request, { params: Promise.resolve({ id: params.id ?? '', number: params.number ?? '' }) });
  return { status: response.status, body: await response.json() };
}

const PHOTO = new File([Uint8Array.from([1, 2, 3])], 'tea.png', { type: 'image/png' });
const SONG = new File([Uint8Array.from([4, 5])], 'song.mp3', { type: 'audio/mpeg' });

async function makePage(kind = 'page'): Promise<string> {
  const content = kind === 'svg' ? '<svg xmlns="http://www.w3.org/2000/svg"></svg>' : '<h1>Menu</h1><img src="tea.png">';
  const body = { botId: 'bot1', person: person('owner'), chat: NEARBY, title: 'Menu', kind, content };
  const res = await call(make, body, {}, 'POST', 'bot', kind === 'page' ? [PHOTO, SONG] : []);
  expect(res.status).toBe(200);
  return res.body.artifact.id as string;
}

const ask = (id: string, who = 'owner', inChat = true) => call(pictureRoute, { viewer: viewer(who, inChat) }, { id, number: '1' });
const PICTURE = /\/card-[0-9a-f]{32}\.webp$/;

describe('the picture of a page', () => {
  let service: jest.SpyInstance;

  beforeEach(() => {
    process.env.BOT_SERVICE_TOKEN = 'bot';
    process.env.ADMIN_API_TOKEN = 'admin';
    process.env.NEXT_PUBLIC_API_URL = 'https://orbit.example.test';
    process.env.ARTIFACT_PICTURES_URL = 'http://pictures:3000/';
    db.reset();

    resetPruneClock();
    jest.restoreAllMocks();
    addUser('owner');
    addUser('friend');
    addBot('bot1', 'Brick');
    (checkBotAccess as jest.Mock).mockReset().mockResolvedValue({ allowed: true, code: 'allowed', reason: null });
    (loadBotPrivacy as jest.Mock).mockReset().mockResolvedValue({ universeHides: false, choice: 'follow', hidden: false });
    service = jest.spyOn(global, 'fetch').mockImplementation(async () => new Response(Uint8Array.from([9, 9, 9]), { status: 200 }));
  });

  afterAll(() => {
    delete process.env.ARTIFACT_PICTURES_URL;
  });

  it('does not block an older Game on a pending page, document or drawing', async () => {
    for (const kind of ['page', 'markdown', 'svg', 'app']) {
      const id = await makePage(kind);
      expect((await ask(id)).body).toMatchObject({ createdAt: expect.any(String), picture: null, pictures: { card: null, clip: null } });
    }
    expect(service).not.toHaveBeenCalled();
  });

  it('keeps both sizes beside the exact version and takes them away with it', async () => {
    const id = await makePage();
    const row = db.versions[0];
    const card = previewKey(row.fileKey, 'card'),
      link = previewKey(row.fileKey, 'link');
    row.pictures = { card, link };
    db.files.set(card, new Uint8Array([1]));
    db.files.set(link, new Uint8Array([2]));
    const answer = (await ask(id)).body;
    expect(answer.picture).toContain(card);
    expect(answer.pictures.link).toContain(link);
    expect((await ask(id, 'friend')).body.pictures).not.toHaveProperty('moments');
    expect((await call(remove, { viewer: viewer('owner') }, { id }, 'DELETE')).status).toBe(200);
    expect(db.files.has(card)).toBe(false);
    expect(db.files.has(link)).toBe(false);
  });

  it('keeps the published card when another worker fails to store the same version', async () => {
    const id = await makePage();
    const row = db.versions[0] as Parameters<typeof stagePictures>[1];
    let started!: (key: string) => void;
    let fail!: (error: Error) => void;
    const firstKey = new Promise<string>((resolve) => { started = resolve; });
    const blocked = new Promise<never>((_, reject) => { fail = reject; });
    const other = stagePictures({
      ...fakeFiles,
      put(key) {
        started(key);
        return blocked;
      },
    }, row, { card: new Uint8Array([1]) });
    const waiting = await firstKey;
    const published = await stagePictures(fakeFiles, row, { card: new Uint8Array([2]) });
    row.pictures = published;
    fail(new Error('write failed'));
    await expect(other).rejects.toThrow('write failed');
    expect(waiting).not.toBe(published.card);
    expect(db.files.get(published.card)).toEqual(new Uint8Array([2]));
    expect((await ask(id)).body.picture).toContain(published.card);
  });

  it('serves a Just you result only to the owner as bytes, never its bucket URL', async () => {
    const id = await makePage('markdown');
    db.artifacts[0].openScope = 'me';
    const row = db.versions[0];
    const card = previewKey(row.fileKey, 'card');
    row.pictures = { card };
    db.files.set(card, new Uint8Array([1, 2, 3]));
    expect((await ask(id)).body.picture).toBe('data:image/webp;base64,AQID');
    expect((await ask(id, 'friend')).status).toBe(404);
    const fields = await pictureFields(row as Parameters<typeof pictureFields>[0], fakeFiles, true);
    expect(JSON.stringify(fields)).not.toContain(card);
  });

  it('is not asked for by someone who may not open the page', async () => {
    const id = await makePage();
    expect((await ask(id, 'friend', false)).status).toBe(404);
    expect(service).not.toHaveBeenCalled();
  });

  it('is left out without a service', async () => {
    delete process.env.ARTIFACT_PICTURES_URL;
    const id = await makePage();
    expect((await ask(id)).body.picture).toBeNull();
    expect(service).not.toHaveBeenCalled();
  });

  it('is not found for a version the page does not have, even a number another page has', async () => {
    const [one, two] = [await makePage(), await makePage()];
    const changed = await call(
      change,
      { botId: 'bot1', person: person('owner'), chat: NEARBY, content: '<p>two</p>' },
      { id: two },
      'POST',
      'bot',
    );
    expect(changed.status).toBe(200);
    const asked = (id: string) => call(pictureRoute, { viewer: viewer('owner') }, { id, number: '2' });
    const missing = await asked(one);
    expect(missing.status).toBe(404);
    expect(missing.body.error).toBe('version_not_found');
    expect(service).not.toHaveBeenCalled();
    expect((await asked(two)).status).toBe(200);
  });

  it('gives the page the limits it opens under, ahead of anything it holds; a drawing runs nothing', () => {
    const page = pictureDocument('<script>x()</script>', 'page');
    expect(page.indexOf('Content-Security-Policy')).toBeLessThan(page.indexOf('x()'));
    expect(page).toContain("default-src 'none'");
    expect(page).toContain("connect-src 'none'");
    expect(pictureDocument('<svg/>', 'svg')).not.toContain('script-src');
  });

  it('has its own address for every version, one saved before pages had folders too, and it does not give the page’s away', () => {
    const [first, second] = [pictureKeyFor('artifacts/a1/v1-aaaa.html'), pictureKeyFor('artifacts/a1/v2-bbbb.html')];
    expect(first).not.toBe(second);
    expect(first).toMatch(/^artifacts\/a1\/card-[0-9a-f]{32}\.webp$/);
    const inFolder = pictureKeyFor('artifacts/a1/v3-0123456789abcdef/index.html');
    expect(inFolder).toMatch(PICTURE);
    expect(inFolder).not.toContain('0123456789abcdef');
  });

  it('supports short Arabic and combined emoji lines and keeps private change notes separate', async () => {
    expect(publicLine.safeParse('👩‍🚀'.repeat(80)).success).toBe(true);
    expect(publicLine.safeParse('👩‍🚀'.repeat(81)).success).toBe(false);
    expect(publicLine.parse('  ')).toBeNull();
    const id = await makePage();
    db.versions[0].line = 'قائمة الشاي';
    db.versions[0].lineEdited = true;
    await call(
      change,
      { botId: 'bot1', person: person('owner'), chat: NEARBY, content: '<p>tea</p>', line: 'different', summary: 'private' },
      { id },
      'POST',
      'bot',
    );
    expect(db.versions[1]).toMatchObject({ line: 'قائمة الشاي', lineEdited: true, summary: 'private' });
  });
  it('measures pixels and keeps light line work after a second job', async () => {
    const white = await sharp({ create: { width: 740, height: 444, channels: 3, background: '#fff' } })
      .webp()
      .toBuffer();
    const stats = await analyse(white);
    expect(stats).toEqual({ fraction: 1, solid: true, paper: [255, 255, 255] });
    expect(fallbackFor('page', stats, false)).toBe('retry');
    expect(fallbackFor('markdown', stats, true)).toBe('typeset');
    const thin = { ...stats, fraction: 0.986, solid: false };
    expect(fallbackFor('svg', thin, true)).toBe('keep');
    expect(fallbackFor('page', thin, true)).toBe('keep');
    expect(fallbackFor('page', { ...thin, fraction: 0.99 }, true)).toBe('typeset');
    expect(fallbackFor('app', thin, true)).toBe('typeset');
    expect(
      selected(
        { pictures: { card: previewKey('artifacts/x/a', 'card'), moment2card: previewKey('artifacts/x/a', 'moment2card') }, blank: true },
        'card',
      ),
    ).toBe(previewKey('artifacts/x/a', 'moment2card'));
    expect(captureSettings('app', 'card', true)).toMatchObject({
      width: 640,
      height: 384,
      deviceScaleFactor: 1.15625,
      waitForExpression: expect.stringContaining('6000'),
    });
    expect(captureSettings('page', 'link', false)).toMatchObject({ width: 800, height: 420, deviceScaleFactor: 1.5 });
    expect(captureSettings('markdown', 'card', false)).toMatchObject({ width: 370, height: 222 });
    const link = await encoded(white, 'link');
    expect(link.length).toBeLessThan(600000);
    expect(await sharp(link).metadata()).toMatchObject({ width: 1200, height: 630, format: 'jpeg' });
    expect(typeset('<tag>', '&')).toContain('&lt;tag&gt;');
    expect(firstWords('<script>noise</script><p>Tea</p>')).toBe('Tea');
  });
  it('makes a fresh request with the longer wait only on a retry, and sends only local images', async () => {
    const id = await makePage();
    const white = await sharp({ create: { width: 740, height: 444, channels: 3, background: '#fff' } })
      .png()
      .toBuffer();
    service.mockImplementation(async () => new Response(new Uint8Array(white)));
    const subject = { row: db.versions[0], artifact: db.artifacts[0], title: 'Tea', kind: 'page' } as unknown as Parameters<
      typeof renderStill
    >[1];
    expect(await renderStill('http://pictures', subject, false, fakeFiles)).toBeNull();
    expect(service).toHaveBeenCalledTimes(1);
    expect(service.mock.calls[0][1].body.getAll('files').map((f: File) => f.name)).toEqual(['index.html', 'tea.png']);
    expect((await renderStill('http://pictures', subject, true, fakeFiles))?.blank).toBe(true);
    expect(service.mock.calls[1][1].body.get('waitForExpression')).toContain('6000');
    expect((await ask(id)).body.picture).toBeNull();
  });
  it('gives a page too heavy to picture its title on the last try, and one pictured only once that picture for its link too', async () => {
    await makePage();
    const busy = await sharp({ create: { width: 740, height: 444, channels: 3, background: '#fff' } })
      .composite([{ input: { create: { width: 300, height: 300, channels: 3, background: '#123' } }, top: 0, left: 0 }])
      .png()
      .toBuffer();
    const subject = { row: db.versions[0], artifact: db.artifacts[0], title: 'Tea', kind: 'app' } as unknown as Parameters<typeof renderStill>[1];
    const late = async () => {
      throw new Error('too late');
    };
    const drawn = async () => new Response(new Uint8Array(busy));
    service.mockImplementationOnce(late);
    await expect(renderStill('http://pictures', subject, false, fakeFiles)).rejects.toThrow('too late');
    service.mockClear().mockImplementation(drawn).mockImplementationOnce(late);
    expect(await renderStill('http://pictures', subject, true, fakeFiles)).toMatchObject({ blank: true });
    expect(await service.mock.calls[1][1].body.get('files').text()).toContain('<h1 dir="auto">Tea</h1>');
    service.mockClear().mockImplementationOnce(drawn).mockImplementationOnce(late);
    const once = await renderStill('http://pictures', subject, true, fakeFiles);
    expect(once?.blank).toBe(false);
    expect(await sharp(once!.made.link).metadata()).toMatchObject({ width: 1200, height: 630 });
    service.mockClear().mockImplementation(late);
    await expect(renderStill('http://pictures', subject, true, fakeFiles)).rejects.toThrow('too late');
  });
  describe('what the service waits for', () => {
    /** A page at this address as the service runs it: our script, then the page's own, and the expression asked for now and then. */
    function page(address: string, kind: 'app' | 'page' = 'app', retry = false) {
      const { protocol, pathname } = new URL(address);
      let now = 0;
      let frames: ((at: number) => void)[] = [];
      const resized: ((event: { stopImmediatePropagation: () => void }) => void)[] = [];
      const window: Record<string, unknown> & { requestAnimationFrame: (draw: (at: number) => void) => number; cancelAnimationFrame: (frame: number) => void } = {
        requestAnimationFrame: (draw) => frames.push(draw),
        cancelAnimationFrame: () => {},
      };
      const size = { innerWidth: 780, innerHeight: 437, devicePixelRatio: 1 };
      const context = {
        window,
        location: { protocol, pathname },
        document: { fonts: { status: 'loaded' }, images: [] },
        performance: { now: () => now },
        MutationObserver: class {
          observe() {}
        },
        ResizeObserver: class {},
        setTimeout: () => {},
        addEventListener: (_: string, then: (typeof resized)[number]) => resized.push(then),
        ...size,
      };
      runInNewContext(heldStill(kind, retry), context);
      const drawn: string[] = [];
      const shown = {
        drawn,
        window: window as typeof window & { ResizeObserver: new (then: () => void) => unknown },
        ready: (at = now) => {
          now = at;
          return runInNewContext(captureSettings(kind, 'card', retry).waitForExpression, context);
        },
        ask: (name: string, then = () => {}) =>
          window.requestAnimationFrame(() => {
            drawn.push(name);
            then();
          }),
        /** A scene that draws without end, each frame taking this long. */
        loop: (takes: number) => {
          const draw = () => {
            now += takes;
            drawn.push('scene');
            window.requestAnimationFrame(draw);
          };
          window.requestAnimationFrame(draw);
        },
        listen: (then: () => void) => resized.push(then),
        /** The browser's next frames. */
        pass: (count = 1) => {
          for (; count; count--) {
            const these = frames;
            frames = [];
            these.forEach((draw) => draw(now));
          }
        },
        resize: (width = 640) => {
          context.innerWidth = width;
          let heard = true;
          for (const then of resized) if (heard) then({ stopImmediatePropagation: () => (heard = false) });
        },
      };
      return shown;
    }
    // Gotenberg 8 puts the page it is sent under a random name, whatever it was called
    const RENAMED = 'file:///tmp/b86ccbf3-a6b3-4fef-a1fa-7dded1d446ce/723748f6-aa94-40bb-83c8-d09971b5502a/02e81c0f-6065-4b1f-89c8-816f096ba585.html';
    it('is ready under the random name the service gives the page, once its wait is over', () => {
      for (const kind of ['app', 'page'] as const) {
        const shown = page(RENAMED, kind);
        expect(shown.ready(100)).toBe(false);
        expect(shown.ready(9000)).toBe(true);
      }
    });
    it('is never ready for a page that sent itself somewhere else', () => {
      for (const address of ['https://example.test/index.html', 'file:///etc/passwd', 'file:///tmp/x/tea.png']) expect(page(address).ready(9000)).toBe(false);
    });
    it('lets a light scene move until then, then not at all, and at the resize for two frames', () => {
      const shown = page(RENAMED);
      shown.loop(100);
      shown.pass(60);
      expect(shown.drawn).toHaveLength(25);
      expect(shown.ready()).toBe(true);
      shown.resize();
      shown.pass(60);
      expect(shown.drawn).toHaveLength(27);
    });
    it('draws a heavy scene only as often as its picture needs, on the last try too', () => {
      for (const retry of [false, true]) {
        const shown = page(RENAMED, 'app', retry);
        shown.loop(3000);
        shown.pass(20);
        expect(shown.drawn).toHaveLength(retry ? 2 : 1);
        expect(shown.ready()).toBe(true);
        shown.resize();
        shown.pass(20);
        // The service sends the same resize twice: the page would empty and draw everything again for nothing
        const emptied = jest.fn();
        shown.listen(emptied);
        shown.resize();
        shown.pass(20);
        expect(emptied).not.toHaveBeenCalled();
        expect(shown.drawn).toHaveLength(retry ? 3 : 2);
      }
    });
    it('gives a heavy scene its second frame when the first may have come before the canvas was emptied', () => {
      const late = (prepare: (shown: ReturnType<typeof page>) => void) => {
        const shown = page(RENAMED, 'app', true);
        prepare(shown);
        shown.loop(3000);
        shown.pass(20);
        const before = shown.drawn.length;
        shown.resize();
        shown.pass(20);
        return shown.drawn.length - before;
      };
      expect(late(() => {})).toBe(1);
      expect(late((shown) => new shown.window.ResizeObserver(() => {}))).toBe(2);
      expect(late((shown) => shown.listen(() => shown.window.requestAnimationFrame(() => {})))).toBe(2);
    });
    it('draws what the page asks for at the resize itself, over two frames, and nothing further', () => {
      const shown = page(RENAMED);
      shown.ready(2600);
      shown.listen(() => shown.ask('first', () => shown.ask('second', () => shown.ask('third'))));
      shown.pass(3);
      expect(shown.drawn).toEqual([]);
      shown.resize();
      shown.pass(5);
      expect(shown.drawn).toEqual(['first', 'second']);
    });
    it('draws for a page that asks only once its size watcher or a timer has emptied the canvas, for a second and no longer', () => {
      const shown = page(RENAMED);
      shown.ready(2600);
      shown.ask('before');
      shown.pass(3);
      shown.resize();
      shown.pass();
      expect(shown.drawn).toEqual(['before']);
      shown.ready(2900);
      shown.ask('emptied', () => shown.ask('over two', () => shown.ask('on and on')));
      shown.pass(5);
      expect(shown.drawn).toEqual(['before', 'emptied', 'over two']);
      shown.ready(3700);
      shown.ask('too late');
      shown.pass(3);
      expect(shown.drawn).toHaveLength(3);
    });
    it('never draws a frame the page took back, whether it was still held or about to be let go', () => {
      const shown = page(RENAMED);
      shown.ready(2600);
      const [held, given, kept] = ['held', 'given', 'kept'].map((name) => shown.ask(name));
      expect(new Set([held, given, kept]).size).toBe(3);
      shown.window.cancelAnimationFrame(held);
      shown.listen(() => shown.window.cancelAnimationFrame(given));
      shown.resize();
      shown.pass(3);
      expect(shown.drawn).toEqual(['kept']);
    });
    it('goes ahead of the page’s own scripts but behind the charset, and only into what can move', async () => {
      const sent = async (kind: 'app' | 'page' | 'svg' | 'markdown') => {
        service.mockClear();
        await takePicture('http://pictures', pictureDocument('<script>x()</script>', kind), [], kind);
        return (await service.mock.calls[0][1].body.get('files').text()) as string;
      };
      for (const kind of ['app', 'page'] as const) {
        const html = await sent(kind);
        expect(html.startsWith('<!doctype html><meta charset="utf-8"><script>')).toBe(true);
        expect(html.indexOf('cancelAnimationFrame')).toBeLessThan(html.indexOf('x()'));
      }
      for (const kind of ['svg', 'markdown'] as const) expect(await sent(kind)).not.toContain('cancelAnimationFrame');
    });
  });
  it('pictures a document without the script that reports its height, which would never let it be still', () => {
    const shown = pictureDocument('# Tea\n\n<script>tea()</script>', 'markdown');
    expect(shown).not.toContain('<script');
    expect(shown).toContain('&lt;script&gt;tea()');
  });
  it('rejects an oversized picture service response', async () => {
    service.mockImplementation(async () => new Response(new Uint8Array(2 * 1024 * 1024 + 1)));
    await expect(takePicture('http://pictures', '<p>tea</p>', [])).rejects.toThrow('too much');
  });
  it('signs in to a service that asks for it, keeping the password out of the address', async () => {
    await takePicture('https://orbit:secret@pictures.example.test', '<p>x</p>', []);
    expect(service.mock.calls[0][0]).toBe('https://pictures.example.test/forms/chromium/screenshot/html');
    expect(service.mock.calls[0][1].headers).toEqual({ Authorization: `Basic ${Buffer.from('orbit:secret').toString('base64')}` });
  });
});
