import { NextRequest } from 'next/server';
import sharp from 'sharp';
import { POST } from '@/app/api/bricks/drive/preview/route';
import { prisma } from '@/lib/db';
import { previewFormat } from '@/lib/file-preview';
import { takePicture } from '@/lib/artifact-picture';
import { claimPreview, enqueuePreview } from '@/lib/preview-queue';
import { previewRequest } from '@/lib/preview-service';

jest.mock('@/lib/brick-api', () => ({ brickOwner: async () => ({ userId: 'owner' }) }));
jest.mock('@/lib/cors', () => ({ corsHeaders: () => ({}) }));
jest.mock('@/lib/bot-limits', () => ({ getServerLimits: async () => ({ files: { findable: 0 } }) }));
jest.mock('@/lib/preview-service', () => ({ previewRequest: jest.fn() }));
jest.mock('@/lib/db', () => ({ prisma: {
  $queryRaw: jest.fn(), botFile: { findFirst: jest.fn() }, previewJob: { deleteMany: jest.fn() },
} }));
jest.mock('@/lib/artifact-picture', () => ({ takePicture: jest.fn(), pictureDocument: jest.fn(content => content) }));
jest.mock('@/lib/preview-queue', () => ({ claimPreview: jest.fn(), enqueuePreview: jest.fn(), finishPreview: jest.fn() }));

const before = [process.env.FILE_CONVERTER_URL, process.env.ARTIFACT_PICTURES_URL];
beforeEach(() => {
  jest.resetAllMocks();
  process.env.FILE_CONVERTER_URL = 'http://test:local@office';
  process.env.ARTIFACT_PICTURES_URL = 'http://test:local@pictures';
  (prisma.$queryRaw as jest.Mock).mockResolvedValue([{ found: false }]);
  (claimPreview as jest.Mock).mockResolvedValue({ tries: 1 });
});
afterAll(() => {
  for (const [i, key] of ['FILE_CONVERTER_URL', 'ARTIFACT_PICTURES_URL'].entries()) {
    if (before[i]) process.env[key] = before[i];
    else delete process.env[key];
  }
});

function request(name: string, text: string, fields: Record<string, string>) {
  const form = new FormData();
  form.set('file', new Blob([text]), name);
  for (const [key, value] of Object.entries(fields)) form.set(key, value);
  return POST(new NextRequest('http://localhost/api/bricks/drive/preview', { method: 'POST', body: form }));
}

test('only supported signatures, including legacy files, are sent to the converter', () => {
  for (const ext of ['doc', 'ppt']) expect(previewFormat('a.' + ext, Buffer.from('d0cf11e0a1b11ae1', 'hex'), true)).toBe(ext);
  for (const ext of ['pptx', 'odt', 'odp']) expect(previewFormat('a.' + ext, Buffer.from('504b0304', 'hex'), true)).toBe(ext);
  expect(previewFormat('blank.rtf', Buffer.alloc(0), true)).toBeNull();
  expect(previewFormat('large.doc', Buffer.alloc(21 * 1024 * 1024), true)).toBeNull();
  expect(previewFormat('wrong.doc', Buffer.from('not a Word file'), true)).toBeNull();
  expect(previewFormat('not.html', Buffer.from('hello'), true)).toBeNull();
});

test('missing or encrypted origin, changed ownership, marked copies and chat HTML all stay local', async () => {
  const drive = { driveId: 'a', encrypted: 'false' };
  const sending = { sending: 'true', encrypted: 'false' };
  const cases: Record<string, string>[] = [{}, { sending: 'true' }, { ...sending, encrypted: 'true' }, { ...drive, ...sending }, drive];
  for (const fields of cases) {
    expect((await request('x.rtf', '{\\rtf text}', fields)).status).toBe(204);
  }
  expect((await request('x.html', '<p>hello</p>', sending)).status).toBe(204);
  (prisma.botFile.findFirst as jest.Mock).mockResolvedValue({ name: 'x.html', sizeBytes: null, fromEncryptedChat: true });
  expect((await request('x.html', '<p>hello</p>', drive)).status).toBe(204);
  (prisma.$queryRaw as jest.Mock).mockResolvedValue([{ found: true }]);
  expect((await request('x.rtf', '{\\rtf text}', sending)).status).toBe(204);
  expect(enqueuePreview).not.toHaveBeenCalled();
  expect(previewRequest).not.toHaveBeenCalled();
  expect(takePicture).not.toHaveBeenCalled();
});

test('a plain sender gets a bounded WebP from one queue reservation', async () => {
  const raw = await sharp({ create: { width: 640, height: 900, channels: 3, background: '#fafafa' } }).png().toBuffer();
  (previewRequest as jest.Mock).mockResolvedValue(raw);
  const answer = await request('x.rtf', '{\\rtf text}', { sending: 'true', encrypted: 'false' });
  expect(answer.status).toBe(200);
  expect(answer.headers.get('Cache-Control')).toBe('private, no-store');
  expect(answer.headers.get('Content-Type')).toBe('image/webp');
  const file = Buffer.from(await answer.arrayBuffer());
  expect(file.length).toBeLessThanOrEqual(100000);
  expect(await sharp(file).metadata()).toMatchObject({ format: 'webp', width: 740, height: 444 });
  expect(previewRequest).toHaveBeenCalledTimes(1);
  expect(claimPreview).toHaveBeenCalledWith('office', expect.stringMatching(/^file-preview:/));
  expect(prisma.previewJob.deleteMany).toHaveBeenCalledTimes(1);
});

test('Drive HTML uses the still service and is withheld if the file goes away', async () => {
  const row = { name: 'example.html', sizeBytes: null, fromEncryptedChat: false };
  (prisma.botFile.findFirst as jest.Mock).mockResolvedValueOnce(row).mockResolvedValueOnce(row).mockResolvedValueOnce(null);
  (takePicture as jest.Mock).mockResolvedValue(await sharp({ create: { width: 740, height: 444, channels: 3, background: '#cdf' } }).webp().toBuffer());
  const answer = await request(row.name, '<p>hello</p>', { driveId: 'a', encrypted: 'false' });
  expect(answer.status).toBe(204);
  expect(claimPreview).toHaveBeenCalledWith('still', expect.any(String));
  expect(takePicture).toHaveBeenCalledTimes(1);
  expect(previewRequest).not.toHaveBeenCalled();
});

test('no service, blocked or unavailable conversion never prevents sending a file', async () => {
  const fields = { sending: 'true', encrypted: 'false' };
  (previewRequest as jest.Mock).mockRejectedValue(new Error('down'));
  expect((await request('x.rtf', '{\\rtf text}', fields)).status).toBe(204);
  delete process.env.FILE_CONVERTER_URL;
  expect((await request('x.rtf', '{\\rtf text}', fields)).status).toBe(204);
  expect(previewRequest).toHaveBeenCalledTimes(1);
});
