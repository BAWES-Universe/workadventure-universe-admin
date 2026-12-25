'use client';

import Link from 'next/link';
import { useCallback, useEffect, useRef, useState } from 'react';
import { Button } from '@/components/ui/button';
import { SectionHeader } from '../../components/ds';
import { WokaAvatar } from '../../components/profile-card';
import type { ExtraProduct } from '@/lib/extra-gifts';
import { Finder, sendJson } from './grants-parts';

const endpoint = '/api/admin/grants/more';
const products: Record<ExtraProduct, string> = {
  apps: 'App allowance',
  instant: 'Web searches',
  goals: 'Goals and tasks',
};

type Person = { id: string; name: string; woka?: string[] };
type Ask = { id: string; personId: string; name: string; woka: string[]; product: ExtraProduct; requestedAt: string; shared?: boolean; told?: boolean };
type Decision = { action: 'give' | 'everyone' | 'later'; product: ExtraProduct; requestId?: string; personId?: string };
type Command = Decision & { commandId: string };
const date = (stamp: string) => new Date(stamp).toLocaleString(undefined, { dateStyle: 'medium', timeStyle: 'short' });
const give = (name: string) => 'Give ' + name + ' one more month’s worth';
const button = 'min-h-11 h-auto whitespace-normal px-4';

export function MoreGrants({ onSaved }: { onSaved: () => void }) {
  const [requests, setRequests] = useState<Ask[]>();
  const [failed, setFailed] = useState(false);
  const [product, setProduct] = useState<ExtraProduct>('apps');
  const [person, setPerson] = useState<Person>();
  const [choosing, setChoosing] = useState(false);
  const [sending, setSending] = useState(false);
  const [problem, setProblem] = useState('');
  const [retry, setRetry] = useState<Command>();
  const [receipt, setReceipt] = useState('');
  const locked = useRef(false);
  const latest = useRef(0);

  const read = useCallback(async () => {
    const mine = ++latest.current;
    const result = await sendJson(endpoint, 'GET');
    return latest.current === mine ? result : null;
  }, []);
  const show = useCallback((result: Awaited<ReturnType<typeof read>>) => {
    if (!result) return;
    if (result.ok && Array.isArray(result.data?.requests)) {
      setRequests(result.data.requests as Ask[]);
      setFailed(false);
    } else {
      setFailed(true);
    }
  }, []);
  const refresh = useCallback(() => read().then(show), [read, show]);
  useEffect(() => { void read().then(show); }, [read, show]);

  async function submit(command: Command) {
    if (locked.current) return;
    locked.current = true;
    setSending(true);
    setProblem('');
    setReceipt('');
    const result = await sendJson(endpoint, 'POST', command);
    const { given, duplicate, expiresAt } = result.data ?? {};
    if (result.ok && typeof given === 'number' && typeof duplicate === 'boolean') {
      setRetry(undefined);
      const note = duplicate && !expiresAt ? 'This request was already answered.' : command.action === 'later' ? 'Request closed.' : duplicate
        ? 'This gift was already recorded.'
        : products[command.product] + ' given to ' + given.toLocaleString() + (given === 1 ? ' person.' : ' people.')
          + (typeof expiresAt === 'string' ? ' Available until ' + date(expiresAt) + '.' : '');
      setReceipt(note);
      if (command.action !== 'later') onSaved();
      await refresh();
    } else if (result.status >= 400 && result.status < 500) {
      setRetry(undefined);
      setProblem(result.error ?? 'That change was refused.');
      await refresh();
    } else {
      // The server may already have given everyone credit. Only resend this same command until confirmed.
      setRetry(command);
      setProblem('Couldn’t confirm this change. Try again to check it without giving twice.');
    }
    locked.current = false;
    setSending(false);
  }

  function start(decision: Decision) {
    if (!retry && !locked.current) void submit({ ...decision, commandId: crypto.randomUUID() });
  }

  const disabled = sending || !!retry;
  return (
    <section className="min-w-0 space-y-4" aria-labelledby="extra-month">
      <SectionHeader id="extra-month" title="One more month" count={requests?.length} />
      <p className="text-sm text-muted-foreground">Each gift adds one month’s starting allowance until the next monthly renewal. It doesn’t change anyone’s usual allowance.</p>
      {failed ? (
        <div role="alert" className="flex flex-wrap items-center gap-2">
          Couldn’t load requests.
          <Button variant="outline" disabled={disabled} onClick={() => void refresh()}>Reload requests</Button>
        </div>
      ) : requests?.length ? (
        <ul className="divide-y rounded-xl border bg-card px-4">
          {requests.map(ask => (
            <li key={ask.id} className="space-y-3 py-4">
              <div className="flex items-center gap-3">
                <WokaAvatar layers={ask.woka} name={ask.name} size={36} />
                <div className="min-w-0">
                  <strong className="block break-words">{ask.name} · {products[ask.product]}</strong>
                  <time className="text-sm text-muted-foreground" dateTime={ask.requestedAt}>{date(ask.requestedAt)}</time>
                </div>
              </div>
              {ask.shared && <p className="text-sm">The limit everyone shares is used up, so giving more would change nothing. {ask.told ? 'Raise it and they’re told.' : 'Raise it, then answer here.'}</p>}
              <div className="flex flex-col gap-2">
                {ask.shared ? (
                  <Button asChild className={button}><Link href="/admin/ai-providers">Open Limits</Link></Button>
                ) : (
                  <>
                    <Button className={button} disabled={disabled} onClick={() => start({ action: 'give', requestId: ask.id, product: ask.product })}>{give(ask.name)}</Button>
                    <Button className={button} variant="outline" disabled={disabled} onClick={() => start({ action: 'everyone', requestId: ask.id, product: ask.product })}>{give('everyone')}</Button>
                  </>
                )}
                <Button className={button} variant="ghost" disabled={disabled} onClick={() => start({ action: 'later', requestId: ask.id, product: ask.product })}>Not now</Button>
              </div>
            </li>
          ))}
        </ul>
      ) : <p className="text-sm text-muted-foreground">{requests ? 'No requests waiting.' : 'Loading requests…'}</p>}
      <fieldset className="grid min-w-0 gap-3 rounded-xl border p-4" disabled={disabled}>
        <legend className="px-1 text-sm font-semibold">Give extra any time</legend>
        <div className="flex flex-wrap gap-2" role="group" aria-label="Allowance">
          {(Object.keys(products) as ExtraProduct[]).map(value => (
            <Button key={value} variant={product === value ? 'default' : 'outline'} className={button}
              aria-pressed={product === value} onClick={() => setProduct(value)}>{products[value]}</Button>
          ))}
        </div>
        {choosing && <Finder kind="people" picked={[]} onPick={match => { setPerson(match); setChoosing(false); }} />}
        {person && !choosing && <div className="flex items-center gap-2"><WokaAvatar layers={person.woka ?? []} name={person.name} size={32} />{person.name}</div>}
        <div className="flex flex-wrap gap-2">
          {person && !choosing && <Button className={button} onClick={() => start({ action: 'give', product, personId: person.id })}>{give(person.name)}</Button>}
          <Button className={button} variant="outline" onClick={() => setChoosing(!choosing)}>
            {choosing ? 'Cancel' : person ? 'Change person' : 'Choose a person'}
          </Button>
          <Button className={button} variant="outline" onClick={() => start({ action: 'everyone', product })}>{give('everyone')}</Button>
        </div>
      </fieldset>
      {problem && <div role="alert" className="flex flex-wrap items-center gap-2 text-sm">
        {problem}
        {retry && <Button disabled={sending} onClick={() => void submit(retry)}>Try again</Button>}
      </div>}
      <p role="status" className="text-sm font-medium">{sending ? 'Saving…' : receipt}</p>
    </section>
  );
}
