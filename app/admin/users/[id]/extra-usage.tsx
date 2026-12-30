'use client';

// What one person uses, and how a super admin gives them extra usage (game #1999). Every member has the same default allowance, so
// nothing is switched on per person (Khalid, 11 Nov). Amounts are multiples of the usual on purpose. A gift is never owed; "I'll bill
// for it" takes the price the admin types: nothing is charged here, and the person is told the price once.

import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { centsOfPrice, priceText } from '@/lib/bill-price';
import { Info, Loader2 } from 'lucide-react';
import { Button } from '@/components/ui/button';
import { Input } from '@/components/ui/input';
import { PickCard, Radio, Segmented } from '@/components/ui/choice';
import { useToast } from '@/components/ui/toast';
import { FormSheet } from '../../components/form-sheet';
import { GiftSheet } from '../../ai-providers/grants/grants-sheets';
import { LoadError, StatLine } from '../../components/ds';
import { amountWords, askedForLine, day, dollars } from '@/lib/costs-words';
import type { PersonUsage } from '@/lib/meter-person';

type Amount = 'double' | 'five' | 'none';
type Until = '7' | '30' | 'date';
type Billing = 'gift' | 'to_bill';

const AMOUNTS: { value: Amount; label: string; meaning: string }[] = [
  { value: 'double', label: 'Double', meaning: 'Twice the usual, for chat, voice and computer time.' },
  { value: 'five', label: '5 times', meaning: 'Five times the usual, for chat, voice and computer time.' },
  { value: 'none', label: 'No limit', meaning: 'Never held back. It still shows on the Costs page.' },
];

const amountOf = (usage: { multiplier: number | null; noLimit: boolean }): Amount => (usage.noLimit ? 'none' : usage.multiplier === 2 ? 'double' : 'five');
const inDays = (days: number) => new Date(Date.now() + days * 86400000);
const dateInput = (date: Date) => `${date.getFullYear()}-${String(date.getMonth() + 1).padStart(2, '0')}-${String(date.getDate()).padStart(2, '0')}`;
const gb = (bytes: number) => (bytes <= 0 ? null : `${(bytes / 1_000_000_000).toFixed(1)} GB kept`);

export function ExtraUsage({ userId, name, woka }: { userId: string; name: string; woka?: string[] }) {
  const { addToast } = useToast();
  // Instant Apps is paid with credit, not extra usage, so an ask for it is answered with a gift to this person
  const [giving, setGiving] = useState(false);
  const person = useMemo(() => ({ id: userId, name, woka: woka ?? [] }), [userId, name, woka]);
  const [usage, setUsage] = useState<PersonUsage | null>(null);
  const [failed, setFailed] = useState(false);
  const [open, setOpen] = useState(false);
  const [changing, setChanging] = useState(false);
  const [amount, setAmount] = useState<Amount>('five');
  const [until, setUntil] = useState<Until>('30');
  const [date, setDate] = useState(() => dateInput(inDays(30)));
  // A gift is never owed. "I'll bill for it" only marks it on the Costs page: nothing in Universe takes money, and the person sees no bill.
  const [bill, setBill] = useState<Billing>('gift');
  const [note, setNote] = useState('');
  const [price, setPrice] = useState('');
  // One key per thing the admin asked for: a double tap, or a second try after an answer that never came back, gives the extra
  // usage once. It is kept until the server has answered (saved or refused), and a different request gets a new key.
  const pendingKey = useRef<{ key: string; sig: string; request: Record<string, unknown> } | null>(null);
  const [saving, setSaving] = useState(false);
  // Everything one tap does (the lookup, the give, the reload, closing) holds the sheet, so a second tap during a slow reload never makes a new key
  const holds = useRef(0);
  const hold = () => {
    holds.current += 1;
    setSaving(true);
  };
  const release = () => {
    holds.current = Math.max(0, holds.current - 1);
    if (holds.current === 0) setSaving(false);
  };

  const read = useCallback(async (): Promise<PersonUsage> => {
    const { authenticatedFetch } = await import('@/lib/client-auth');
    const response = await authenticatedFetch(`/api/admin/users/${encodeURIComponent(userId)}/extra-usage`);
    if (!response.ok) throw new Error('load');
    return (await response.json()) as PersonUsage;
  }, [userId]);

  const load = useCallback(async () => {
    setFailed(false);
    try {
      setUsage(await read());
    } catch {
      setFailed(true);
    }
  }, [read]);

  useEffect(() => {
    load();
  }, [load]);

  // The end the sheet says: a date means the end of that day where the super admin is
  const ends = until === 'date' ? new Date(`${date}T23:59:59`) : inDays(Number(until));
  const endsOn = Number.isNaN(ends.getTime()) || ends.getTime() <= Date.now() ? null : day(ends.toISOString());
  const priceCents = centsOfPrice(price);
  // A bill needs its price. One saved before prices has none, and can still be changed without typing one
  const priceMissing = bill === 'to_bill' && priceCents === null && !(changing && !price.trim() && !usage?.extra?.priceCents);

  function openSheet(change: boolean) {
    setChanging(change);
    if (change && usage?.extra) {
      setAmount(amountOf(usage.extra));
      setUntil('date');
      setDate(dateInput(new Date(usage.extra.endsAt)));
      setBill(usage.extra.settlement);
      setNote(usage.extra.note ?? '');
      setPrice(usage.extra.priceCents ? String(usage.extra.priceCents / 100) : '');
    } else {
      setAmount('five');
      setUntil('30');
      setDate(dateInput(inDays(30)));
      setBill('gift');
      setNote('');
      setPrice('');
    }
    setOpen(true);
  }

  /** Whether extra usage was saved under this key, asked without giving anything: 'unsure' when it could not be asked. */
  async function savedUnder(grantKey: string): Promise<'saved' | 'not_saved' | 'unsure'> {
    hold();
    try {
      const { authenticatedFetch } = await import('@/lib/client-auth');
      const response = await authenticatedFetch(`/api/admin/users/${encodeURIComponent(userId)}/extra-usage/status?grantKey=${encodeURIComponent(grantKey)}`);
      const data = (await response.json().catch(() => null)) as { saved?: unknown } | null;
      if (!response.ok || typeof data?.saved !== 'boolean') {
        addToast({ description: 'Could not check the last try. Try again.', variant: 'error' });
        return 'unsure';
      }
      return data.saved ? 'saved' : 'not_saved';
    } catch {
      addToast({ description: 'Could not check the last try. Check your connection and try again.', variant: 'error' });
      return 'unsure';
    } finally {
      release();
    }
  }

  /** `done`: saved. `refused`: the server said no, so nothing was given. `unsure`: no answer came back, so it may have been saved. */
  async function send(method: 'POST' | 'PATCH', body: Record<string, unknown>): Promise<'done' | 'refused' | 'unsure'> {
    hold();
    try {
      const { authenticatedFetch } = await import('@/lib/client-auth');
      const response = await authenticatedFetch(`/api/admin/users/${encodeURIComponent(userId)}/extra-usage`, { method, headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body) });
      const data = (await response.json().catch(() => null)) as { usage?: PersonUsage; error?: string; code?: string } | null;
      // Something is already saved under this key (changed since, most likely): it was given once, so it counts as saved and nothing else is given
      if (method === 'POST' && response.status === 409) {
        // The server's only 409 here is "that key is used". A 409 whose words can't be read may be that, so nothing else is given
        if (data?.code !== 'key_used') {
          addToast({ description: 'That didn’t save. Try again.', variant: 'error' });
          return 'unsure';
        }
        if (data.usage) setUsage(data.usage);
        return 'done';
      }
      if (!response.ok) {
        addToast({ description: data?.error || 'That didn’t save. Try again.', variant: 'error' });
        // A 5xx may have saved before it failed, and a session that ran out (401, 403) says nothing about an earlier try; anything else is a plain no
        return response.status >= 500 || response.status === 401 || response.status === 403 || response.status === 408 ? 'unsure' : 'refused';
      }
      if (data?.usage) setUsage(data.usage);
      return 'done';
    } catch {
      addToast({ description: 'That didn’t save. Check your connection and try again.', variant: 'error' });
      return 'unsure';
    } finally {
      release();
    }
  }

  /** One tap, start to end: a tap that comes while an earlier one is still working is ignored. */
  async function guarded(run: () => Promise<void>) {
    if (holds.current > 0) return;
    hold();
    try {
      await run();
    } finally {
      release();
    }
  }

  // Kept in one place whatever the panel shows: a reload that fails must not drop the key of a save that got no answer
  const giftSheet = (
    <GiftSheet
      open={giving}
      person={person}
      // Read again on closing too: a save that got no answer may have been kept, and then the request is answered
      onClose={() => {
        setGiving(false);
        load();
      }}
      onSaved={() => {
        setGiving(false);
        load();
      }}
    />
  );
  if (failed || !usage) {
    return (
      <>
        {failed ? <LoadError label={`${name}’s usage`} retry={load} /> : null}
        {giftSheet}
      </>
    );
  }

  const extra = usage.extra;
  const used = dollars(usage.computerMonthMicros);
  // No limit shows first: a running no-limit grant counts even when the usual allowance is not set
  const computer = usage.noLimit ? `${used} this month, no limit` : !usage.allowanceSet ? `${used} this month` : usage.leftMicros === null ? `${used} of ${dollars(usage.allowanceMicros ?? 0)} this month` : `${used} this month, ${dollars(usage.leftMicros)} left of ${dollars(usage.allowanceMicros ?? 0)}`;
  // An ask shows beside a running grant too: someone can use up a raised allowance and ask again
  const requests = [['computer', usage.asked], ['apps', usage.appsAsked]] as const;

  return (
    <>
      <div className="grid min-w-0 gap-3" data-testid="extra-usage">
        <div className="grid gap-0.5">
          <h2 className="text-sm font-semibold">Usage</h2>
          <StatLine items={['Chat and voice', `${dollars(usage.chatWeekMicros)} in the last 7 days`, `${usage.bricks} ${usage.bricks === 1 ? 'Brick' : 'Bricks'}`]} />
          <StatLine items={['Computer', computer, gb(usage.keptBytes)]} />
          {!extra && !usage.asked && !usage.appsAsked && <p className="text-xs text-muted-foreground">On the usual allowance, like every member.</p>}
        </div>
        {requests.map(([category, ask]) => ask && (
          <div key={category} className="grid min-w-0 gap-0.5 rounded-[14px] border bg-card px-[14px] py-3" data-testid="extra-usage-asked">
            <strong className="text-sm font-semibold">{name} asked for more</strong>
            <span className="text-xs text-muted-foreground">
              {new Date(ask.at).toDateString() === new Date().toDateString() ? 'Today' : day(ask.at)} at{' '}
              {new Date(ask.at).toLocaleTimeString('en-US', { hour: 'numeric', minute: '2-digit' })} · {askedForLine(category, ask.askedByBrick)}
            </span>
            {category === 'apps' && (
              <div className="pt-2">
                <Button variant="outline" className="h-11 px-5" onClick={() => setGiving(true)} data-testid="extra-usage-apps-credit">
                  Give Apps credit
                </Button>
              </div>
            )}
          </div>
        ))}
        {extra ? (
          <div className="flex min-w-0 flex-wrap items-center justify-between gap-3 rounded-[14px] border bg-card px-[14px] py-3" data-testid="extra-usage-given">
            <span className="grid min-w-0 gap-0.5">
              <strong className="text-sm font-semibold">Extra usage until {day(extra.endsAt)}</strong>
              <span className="text-xs text-muted-foreground">
                {amountWords(extra)} · given by {extra.givenByName} {new Date(extra.startsAt).toDateString() === new Date().toDateString() ? 'today' : `on ${day(extra.startsAt)}`} ·{' '}
                {extra.settlement === 'gift' ? 'a gift' : `${extra.priceCents ? `${priceText(extra.priceCents)} ` : ''}${extra.billedAt ? `billed ${day(extra.billedAt)}` : 'to bill'}`}
              </span>
              {extra.note && extra.settlement === 'to_bill' && <span className="text-xs text-muted-foreground">{extra.note}</span>}
            </span>
            <span className="flex min-w-0 flex-wrap gap-2">
              {!extra.billedAt && (
                <Button variant="outline" className="h-11 px-4" disabled={saving} onClick={() => openSheet(true)}>
                  Change
                </Button>
              )}
              <Button variant="outline" className="h-11 px-4" disabled={saving} onClick={() => send('PATCH', { grantKey: extra.grantKey, action: 'end' })}>
                End it now
              </Button>
              {extra.settlement === 'to_bill' && !extra.billedAt && (
                <Button variant="outline" className="h-11 px-4" disabled={saving} data-testid="extra-usage-billed" onClick={() => send('PATCH', { grantKey: extra.grantKey, action: 'billed' })}>
                  Mark as billed
                </Button>
              )}
            </span>
          </div>
        ) : (
          <div>
            <Button variant="outline" className="h-11 px-5" onClick={() => openSheet(false)} data-testid="extra-usage-give">
              Give extra usage
            </Button>
          </div>
        )}

        <FormSheet
          open={open}
          onOpenChange={setOpen}
          title={changing ? `Change ${name}’s extra usage` : `Give ${name} extra usage`}
          description={`Raises ${name}’s chat, voice and computer allowances together. A Brick on a person’s own key is never held back.`}
        >
          <div className="grid gap-5">
            <div className="grid gap-2">
              <h3 id="extra-amount" className="text-sm font-semibold">
                How much
              </h3>
              <div role="radiogroup" aria-labelledby="extra-amount" className="grid gap-2">
                {AMOUNTS.map((option) => (
                  <PickCard key={option.value} role="radio" picked={amount === option.value} onClick={() => setAmount(option.value)} indicator={<Radio checked={amount === option.value} />} title={option.label} description={option.meaning} />
                ))}
              </div>
            </div>

            <div className="grid gap-2">
              <h3 id="extra-until" className="text-sm font-semibold">
                Until
              </h3>
              <Segmented<Until>
                aria-labelledby="extra-until"
                value={until}
                onChange={setUntil}
                options={[
                  { value: '7', label: '7 days' },
                  { value: '30', label: '30 days' },
                  { value: 'date', label: 'A date' },
                ]}
              />
              {until === 'date' && <Input type="date" className="h-11" aria-label="Ends on" value={date} onChange={(event) => setDate(event.target.value)} />}
              {endsOn && <p className="text-sm text-muted-foreground">Ends on {endsOn}, then goes back to the usual by itself.</p>}
            </div>

            {changing && bill === 'to_bill' && (
              <div className="grid gap-2">
                <h3 className="text-sm font-semibold">Price in US dollars</h3>
                <Input className="h-11" inputMode="decimal" aria-label="Price in US dollars" value={price} onChange={(event) => setPrice(event.target.value)} />
              </div>
            )}

            {!changing && (
              <div className="grid gap-2" data-testid="extra-usage-billing">
                <h3 id="extra-bill" className="text-sm font-semibold">
                  Gift or bill
                </h3>
                <Segmented<Billing>
                  aria-labelledby="extra-bill"
                  value={bill}
                  onChange={setBill}
                  options={[
                    { value: 'gift', label: 'A gift' },
                    { value: 'to_bill', label: 'I’ll bill for it' },
                  ]}
                />
                {bill === 'to_bill' && <Input className="h-11" inputMode="decimal" aria-label="Price in US dollars" placeholder="Price in US dollars" value={price} onChange={(event) => setPrice(event.target.value)} />}
                {bill === 'to_bill' && <Input className="h-11" aria-label="Note for the bill" placeholder="What was agreed, if you like" maxLength={1000} value={note} onChange={(event) => setNote(event.target.value)} />}
                <p className="text-sm text-muted-foreground">
                  {bill === 'gift' ? 'A gift is never owed.' : 'Nothing is charged here. It stays marked “To bill” on the Costs page until you mark it billed.'}
                </p>
              </div>
            )}

            <p className="flex items-start gap-2 rounded-xl bg-foreground/[.04] px-3.5 py-2.5 text-sm">
              <Info size={16} aria-hidden="true" className="mt-0.5 shrink-0 text-muted-foreground" />
              <span>
                {bill === 'to_bill'
                  ? `${name} sees “Extra until ${endsOn ?? 'then'} · Billed” with the price on their Usage page, and their Brick says it once in their own chat.`
                  : `${name} sees one line on their Usage page: “You have extra usage until ${endsOn ?? 'then'}.” Nothing about billing shows in Universe.`}{' '}
                It is listed on the Costs page with the dates.
              </span>
            </p>

            <div className="flex justify-end gap-2">
              <Button variant="outline" className="h-11 px-5" onClick={() => setOpen(false)} disabled={saving}>
                Cancel
              </Button>
              <Button
                className="h-11 px-5"
                disabled={!endsOn || priceMissing || saving}
                data-testid="extra-usage-confirm"
                onClick={() =>
                  guarded(async () => {
                  if (changing && extra) {
                    // Only what the admin changed is sent, so another admin's change is not undone and an end date nobody touched does not move
                    const change: Record<string, unknown> = { grantKey: extra.grantKey, action: 'change' };
                    if (amount !== amountOf(extra)) change.amount = amount;
                    if (!(until === 'date' && date === dateInput(new Date(extra.endsAt)))) change.endsAt = ends.toISOString();
                    if (extra.settlement === 'to_bill' && note !== (extra.note ?? '')) change.note = note;
                    if (extra.settlement === 'to_bill' && priceCents !== null && priceCents !== extra.priceCents) change.priceCents = priceCents;
                    if (Object.keys(change).length === 2) {
                      setOpen(false);
                      return;
                    }
                    if ((await send('PATCH', change)) === 'done') setOpen(false);
                    return;
                  }
                  const sig = JSON.stringify({ amount, until, date: until === 'date' ? date : null, bill, note: bill === 'to_bill' ? note : null, price: bill === 'to_bill' ? priceCents : null });
                  if (pendingKey.current && pendingKey.current.sig !== sig) {
                    // The last try got no answer and this is something else. That one may have been saved, so it is looked up (a read:
                    // nothing is given for it now) before anything else is given.
                    const earlier = await savedUnder(pendingKey.current.key);
                    if (earlier === 'unsure') return;
                    pendingKey.current = null;
                    if (earlier === 'saved') {
                      await load();
                      addToast({ description: 'The last try went through. Use Change if that is not what you want now.', variant: 'success' });
                      setOpen(false);
                      return;
                    }
                  }
                  if (pendingKey.current?.sig !== sig) {
                    const key = crypto.randomUUID();
                    pendingKey.current = { key, sig, request: { grantKey: key, amount, endsAt: ends.toISOString(), settlement: bill, note: bill === 'to_bill' ? note : null, priceCents: bill === 'to_bill' ? priceCents : null } };
                  }
                  const outcome = await send('POST', pendingKey.current.request);
                  if (outcome !== 'unsure') pendingKey.current = null;
                  if (outcome === 'done') setOpen(false);
                  })
                }
              >
                {saving && <Loader2 size={16} className="animate-spin" aria-hidden="true" />}
                {changing ? 'Save' : 'Give extra usage'}
              </Button>
            </div>
          </div>
        </FormSheet>
      </div>
      {giftSheet}
    </>
  );
}
