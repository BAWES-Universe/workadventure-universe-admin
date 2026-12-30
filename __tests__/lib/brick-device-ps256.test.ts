/**
 * Signatures made by the device's own PSS padding code (the C that runs on the board), checked by Orbit's reader. The
 * key in the examples exists for these examples alone.
 */
import { digestOf, isDeviceSecret, readPublicKey, signedBy, signedText, type Purpose } from '@/lib/brick-device/crypto';
import examples from './brick-device-ps256-examples.json';

describe('a sealed device’s signatures, as its own code makes them', () => {
  const before = process.env.BRICK_DEVICE_HOST;
  beforeAll(() => {
    process.env.BRICK_DEVICE_HOST = examples.server;
  });
  afterAll(() => {
    if (before === undefined) delete process.env.BRICK_DEVICE_HOST;
    else process.env.BRICK_DEVICE_HOST = before;
  });

  it('carries a key and a link secret Orbit takes', () => {
    expect(readPublicKey(examples.publicKey)).toMatchObject({ algorithm: 'PS256', text: examples.publicKey });
    expect(isDeviceSecret(examples.linkSecret)).toBe(true);
    expect(digestOf(examples.linkSecret)).toBe(examples.linkDigest);
  });

  it.each(examples.signed)('accepts $purpose', ({ purpose, text, signature }) => {
    const [first, named, server, ...values] = text.split('\n');
    expect([first, named, server]).toEqual(['universe-device:v2', purpose, examples.server]);
    expect(signedText(purpose as Purpose, values, server)).toBe(text);
    expect(signedBy(readPublicKey(examples.publicKey)!, purpose as Purpose, values, signature)).toBe(true);
    // Not as another purpose, nor under another server's name
    expect(signedBy(readPublicKey(examples.publicKey)!, purpose === 'bye' ? 'start' : 'bye', values, signature)).toBe(false);
    process.env.BRICK_DEVICE_HOST = 'other.example.test';
    expect(signedBy(readPublicKey(examples.publicKey)!, purpose as Purpose, values, signature)).toBe(false);
    process.env.BRICK_DEVICE_HOST = examples.server;
  });
});
