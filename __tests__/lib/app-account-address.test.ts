import { ACCOUNT_MAX, cleanAccount } from '@/lib/app-account-address';

describe('what is kept as an account address', () => {
  it('keeps an email or a handle whole, trimmed', () => {
    expect(cleanAccount('  sara@noor.co ')).toBe('sara@noor.co');
    expect(cleanAccount('sara (Noor Co)')).toBe('sara (Noor Co)');
    expect(cleanAccount('سارة@نور.شركة')).toBe('سارة@نور.شركة');
  });

  it('drops one that is too long rather than cutting it', () => {
    const long = `${'a'.repeat(ACCOUNT_MAX - 8)}@noor.co`;
    expect(cleanAccount(long)).toBe(long);
    expect(cleanAccount(`a${long}`)).toBeNull();
  });

  it('drops one that could be read as another account: control, bidi and zero-width characters', () => {
    for (const hidden of ['\n', '\u0000', '\u202E', '\u2068', '\u2069', '\u200B', '\u200F', '\uFEFF', '\u00AD']) expect(cleanAccount(`sara${hidden}@noor.co`)).toBeNull();
  });

  it('takes nothing that is not text', () => {
    for (const value of [undefined, null, 7, {}, [], '', '   ']) expect(cleanAccount(value)).toBeNull();
  });
});
