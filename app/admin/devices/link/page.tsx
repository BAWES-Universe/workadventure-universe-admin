'use client';

import Link from 'next/link';
import { FormEvent, useCallback, useEffect, useRef, useState } from 'react';
import { Check, CheckCircle2, ShieldAlert } from 'lucide-react';
import { Button } from '@/components/ui/button';
import { Input } from '@/components/ui/input';
import { authenticatedFetch } from '@/lib/client-auth';
import type { DeviceList } from '@/lib/brick-device/devices';
import { DEFAULT_DEVICE_NAME, NAME_MAX, SPEECH_CONSENT } from '@/lib/brick-device/values';
import { timeAgo } from '@/lib/time-ago';
import { LoadError, LoadingRows } from '../../components/ds';
import { useOrbitFrame } from '../../orbit-frame-context';
import { BrickFace, BrickText } from '../brick-face';
import styles from '../devices.module.css';

/**
 * Linking a device to your Bricks, after its square was scanned. The secret of this one link arrives after the # of the
 * address; it is taken out of the address at once, kept in this tab only until the link ends, and only ever sent in a
 * request's body. The page says nothing was linked only when Orbit says so.
 */
const KEPT = 'orbit_device_link';
const POLL_MS = 3_000;

interface Pairing {
  state: 'open' | 'claimed' | 'approved' | 'linked' | 'refused' | 'ended';
  model: string;
  startedAt: string;
  expiresAt: string;
  deviceName: string | null;
  botIds: string[];
  deviceId: string | null;
  /** While it waits for the press: what the device is asking "Link to …?" about. */
  shownAs?: string;
}

type Step =
  | { step: 'loading' }
  | { step: 'none' }
  | { step: 'ended'; message: string }
  // It was linked and the person ended it here
  | { step: 'disconnected' }
  | { step: 'blocked'; message: string; retry?: boolean }
  | { step: 'digits'; pairing: Pairing }
  | { step: 'pick'; pairing: Pairing }
  | { step: 'press'; pairing: Pairing }
  | { step: 'sign-in' }
  | { step: 'linked'; pairing: Pairing; late?: boolean }
  // How this link went is not known: it is gone, or no longer ours to ask about
  | { step: 'unsure' }
  | { step: 'refused' };

const EXPIRED = 'That ran out. Scan the square on the device again.';
const STOPPED = 'Stopped. Nothing was linked.';
const UNSURE = 'Check Your devices to see whether it was linked. If it wasn’t, scan the square on the device again.';
const NOT_CANCELLED = 'We couldn’t cancel, so it may still link. Try again, or press No on the device.';

/** Takes the secret out of the address and keeps it for this tab. */
function takeSecret(): string | null {
  const given = new URLSearchParams(window.location.hash.slice(1)).get('device');
  if (given) {
    window.history.replaceState(window.history.state, '', window.location.pathname + window.location.search);
    try {
      window.sessionStorage.setItem(KEPT, given);
    } catch {
      /* A tab that keeps nothing still finishes this visit */
    }
    return given;
  }
  try {
    return window.sessionStorage.getItem(KEPT);
  } catch {
    return null;
  }
}

function forgetSecret() {
  try {
    window.sessionStorage.removeItem(KEPT);
  } catch {
    /* nothing kept */
  }
}

type Answer<T> = { ok: true; data: T } | { ok: false; status: number; error: string; code?: string };

const post = (step: string, body: unknown): Promise<Answer<Pairing>> => send<Pairing>(`/api/me/devices/pairing/${step}`, body);

async function send<T>(path: string, body: unknown): Promise<Answer<T>> {
  try {
    const response = await authenticatedFetch(path, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body) });
    const data = await response.json().catch(() => ({}));
    if (response.ok) return { ok: true, data: data as T };
    return { ok: false, status: response.status, error: typeof data.error === 'string' ? data.error : 'That didn’t work. Try again.', code: data.code };
  } catch {
    return { ok: false, status: 0, error: 'You seem to be offline. Try again.' };
  }
}

export default function LinkDevicePage() {
  const { replacePage } = useOrbitFrame();
  const secret = useRef<string | null>(null);
  const [view, setView] = useState<Step>({ step: 'loading' });
  const [code, setCode] = useState('');
  const [error, setError] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const [mine, setMine] = useState<DeviceList['bricks'] | null>(null);
  const [mineFailed, setMineFailed] = useState(false);
  const [mineTry, setMineTry] = useState(0);
  const [picked, setPicked] = useState<string[]>([]);
  const [name, setName] = useState(DEFAULT_DEVICE_NAME);

  const end = useCallback((next: Step) => {
    forgetSecret();
    setView(next);
  }, []);

  /** Where an answer about this link leads. */
  const follow = useCallback(
    (pairing: Pairing) => {
      if (pairing.state === 'linked') end({ step: 'linked', pairing });
      else if (pairing.state === 'refused') end({ step: 'refused' });
      else if (pairing.state === 'ended') end({ step: 'ended', message: new Date(pairing.expiresAt) <= new Date() ? EXPIRED : STOPPED });
      else if (pairing.state === 'approved') setView({ step: 'press', pairing });
      else if (pairing.state === 'claimed') setView({ step: 'pick', pairing });
      else setView({ step: 'digits', pairing });
    },
    [end],
  );

  const opened = useRef(false);
  const open = useCallback(async () => {
    setView({ step: 'loading' });
    const answer = await post('open', { secret: secret.current });
    if (answer.ok) follow(answer.data);
    // The link is kept: signing in again carries on with it
    else if (answer.code === 'sign_in_again') setView({ step: 'sign-in' });
    else if (answer.code === 'not_allowed') end({ step: 'blocked', message: answer.error });
    else if (answer.code === 'bad_code') end({ step: 'unsure' });
    else setView({ step: 'blocked', message: answer.error, retry: true });
  }, [follow, end]);

  useEffect(() => {
    if (opened.current) return;
    opened.current = true;
    secret.current = takeSecret();
    queueMicrotask(() => (secret.current ? void open() : setView({ step: 'none' })));
  }, [open]);

  // The person's own Bricks, once it is time to pick them
  const picking = view.step === 'pick';
  useEffect(() => {
    if (!picking || mine) return;
    void authenticatedFetch('/api/me/devices')
      .then(async (response) => {
        if (!response.ok) throw new Error('list');
        const list = (await response.json()) as DeviceList;
        setMine(list.bricks);
        setPicked((current) => (current.length || list.bricks.length !== 1 ? current : [list.bricks[0].id]));
      })
      .catch(() => setMineFailed(true));
  }, [picking, mine, mineTry]);

  // While the phone waits for the press on the device
  const waiting = view.step === 'press';
  useEffect(() => {
    if (!waiting) return;
    // An answer that arrives after this step was left says nothing about where the link is now
    let live = true;
    const timer = window.setInterval(() => {
      void post('status', { secret: secret.current }).then((answer) => {
        if (!live) return;
        if (answer.ok) {
          if (answer.data.state !== 'approved') follow(answer.data);
        } else if (answer.code === 'bad_code') end({ step: 'unsure' });
      });
    }, POLL_MS);
    return () => {
      live = false;
      window.clearInterval(timer);
    };
  }, [waiting, follow, end]);

  // Signing in again happens in a window of its own, which hands this page a one-time proof
  const signInWindow = useRef<Window | null>(null);
  useEffect(() => {
    const heard = (event: MessageEvent) => {
      if (event.origin !== window.location.origin || !signInWindow.current || event.source !== signInWindow.current) return;
      const data = event.data as { type?: unknown; proof?: unknown } | null;
      if (data?.type !== 'universe-device-signed-in' || typeof data.proof !== 'string') return;
      signInWindow.current = null;
      void send('/api/me/devices/confirm/finish', { proof: data.proof }).then((answer) => {
        if (answer.ok) void open();
        else setError('That sign-in didn’t count. Try again.');
      });
    };
    window.addEventListener('message', heard);
    return () => window.removeEventListener('message', heard);
  }, [open]);

  const signInAgain = async () => {
    setError(null);
    // Opened inside the tap, because a browser can refuse a window opened after a wait
    const popup = window.open('', 'universe-device-sign-in', 'width=520,height=720');
    if (!popup) {
      setError('Allow the sign-in window to open, then try again.');
      return;
    }
    signInWindow.current = popup;
    const answer = await send<{ url: string }>('/api/me/devices/confirm', { secret: secret.current ?? undefined });
    if (answer.ok) popup.location.replace(answer.data.url);
    else {
      popup.close();
      setError(answer.error);
    }
  };

  const sendDigits = async (event: FormEvent) => {
    event.preventDefault();
    if (busy || code.length !== 6) return;
    setBusy(true);
    setError(null);
    const answer = await post('digits', { secret: secret.current, code });
    setBusy(false);
    if (answer.ok) follow(answer.data);
    else {
      setError(answer.error);
      setCode('');
    }
  };

  const approve = async (event: FormEvent) => {
    event.preventDefault();
    if (busy || picked.length === 0) return;
    setBusy(true);
    setError(null);
    const answer = await post('approve', { secret: secret.current, botIds: picked, name: name.trim(), speech: SPEECH_CONSENT });
    // Turned down because the link is over: its record, when there is one, says how it ended
    const last = !answer.ok && answer.code === 'bad_code' ? await post('status', { secret: secret.current }) : null;
    setBusy(false);
    if (answer.ok) follow(answer.data);
    else if (answer.code === 'sign_in_again') setView({ step: 'sign-in' });
    else if (last?.ok) follow(last.data);
    else if (answer.code === 'bad_code') end({ step: 'unsure' });
    else setError(answer.error);
  };

  const cancel = async () => {
    if (busy) return;
    setBusy(true);
    setError(null);
    const answer = await post('cancel', { secret: secret.current });
    setBusy(false);
    if (answer.ok) {
      // The press on the device came first: say so, and offer to disconnect
      if (answer.data.state === 'linked') end({ step: 'linked', pairing: answer.data, late: true });
      else follow(answer.data);
    } else if (answer.code === 'bad_code') end({ step: 'unsure' });
    else setError(NOT_CANCELLED);
  };

  const disconnect = async (deviceId: string) => {
    if (busy) return;
    setBusy(true);
    setError(null);
    const done = await authenticatedFetch(`/api/me/devices/${deviceId}`, { method: 'DELETE' }).then(
      (response) => response.ok,
      () => false,
    );
    setBusy(false);
    if (done) end({ step: 'disconnected' });
    else setError('We couldn’t disconnect it. Try again.');
  };

  const toggle = (id: string) => setPicked((current) => (current.includes(id) ? current.filter((one) => one !== id) : [...current, id]));

  if (view.step === 'loading') {
    return (
      <div className={styles.page}>
        <LoadingRows label="the link" />
      </div>
    );
  }

  if (view.step === 'digits') {
    return (
      <form className={styles.page} onSubmit={sendDigits} noValidate>
        <div className={styles.head}>
          <h1 className={`${styles.title} orbit-display`}>Link your device</h1>
          <p className={styles.lead}>
            {view.pairing.model}. Started {timeAgo(new Date(view.pairing.startedAt))}.
          </p>
        </div>
        <div>
          <label className={styles.label} htmlFor="device-digits">
            Type the six digits on its screen
          </label>
          <input
            id="device-digits"
            className={styles.digits}
            inputMode="numeric"
            autoComplete="off"
            maxLength={6}
            placeholder="······"
            value={code}
            onChange={(event) => setCode(event.target.value.replace(/\D/g, '').slice(0, 6))}
            aria-invalid={error ? true : undefined}
            aria-describedby={error ? 'device-digits-error' : 'device-warning'}
          />
        </div>
        {error && (
          <p id="device-digits-error" className={styles.error} role="alert">
            {error}
          </p>
        )}
        <div id="device-warning" className={styles.warning}>
          <ShieldAlert size={20} aria-hidden="true" />
          <span>
            <strong>Only continue if this device is in your hand.</strong> Never enter a code someone sent you.
          </span>
        </div>
        <Button type="submit" size="lg" disabled={busy || code.length !== 6}>
          Continue
        </Button>
      </form>
    );
  }

  if (view.step === 'pick') {
    return (
      <form className={styles.page} onSubmit={approve} noValidate>
        <div className={styles.head}>
          <h1 className={`${styles.title} orbit-display`}>Who lives on it?</h1>
          <p className={styles.lead}>Pick one or more of your Bricks. The first one you pick shows first.</p>
        </div>
        {!mine && !mineFailed && <LoadingRows label="your Bricks" />}
        {!mine && mineFailed && (
          <LoadError
            label="your Bricks"
            retry={() => {
              setMineFailed(false);
              setMineTry((tries) => tries + 1);
            }}
          />
        )}
        {mine && mine.length === 0 && <p className={styles.lead}>You don’t have a Brick yet. Make one in Universe, then scan the device again.</p>}
        {mine && mine.length > 0 && (
          <>
            <ul className={styles.list} aria-label="Your Bricks">
              {mine.map((brick) => (
                <li key={brick.id}>
                  <button type="button" className={styles.brick} aria-pressed={picked.includes(brick.id)} onClick={() => toggle(brick.id)}>
                    <BrickFace look={brick.look} />
                    <BrickText brick={brick} />
                    <span className={styles.tick} aria-hidden="true">
                      {picked.includes(brick.id) && <Check size={14} />}
                    </span>
                  </button>
                </li>
              ))}
            </ul>
            <div>
              <label className={styles.label} htmlFor="device-name">
                Name this device
              </label>
              <Input id="device-name" maxLength={NAME_MAX} value={name} onChange={(event) => setName(event.target.value)} />
            </div>
            <div className={styles.warning}>
              <ShieldAlert size={20} aria-hidden="true" />
              <span>
                <strong>
                  {view.pairing.model}, started {timeAgo(new Date(view.pairing.startedAt))}. Only link it if it is in your hand.
                </strong>{' '}
                Anyone holding it sees your name and the Bricks you pick, and can talk to them. That uses your AI and voice allowance, or bills your own keys, and the answers show in your chat. It can’t use Apps, change your Bricks or buy anything.
              </span>
            </div>
          </>
        )}
        {error && (
          <p className={styles.error} role="alert">
            {error}
          </p>
        )}
        <div className={styles.actions}>
          <Button type="submit" size="lg" disabled={busy || picked.length === 0}>
            {picked.length === 0 ? 'Pick at least one' : `Link ${picked.length} ${picked.length === 1 ? 'Brick' : 'Bricks'}`}
          </Button>
          <Button type="button" variant="ghost" onClick={() => void cancel()}>
            Cancel
          </Button>
        </div>
      </form>
    );
  }

  if (view.step === 'press') {
    return (
      <div className={styles.page}>
        <div className={styles.head} role="status">
          <h1 className={`${styles.title} orbit-display`}>Now press Link on the device</h1>
          <p className={styles.lead}>Check that it asks “Link to {view.pairing.shownAs}?”. Nothing is linked until you press.</p>
        </div>
        {error && (
          <p className={styles.error} role="alert">
            {error}
          </p>
        )}
        <div className={styles.actions}>
          <Button type="button" variant="outline" size="lg" disabled={busy} onClick={() => void cancel()}>
            Cancel
          </Button>
        </div>
      </div>
    );
  }

  if (view.step === 'linked') {
    return (
      <div className={styles.page}>
        <div className={styles.done} role="status">
          <CheckCircle2 size={48} aria-hidden="true" />
          <h1 className={`${styles.title} orbit-display`}>
            {view.pairing.deviceName} is {view.late ? 'already linked' : 'linked'}
          </h1>
          <p className={styles.lead}>
            {view.late ? 'The press on the device came before your cancel. Disconnect it if you didn’t mean to link it.' : 'You can disconnect it at any time from Your devices.'}
          </p>
        </div>
        {error && (
          <p className={styles.error} role="alert">
            {error}
          </p>
        )}
        {view.late && view.pairing.deviceId && (
          <Button type="button" variant="destructive" size="lg" disabled={busy} onClick={() => void disconnect(view.pairing.deviceId as string)}>
            Disconnect
          </Button>
        )}
        {/* In this page's place: Back from the device doesn't return to a finished link */}
        <Button type="button" size="lg" onClick={() => replacePage(view.pairing.deviceId ? `/admin/devices#device-${view.pairing.deviceId}` : '/admin/devices')}>
          See device
        </Button>
      </div>
    );
  }

  const [title, text] =
    view.step === 'refused'
      ? ['You said No on the device', 'Nothing was linked.']
      : view.step === 'sign-in'
        ? ['Sign in again to link a device', 'Linking needs a sign-in from the last day. A window opens to sign in, then you carry on here.']
        : view.step === 'none'
          ? ['Link a device', 'Scan the square on a device to link it.']
          : view.step === 'blocked'
            ? ['Can’t link right now', view.message]
            : view.step === 'unsure'
              ? ['We couldn’t confirm this link', UNSURE]
              : view.step === 'disconnected'
                ? ['Disconnected', 'It is no longer linked.']
                : ['Nothing was linked', view.message];
  return (
    <div className={styles.page}>
      <div className={styles.head} role="alert">
        <h1 className={`${styles.title} orbit-display`}>{title}</h1>
        <p className={styles.lead}>{text}</p>
      </div>
      {view.step === 'sign-in' && (
        <>
          {error && (
            <p className={styles.error} role="alert">
              {error}
            </p>
          )}
          <Button type="button" size="lg" onClick={() => void signInAgain()}>
            Sign in again
          </Button>
        </>
      )}
      {view.step === 'blocked' && view.retry && (
        <Button type="button" onClick={() => void open()}>
          Try again
        </Button>
      )}
      <Button asChild variant={view.step === 'unsure' ? 'default' : 'outline'} size="lg">
        <Link href="/admin/devices">Your devices</Link>
      </Button>
    </div>
  );
}
