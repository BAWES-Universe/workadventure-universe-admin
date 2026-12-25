/**
 * Paying, sending a form and typing a secret always ask. The browser script runs these two on the page, before it touches anything,
 * so no instruction on a page or from a model gets a click through: a held click goes only with the mark of exactly what the person
 * said yes to, and the mark changes with the page, the button or what the form holds.
 */

/** `(element) => null | { kind: 'pay' | 'send' | 'submit', what, where, holds }`: what a click on the element would do, when it needs a yes. */
export const HELD_CLICK = `(found) => {
  if (!found) return null;
  const el = found.closest("button, input, a, summary, [role=button]") || found;
  const form = el.form || el.closest("form");
  const type = (el.getAttribute("type") || (el.tagName === "BUTTON" ? "submit" : "")).toLowerCase();
  const search = !!form && (form.getAttribute("method") || "get").toLowerCase() === "get" && (form.getAttribute("role") === "search" || !!form.querySelector("input[type=search]"));
  const submits = !!form && (type === "submit" || type === "image") && !search;
  const what = String(el.innerText || el.textContent || el.value || el.getAttribute("aria-label") || el.getAttribute("title") || el.getAttribute("alt") || "").replace(/\\s+/g, " ").trim().slice(0, 200);
  const short = what.length <= 40;
  const pays = short && /\\b(pay|buy|purchase|check ?out|place (the |your |my )?order|order now|subscribe|donate|book now)\\b|ادفع|شراء|اشتر|اطلب الآن|احجز|اشترك|تبرع/i.test(what);
  const sends = short && /\\b(send|post|publish|submit|confirm|delete|sign up|register|apply)\\b|أرسل|إرسال|انشر|نشر|تأكيد|أكد|احذف|حذف|سجل|قدم الطلب/i.test(what);
  if (!pays && !sends && !submits) return null;
  const holds = form ? Array.from(form.elements).map((f) => [f.name || f.id || "", f.type || "", f.type === "password" ? String(f.value || "").length : String(f.value || ""), !!f.checked]) : [];
  const shown = String((form || el.parentElement || el).innerText || (form || el.parentElement || el).textContent || "").replace(/\\s+/g, " ").slice(0, 4000);
  return { kind: pays ? "pay" : sends ? "send" : "submit", what: what || "a button", where: location.origin + location.pathname, holds: [location.href, what, shown, holds] };
}`;

/** `(element) => boolean`: the field takes a password or a payment card, which only the person types. */
export const SECRET_FIELD = `(el) => {
  if (!el) return false;
  if ((el.getAttribute("type") || "").toLowerCase() === "password") return true;
  const hint = [el.getAttribute("autocomplete"), el.getAttribute("name"), el.getAttribute("id")].join(" ");
  return /\\bcc-|one-time-code|current-password|new-password|card.?(number|num|cvc|cvv|expiry)|\\bcv[cv]2?\\b|\\biban\\b/i.test(hint);
}`;

/** How the browser script says it did not click, and that it did not type. */
export const HELD_EXIT = 3;
export const SECRET_EXIT = 4;
