import { open, seal } from '@/lib/account/file-store';

async function* pieces(...parts: Buffer[]) {
  yield* parts;
}
async function collect(body: AsyncIterable<Uint8Array>): Promise<Buffer> {
  const chunks: Buffer[] = [];
  for await (const chunk of body) chunks.push(Buffer.from(chunk));
  return Buffer.concat(chunks);
}

describe('the sealed data file', () => {
  beforeAll(() => {
    process.env.ENCRYPTION_KEY = 'a'.repeat(64);
  });

  it('opens as it was put, however it is cut up on the way back', async () => {
    const sealed = await collect(seal(pieces(Buffer.from('one '), Buffer.from('two '), Buffer.from('three'))));
    expect(sealed.toString()).not.toContain('two');
    for (const size of [1, 7, 16, sealed.length]) {
      const cut = Array.from({ length: Math.ceil(sealed.length / size) }, (_, i) => sealed.subarray(i * size, (i + 1) * size));
      expect((await collect(open(pieces(...cut)))).toString()).toBe('one two three');
    }
  });

  it('fails rather than hand out a file that was cut or changed', async () => {
    const sealed = await collect(seal(pieces(Buffer.from('everything about a person'))));
    await expect(collect(open(pieces(sealed.subarray(0, sealed.length - 1))))).rejects.toThrow();
    const changed = Buffer.from(sealed);
    changed[20] ^= 1;
    await expect(collect(open(pieces(changed)))).rejects.toThrow();
  });
});
