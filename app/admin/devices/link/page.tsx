'use client';

import Link from 'next/link';
import { FormEvent, useCallback, useEffect, useRef, useState } from 'react';
import { Check, CheckCircle2, ShieldAlert } from 'lucide-react';
import { Button } from '@/components/ui/button';
import { Input } from '@/components/ui/input';
import { authenticatedFetch } from '@/lib/client-auth';
import type { DeviceList } from '@/lib/brick-device/devices';
import { DEFAULT_DEVICE_NAME, NAME_MAX } from '@/lib/brick-device/values';
import { timeAgo } from '@/lib/time-ago';
import { LoadingRows } from '../../components/ds';
import { useOrbitFrame } from '../../orbit-frame-context';
import { BrickFace } from '../brick-face';
import styles from '../devices.module.css';

/**
 * Linking a device to your Bricks, after its square was scanned. The secret of this one link arrives after the # of the
 * address; it is taken out of the address at once, kept in this tab only until the link ends, and only ever sent in a
 * request's body.
 */
const KEPT = 'orbit_device_link';
const POLL_MS = 3_000;

interface Pairing {
  state: 'open' | 'claimed' | 'approved' | 'linked' | 'refused';
  model: string;
  startedAt: string;
  expiresAt: string;
  deviceName: string | null;
  botIds: string[];
  deviceId: string | null;
}

type Step =
  | { step: 'loading' }
  | { step: 'none' }
  | { step: 'ended'; message: string }
  | { step: 'blocked'; message: string; retry?: boolean }
  | { step: 'digits'; pairing: Pairing }
  | { step: 'pick'; pairing: Pairing }
  | { step: 'press'; pairing: Pairing }
  | { step: 'sign-in' }
  | { step: 'linked'; pairing: Pairing }
  | { step: 'refused' };

const EXPIRED = 'That ran out. Scan the square on the device again.';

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

async function post(path: string, body: unknown): Promise<{ ok: true; data: Pairing } | { ok: false; status: number; error: string; code?: string }> {
  try {
    const response = await authenticatedFetch(`/api/me/devices/pairing/${path}`, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body) });
    const data = await response.json().catch(() => ({}));
    if (response.ok) return { ok: true, data: data as Pairing };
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
    else if (answer.code === 'not_allowed') end({ step: 'blocked', message: answer.error });
    else if (answer.code === 'bad_code') end({ step: 'ended', message: answer.error });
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
      .catch(() => setError('We couldn’t load your Bricks. Try again.'));
  }, [picking, mine]);

  // While the phone waits for the press on the device
  const waiting = view.step === 'press';
  useEffect(() => {
    if (!waiting) return;
    const timer = window.setInterval(() => {
      void post('status', { secret: secret.current }).then((answer) => {
        if (answer.ok) {
          if (answer.data.state !== 'approved') follow(answer.data);
        } else if (answer.code === 'bad_code') end({ step: 'ended', message: EXPIRED });
      });
    }, POLL_MS);
    return () => window.clearInterval(timer);
  }, [waiting, follow, end]);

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
    const answer = await post('approve', { secret: secret.current, botIds: picked, name: name.trim() });
    setBusy(false);
    if (answer.ok) follow(answer.data);
    else if (answer.code === 'sign_in_again') end({ step: 'sign-in' });
    else if (answer.code === 'bad_code') end({ step: 'ended', message: EXPIRED });
    else setError(answer.error);
  };

  const cancel = async () => {
    await post('cancel', { secret: secret.current });
    end({ step: 'ended', message: 'Stopped. Nothing was linked.' });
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
        {!mine && !error && <LoadingRows label="your Bricks" />}
        {mine && mine.length === 0 && <p className={styles.lead}>You don’t have a Brick yet. Make one in Universe, then scan the device again.</p>}
        {mine && mine.length > 0 && (
          <>
            <ul className={styles.list} aria-label="Your Bricks">
              {mine.map((brick) => (
                <li key={brick.id}>
                  <button type="button" className={styles.brick} aria-pressed={picked.includes(brick.id)} onClick={() => toggle(brick.id)}>
                    <BrickFace look={brick.look} />
                    <span className={styles.brickText}>
                      <strong>{brick.name}</strong>
                      {brick.description && <span>{brick.description}</span>}
                    </span>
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
          <p className={styles.lead}>Check that it shows your name. Nothing is linked until you press.</p>
        </div>
        <div className={styles.actions}>
          <Button type="button" variant="outline" size="lg" onClick={() => void cancel()}>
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
          <h1 className={`${styles.title} orbit-display`}>{view.pairing.deviceName} is linked</h1>
          <p className={styles.lead}>You can disconnect it at any time from Your devices.</p>
        </div>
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
        ? ['Sign in again to link a device', 'It has been more than a day since you signed in. Sign out of Universe, sign in again, then scan the device’s square once more.']
        : view.step === 'none'
          ? ['Link a device', 'Scan the square on a device to link it.']
          : view.step === 'blocked'
            ? ['Can’t link right now', view.message]
            : ['Nothing was linked', view.message];
  return (
    <div className={styles.page}>
      <div className={styles.head} role="alert">
        <h1 className={`${styles.title} orbit-display`}>{title}</h1>
        <p className={styles.lead}>{text}</p>
      </div>
      {view.step === 'blocked' && view.retry && (
        <Button type="button" onClick={() => void open()}>
          Try again
        </Button>
      )}
      <Button asChild variant="outline" size="lg">
        <Link href="/admin/devices">Your devices</Link>
      </Button>
    </div>
  );
}
