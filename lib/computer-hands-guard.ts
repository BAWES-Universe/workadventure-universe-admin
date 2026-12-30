/**
 * Paying, sending, deleting and typing a secret always ask. The browser script runs these on the page before it presses anything.
 * The press goes to a point on the screen, so what is judged is what lies at that point (through open components and frames of the
 * same site), and it is pressed only if it is still there. A held click goes only with the mark of exactly what the person said yes
 * to: the page, the button, the prices and what is filled in.
 *
 * This guards the browser steps. A command run on the computer can reach the browser by itself; see the job's notes.
 */

/** Words of the field that only the person types. */
const SECRET_WORDS = String.raw`\bcc-|one-time-code|passw|passcode|card.?(number|num|cvc|cvv|expiry)|cc.?(num|number|cvc|cvv|exp)|\bcv[cvn]2?\b|\biban\b|(^|[^a-z])(pin|otp|ssn)([^a-z]|$)|security.?code|social.?security|كلمة (المرور|السر)|الرقم السري|رمز (التحقق|الأمان)`;

/** `(element) => boolean`: the field takes a password, a code or a payment card. */
export const SECRET_FIELD = `(el) => {
  if (!el) return false;
  if ((el.getAttribute("type") || "").toLowerCase() === "password") return true;
  const labels = Array.from(el.labels || []).map((l) => l.textContent || "");
  const hints = [el.getAttribute("autocomplete"), el.getAttribute("name"), el.getAttribute("id"), el.getAttribute("aria-label"), el.getAttribute("placeholder")].concat(labels);
  const secret = new RegExp(${JSON.stringify(SECRET_WORDS)}, "i");
  return hints.some((hint) => !!hint && secret.test(String(hint).replace(/_/g, " ").trim()));
}`;

const PAY_WORDS = String.raw`(?<![a-z])(pay|buy|purchase|check[- ]?out|place (the |your |my )?order|complete (the |your |my )?(order|purchase|booking|payment)|order now|subscribe|donate|book now|transfer|withdraw|top ?up|upgrade|bezahlen|kaufen|bestellen|payer|acheter|commander|pagar|comprar|paga|acquista|afrekenen|betalen)(?![a-z])|оплатить|купить|支付|付款|购买|下单|ادفع|شراء|اشتر|اطلب|احجز|اشترك|تبرع|تحويل|حوّل`;
const SEND_WORDS = String.raw`(?<![a-z])(send|post|publish|submit|confirm|delete|erase|reply|sign ?up|register|unsubscribe|deactivate|remove (the |my |this )?(account|card|member|user|page|project|post|all)|(close|cancel) (the |my )?(account|subscription|order|booking)|senden|löschen|envoyer|supprimer|enviar|eliminar)(?![a-z])|отправить|удалить|发送|删除|提交|أرسل|إرسال|انشر|نشر|تأكيد|أكد|احذف|حذف|سجل|قدم الطلب|إلغاء (الاشتراك|الحساب|الطلب)`;
const CURRENCY = String.raw`(?:[$€£¥₹]|\b(?:USD|EUR|GBP|KWD|SAR|AED|QAR|BHD|OMR|JOD|EGP|KD)\b|د\.ك|ر\.س|د\.إ|ر\.ق|د\.ب|ر\.ع|ج\.م|دينار|ريال|درهم)`;
const MONEY = String.raw`${CURRENCY}\s?\d[\d.,]*|\d[\d.,]*\s?${CURRENCY}(?!\d)`;
/** A word that says an amount is the one to be paid: the amount after it is shown first. */
const TOTAL_WORDS = String.raw`(?<![a-z])(total|amount due|balance due|to pay|you pay|you will pay|you['’]ll pay|to be charged|gesamt|summe|montant|importe)(?![a-z])|المجموع|الإجمالي|الاجمالي|المطلوب|المبلغ|ستدفع|سيتم خصم|للدفع|合计|总计|итого`;
/**
 * What may stand before the word that says what a button does: "Yes, delete", "Proceed to checkout". The signs are taken one at a
 * time, so there is one way to read them: a repeat inside a repeat would let a row of stars freeze the page.
 */
const LEAD = String.raw`^(?:(?:yes|ok|okay|please|now|and|i agree|i accept|i want to|click (?:here )?to|tap to|proceed (?:to|and)|continue (?:to|and)|go to|نعم)|[^\p{L}\p{N}])*`;
/** How much of a name the patterns about where a word stands are given. A longer one with such a word anywhere is asked about. */
const NAME_MOST = 300;
/** Amounts whose distances from a button differ by no more than this many signs are as near as each other. */
const ABOUT_AS_NEAR = 6;
/** A second thing a button does: "Agree and pay", "Save & send", "Review then delete", "موافق وادفع". */
const JOINED = String.raw`(?:(?<!\p{L})(?:and|then|und|dann|et|puis|ثم)\s+|&\s*|(?<!\p{L})و\s?)`;
/** A link only opens a page, unless its words begin like this. */
const LINK_WORDS = String.raw`(?:(?:pay|buy now|place (?:the |your |my )?order|delete|confirm)(?![a-z])|ادفع|احذف|حذف|تأكيد|أكد)`;
/** What counts down on a page and says nothing of what is agreed to. */
const TICKING = String.raw`\b\d{1,2}(:\d{2}){1,3}(?!\d)|\b\d+\s*(seconds?|secs?|minutes?|mins?)(?![a-z])|\b\d{10,}(?!\d)`;

/**
 * `(element, declared) => null | { kind: 'pay' | 'send' | 'submit', what, where, total, filled, holds }`: what pressing this element
 * would do, when it needs a yes. `declared` is what the model says the click does: it can add a question, never remove one.
 */
export const JUDGE_CLICK = String.raw`(found, declared) => {
  if (!found) return null;
  const secret = ${SECRET_FIELD};
  const up = (node) => node.parentElement || (node.getRootNode && node.getRootNode().host) || null;
  let el = found;
  while (el && !el.matches("button, input, a, summary, label, [role=button]")) el = up(el);
  el = el || found;
  if (el.tagName === "LABEL" && el.control) el = el.control;
  const doc = el.ownerDocument;
  const tidy = (text) => String(text || "").replace(/\s+/g, " ").trim();
  const names = (node) => [node.innerText, node.textContent, /^(button|submit|reset|image)$/i.test(node.type || "") ? node.value : "", node.getAttribute("aria-label"), node.getAttribute("title"), node.getAttribute("alt")]
    .concat(Array.from(node.querySelectorAll("img[alt], [aria-label]")).map((n) => n.getAttribute("alt") || n.getAttribute("aria-label")))
    .concat(String(node.getAttribute("aria-labelledby") || "").split(/\s+/).map((id) => (id && doc.getElementById(id) ? doc.getElementById(id).textContent : "")))
    .concat(Array.from(node.labels || []).map((l) => l.textContent));
  const said = Array.from(new Set(names(el).concat(found === el ? [] : names(found)).map(tidy).filter(Boolean)));
  const words = said.join(" · ");
  // Arabic and Persian digits and separators, read as Latin ones: one sign for one, so places in a text stay the same
  const latin = (text) => text.replace(/[\u0660-\u0669\u06f0-\u06f9\u066b\u066c]/g, (c) => (c === "\u066b" ? "." : c === "\u066c" ? "," : String(c.charCodeAt(0) & 15)));
  const money = () => new RegExp(${JSON.stringify(MONEY)}, "g");
  const cut = said.map((name) => name.slice(0, ${NAME_MOST}));
  const form = el.form || el.closest("form");
  const type = (el.getAttribute("type") || (el.tagName === "BUTTON" ? "submit" : "")).toLowerCase();
  const fields = form ? Array.from(form.elements) : [];
  const get = !!form && (form.getAttribute("method") || "get").toLowerCase() === "get";
  const harmless = get && !fields.some(secret) && (form.hasAttribute("action") || form.getAttribute("role") === "search" || !!form.querySelector("input[type=search]"));
  const submits = !!form && (type === "submit" || type === "image") && !harmless;
  const href = el.tagName === "A" ? (el.getAttribute("href") || "").trim() : "";
  // A plain link only opens a page
  const link = !!href && !href.startsWith("#") && !/^javascript:/i.test(href) && !el.hasAttribute("onclick") && el.getAttribute("role") !== "button";
  // A link that a script turns into a change, or that says it pays or deletes, is not a plain one
  const acts = link && (["data-method", "hx-post", "hx-put", "hx-delete", "data-hx-post", "data-hx-put", "data-hx-delete"].some((a) => el.hasAttribute(a) && !/^get$/i.test(el.getAttribute(a))) || el.hasAttribute("data-confirm") || el.hasAttribute("hx-confirm"));
  const begins = link && cut.some((name) => new RegExp(${JSON.stringify(LEAD)} + ${JSON.stringify(LINK_WORDS)}, "iu").test(name));
  // In a longer name the word counts only where it says what the button does: first, last (as German has it), after "and" or beside an amount
  const says = (verbs) => said.some((name) => {
    if (!new RegExp(verbs, "i").test(name)) return false;
    if (name.length > ${NAME_MOST}) return true;
    if (name.split(/\s+/).length <= 2 || money().test(latin(name))) return true;
    const asked = "(?:" + verbs + ")";
    return new RegExp(${JSON.stringify(LEAD)} + asked, "iu").test(name)
      || new RegExp("(?<!how to )" + asked + ${JSON.stringify(String.raw`[^\p{L}\p{N}]*$`)}, "iu").test(name)
      || new RegExp(${JSON.stringify(JOINED)} + asked, "iu").test(name);
  });
  const pressable = el.matches("button, [role=button], input[type=submit], input[type=button], input[type=image]");
  const cards = Array.from(doc.querySelectorAll("input")).some((i) => /(^|\s)cc-/.test(i.getAttribute("autocomplete") || "") || /card.?num|cc.?num|cvc|cvv/i.test((i.name || "") + " " + (i.id || "")))
    || Array.from(doc.querySelectorAll("iframe")).some((f) => /stripe|paypal|braintree|adyen|checkout|payment|moyasar|myfatoorah|tap\.company/i.test(f.getAttribute("src") || "") || /payment/.test(f.getAttribute("allow") || ""));
  const paying = new RegExp(${JSON.stringify(PAY_WORDS)}, "i").test(words);
  const pays = declared === "pays" || (link ? begins && paying : says(${JSON.stringify(PAY_WORDS)}) || (cards && pressable));
  const sends = declared === "sends" || declared === "deletes" || (link ? acts || begins : says(${JSON.stringify(SEND_WORDS)}));
  const kind = pays ? "pay" : sends ? "send" : submits || declared === "submits" ? "submit" : null;
  if (!kind) return null;
  const view = doc.defaultView;
  const own = (address) => { try { const u = new URL(address, doc.baseURI); return u.protocol === "file:" || /^(localhost|127\.0\.0\.1|\[::1\])$/.test(u.hostname); } catch (e) { return false; } };
  // A page the Brick made, sending to itself: it has to be able to try its own buttons. Never a payment
  if (kind !== "pay" && form && own(view.location.href) && own(form.getAttribute("action") || view.location.href)) return null;
  const scope = form || el.closest("dialog, [role=dialog], section, article, main") || doc.body || el;
  const shown = tidy(scope.innerText || scope.textContent);
  // Every amount in a text, with where it stands. A run of digits longer than any price is taken out first: looking for money
  // in it would take for ever
  const amounts = (text) => {
    const read = latin(text).replace(/[\d.,]{40,}/g, "#").slice(0, 2000000);
    const found = [];
    const next = money();
    for (let m; found.length < 5000 && (m = next.exec(read)); ) found.push([m[0], m.index]);
    return { read, found };
  };
  // The form's own text and the whole page's: the total often stands beside the form
  const whole = doc.body && scope !== doc.body ? tidy(doc.body.innerText || doc.body.textContent) : shown;
  const { read, found: prices } = amounts(whole);
  const after = new Set();
  const word = new RegExp(${JSON.stringify(TOTAL_WORDS)}, "gi");
  for (let m, i = 0, seen = 0; seen < 5000 && (m = word.exec(read)); seen++) {
    while (i < prices.length && prices[i][1] < m.index) i++;
    if (i < prices.length && prices[i][1] - m.index <= 80) after.add(prices[i][1]);
  }
  // What the card names is what a yes holds to, no more and no less. First what the button names and what a word for total
  // stands before, wherever that is. Where there is neither, the prices of a form or a box that are this button's: where no
  // other button in it asks for a yes about something else, everything in it is about this one, so all its amounts are named,
  // the nearest first; where it is shared by buttons with an amount between them, only the nearest. The box is the smallest around the button that holds an
  // amount. Other prices (other things on offer, a ticker) are neither shown nor held
  // Where the button stands in a box: by how much of the box's writing comes before it, never by its words, which other
  // buttons may share. Counted without spaces, so it is the same however the page breaks its lines
  const spot = (box) => {
    let anchor = el;
    while (anchor.getRootNode() !== box.getRootNode() && anchor.getRootNode().host) anchor = anchor.getRootNode().host;
    let before = 0;
    const walker = doc.createTreeWalker(box, 4);
    for (let text; (text = walker.nextNode()); ) {
      if (anchor.contains(text) || anchor.compareDocumentPosition(text) & 4) break;
      const holder = text.parentElement;
      if (!holder || holder.closest("script, style, noscript, template") || (holder.checkVisibility && !holder.checkVisibility({ visibilityProperty: true }))) continue;
      before += latin(text.nodeValue).replace(/\s/g, "").length;
    }
    return before;
  };
  // How far each amount of a text stands from the button: from where an amount before it ends, to where one after it begins
  const farOf = (text, list, button) => {
    let written = 0;
    let from = 0;
    const far = new Map();
    for (const one of list) {
      written += text.slice(from, one[1]).replace(/\s/g, "").length;
      from = one[1];
      const end = written + one[0].replace(/\s/g, "").length;
      far.set(one[1], written >= button ? written - button : Math.max(0, button - end));
    }
    return far;
  };
  const nearest = (list, far) => list.slice().sort((a, b) => far.get(a[1]) - far.get(b[1]));
  // Whether an amount stands in the writing between this button and another. Two ways to pay for one thing stand side by side;
  // another thing's button has its own price before it
  const apart = (box, other) => {
    const anchored = (node) => {
      while (node.getRootNode() !== box.getRootNode() && node.getRootNode().host) node = node.getRootNode().host;
      return node;
    };
    const mine = anchored(el);
    const theirs = anchored(other);
    const [first, second] = mine.compareDocumentPosition(theirs) & 4 ? [mine, theirs] : [theirs, mine];
    const pieces = [];
    const walker = doc.createTreeWalker(box, 4);
    for (let text; (text = walker.nextNode()); ) {
      if (second.contains(text) || second.compareDocumentPosition(text) & 4) break;
      if (first.contains(text) || !(first.compareDocumentPosition(text) & 4)) continue;
      const holder = text.parentElement;
      if (!holder || holder.closest("script, style, noscript, template") || (holder.checkVisibility && !holder.checkVisibility({ visibilityProperty: true }))) continue;
      pieces.push(text.nodeValue);
    }
    return money().test(latin(pieces.join(""))) || money().test(latin(pieces.join(" ")));
  };
  // Whether this box also holds a button the person can see that would ask for a yes about something else
  const asking = new RegExp(${JSON.stringify(PAY_WORDS)} + "|" + ${JSON.stringify(SEND_WORDS)}, "i");
  const shared = (box) => Array.from(box.querySelectorAll("button, [role=button], input[type=submit], input[type=button], input[type=image]"))
    .some((other) => other !== el && !el.contains(other) && !other.contains(el) && (!other.checkVisibility || other.checkVisibility({ visibilityProperty: true })) && names(other).map(tidy).some((name) => asking.test(name)) && apart(box, other));
  const onPage = prices.length ? farOf(read, prices, spot(doc.body || doc.documentElement)) : new Map();
  let stated = (latin(words).match(money()) || []).concat(nearest(prices.filter((one) => after.has(one[1])), onPage).map((one) => one[0]));
  if (!stated.length && form && !shared(form)) stated = amounts(shown).found.map((one) => one[0]);
  if (!stated.length && prices.length) {
    for (let box = up(el); box; box = up(box)) {
      const inside = amounts(tidy(box.innerText || box.textContent));
      if (!inside.found.length) continue;
      // What a question in a window of its own names is all of it
      if (inside.found.length === 1 || box.matches("dialog, [role=dialog]")) stated = inside.found.map((one) => one[0]);
      else if (!shared(box)) stated = nearest(inside.found, farOf(inside.read, inside.found, spot(box))).map((one) => one[0]);
      else {
        const far = farOf(inside.read, inside.found, spot(box));
        const close = nearest(inside.found, far);
        // Two that stand about as near are both named: which is meant is not ours to guess
        stated = close.filter((one) => far.get(one[1]) - far.get(close[0][1]) <= ${ABOUT_AS_NEAR}).map((one) => one[0]);
      }
      break;
    }
  }
  // An amount is named without the comma or stop of the sentence around it
  const held = Array.from(new Set(stated.map((one) => one.replace(/[.,\s]+$/, ""))));
  const total = held.slice(0, 10);
  const entry = fields.length ? fields : Array.from(scope.querySelectorAll("input, select, textarea"));
  const named = (f) => tidy((f.labels && f.labels[0] && f.labels[0].textContent) || f.getAttribute("aria-label") || f.getAttribute("placeholder") || f.name || f.id).slice(0, 60);
  const filled = entry
    .filter((f) => !/^(hidden|submit|button|reset|image|fieldset)$/i.test(f.type || "") && f.tagName !== "BUTTON" && !secret(f))
    .filter((f) => (/^(checkbox|radio)$/i.test(f.type || "") ? f.checked : String(f.value || "") !== ""))
    .map((f) => [named(f), /^(checkbox|radio)$/i.test(f.type || "") ? "yes" : String(f.value).slice(0, 100)])
    .slice(0, 20);
  const kept = entry.map((f) => [f.name || f.id || "", f.type || "", secret(f) ? String(f.value || "").length : String(f.value || ""), !!f.checked]);
  const steady = shown.slice(0, 4000).replace(new RegExp(${JSON.stringify(TICKING)}, "gi"), "#");
  return { kind, what: (said[0] || "a button").slice(0, 200), where: view.location.origin + view.location.pathname, total, filled, holds: [view.location.href, words, held, kept, steady] };
}`;

/**
 * `('look', selector | { x, y }) => { at } | null` scrolls to what the selector names (a point, in thousandths of the screen, is
 * taken as it is) and finds what really lies where the press would land.
 * `('judge', selector, declared) => { held } | { moved: true }`, once the mouse is there: judges it as it is now, words that
 * changed under the mouse included. Run apart from the page's own scripts, which could otherwise say what they like is there.
 */
export const PROBE_CLICK = `(command, selector, declared) => {
  const judge = ${JUDGE_CLICK};
  const lies = (x, y) => {
    let el = document.elementFromPoint(x, y);
    while (el) {
      if (el.shadowRoot) {
        const inner = el.shadowRoot.elementFromPoint(x, y);
        if (inner && inner !== el) { el = inner; continue; }
      }
      if (el.tagName === "IFRAME" || el.tagName === "FRAME") {
        let inside = null;
        try { inside = el.contentDocument; } catch (e) { inside = null; }
        if (!inside) return { el, frame: true };
        const box = el.getBoundingClientRect();
        x -= box.x + el.clientLeft;
        y -= box.y + el.clientTop;
        const inner = inside.elementFromPoint(x, y);
        if (inner) { el = inner; continue; }
      }
      break;
    }
    return { el, frame: false };
  };
  if (command === "look") {
    let at;
    if (typeof selector === "object") at = { x: Math.min(innerWidth - 1, (selector.x * innerWidth) / 1000), y: Math.min(innerHeight - 1, (selector.y * innerHeight) / 1000) };
    else {
      const named = document.querySelector(selector);
      if (!named) return null;
      named.scrollIntoView({ block: "center", inline: "center" });
      const box = named.getBoundingClientRect();
      if (!box.width || !box.height) return null;
      at = { x: box.x + box.width / 2, y: box.y + box.height / 2 };
    }
    const hit = lies(at.x, at.y);
    if (!hit.el) return null;
    window.__universeHit = hit.el;
    window.__universeAt = at;
    return { at };
  }
  const hit = window.__universeHit && lies(window.__universeAt.x, window.__universeAt.y);
  if (!hit || hit.el !== window.__universeHit) return { moved: true };
  if (!hit.frame) return { held: judge(hit.el, declared) };
  // A frame of another site cannot be read: wallets and card buttons live in such frames
  let from = "another site";
  try { from = new URL(hit.el.src, location.href).origin; } catch (e) {}
  return { held: { kind: declared === "pays" ? "pay" : "submit", what: "something inside a frame from " + from, where: location.origin + location.pathname, total: [], filled: [], holds: [location.href, from] } };
}`;

/**
 * `(key, declared) => { secret, held }`: what has the cursor, and what pressing this key there would do when it needs a yes.
 * Enter and Space press the button that has the cursor; Enter in a field of a form presses the form's button.
 */
export const PROBE_FOCUS = `(key, declared) => {
  const judge = ${JUDGE_CLICK};
  const secret = ${SECRET_FIELD};
  let el = document.activeElement;
  let frame = false;
  while (el) {
    if (el.shadowRoot && el.shadowRoot.activeElement) { el = el.shadowRoot.activeElement; continue; }
    if (el.tagName === "IFRAME" || el.tagName === "FRAME") {
      let inside = null;
      try { inside = el.contentDocument; } catch (e) { inside = null; }
      if (!inside) { frame = true; break; }
      if (inside.activeElement) { el = inside.activeElement; continue; }
    }
    break;
  }
  el = el || document.body || document.documentElement;
  const asked = declared && declared !== "nothing" ? declared : "";
  const enter = /(^|\\+)Enter$/.test(key);
  const presses = enter || key === "Space";
  // Sends in nearly every place that has it, whatever the page calls its button
  const says = /^(Control|Meta)\\+Enter$/.test(key) ? asked || "sends" : asked;
  const where = location.origin + location.pathname;
  if (frame) {
    let from = "another site";
    try { from = new URL(el.src, location.href).origin; } catch (e) {}
    const risky = presses || key === "Delete" || key === "Backspace" || !!asked;
    return { frame: true, secret: false, held: risky ? { kind: says === "pays" ? "pay" : "submit", what: "the " + key + " key inside a frame from " + from, where, total: [], filled: [], holds: [location.href, from, key] } : null };
  }
  const button = "button, a[href], summary, [role=button], input[type=submit], input[type=button], input[type=image], input[type=reset]";
  const field = el.matches("input, textarea, select") || el.isContentEditable;
  let target = null;
  let as = says;
  if (presses && el.matches(button)) target = el;
  else if (enter && el.tagName === "INPUT" && el.form) {
    const form = el.form;
    target = Array.from(el.ownerDocument.querySelectorAll("button, input[type=submit], input[type=image]")).find((b) => b.form === form && (b.type === "submit" || b.type === "image")) || null;
    if (!target) {
      // A form with no button is sent all the same
      const fields = Array.from(form.elements);
      const search = (form.getAttribute("method") || "get").toLowerCase() === "get" && !fields.some(secret) && (form.hasAttribute("action") || form.getAttribute("role") === "search" || !!form.querySelector("input[type=search]"));
      target = el;
      if (!search) as = says || "submits";
    }
  } else if (field && (says || enter)) {
    // A box for writing: a script may send what is in it on Enter, and says so in the box's own name
    const name = [el.getAttribute("aria-label"), el.getAttribute("placeholder"), el.getAttribute("data-placeholder")].filter(Boolean).join(" ");
    if (says) target = el;
    else if (enter && key !== "Shift+Enter" && /(?<![a-z])(send|reply|post|comment)(?![a-z])|أرسل|رد/i.test(name)) { target = el; as = "sends"; }
  } else if (says) target = el;
  let held = target ? judge(target, as) : null;
  // Where the cursor is in no button or box, the card names the key, not the whole page
  if (held && (held.what === "a button" || (!field && !target.matches(button)))) held.what = "the " + key + " key";
  if (held) held.holds = [held.holds, key];
  return { frame: false, secret: secret(el), held };
}`;

/** How the browser script says it did not click, and that it did not type. */
export const HELD_EXIT = 3;
export const SECRET_EXIT = 4;
