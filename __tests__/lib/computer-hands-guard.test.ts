/** @jest-environment jsdom */
import { HELD_CLICK, SECRET_FIELD } from '@/lib/computer-hands-guard';

type Held = { kind: string; what: string; where: string; holds: unknown } | null;
const held = new Function(`return (${HELD_CLICK})`)() as (el: Element | null) => Held;
const secret = new Function(`return (${SECRET_FIELD})`)() as (el: Element | null) => boolean;

const on = (html: string) => {
  document.body.innerHTML = html;
  return held(document.querySelector('#x'));
};

describe('a click that pays, sends or deletes is held until the person says yes', () => {
  it.each([
    ['<button id="x">Pay now</button>', 'pay'],
    ['<a id="x" href="/b">Buy</a>', 'pay'],
    ['<button type="button" id="x">Place your order</button>', 'pay'],
    ['<button id="x">ادفع الآن</button>', 'pay'],
    ['<button type="button" id="x">Publish</button>', 'send'],
    ['<div role="button" id="x">حذف</div>', 'send'],
    ['<form><input name="email"><button id="x">Continue</button></form>', 'submit'],
    ['<form><input type="submit" id="x" value="Go"></form>', 'submit'],
    ['<form><button><span id="x">Next</span></button></form>', 'submit'],
  ])('%s', (html, kind) => expect(on(html)?.kind).toBe(kind));

  it.each([
    '<a id="x" href="/about">Read more about us</a>',
    '<button type="button" id="x">Next slide</button>',
    '<form role="search"><button id="x">Go</button></form>',
    '<form><input type="search" name="q"><button id="x">Find</button></form>',
    '<a id="x" href="/story">How we learned to send better newsletters to our readers</a>',
  ])('lets through %s', (html) => expect(on(html)).toBeNull());

  it('what was said yes to changes with the price, the button and what the form holds', () => {
    const page = (price: string, to: string) => on(`<form><p>${price}</p><input name="to" value="${to}"><input type="password" value="abc"><button id="x">Pay</button></form>`)!;
    const first = JSON.stringify(page('$5', 'a').holds);
    expect(JSON.stringify(page('$5', 'a').holds)).toBe(first);
    expect(JSON.stringify(page('$50', 'a').holds)).not.toBe(first);
    expect(JSON.stringify(page('$5', 'b').holds)).not.toBe(first);
    expect(first).not.toContain('abc');
  });

  it.each([
    ['<input id="x" type="password">', true],
    ['<input id="x" autocomplete="cc-number">', true],
    ['<input id="x" name="card_number">', true],
    ['<input id="x" autocomplete="one-time-code">', true],
    ['<input id="x" name="email">', false],
    ['<input id="x" name="discover">', false],
  ])('typing into %s: a secret %s', (html, is) => {
    document.body.innerHTML = html;
    expect(secret(document.querySelector('#x'))).toBe(is);
  });
});
