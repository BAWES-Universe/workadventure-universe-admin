'use client';

import { useEffect, useState } from 'react';
import { authenticatedFetch } from '@/lib/client-auth';
import type { DeviceList } from '@/lib/brick-device/devices';
import { seenText } from '../devices/seen';
import { EmptyCard, EntityRow, SectionHeader, StatLine } from './ds';

/**
 * Your devices on You. Shown only to someone who has a device or may link one (see lib/brick-device/allowed.ts), so
 * You is unchanged for everyone else.
 */
export function YourDevices() {
  const [list, setList] = useState<DeviceList | null>(null);
  useEffect(() => {
    const controller = new AbortController();
    void authenticatedFetch('/api/me/devices', { signal: controller.signal })
      .then(async (response) => {
        if (!response.ok) return;
        const data = (await response.json()) as DeviceList;
        if (Array.isArray(data?.devices)) setList(data);
      })
      .catch(() => {
        /* You shows without it */
      });
    return () => controller.abort();
  }, []);

  if (!list || (list.devices.length === 0 && !list.canLink)) return null;
  return (
    <section aria-labelledby="your-devices">
      <SectionHeader id="your-devices" title="Your devices" count={list.devices.length} />
      {list.devices.length === 0 ? (
        <EmptyCard kind="bot" title="No devices linked" text="Scan the square on a device to link it." />
      ) : (
        list.devices.map((device) => (
          <EntityRow
            key={device.id}
            kind="bot"
            chevron
            href={`/admin/devices#device-${device.id}`}
            title={device.name}
            context={<StatLine items={[device.onNow ? 'On now' : seenText(device.lastSeenAt)]} />}
          />
        ))
      )}
    </section>
  );
}
