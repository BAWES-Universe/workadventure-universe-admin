'use client';

import { useState, useSyncExternalStore } from 'react';

/**
 * Under "Paid" on a public page: the buyer may tell the seller how to reach them (item 46). Nothing is asked before paying and nothing is
 * required: Universe holds no buyer names, so this is the only way a seller can get back to a buyer. In the game the window draws the same.
 */
export const CONTACT_WORDS = {
  en: {
    open: 'Let the seller reach you',
    contact: 'How the seller can reach you',
    hint: 'Email or phone',
    note: 'A note with your order',
    only: 'Only the seller sees this.',
    send: 'Send to the seller',
    sent: 'Sent. Only the seller sees it.',
    failed: 'That didn’t send. Try again.',
  },
  ar: {
    open: 'دع البائع يتواصل معك',
    contact: 'كيف يتواصل معك البائع',
    hint: 'البريد الإلكتروني أو الهاتف',
    note: 'ملاحظة مع طلبك',
    only: 'البائع وحده يرى هذا.',
    send: 'إرسال إلى البائع',
    sent: 'أُرسلت. البائع وحده يراها.',
    failed: 'لم تُرسل. حاول مرة أخرى.',
  },
} as const;

const languageNow = () => (navigator.language.toLowerCase().startsWith('ar') ? 'ar' : 'en');
const noChange = () => () => undefined;

export function BuyerContactForm({ saved, send }: { saved: () => { contact: string; note: string }; send: (contact: string, note: string) => Promise<boolean> }) {
  const language = useSyncExternalStore(noChange, languageNow, () => 'en' as const);
  const words = CONTACT_WORDS[language];
  const [step, setStep] = useState<'closed' | 'open' | 'sending' | 'sent' | 'failed'>('closed');
  const [contact, setContact] = useState('');
  const [note, setNote] = useState('');
  // The seller was given something: emptying both fields is then a thing to send (it removes it)
  const [given, setGiven] = useState(false);
  const nothing = !contact.trim() && !note.trim() && !given;
  const open = () => {
    const words = saved();
    setContact(words.contact);
    setNote(words.note);
    setGiven(!!(words.contact || words.note));
    setStep('open');
  };
  const dir = language === 'ar' ? 'rtl' : 'ltr';
  const field = 'h-11 w-full min-w-0 rounded-full border border-white/[.12] bg-white/[.06] px-4 text-[14px] text-[#f3f1fa]';
  const button = 'inline-flex h-11 items-center justify-center rounded-full border border-white/[.12] bg-white/[.06] px-[18px] text-[14px] font-bold text-white';

  const opener = (
    <button type="button" dir={dir} className={`mt-1 justify-self-center ${button}`} onClick={open} data-testid="buyerContactOpen">
      {words.open}
    </button>
  );
  if (step === 'closed') return opener;
  if (step === 'sent') {
    return (
      <>
        <p dir={dir} className="m-0 text-[13px] text-[#b3acc7]" data-testid="buyerContactSent">
          {words.sent}
        </p>
        {opener}
      </>
    );
  }
  return (
    <form
      dir={dir}
      className="mt-1 grid gap-2 text-start"
      data-testid="buyerContactForm"
      onSubmit={(event) => {
        event.preventDefault();
        if (nothing) return;
        setStep('sending');
        // With everything removed there is nothing the seller sees, so no "Sent" line: the form just closes
        void send(contact.trim(), note.trim()).then((ok) => setStep(!ok ? 'failed' : contact.trim() || note.trim() ? 'sent' : 'closed'));
      }}
    >
      <label className="grid gap-1 text-[13px] text-[#b3acc7]">
        {words.contact}
        <input className={field} value={contact} maxLength={200} placeholder={words.hint} onChange={(event) => setContact(event.target.value)} />
      </label>
      <label className="grid gap-1 text-[13px] text-[#b3acc7]">
        {words.note}
        <input className={field} value={note} maxLength={500} onChange={(event) => setNote(event.target.value)} />
      </label>
      <p className="m-0 text-[12px] text-[#b3acc7]">{words.only}</p>
      {step === 'failed' ? (
        <p role="alert" className="m-0 text-[13px] text-[#fca5a5]">
          {words.failed}
        </p>
      ) : null}
      <button type="submit" className={button} disabled={step === 'sending' || nothing}>
        {words.send}
      </button>
    </form>
  );
}
