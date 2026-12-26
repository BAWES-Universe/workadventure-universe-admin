'use client';

import { useEffect, useRef, useState, useSyncExternalStore, type KeyboardEvent } from 'react';
import { basketTotal, type BasketLine } from '@/lib/page-payments-host';

/**
 * "Your order": one check before paying, drawn by Universe over a page with items (item 46, mini stores screen 2), never by the page. The
 * buyer sees what was picked and the total Universe added up, may write to the seller, and goes on to the payment service's own page.
 * In the game the window draws the same.
 */
export const ORDER_WORDS = {
  en: {
    title: 'Your order',
    back: 'Back',
    total: 'Total',
    addedUp: 'Added up by Universe',
    for: (seller: string | null) => (seller ? `For ${seller}` : 'For the seller'),
    note: 'A note with your order',
    contact: 'How the seller can reach you',
    hint: 'Email or phone',
    safe: (seller: string | null) => `You pay on the payment service’s own page. Universe and ${seller ?? 'the seller'} never see your card.`,
    soldBy: (seller: string) => `Sold by ${seller}`,
    pay: 'Continue to pay',
    sold_out: 'One of these is sold out now. Go back and change your order.',
    price_changed: 'The prices changed. Look at the total again before you pay.',
  },
  ar: {
    title: 'طلبك',
    back: 'رجوع',
    total: 'الإجمالي',
    addedUp: 'يحسبه Universe',
    for: (seller: string | null) => (seller ? `إلى ${seller}` : 'إلى البائع'),
    note: 'ملاحظة مع طلبك',
    contact: 'كيف يتواصل معك البائع',
    hint: 'البريد الإلكتروني أو الهاتف',
    safe: (seller: string | null) => `تدفع في صفحة خدمة الدفع نفسها. لا يرى Universe ولا ${seller ?? 'البائع'} بطاقتك.`,
    soldBy: (seller: string) => `يبيعه ${seller}`,
    pay: 'المتابعة إلى الدفع',
    sold_out: 'أحد هذه الأصناف نفد الآن. ارجع وغيّر طلبك.',
    price_changed: 'تغيّرت الأسعار. راجع الإجمالي قبل أن تدفع.',
  },
} as const;

/**
 * The order covers the page, so the page under it takes no focus and no click while it is open: focus moves into the order, and goes back to
 * where it was when the order closes.
 */
function useModal() {
  const box = useRef<HTMLDivElement>(null);
  useEffect(() => {
    const dialog = box.current;
    if (!dialog) return;
    const before = document.activeElement;
    const still: Element[] = [];
    for (let node: Element = dialog; node !== document.body && node.parentElement; node = node.parentElement) {
      for (const beside of Array.from(node.parentElement.children)) {
        if (beside === node || beside.hasAttribute('inert')) continue;
        beside.setAttribute('inert', '');
        still.push(beside);
      }
    }
    dialog.focus();
    return () => {
      still.forEach((element) => element.removeAttribute('inert'));
      if (before instanceof HTMLElement && before.isConnected) before.focus();
    };
  }, []);
  return box;
}

/** Tab goes round inside the order. */
function keepTabInside(event: KeyboardEvent<HTMLElement>) {
  if (event.key !== 'Tab') return;
  const stops = Array.from(event.currentTarget.querySelectorAll<HTMLElement>('button:not([disabled]), input:not([disabled])'));
  const [first, last] = [stops[0], stops.at(-1)];
  if (!first || !last) return;
  const at = document.activeElement;
  if (event.shiftKey ? at !== first && at !== event.currentTarget : at !== last) return;
  event.preventDefault();
  (event.shiftKey ? last : first).focus();
}

const languageNow = () => (navigator.language.toLowerCase().startsWith('ar') ? 'ar' : 'en');
const noChange = () => () => undefined;

export function OrderCheck({ basket, onBack, onPay }: { basket: BasketLine; onBack: (note: string, contact: string) => void; onPay: (note: string, contact: string) => void }) {
  const language = useSyncExternalStore(noChange, languageNow, () => 'en' as const);
  const words = ORDER_WORDS[language];
  const [note, setNote] = useState(basket.note ?? '');
  const [contact, setContact] = useState(basket.contact ?? '');
  const dialog = useModal();
  const onKeyDown = (event: KeyboardEvent<HTMLDivElement>) => {
    if (event.key !== 'Escape' || event.nativeEvent.isComposing) return keepTabInside(event);
    event.preventDefault();
    onBack(note, contact);
  };
  const { menu, picked, problem } = basket;
  const money = (minor: number) => `${(minor / 10 ** menu.exponent).toFixed(menu.exponent)} ${menu.currency}`;
  const soldOut = picked.some((one) => menu.items.find((item) => item.id === one.id)?.soldOut);
  const card = 'rounded-2xl bg-white/[.05] px-4 py-3';
  const field = 'h-11 w-full min-w-0 rounded-xl border border-white/[.12] bg-white/[.06] px-4 text-[14px] text-[#f3f1fa]';

  return (
    <div ref={dialog} tabIndex={-1} onKeyDown={onKeyDown} role="dialog" aria-modal="true" aria-label={words.title} dir={language === 'ar' ? 'rtl' : 'ltr'} data-testid="orderCheck" className="fixed inset-0 z-30 flex flex-col overflow-y-auto bg-[#14121e] outline-none text-start text-[14px] text-[#f3f1fa] [font-family:var(--font-inter),system-ui,sans-serif]">
      <div className="mx-auto flex w-full max-w-[460px] flex-1 flex-col gap-3 p-4">
        <header className="flex items-center gap-3">
          <button type="button" aria-label={words.back} onClick={() => onBack(note, contact)} data-testid="orderBack" className="grid size-10 place-items-center rounded-full border-0 bg-white/[.08] text-[18px] text-white">
            <span aria-hidden="true" className="rtl:-scale-x-100">‹</span>
          </button>
          <h2 className="m-0 text-[17px] font-bold">{words.title}</h2>
        </header>
        <div className={card}>
          {picked.map((one) => {
            const item = menu.items.find((candidate) => candidate.id === one.id);
            return item ? (
              <p key={one.id} data-testid="orderLine" className="m-0 flex justify-between gap-3 py-1">
                <span className={item.soldOut ? 'text-[#b3acc7] line-through' : ''}>
                  <bdi>{item.name}</bdi> <span className="text-[#b3acc7]">× {one.qty}</span>
                </span>
                <bdi className="font-semibold">{money(item.amountMinor * one.qty)}</bdi>
              </p>
            ) : null;
          })}
          <p className="m-0 mt-2 flex items-end justify-between gap-3 border-t border-white/[.1] pt-2">
            <span className="font-bold">{words.total}</span>
            <span className="flex flex-col items-end">
              <bdi className="font-bold" data-testid="orderTotal">
                {money(basketTotal(basket))}
              </bdi>
              <span className="text-[12px] text-[#b3acc7]">{words.addedUp}</span>
            </span>
          </p>
        </div>
        <div className={`${card} grid gap-2`}>
          <p className="m-0 text-[11px] font-bold uppercase tracking-wider text-[#b3acc7]">{words.for(menu.seller)}</p>
          <label className="grid gap-1 text-[13px] text-[#b3acc7]">
            {words.note}
            <input className={field} value={note} maxLength={500} onChange={(event) => setNote(event.target.value)} />
          </label>
          <label className="grid gap-1 text-[13px] text-[#b3acc7]">
            {words.contact}
            <input className={field} value={contact} maxLength={200} placeholder={words.hint} onChange={(event) => setContact(event.target.value)} />
          </label>
        </div>
        <p className="m-0 flex gap-2 text-[13px] leading-[1.4] text-[#b3acc7]">
          <svg aria-hidden="true" viewBox="0 0 24 24" width="18" height="18" fill="none" stroke="currentColor" strokeWidth="2" className="shrink-0">
            <path d="M12 3l8 3v5c0 5-3.5 8.5-8 10-4.5-1.5-8-5-8-10V6z" />
          </svg>
          <span>{words.safe(menu.seller)}</span>
        </p>
        {problem ? (
          <p role="alert" className="m-0 text-[13px] text-[#fca5a5]">
            {words[problem]}
          </p>
        ) : null}
        <div className="mt-auto grid gap-2 pt-4">
          {menu.seller ? <p className="m-0 text-center text-[13px] text-[#b3acc7]">{words.soldBy(menu.seller)}</p> : null}
          <button type="button" disabled={soldOut} onClick={() => onPay(note, contact)} data-testid="orderPay" className="h-12 rounded-full border-0 bg-[linear-gradient(90deg,#8629fc,#4156f6)] text-[15px] font-bold text-white disabled:opacity-50">
            {words.pay}
          </button>
        </div>
      </div>
    </div>
  );
}
