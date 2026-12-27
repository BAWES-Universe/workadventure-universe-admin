import { centsOfPrice, isPriceCents, priceText } from '@/lib/bill-price';

describe('the price an admin types for a bill', () => {
  it('reads dollars and cents as typed, and nothing else', () => {
    expect([centsOfPrice('20'), centsOfPrice(' $19.99 '), centsOfPrice('7.5')]).toEqual([2000, 1999, 750]);
    for (const text of ['', '0', '-3', '1,000', '12.345', 'twenty', '1000001', '5 KD']) expect(centsOfPrice(text)).toBeNull();
    expect(isPriceCents('2000')).toBe(false);
  });

  it('writes the same words everywhere', () => {
    expect([priceText(2000), priceText(1999), priceText(750), priceText(120_000)]).toEqual(['$20', '$19.99', '$7.50', '$1,200']);
  });
});
