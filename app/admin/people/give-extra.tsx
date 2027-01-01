'use client';

// "Give Lina extra": which limit, how much, and until when. It costs the person nothing and ends by itself.

import { useRef, useState } from 'react';
import { useAdminLanguage } from '../use-admin-language';
import { endDayWords, saveProblem } from './words';
import { Button } from '@/components/ui/button';
import { Segmented } from '@/components/ui/choice';
import { Input } from '@/components/ui/input';
import { useToast } from '@/components/ui/toast';
import { WokaAvatar } from '../components/profile-card';
import { sendJson } from '../ai-providers/grants/grants-parts';
import { GIVE_KINDS, GIVE_WORDS, GIVE_WORDS_AR, type GiveKind, type PersonDetail } from '@/lib/people-overview-view';

type Until = 'month' | 'next' | 'day';

/** Monthly limits turn over in UTC, so "End of this month" is the last second of the UTC month. */
export function endOf(until: Until, day: string, now: Date = new Date()): string | null {
  if (until === 'day') {
    if (!/^\d{4}-\d{2}-\d{2}$/.test(day)) return null;
    const date = new Date(`${day}T23:59:59Z`);
    return Number.isNaN(date.getTime()) || date <= now ? null : date.toISOString();
  }
  return new Date(Date.UTC(now.getUTCFullYear(), now.getUTCMonth() + (until === 'month' ? 1 : 2), 1) - 1000).toISOString();
}

export function GiveExtra({ person, kind, onGiven }: { person: PersonDetail; kind: GiveKind; onGiven: () => void }) {
  const { ar, dir, lang } = useAdminLanguage();
  const words = ar ? GIVE_WORDS_AR : GIVE_WORDS;
  const { addToast } = useToast();
  const [what, setWhat] = useState<GiveKind>(kind);
  const [amount, setAmount] = useState('');
  const [until, setUntil] = useState<Until>('month');
  const [day, setDay] = useState('');
  const [saving, setSaving] = useState(false);
  // What they already have, when that is why nothing was given: shown with a way to give it anyway
  const [already, setAlready] = useState<{ sig: string; end: string } | null>(null);
  // One key for what is being given: a double tap, or a second try after an answer that never came back, gives it once
  // Its end day is kept with it: "End of this month" asked again after the month turned must still be the same gift
  const pending = useRef<{ key: string; sig: string; endsAt: string } | null>(null);
  const first = person.name.split(/\s+/)[0];
  const endsAt = endOf(until, day);
  const ready = amount.trim() !== '' && endsAt !== null;
  const sig = JSON.stringify([what, amount.trim(), until, until === 'day' ? day : '']);

  async function give(again = false) {
    if (!ready) return;
    if (!pending.current || pending.current.sig !== sig) pending.current = { key: crypto.randomUUID(), sig, endsAt: endsAt as string };
    const sent = pending.current;
    setSaving(true);
    const result = await sendJson(`/api/admin/people/${encodeURIComponent(person.id)}/extra`, 'POST', { grantKey: sent.key, what, amount: amount.trim(), endsAt: sent.endsAt, ...(again && { again }) });
    setSaving(false);
    if (!result.ok) {
      // A plain "no" gave nothing, so the next try is a new one. No answer, or a server fault, keeps the key: it may have been given
      if (result.status === 400 || result.status === 409) pending.current = null;
      if (result.data?.code === 'already') return setAlready({ sig, end: sent.endsAt });
      return addToast({ description: saveProblem(result.error, ar), variant: 'error' });
    }
    pending.current = null;
    setAlready(null);
    addToast({ description: ar ? 'تم المنح' : 'Given', variant: 'success', duration: 2000 });
    onGiven();
  }

  return (
    <form
      className="grid gap-5 rounded-[18px] border bg-card p-6"
      data-testid="people-give"
      lang={lang}
      dir={dir}
      onSubmit={(event) => {
        event.preventDefault();
        give();
      }}
    >
      <div className="flex items-center gap-3">
        <WokaAvatar layers={person.woka} name={person.name} size={56} round />
        <div className="min-w-0">
          <h1 className="text-2xl font-bold">{ar ? `منح ${first} المزيد` : `Give ${first} extra`}</h1>
          <select aria-label={ar ? 'نوع الإضافة' : 'Extra for'} className="w-fit cursor-pointer bg-transparent pe-1 text-sm text-muted-foreground [field-sizing:content]" value={what} onChange={(event) => setWhat(event.target.value as GiveKind)}>
            {GIVE_KINDS.map((option) => (
              <option key={option} value={option} className="bg-card text-foreground">
                {words[option].name}
              </option>
            ))}
          </select>
        </div>
      </div>
      <label className="grid gap-2 font-semibold">
        {ar ? 'ما المقدار؟' : 'How much?'}
        <Input className="h-14 text-base font-normal" inputMode="decimal" placeholder={ar ? 'اكتب المقدار' : 'Type an amount'} value={amount} onChange={(event) => setAmount(event.target.value)} autoFocus />
        <span className="text-sm font-normal text-muted-foreground">{words[what].unit(person.windowHours)}</span>
      </label>
      <div className="grid gap-2">
        <span className="font-semibold">{ar ? 'حتى متى؟' : 'Until when?'}</span>
        <Segmented<Until>
          aria-label={ar ? 'حتى متى؟' : 'Until when?'}
          value={until}
          onChange={setUntil}
          options={[
            { value: 'month', label: ar ? 'نهاية هذا الشهر' : 'End of this month' },
            { value: 'next', label: ar ? 'شهر إضافي' : 'One more month' },
            { value: 'day', label: ar ? 'اختيار يوم' : 'Pick a day' },
          ]}
        />
        {until === 'day' && <Input className="h-11" type="date" aria-label={ar ? 'تاريخ الانتهاء' : 'Day it ends'} value={day} onChange={(event) => setDay(event.target.value)} />}
      </div>
      {already?.sig === sig ? (
        <div className="grid gap-3" role="alert">
          <p className="text-sm">{ar ? `لدى ${first} هذه الإضافة حتى ${endDayWords(already.end, true)}. لم تُضف أي زيادة.` : `${first} already has this extra until ${endDayWords(already.end)}. Nothing was added.`}</p>
          <Button type="button" variant="outline" className="h-12" disabled={saving} onClick={() => give(true)}>
            {ar ? 'منح إضافة ثانية' : 'Add a second one'}
          </Button>
        </div>
      ) : (
        <Button type="submit" className="h-12" disabled={!ready || saving}>
          {ar ? 'منح المزيد' : 'Give extra'}
        </Button>
      )}
    </form>
  );
}
