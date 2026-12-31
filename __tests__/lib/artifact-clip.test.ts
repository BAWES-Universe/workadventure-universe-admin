import sharp from 'sharp';
import { takeClip } from '@/lib/artifact-clip';
import { playSchema } from '@/lib/artifact-play';

const before = process.env.ARTIFACT_CLIPS_URL;
const service = 'http://test:local@clips:3000';
beforeEach(() => { process.env.ARTIFACT_CLIPS_URL = service; });
afterEach(() => {
  if (!before) delete process.env.ARTIFACT_CLIPS_URL;
  else process.env.ARTIFACT_CLIPS_URL = before;
  jest.restoreAllMocks();
});

test('only ten timed actions in the playing area', () => {
  const action = { t: 500, key: 'ArrowDown', hold: 900 };
  expect(playSchema.safeParse(Array(10).fill(action)).success).toBe(true);
  for (const plan of [Array(11).fill(action), [{ ...action, t: -1 }], [{ ...action, hold: 0 }], [{ t: 40, tap: [400, 384] }], [{ ...action, tap: [0, 0] }]]) {
    expect(playSchema.safeParse(plan).success).toBe(false);
  }
});

test('no service or no movement is a successful still-only result', async () => {
  const fetch = jest.spyOn(global, 'fetch').mockResolvedValue(Response.json({ clip: false, why: 'nothing moved' }));
  delete process.env.ARTIFACT_CLIPS_URL;
  expect(await takeClip('app', [], null)).toBeNull();
  expect(fetch).not.toHaveBeenCalled();
  process.env.ARTIFACT_CLIPS_URL = service;
  expect(await takeClip('app', [], null)).toBeNull();
  expect(String(fetch.mock.calls[0][0])).toBe('http://clips:3000/clip');
});

test('three real frame images become both sizes and travel with the same clip', async () => {
  const image = await sharp({ create: { width: 480, height: 288, channels: 3, background: '#543af1' } }).png().toBuffer();
  const clip = Buffer.from('0000ftypmp42');
  const fetch = jest.spyOn(global, 'fetch').mockResolvedValue(Response.json({
    clip: clip.toString('base64'), moments: Array(3).fill(image.toString('base64')),
  }));
  const play = [{ t: 20, tap: [100, 100] }];
  const actual = await takeClip('app', [{ name: 'icon.png', body: image }], play);
  expect(JSON.parse(fetch.mock.calls[0][1]?.body as string)).toEqual({ document: 'app', play, media: [{ name: 'icon.png', body: image.toString('base64') }] });
  expect(actual?.clip).toEqual(clip);
  expect(actual?.moments.length).toBe(3);
  for (const { card, link } of actual!.moments) {
    expect(await sharp(card).metadata()).toMatchObject({ format: 'webp', width: 740, height: 444 });
    expect(await sharp(link).metadata()).toMatchObject({ format: 'jpeg', width: 1200, height: 630 });
    expect(link.length).toBeLessThan(600000);
  }
});

test('an interrupted capture can be retried by the queue', async () => {
  jest.spyOn(global, 'fetch').mockResolvedValueOnce(new Response(null, { status: 503 })).mockResolvedValueOnce(Response.json({ clip: 'test', moments: [] }));
  await expect(takeClip('app', [], [])).rejects.toThrow('did not finish');
  await expect(takeClip('app', [], [])).rejects.toThrow('Incomplete');
});
