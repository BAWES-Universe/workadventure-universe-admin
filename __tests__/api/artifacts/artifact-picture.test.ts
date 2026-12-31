import { NextRequest } from 'next/server';
import { POST as make } from '@/app/api/artifacts/route';
import { POST as change } from '@/app/api/artifacts/[id]/change/route';
import { POST as pictureRoute } from '@/app/api/artifacts/[id]/versions/[number]/picture/route';
import { PUT as share } from '@/app/api/artifacts/[id]/share/route';
import { DELETE as remove } from '@/app/api/artifacts/[id]/route';
import { checkBotAccess } from '@/lib/bot-access';
import { loadBotPrivacy } from '@/lib/bot-privacy';
import { ensurePicture, forgetPictures, pictureDocument, pictureKeyFor, takePicture } from '@/lib/artifact-picture';
import { drawingPolicy } from '@/lib/artifact-pass';
import { resetPruneClock } from '@/lib/artifact-service';
import { addBot, addUser, db, fakeFiles, fakePrisma } from '../../helpers/artifacts-db';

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

async function call(handler: unknown, body: unknown, params: { id?: string; number?: string } = {}, method = 'POST', token = 'admin', media: File[] = []) {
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
const pictures = () => [...db.files.keys()].filter((key) => PICTURE.test(key));

describe('the picture of a page', () => {
  let service: jest.SpyInstance;
  const sent = () => service.mock.calls[0][1].body as FormData;

  beforeEach(() => {
    process.env.BOT_SERVICE_TOKEN = 'bot';
    process.env.ADMIN_API_TOKEN = 'admin';
    process.env.NEXT_PUBLIC_API_URL = 'https://orbit.example.test';
    process.env.ARTIFACT_PICTURES_URL = 'http://pictures:3000/';
    db.reset();
    forgetPictures();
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

  it('is taken once, kept beside the page, and sent with the page’s pictures but not its songs', async () => {
    const id = await makePage();
    const [first, second] = await Promise.all([ask(id), ask(id, 'friend')]);
    expect(first.status).toBe(200);
    expect(first.body).toEqual({ createdAt: expect.any(String), picture: expect.stringMatching(PICTURE) });
    expect(second.body.picture).toBe(first.body.picture);
    expect((await ask(id)).body.picture).toBe(first.body.picture);

    expect(service).toHaveBeenCalledTimes(1);
    expect(service.mock.calls[0][0]).toBe('http://pictures:3000/forms/chromium/screenshot/html');
    expect(sent().getAll('files').map((file) => (file as File).name)).toEqual(['index.html', 'tea.png']);
    expect(await (sent().getAll('files')[0] as File).text()).toContain('<h1>Menu</h1>');
    expect(pictures()).toHaveLength(1);
  });

  it('is not asked for by someone who may not open the page', async () => {
    const id = await makePage();
    expect((await ask(id, 'friend', false)).status).toBe(404);
    expect(service).not.toHaveBeenCalled();
  });

  it('is not taken of a "Just you" page, and goes when a page becomes one', async () => {
    const id = await makePage();
    await ask(id);
    expect(pictures()).toHaveLength(1);

    expect((await call(share, { viewer: viewer('owner'), openScope: 'me' }, { id }, 'PUT')).status).toBe(200);
    expect(pictures()).toEqual([]);
    expect((await ask(id)).body.picture).toBeNull();
    expect(service).toHaveBeenCalledTimes(1);
  });

  it('goes with the page when it is deleted', async () => {
    const id = await makePage();
    await ask(id);
    expect((await call(remove, { viewer: viewer('owner') }, { id }, 'DELETE')).status).toBe(200);
    expect(pictures()).toEqual([]);
  });

  it('does not stay when the page was deleted while it was being taken', async () => {
    const id = await makePage();
    service.mockImplementation(async () => {
      db.versions.length = 0;
      return new Response(Uint8Array.from([9]), { status: 200 });
    });
    expect((await ask(id)).body.picture).toBeNull();
    expect(pictures()).toEqual([]);
  });

  it('is left out, and not tried again at once, when the service cannot take it', async () => {
    jest.spyOn(console, 'error').mockImplementation(() => undefined);
    const id = await makePage();
    service.mockImplementation(async () => new Response('busy', { status: 503 }));
    expect((await ask(id)).body.picture).toBeNull();
    expect((await ask(id)).body.picture).toBeNull();
    expect(service).toHaveBeenCalledTimes(1);

    const later = jest.spyOn(Date, 'now').mockReturnValue(Date.now() + 11 * 60_000);
    service.mockImplementation(async () => new Response(Uint8Array.from([9]), { status: 200 }));
    expect((await ask(id)).body.picture).not.toBeNull();
    later.mockRestore();
  });

  it('is left out without a service', async () => {
    delete process.env.ARTIFACT_PICTURES_URL;
    const id = await makePage();
    expect((await ask(id)).body.picture).toBeNull();
    expect(service).not.toHaveBeenCalled();
  });

  it('is taken of a drawing, sent alone and under the limits it opens under', async () => {
    const id = await makePage('svg');
    expect((await ask(id)).body.picture).toMatch(PICTURE);
    expect(sent().getAll('files').map((file) => (file as File).name)).toEqual(['index.html']);
    const document = await (sent().getAll('files')[0] as File).text();
    expect(document).toContain('<svg xmlns');
    const opened = drawingPolicy().split('; ').filter((limit) => limit !== 'sandbox' && !limit.startsWith('frame-ancestors'));
    const pictured = document.match(/Content-Security-Policy" content="([^"]*)"/)![1].split('; ');
    // What it opens under, and nothing that lets it do more
    expect(pictured).toEqual([...opened, "connect-src 'none'", "form-action 'none'", "base-uri 'none'"]);
    expect(pictured).not.toContain('file:');
    expect(pictured.join(' ')).not.toMatch(/script-src|https:|file:/);
  });

  it('is not found for a version the page does not have, even a number another page has', async () => {
    const [one, two] = [await makePage(), await makePage()];
    const changed = await call(change, { botId: 'bot1', person: person('owner'), chat: NEARBY, content: '<p>two</p>' }, { id: two }, 'POST', 'bot');
    expect(changed.status).toBe(200);
    const asked = (id: string) => call(pictureRoute, { viewer: viewer('owner') }, { id, number: '2' });
    const missing = await asked(one);
    expect(missing.status).toBe(404);
    expect(missing.body.error).toBe('version_not_found');
    expect(service).not.toHaveBeenCalled();
    expect((await asked(two)).body.picture).toMatch(PICTURE);
  });

  it('is not taken of a document', async () => {
    const id = await makePage('markdown');
    expect((await ask(id)).body.picture).toBeNull();
    expect(service).not.toHaveBeenCalled();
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

  it('draws two at once and one of any one owner’s, and turns a long line away without holding it against the page', async () => {
    const held: (() => void)[] = [];
    service.mockImplementation(() => new Promise<Response>((done) => held.push(() => done(new Response(Uint8Array.from([9]))))));
    const draw = (name: string, owner: string) => {
      const fileKey = `artifacts/${name}/v1-aaaa.html`;
      db.files.set(fileKey, '<p>x</p>');
      if (!db.versions.some((version) => version.fileKey === fileKey)) db.versions.push({ fileKey } as (typeof db.versions)[number]);
      return ensurePicture(fakeFiles, fileKey, 'page', [], owner);
    };
    const settle = () => new Promise((done) => setTimeout(done, 10));

    const mine = Array.from({ length: 7 }, (_, n) => draw(`m${n}`, 'me'));
    const theirs = draw('t0', 'them');
    await settle();
    // One of mine and theirs are being drawn; five of mine wait, and the seventh was turned away at once
    expect(service).toHaveBeenCalledTimes(2);
    expect(await mine[6]).toBe(false);
    for (let n = 0; n < 10; n++) {
      held.splice(0).forEach((finish) => finish());
      await settle();
    }
    expect(await Promise.all([...mine.slice(0, 6), theirs])).toEqual(Array(7).fill(true));

    const again = draw('m6', 'me');
    await settle();
    held.splice(0).forEach((finish) => finish());
    expect(await again).toBe(true);
  });

  it('answers a card that has waited long enough, and still makes its picture', async () => {
    let finish: () => void = () => undefined;
    service.mockImplementation(() => new Promise<Response>((done) => (finish = () => done(new Response(Uint8Array.from([9]))))));
    const fileKey = 'artifacts/slow/v1-aaaa.html';
    db.files.set(fileKey, '<p>x</p>');
    db.versions.push({ fileKey } as (typeof db.versions)[number]);

    jest.useFakeTimers();
    const first = ensurePicture(fakeFiles, fileKey, 'page', [], 'me');
    await jest.advanceTimersByTimeAsync(20_000);
    expect(await first).toBe(false);
    jest.useRealTimers();

    finish();
    expect(await ensurePicture(fakeFiles, fileKey, 'page', [], 'me')).toBe(true);
    expect(service).toHaveBeenCalledTimes(1);
  });

  /** A page on its own, as the picture is asked for it: no route in the way, so the clock can be stepped. */
  const lonePage = (name: string) => {
    const fileKey = `artifacts/${name}/v1-aaaa.html`;
    db.files.set(fileKey, '<p>x</p>');
    db.versions.push({ fileKey } as (typeof db.versions)[number]);
    return fileKey;
  };

  it('a failed writer cannot remove a picture another server finished meanwhile', async () => {
    jest.spyOn(console, 'error').mockImplementation(() => undefined);
    const fileKey = lonePage('shared');
    const card = pictureKeyFor(fileKey);
    const winner = Uint8Array.of(1, 2, 3);
    const remove = jest.spyOn(fakeFiles, 'remove');
    const write = jest.spyOn(fakeFiles, 'put').mockImplementationOnce(async (key, bytes) => {
      db.files.set(key, bytes);
      db.files.set(card, winner);
      throw new Error('lost the write response');
    });

    expect(await ensurePicture(fakeFiles, fileKey, 'page', [], 'me')).toBe(false);
    expect(db.files.get(card)).toEqual(winner);
    const [stage] = write.mock.calls[0];
    expect(stage).not.toBe(card);
    expect(remove).toHaveBeenCalledWith([stage]);
    expect(db.files.has(stage)).toBe(false);
  });

  it('a late attempt finds the other server’s picture and only clears its own staging file', async () => {
    const fileKey = lonePage('race');
    const card = pictureKeyFor(fileKey);
    const winner = Uint8Array.of(4, 5, 6);
    const copy = jest.spyOn(fakeFiles, 'copy');
    const write = jest.spyOn(fakeFiles, 'put').mockImplementationOnce(async (key, bytes) => {
      db.files.set(card, winner);
      db.files.set(key, bytes);
    });
    expect(await ensurePicture(fakeFiles, fileKey, 'page', [], 'me')).toBe(true);
    expect(db.files.get(card)).toEqual(winner);
    expect(copy).not.toHaveBeenCalled();
    expect(db.files.has(write.mock.calls[0][0])).toBe(false);
  });

  it('keeps the winner when another server publishes between the read and the copy', async () => {
    const fileKey = lonePage('copy-race');
    const card = pictureKeyFor(fileKey);
    const winner = Uint8Array.of(7);
    const copy = jest.spyOn(fakeFiles, 'copy').mockImplementationOnce(async () => {
      db.files.set(card, winner);
      throw new Error('precondition failed');
    });
    expect(await ensurePicture(fakeFiles, fileKey, 'page', [], 'me')).toBe(true);
    expect(copy).toHaveBeenCalledWith(expect.stringMatching(/^picture-staging\//), card, { ifAbsent: true });
    expect(db.files.get(card)).toEqual(winner);
    expect(db.files.has(copy.mock.calls[0][0])).toBe(false);
  });

  it('removes the promoted copy if the page disappeared while copying', async () => {
    const fileKey = lonePage('gone-while-copying');
    jest.spyOn(fakeFiles, 'copy').mockImplementationOnce(async (from, to) => {
      db.files.set(to, db.files.get(from)!);
      db.versions.length = 0;
    });
    expect(await ensurePicture(fakeFiles, fileKey, 'page', [], 'me')).toBe(false);
    expect([...db.files.keys()]).toEqual([fileKey]);
  });

  it('removes a picture whose write lands after it was given up on, if the page has gone', async () => {
    jest.spyOn(console, 'error').mockImplementation(() => undefined);
    const fileKey = lonePage('late');
    let land: () => Promise<void> = async () => undefined;
    const put = jest.spyOn(fakeFiles, 'put').mockImplementation(
      (key, body) =>
        new Promise<void>((done) => {
          land = async () => {
            db.files.set(key, body);
            done();
          };
        }),
    );

    jest.useFakeTimers();
    const asked = ensurePicture(fakeFiles, fileKey, 'page', [], 'me');
    await jest.advanceTimersByTimeAsync(10_000);
    expect(await asked).toBe(false);
    jest.useRealTimers();

    db.versions.length = 0;
    await land();
    await new Promise((done) => setTimeout(done, 10));
    expect(put).toHaveBeenCalledTimes(1);
    expect(pictures()).toEqual([]);
  });

  it('keeps a picture whose write lands late while its page is still there, and finds it at the next ask', async () => {
    jest.spyOn(console, 'error').mockImplementation(() => undefined);
    const fileKey = lonePage('slow-bucket');
    let land: () => void = () => undefined;
    jest.spyOn(fakeFiles, 'put').mockImplementationOnce(
      (key, body) =>
        new Promise<void>((done) => {
          land = () => {
            db.files.set(key, body);
            done();
          };
        }),
    );

    jest.useFakeTimers();
    const asked = ensurePicture(fakeFiles, fileKey, 'page', [], 'me');
    await jest.advanceTimersByTimeAsync(10_000);
    expect(await asked).toBe(false);
    jest.useRealTimers();

    land();
    await new Promise((done) => setTimeout(done, 10));
    expect(await ensurePicture(fakeFiles, fileKey, 'page', [], 'me')).toBe(true);
    expect(service).toHaveBeenCalledTimes(1);
  });

  it('keeps a finished picture when unlisting its stage fails and never clears another writer’s pending row', async () => {
    const fileKey = lonePage('unsaid');
    const unlist = jest.spyOn(fakePrisma.libraryPendingFile, 'deleteMany').mockRejectedValueOnce(new Error('the database went away'));
    const listed = jest.spyOn(fakePrisma.libraryPendingFile, 'createMany');
    expect(await ensurePicture(fakeFiles, fileKey, 'page', [], 'me')).toBe(true);
    expect(pictures()).toHaveLength(1);
    expect(listed).toHaveBeenCalledWith(expect.objectContaining({ data: [expect.objectContaining({ key: pictureKeyFor(fileKey) })], skipDuplicates: true }));
    expect(unlist).toHaveBeenCalledTimes(1);
    expect(unlist).toHaveBeenCalledWith({ where: { key: expect.stringMatching(/^picture-staging\//) } });

    forgetPictures();
    expect(await ensurePicture(fakeFiles, fileKey, 'page', [], 'me')).toBe(true);
    expect(unlist).toHaveBeenCalledTimes(1);
    expect(service).toHaveBeenCalledTimes(1);
  });

  it('gives its place in the line back when the bucket never answers a removal', async () => {
    jest.spyOn(console, 'error').mockImplementation(() => undefined);
    const [first, second] = [lonePage('stuck'), lonePage('next')];
    jest.spyOn(fakeFiles, 'put').mockRejectedValueOnce(new Error('refused'));
    jest.spyOn(fakeFiles, 'remove').mockImplementationOnce(() => new Promise<void>(() => undefined));

    jest.useFakeTimers();
    const stuck = ensurePicture(fakeFiles, first, 'page', [], 'me');
    const after = ensurePicture(fakeFiles, second, 'page', [], 'me');
    await jest.advanceTimersByTimeAsync(10_000);
    expect(await stuck).toBe(false);
    expect(await after).toBe(true);
    jest.useRealTimers();
  });

  it('does not keep a picture it cannot account for', async () => {
    jest.spyOn(console, 'error').mockImplementation(() => undefined);
    const listed = jest.spyOn(fakePrisma.libraryPendingFile, 'createMany');
    jest.spyOn(fakePrisma.artifactVersion, 'count').mockRejectedValueOnce(new Error('the database went away'));
    const id = await makePage();
    expect((await ask(id)).body.picture).toBeNull();
    expect(pictures()).toEqual([]);
    expect(listed.mock.calls[0][0]).toEqual(expect.objectContaining({ data: [expect.objectContaining({ key: expect.stringMatching(/^picture-staging\//) })] }));
  });

  it('is not kept when the service answers with more than a picture could be', async () => {
    jest.spyOn(console, 'error').mockImplementation(() => undefined);
    const id = await makePage();
    service.mockImplementation(async () => new Response(new Uint8Array(2 * 1024 * 1024 + 1)));
    expect((await ask(id)).body.picture).toBeNull();
    expect(pictures()).toEqual([]);
  });

  it('signs in to a service that asks for it, keeping the password out of the address', async () => {
    await takePicture('https://orbit:secret@pictures.example.test', '<p>x</p>', []);
    expect(service.mock.calls[0][0]).toBe('https://pictures.example.test/forms/chromium/screenshot/html');
    expect(service.mock.calls[0][1].headers).toEqual({ Authorization: `Basic ${Buffer.from('orbit:secret').toString('base64')}` });
  });
});
