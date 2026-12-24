'use client';

import { useEffect, useState } from 'react';
import { authenticatedFetch } from '@/lib/client-auth';
import type { OwnerChoices } from '@/lib/app-selection';

const endpoint = '/api/me/apps/connections';

export default function ConnectionsPage() {
  const [card, setCard] = useState<OwnerChoices | null>(null);
  const [bricks, setBricks] = useState<{ id: string; name: string }[]>([]);
  const [message, setMessage] = useState('');
  const [busy, setBusy] = useState(true);

  async function read() {
    const id = new URLSearchParams(window.location.search).get('botId');
    const response = await authenticatedFetch(endpoint + (id ? '?botId=' + encodeURIComponent(id) : ''), { cache: 'no-store' });
    if (!response.ok) throw new Error();
    const data = await response.json();
    if (id) setCard(data);
    else setBricks(data.bricks);
  }

  useEffect(() => {
    void read().catch(() => setMessage('Sign in as the Brick owner to check connections.')).finally(() => setBusy(false));
  }, []);

  async function pick(serverId: string) {
    if (!card || busy) return;
    setBusy(true);
    try {
      const response = await authenticatedFetch(endpoint, {
        method: 'POST', headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ botId: card.botId, revision: card.revision, serverId }),
      });
      setMessage(response.ok ? 'Connection saved. Review the last step before asking again.' : 'The choice changed. Review it again.');
      await read();
    } catch {
      setCard(null);
      setMessage('Could not confirm the choice. Reload to check before asking again.');
    } finally {
      setBusy(false);
    }
  }

  return (
    <main className="mx-auto grid max-w-2xl gap-5 px-5 py-10">
      <h1 className="text-2xl font-semibold">Apps {card && ' · ' + card.name}</h1>
      <p>{card ? 'Choose how this Brick connects. This will not retry a step, change access or affect another Brick. Normal Brick use still applies.' : 'Choose a Brick to review its connections.'}</p>
      <div role="status">{busy ? 'Checking connections…' : message}</div>
      {bricks.map((brick) => <a key={brick.id} className="underline" href={'?botId=' + encodeURIComponent(brick.id)}>{brick.name}</a>)}
      {card && !card.choices.length && <p>This Brick has no active App grants. Connect an App first.</p>}
      {card?.choices.map((choice) => (
        <section key={choice.serverId} className="grid gap-2 rounded-xl border p-4">
          <h2 className="font-semibold">{choice.name} · {choice.route}{choice.selected && ' · Selected'}</h2>
          {choice.issue && <p role="alert" className="font-medium">{choice.issue}</p>}
          <p>{choice.account}</p>
          <p>{choice.access}</p>
          <p>{choice.payer}</p>
          {choice.canChoose && <button className="justify-self-start rounded-lg border px-3 py-2 font-medium" disabled={busy} onClick={() => void pick(choice.serverId)}>Choose this connection</button>}
        </section>
      ))}
    </main>
  );
}
