/**
 * The limits on writing to people you don't know: what can be saved, and what is read back.
 */
import { checkContactLimits, CONTACT_LIMITS_START, readContactLimits } from '@/lib/contact-limit-values';
import { hasLink } from '@/lib/chat-requests';

jest.mock('@/lib/db', () => ({ prisma: {} }));

it('starts without a size for big universes', () => {
  expect(readContactLimits(undefined)).toEqual(CONTACT_LIMITS_START);
  expect(CONTACT_LIMITS_START.bigUniverse).toBeNull();
});

it('reads what was saved, and the value it starts with for anything that does not fit', () => {
  expect(readContactLimits({ bigUniverse: 500, asksPerPerson: 'many', requestsWaiting: null, other: 1 })).toEqual({ ...CONTACT_LIMITS_START, bigUniverse: 500 });
});

it('takes the size away, and refuses other names, empty values and fractions', () => {
  expect(checkContactLimits({ bigUniverse: null })).toEqual({ ok: true, value: { bigUniverse: null } });
  expect(checkContactLimits({ asksPerPerson: null }).ok).toBe(false);
  expect(checkContactLimits({ requestsWaiting: 2.5 }).ok).toBe(false);
  expect(checkContactLimits({ toString: 1 }).ok).toBe(false);
  expect(checkContactLimits([]).ok).toBe(false);
});

it.each(['look at https://a.test/x', 'WWW.example.com', 'see example.com/win', 'join discord.gg/abc', 'مرحبا example.shop', 'steam://run/1'])('finds the link in "%s"', (text) => {
  expect(hasLink(text)).toBe(true);
});

it.each(['Hi, I liked your room. Can we talk?', 'version 2.5 is out', 'write to sara@example.com', 'ok...me too', 'مرحبا، هل نتحدث؟', 'e.g. a game'])('finds none in "%s"', (text) => {
  expect(hasLink(text)).toBe(false);
});
