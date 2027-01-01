import { cleanEmojiName } from '@/lib/emoji';

describe('cleanEmojiName', () => {
  it('takes the colons off the ends, and leaves those inside', () => {
    expect(cleanEmojiName('  ::Karak:: ')).toBe('karak');
    expect(cleanEmojiName('a:b')).toBe('a:b');
    expect(cleanEmojiName(':::')).toBe('');
  });

  it('stays quick on a very long run of colons', () => {
    const long = `a${':'.repeat(200_000)}b`;
    const started = Date.now();
    expect(cleanEmojiName(long)).toBe(long);
    expect(Date.now() - started).toBeLessThan(1000);
  });
});
