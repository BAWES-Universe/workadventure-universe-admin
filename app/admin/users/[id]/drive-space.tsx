'use client';

// One person's Drive space (approved item 28): what they use, and how a super admin gives them more. Their "Get more" shows here
// until an amount is given. Without one, they have the amount for everyone (Limits), or none at all.

import { useCallback, useEffect, useState } from 'react';
import { Loader2 } from 'lucide-react';
import { Button } from '@/components/ui/button';
import { Input } from '@/components/ui/input';
import { useToast } from '@/components/ui/toast';
import { LoadError, StatLine } from '../../components/ds';
import { day } from '@/lib/costs-words';

type Drive = { personGb: number | null; serverGb: number | null; usedBytes: number; askedAt: string | null };

const used = (bytes: number) => (bytes >= 1024 ** 3 ? `${(bytes / 1024 ** 3).toFixed(1)} GB used` : `${Math.round(bytes / 1024 ** 2)} MB used`);

export function DriveSpace({ userId, name }: { userId: string; name: string }) {
  const { addToast } = useToast();
  const [drive, setDrive] = useState<Drive | null>(null);
  const [failed, setFailed] = useState(false);
  const [typed, setTyped] = useState('');
  const [saving, setSaving] = useState(false);

  const load = useCallback(async () => {
    try {
      const { authenticatedFetch } = await import('@/lib/client-auth');
      const response = await authenticatedFetch(`/api/admin/users/${encodeURIComponent(userId)}/drive`);
      if (!response.ok) throw new Error('load');
      setDrive((await response.json()) as Drive);
      setFailed(false);
    } catch {
      setFailed(true);
    }
  }, [userId]);

  useEffect(() => {
    load();
  }, [load]);

  async function save(gb: number | null) {
    setSaving(true);
    try {
      const { authenticatedFetch } = await import('@/lib/client-auth');
      const response = await authenticatedFetch(`/api/admin/users/${encodeURIComponent(userId)}/drive`, { method: 'PUT', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ gb }) });
      const data = (await response.json().catch(() => null)) as (Drive & { error?: string }) | null;
      if (!response.ok || !data) return addToast({ description: data?.error || 'That didn’t save. Try again.', variant: 'error' });
      setDrive(data);
      setTyped('');
    } catch {
      addToast({ description: 'That didn’t save. Check your connection and try again.', variant: 'error' });
    } finally {
      setSaving(false);
    }
  }

  if (failed) return <LoadError label={`${name}’s Drive`} retry={load} />;
  if (!drive) return null;

  const gb = /^\d{1,6}$/.test(typed.trim()) ? Number(typed.trim()) : 0;
  const room = drive.personGb !== null ? `${drive.personGb.toLocaleString('en')} GB, given to them` : drive.serverGb !== null ? `${drive.serverGb.toLocaleString('en')} GB, like everyone` : 'No limit';

  return (
    <div className="grid min-w-0 gap-3" data-testid="drive-space">
      <div className="grid gap-0.5">
        <h2 className="text-sm font-semibold">Drive</h2>
        <StatLine items={[used(drive.usedBytes), room]} />
      </div>
      {drive.askedAt && (
        <div className="grid min-w-0 gap-0.5 rounded-[14px] border bg-card px-[14px] py-3" data-testid="drive-space-asked">
          <strong className="text-sm font-semibold">{name} asked for more Drive space</strong>
          <span className="text-xs text-muted-foreground">{day(drive.askedAt)}</span>
        </div>
      )}
      <div className="flex min-w-0 flex-wrap items-center gap-2">
        <Input inputMode="numeric" value={typed} onChange={(event) => setTyped(event.target.value)} className="h-11 w-28" aria-label={`Drive space for ${name}, in GB`} />
        <span className="text-sm text-muted-foreground">GB</span>
        <Button className="h-11 px-5" disabled={gb < 1 || saving} onClick={() => save(gb)}>
          {saving && <Loader2 size={16} className="animate-spin" aria-hidden="true" />}
          Give this much
        </Button>
        {drive.personGb !== null && (
          <Button variant="outline" className="h-11 px-5" disabled={saving} onClick={() => save(null)}>
            Back to everyone’s
          </Button>
        )}
      </div>
    </div>
  );
}
