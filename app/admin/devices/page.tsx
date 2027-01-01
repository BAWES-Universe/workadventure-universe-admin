'use client';

import { FormEvent, useCallback, useEffect, useRef, useState } from 'react';
import { Pencil } from 'lucide-react';
import { Button } from '@/components/ui/button';
import { Input } from '@/components/ui/input';
import { Switch } from '@/components/ui/switch';
import { authenticatedFetch } from '@/lib/client-auth';
import type { DeviceList } from '@/lib/brick-device/devices';
import { NAME_MAX } from '@/lib/brick-device/values';
import { EmptyCard, LoadError, LoadingRows } from '../components/ds';
import { BrickFace, BrickText } from './brick-face';
import { seenText } from './seen';
import styles from './devices.module.css';

type Device = DeviceList['devices'][number];
type Brick = DeviceList['bricks'][number];
/** How often the list is read while a disconnected device has yet to erase its apps. */
const ERASING_READ_MS = 30_000;

/** Your devices: each one's name, whether it is on, which of your Bricks live on it, and Disconnect. */
export default function DevicesPage() {
  const [list, setList] = useState<DeviceList | null>(null);
  const [failed, setFailed] = useState(false);
  const [message, setMessage] = useState<string | null>(null);

  // The newest read of the list. An older one that answers late is dropped, and whoever waited for it waits for this.
  const reads = useRef(0);
  const newest = useRef<Promise<void>>(Promise.resolve());
  const reload = useCallback((signal?: AbortSignal): Promise<void> => {
    const read = ++reads.current;
    newest.current = authenticatedFetch('/api/me/devices', { signal })
      .then(async (response) => {
        if (!response.ok) throw new Error('list');
        const next = (await response.json()) as DeviceList;
        if (read !== reads.current) return newest.current;
        setList(next);
        setFailed(false);
      })
      .catch(() => {
        if (read !== reads.current) return newest.current;
        if (!signal?.aborted) setFailed(true);
      });
    return newest.current;
  }, []);
  useEffect(() => {
    const controller = new AbortController();
    void reload(controller.signal);
    return () => controller.abort();
  }, [reload]);

  // A disconnected device erases its apps when it next goes online: read again until it has, so the line about it goes
  const erasing = !!list?.erasing?.length;
  useEffect(() => {
    if (!erasing) return;
    const again = () => void reload();
    const timer = window.setInterval(again, ERASING_READ_MS);
    window.addEventListener('focus', again);
    return () => {
      window.clearInterval(timer);
      window.removeEventListener('focus', again);
    };
  }, [erasing, reload]);

  // A link straight to one device (from the notice): bring it into view once it is drawn
  const drawn = list !== null;
  useEffect(() => {
    if (drawn && window.location.hash) document.getElementById(window.location.hash.slice(1))?.scrollIntoView();
  }, [drawn]);

  const act = useCallback(
    async (id: string, init: RequestInit): Promise<boolean> => {
      setMessage(null);
      try {
        const response = await authenticatedFetch(`/api/me/devices/${encodeURIComponent(id)}`, init);
        if (!response.ok) {
          const data = await response.json().catch(() => ({}));
          setMessage(typeof data.error === 'string' ? data.error : 'That didn’t work. Try again.');
        }
        // The switches send the whole set, so they stay held until it shows what was just saved
        await reload();
        return response.ok;
      } catch {
        setMessage('You seem to be offline. Try again.');
        // It may have been saved with the answer lost: read before anything is changed again
        await reload();
        return false;
      }
    },
    [reload],
  );

  return (
    <div className={styles.page}>
      <h1 className={`${styles.title} orbit-display`}>Your devices</h1>
      {message && (
        <p className={styles.error} role="alert">
          {message}
        </p>
      )}
      {failed && <LoadError label="your devices" retry={() => void reload()} />}
      {!list && !failed && <LoadingRows label="your devices" />}
      {list && list.devices.length === 0 && (
        <EmptyCard kind="bot" title="No devices linked" text={list.canLink ? 'Scan the square on a device to link it.' : 'Linking a device isn’t available on this account yet.'} />
      )}
      {list?.devices.map((device) => (
        <DeviceCard key={device.id} device={device} bricks={list.bricks} act={act} stale={failed} />
      ))}
      {list?.erasing?.map((device) => (
        <p key={device.id} className={styles.hint}>
          {device.name}: Disconnected. Its apps are erased the next time it goes online.
        </p>
      ))}
    </div>
  );
}

/** `stale`: the list could not be read again, so what is on the device may not be what is shown. */
function DeviceCard({ device, bricks, act, stale }: { device: Device; bricks: Brick[]; act: (id: string, init: RequestInit) => Promise<boolean>; stale: boolean }) {
  const [renaming, setRenaming] = useState(false);
  const [name, setName] = useState(device.name);
  const [asked, setAsked] = useState(false);
  const [busy, setBusy] = useState(false);
  // The ones on it first, in their order; then the rest of yours
  const on = device.botIds.flatMap((id) => bricks.filter((brick) => brick.id === id));
  const rows = [...on, ...bricks.filter((brick) => !device.botIds.includes(brick.id))];

  const change = async (body: { name?: string; botIds?: string[] }) => {
    setBusy(true);
    const done = await act(device.id, { method: 'PATCH', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body) });
    setBusy(false);
    return done;
  };

  const rename = async (event: FormEvent) => {
    event.preventDefault();
    if (name.trim() && (await change({ name: name.trim() }))) setRenaming(false);
  };

  return (
    <section id={`device-${device.id}`} className={styles.device} aria-labelledby={`device-${device.id}-name`}>
      <div className={styles.deviceHead}>
        {renaming ? (
          <form className={styles.rename} onSubmit={rename}>
            <Input aria-label="Device name" maxLength={NAME_MAX} value={name} onChange={(event) => setName(event.target.value)} autoFocus />
            <Button type="submit" disabled={busy || !name.trim()}>
              Save
            </Button>
            <Button
              type="button"
              variant="ghost"
              onClick={() => {
                setRenaming(false);
                setName(device.name);
              }}
            >
              Cancel
            </Button>
          </form>
        ) : (
          <div className={styles.nameRow}>
            <h2 id={`device-${device.id}-name`} className="orbit-display">
              {device.name}
            </h2>
            <Button type="button" variant="ghost" size="icon" aria-label={`Rename ${device.name}`} onClick={() => setRenaming(true)}>
              <Pencil size={16} aria-hidden="true" />
            </Button>
          </div>
        )}
        <p className={styles.status}>
          {device.onNow ? (
            <span>
              <i className={styles.dot} aria-hidden="true" />
              On now
            </span>
          ) : (
            <span>{seenText(device.lastSeenAt)}</span>
          )}
          <span>{device.model}</span>
        </p>
      </div>

      <h3 className={styles.subtitle}>Bricks on it</h3>
      <ul className={styles.list}>
        {rows.map((brick) => {
          const isOn = device.botIds.includes(brick.id);
          // One Brick has to stay: to empty the device, disconnect it
          const last = isOn && on.length === 1;
          return (
            <li key={brick.id} className={styles.brick}>
              <BrickFace look={brick.look} />
              <BrickText brick={brick} />
              <Switch
                checked={isOn}
                disabled={busy || stale || last}
                aria-label={`${brick.name} on this device`}
                onCheckedChange={(checked) => void change({ botIds: checked ? [...device.botIds, brick.id] : device.botIds.filter((id) => id !== brick.id) })}
              />
            </li>
          );
        })}
      </ul>
      <p className={styles.hint}>One Brick stays on. A Brick’s name and colour are changed on the Brick itself, in Universe.</p>

      {asked ? (
        <div className={styles.confirm} role="group" aria-label={`Disconnect ${device.name}`}>
          <p className={styles.lead}>It stops reaching your Bricks at once. To use it again, link it again.</p>
          <div className={styles.confirmButtons}>
            <Button
              type="button"
              variant="destructive"
              disabled={busy}
              onClick={async () => {
                setBusy(true);
                await act(device.id, { method: 'DELETE' });
                setBusy(false);
              }}
            >
              Yes, disconnect it
            </Button>
            <Button type="button" variant="ghost" onClick={() => setAsked(false)}>
              Keep it
            </Button>
          </div>
        </div>
      ) : (
        <Button type="button" variant="destructive" onClick={() => setAsked(true)}>
          Disconnect
        </Button>
      )}
    </section>
  );
}
