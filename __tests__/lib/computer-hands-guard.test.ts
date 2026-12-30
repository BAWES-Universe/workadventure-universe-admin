/**
 * @jest-environment jsdom
 * @jest-environment-options {"url": "https://shop.example/basket"}
 */
import { JUDGE_CLICK, PROBE_CLICK, PROBE_FOCUS, SECRET_FIELD } from '@/lib/computer-hands-guard';

type Held = { kind: string; what: string; where: string; total: string[]; filled: string[][]; holds: unknown } | null;
const held = new Function(`return (${JUDGE_CLICK})`)() as (el: Element | null, declared?: string) => Held;
const secret = new Function(`return (${SECRET_FIELD})`)() as (el: Element | null) => boolean;

// Judged as a page of a site, not as one of the Brick's own (jsdom serves from localhost, which counts as its own)
const on = (html: string, declared?: string) => {
  document.body.innerHTML = html;
  return held(document.querySelector('#x'), declared);
};

describe('a click that pays, sends or deletes is held until the person says yes', () => {
  it.each([
    ['<button id="x">Pay now</button>', 'pay'],
    ['<a id="x" href="#">Buy</a>', 'pay'],
    ['<button type="button" id="x">Pay $249.00 with Visa ending in 4242 today</button>', 'pay'],
    ['<button type="button" id="x">Complete order</button>', 'pay'],
    ['<button type="button" id="x">Transfer funds</button>', 'pay'],
    ['<button type="button" id="x">Check-out</button>', 'pay'],
    ['<button type="button" id="x">Jetzt bezahlen</button>', 'pay'],
    ['<button type="button" id="x" aria-label="Send message">➤</button>', 'send'],
    ['<button type="button" id="x">Remove account</button>', 'send'],
    ['<button type="button" id="x">Reply</button>', 'send'],
    ['<input autocomplete="cc-number"><button type="button" id="x">Continue</button>', 'pay'],
    ['<iframe src="https://js.stripe.com/x"></iframe><button type="button" id="x">OK</button>', 'pay'],
    ['<button type="button" id="x">Place your order</button>', 'pay'],
    ['<button id="x">ادفع الآن</button>', 'pay'],
    ['<button type="button" id="x">Publish</button>', 'send'],
    ['<div role="button" id="x">حذف</div>', 'send'],
    ['<form><input name="email"><button id="x">Continue</button></form>', 'submit'],
    ['<form><input type="submit" id="x" value="Go"></form>', 'submit'],
    ['<form><button><span id="x">Next</span></button></form>', 'submit'],
    ['<a id="x" href="/p/1" data-method="delete">Project</a>', 'send'],
    ['<a id="x" href="/p/1" hx-post="/p/1">Archive</a>', 'send'],
    ['<a id="x" href="/p/1" data-confirm="Sure?">Archive</a>', 'send'],
    ['<a id="x" href="/pay">Pay 5 KWD now</a>', 'pay'],
    ['<a id="x" href="/o">Place your order</a>', 'pay'],
    ['<a id="x" href="/d">Delete project</a>', 'send'],
    ['<a id="x" href="/c">Confirm</a>', 'send'],
    ['<button type="button" id="x">Yes, delete my project</button>', 'send'],
    ['<button type="button" id="x">Proceed to checkout now</button>', 'pay'],
    ['<button type="button" id="x">Jetzt kostenpflichtig bestellen</button>', 'pay'],
    ['<button type="button" id="x">Yearly plan, buy for $40</button>', 'pay'],
    ['<button type="button" id="x">نعم، احذف هذا المشروع نهائيا</button>', 'send'],
    ['<button type="button" id="x">Agree and pay with KNET</button>', 'pay'],
    ['<button type="button" id="x">Save and send to all customers</button>', 'send'],
    ['<button type="button" id="x">Accept & subscribe for a year</button>', 'pay'],
    ['<button type="button" id="x">Review then delete the whole project</button>', 'send'],
    ['<button type="button" id="x">موافق وادفع الآن بالبطاقة</button>', 'pay'],
  ])('%s', (html, kind) => expect(on(html)?.kind).toBe(kind));

  it.each([
    '<a id="x" href="/about">Read more about us</a>',
    '<button type="button" id="x">Next slide</button>',
    '<form role="search"><button id="x">Go</button></form>',
    '<form><input type="search" name="q"><button id="x">Find</button></form>',
    '<a id="x" href="/story">How we learned to send better newsletters to our readers</a>',
    '<a id="x" href="/p">Latest post</a>',
    '<a id="x" href="/r">How to register</a>',
    '<a id="x" href="/o">Delivery and order now options</a>',
    '<button type="button" id="x">Apply filters</button>',
    '<button type="button" id="x">Show bank transfer details</button>',
    '<button type="button" id="x">Blog post settings</button>',
    '<button type="button" id="x">Learn how to pay online</button>',
    '<button type="button" id="x">Read how to donate</button>',
    '<button type="button" id="x">Where to register a car</button>',
    '<a id="x" href="/m">Payment methods</a>',
    '<a id="x" href="/p/1" data-method="get">Project</a>',
    '<form action="/find"><input name="q" value="cats"><button id="x">Search</button></form>',
  ])('lets through %s', (html) => expect(on(html)).toBeNull());

  it('what was said yes to changes with the price, the button and what the form holds', () => {
    const page = (price: string, to: string) => on(`<form><p>${price}</p><input name="to" value="${to}"><input type="password" value="abc"><button id="x">Pay</button></form>`)!;
    const first = JSON.stringify(page('$5', 'a').holds);
    expect(JSON.stringify(page('$5', 'a').holds)).toBe(first);
    expect(JSON.stringify(page('$50', 'a').holds)).not.toBe(first);
    expect(JSON.stringify(page('$5', 'b').holds)).not.toBe(first);
    expect(first).not.toContain('abc');
  });

  it('holds what the model says pays, whatever the button says, and shows the total and what is filled in', () => {
    expect(on('<a id="x" href="/next">Next</a>', 'pays')?.kind).toBe('pay');
    expect(on('<button type="button" id="x">Go</button>', 'deletes')?.kind).toBe('send');
    const form = on('<form><p>Total $249.00</p><label>Name <input name="n" value="Sara"></label><input type="password" value="s3cret"><button id="x">Continue</button></form>', 'nothing')!;
    expect(form).toMatchObject({ kind: 'submit', total: ['$249.00'], filled: [['Name', 'Sara']] });
    expect(JSON.stringify(form)).not.toContain('s3cret');
  });

  it('asks the same thing again while only a countdown has moved', () => {
    const page = (left: string) => JSON.stringify(on(`<form><p>Offer ends in ${left}</p><button id="x">Pay $5</button></form>`)!.holds);
    expect(page('04:59')).toBe(page('04:12'));
  });

  it.each([
    ['<input id="x" type="password">', true],
    ['<input id="x" autocomplete="cc-number">', true],
    ['<input id="x" name="card_number">', true],
    ['<input id="x" autocomplete="one-time-code">', true],
    ['<input id="x" name="pin">', true],
    ['<input id="x" name="otp">', true],
    ['<input id="x" name="ccnum">', true],
    ['<input id="x" name="security_code">', true],
    ['<input id="x" name="ssn">', true],
    ['<label>PIN <input id="x" name="a"></label>', true],
    ['<input id="x" name="email">', false],
    ['<input id="x" name="shipping">', false],
    ['<input id="x" name="discover">', false],
  ])('typing into %s: a secret %s', (html, is) => {
    document.body.innerHTML = html;
    expect(secret(document.querySelector('#x'))).toBe(is);
  });

  it('no pattern in what is sent to the page has lost a backslash', () => {
    for (const code of [JUDGE_CLICK, PROBE_CLICK]) {
      expect(code).not.toMatch(/(^|[^\\])p\{[LN]\}/);
      expect(code).not.toMatch(/\/[sdwb][+*]?\/|\(\^\|s\)|\[\^?s[,\]]/);
    }
  });

  it('is judged at once however many signs stand before the words, or digits on the page', () => {
    const started = Date.now();
    for (const sign of ['• ', '— ', '★ ', '!']) {
      expect(on(`<button type="button" id="x">${sign.repeat(40)} read our send guide now</button>`)).toBeNull();
      // Too long to tell where the word stands: asked about
      expect(on(`<button type="button" id="x">${sign.repeat(5000)} read our send guide now</button>`)?.kind).toBe('send');
      expect(on(`<button type="button" id="x">${sign.repeat(100)} send it</button>`)?.kind).toBe('send');
    }
    expect(on(`<p>${'1'.repeat(200000)}</p><p>Total $5.00</p><button type="button" id="x">Pay now</button>`)?.total).toEqual(['$5.00']);
    expect(Date.now() - started).toBeLessThan(3000);
  });

  it('shows the total first, however many prices or words come before it', () => {
    const rows = Array.from({ length: 12 }, (_, i) => `<p>Item ${i + 1} $${i + 1}.00</p>`).join('');
    expect(on(`<form>${rows}<p>Total $78.00</p><button id="x">Pay now</button></form>`)?.total[0]).toBe('$78.00');
    expect(on('<form><p>Item 2 $12.00</p><button id="x">Pay now</button></form>')?.total).toEqual(['$12.00']);
    const terms = 'some words of the terms '.repeat(1000);
    expect(on(`<form><p>${terms}</p><p>Total $78.00</p><button id="x">Pay now</button></form>`)?.total).toEqual(['$78.00']);
  });

  it('reads Arabic digits, and a price that stands beside the form', () => {
    expect(on('<form><p>المجموع ٧٨٫٠٠٠ د.ك</p><button id="x">ادفع الآن</button></form>')?.total).toEqual(['78.000 د.ك']);
    expect(on('<p>Total KD 12.500</p><form><input name="email"><button id="x">Pay now</button></form>')?.total).toEqual(['KD 12.500']);
  });

  it('holds a changed total also far down the page', () => {
    const page = (total: string) =>
      JSON.stringify(on(`<form><p>${'word '.repeat(2000)}</p><p>Total ${total}</p><button id="x">Pay now</button></form>`)!.holds);
    expect(page('$5.00')).not.toBe(page('$50.00'));
  });

  it('asks when a name too long to read for where its word stands has such a word', () => {
    const filler = 'word '.repeat(90);
    expect(on(`<button type="button" id="x">${filler}and pay ${filler}</button>`)?.kind).toBe('pay');
    expect(on(`<button type="button" id="x">${filler.repeat(3)}</button>`)).toBeNull();
  });
});

describe('the amounts a pay card names', () => {
  it('names the price beside the button, never the next thing’s', () => {
    const two = '<div><h3>Laptop</h3><p>$1,499.00</p><button type="button" id="x">Buy</button></div><div><h3>TV</h3><p>$30.00</p><button type="button">Buy</button></div>';
    expect(on(two)?.total).toEqual(['$1,499.00']);
    const above = '<div><button type="button">Buy now</button><p>$10.00</p></div><div><button type="button" id="x">Buy now</button><p>$499.00</p></div>';
    expect(on(above)?.total).toEqual(['$499.00']);
  });

  it('names every amount of a box that is about this button alone, the nearest first', () => {
    expect(on('<div><p>$5.00</p><button type="button" id="x">Buy now</button><p>$7.00</p></div>')?.total).toEqual(['$5.00', '$7.00']);
    expect(on('<div><p>$5.00</p><button type="button" id="x">Buy now</button><p>Then every month after that $7.00</p></div>')?.total).toEqual(['$5.00', '$7.00']);
    expect(on('<div><p>Now $499.00, was $599.00</p><button type="button" id="x">Buy now</button></div>')?.total).toEqual(['$599.00', '$499.00']);
  });

  it('names only the nearest where several buttons that ask share the box, and both where two stand as near', () => {
    expect(on('<div><p>$5.00</p><button type="button" id="x">Buy now</button><p>Then every month after that $7.00</p><button type="button">Buy now</button></div>')?.total).toEqual(['$5.00']);
    expect(on('<div><p>$5.00</p><button type="button" id="x">Buy now</button><p>$7.00</p><button type="button">Buy now</button></div>')?.total).toEqual(['$5.00', '$7.00']);
  });

  it('names every amount where two ways to pay stand side by side with no amount between them', () => {
    const two = '<div><p>Now $499.00, was $599.00</p><button type="button" id="x">Buy now</button><button type="button">Buy with PayPal</button></div>';
    expect(on(two)?.total).toEqual(['$599.00', '$499.00']);
    const express = '<div><p>$499.00</p><p>Shipping $5.00</p><button type="button">Express checkout, pay now</button><button type="button" id="x">Buy now</button></div>';
    expect(on(express)?.total).toEqual(['$5.00', '$499.00']);
    const code = '<form><p>Screen $499.00</p><p>Shipping $5.00</p><button type="button">Send code</button><button id="x">Pay now</button></form>';
    expect(on(code)?.total).toEqual(['$499.00', '$5.00']);
  });

  it('names the pressed product’s price in one form around many products', () => {
    const products = Array.from({ length: 14 }, (_, i) => `<div><p>Item ${i} $${i + 1}00.00</p><button type="button"${i === 12 ? ' id="x"' : ''}>Buy now</button></div>`).join('');
    expect(on(`<form>${products}</form>`)?.total).toEqual(['$1300.00']);
  });

  it('names the price beside the button that is pressed, not beside another with the same words', () => {
    const card = on('<div><p>Mouse $10.00</p><button>Buy now</button></div><div><p>Screen $499.00</p><button id="x">Buy now</button></div><div><p>Desk $30.00</p><button>Buy now</button></div>');
    expect(card?.total).toEqual(['$499.00']);
  });
  it('names the total nearest the button first, however many other totals the page shows', () => {
    const past = Array.from({ length: 12 }, (_, i) => `<p>Order ${i + 1} total: $${i + 1}.00</p>`).join('');
    const card = on(`<div>${past}</div><form><p>Total: $780.00</p><button id="x">Pay now</button></form>`);
    expect(card?.total[0]).toBe('$780.00');
    expect(card?.total).toHaveLength(10);
  });
  it.each(['You will pay $780.00', 'To be charged: $780.00', 'سيتم خصم $780.00'])('reads "%s" beside the form as what is paid', (line) => {
    // jsdom has no innerText: the line breaks a browser would give are written into the page
    expect(on(`<form><p>Express $5.00</p><button id="x">Pay now</button></form>\n<aside>${line}</aside>`)?.total).toEqual(['$780.00']);
  });
});

describe('a key press that pays, sends or submits is held like a click', () => {
  const focus = new Function(`return (${PROBE_FOCUS})`)() as (key: string, declared?: string) => { secret: boolean; held: Held };
  const press = (html: string, key: string, declared?: string) => {
    document.body.innerHTML = html;
    (document.querySelector('#x') as HTMLElement | null)?.focus();
    return focus(key, declared);
  };

  it.each([
    ['<button id="x">Pay now</button>', 'Enter', 'pay'],
    ['<button id="x">Pay now</button>', 'Space', 'pay'],
    ['<form><input id="x"><button>Continue</button></form>', 'Enter', 'submit'],
    ['<form method="post"><input id="x"></form>', 'Enter', 'submit'],
    ['<textarea id="x" aria-label="Send a message"></textarea>', 'Enter', 'send'],
    ['<textarea id="x"></textarea>', 'Control+Enter', 'send'],
  ])('%s %s', (html, key, kind) => expect(press(html, key).held?.kind).toBe(kind));

  it.each([
    ['<textarea id="x"></textarea>', 'Enter'],
    ['<textarea id="x" aria-label="Send a message"></textarea>', 'Shift+Enter'],
    ['<form role="search"><input id="x" type="search"></form>', 'Enter'],
    ['<button id="x">Pay now</button>', 'Tab'],
    ['<a id="x" href="/about">About us</a>', 'ArrowDown'],
  ])('lets through %s %s', (html, key) => expect(press(html, key).held).toBeNull());

  it('names the key, and knows a password field', () => {
    expect(press('<div id="x" tabindex="0">Inbox</div>', 'Delete', 'deletes').held?.what).toBe('the Delete key');
    expect(press('<input id="x" type="password">', 'Tab').secret).toBe(true);
  });
});
