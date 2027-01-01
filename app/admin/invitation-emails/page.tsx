'use client';

import { useArabic } from '@/app/admin/hooks/use-arabic';

import { useCallback, useEffect, useState, type FormEvent } from 'react';
import { Mail } from 'lucide-react';
import { authenticatedFetch } from '@/lib/client-auth';
import { timeAgo } from '@/lib/time-ago';
import { Button } from '@/components/ui/button';
import { Input } from '@/components/ui/input';
import { Label } from '@/components/ui/label';
import { useToast } from '@/components/ui/toast';
import { LoadError, LoadingRows, PageHeader, SectionHeader } from '../components/ds';

interface Report {
  id: string;
  reportedAt: string;
  reportReason: string | null;
  message: string | null;
  universe: { id: string; name: string };
  invitedBy: { id: string; name: string | null };
}

interface Settings {
  from: string | null;
  expiryDays: number;
  perInviterPerDay: number;
  perUniversePerDay: number;
  perAddressPerDay: number;
  hasApiKey: boolean;
  hasWebhookSecret: boolean;
  signInConfirms: boolean;
  webhookUrl: string;
  reports: Report[];
}

const NUMBERS = [
  { key: 'expiryDays', label: 'Invitations expire after (days)', hint: '7 to 30.', arLabel: 'تنتهي صلاحية الدعوات بعد (بالأيام)', arHint: 'من 7 إلى 30.', min: 7, max: 30 },
  { key: 'perInviterPerDay', label: 'Emails one person can send a day', hint: 'Sending again counts too.', arLabel: 'عدد الرسائل التي يمكن لشخص إرسالها يوميًا', arHint: 'يشمل ذلك إعادة الإرسال.', min: 1, max: 100000 },
  { key: 'perUniversePerDay', label: 'Emails one universe can send a day', hint: 'Everyone in it together.', arLabel: 'عدد الرسائل التي يمكن لعالم Universe إرسالها يوميًا', arHint: 'لجميع أفراده معًا.', min: 1, max: 100000 },
  { key: 'perAddressPerDay', label: 'Emails one address can get a day', hint: 'From all universes together.', arLabel: 'عدد الرسائل التي يمكن لعنوان واحد تلقيها يوميًا', arHint: 'من كل العوالم معًا.', min: 1, max: 100000 },
] as const;

type Draft = Record<(typeof NUMBERS)[number]['key'] | 'from' | 'apiKey' | 'webhookSecret', string>;

const draftOf = (settings: Settings): Draft => ({
  from: settings.from ?? '',
  apiKey: '',
  webhookSecret: '',
  expiryDays: String(settings.expiryDays),
  perInviterPerDay: String(settings.perInviterPerDay),
  perUniversePerDay: String(settings.perUniversePerDay),
  perAddressPerDay: String(settings.perAddressPerDay),
});

/** Super admin: what invitation emails are sent with, how many, and what people reported. */
export default function InvitationEmailsPage() {
  const ar = useArabic();
  const { addToast } = useToast();
  const [settings, setSettings] = useState<Settings | null>(null);
  const [draft, setDraft] = useState<Draft | null>(null);
  const [failed, setFailed] = useState(false);
  const [busy, setBusy] = useState<'save' | 'test' | null>(null);
  const [error, setError] = useState<string | null>(null);

  const load = useCallback(() => {
    setFailed(false);
    authenticatedFetch('/api/admin/invitation-emails')
      .then(async (response) => {
        if (!response.ok) throw new Error();
        const body = (await response.json()) as Settings;
        setSettings(body);
        setDraft(draftOf(body));
      })
      .catch(() => setFailed(true));
  }, []);
  useEffect(load, [load]);

  if (failed) return <LoadError arabic={ar} label={ar ? 'رسائل الدعوة' : 'invitation emails'} retry={load} />;
  if (!settings || !draft) return <LoadingRows arabic={ar} label={ar ? 'رسائل الدعوة' : 'invitation emails'} rows={4} />;

  const set = (key: keyof Draft) => (value: string) => setDraft({ ...draft, [key]: value });

  async function save(event: FormEvent) {
    event.preventDefault();
    if (!draft || busy) return;
    setBusy('save');
    setError(null);
    const change = {
      // Left empty, a saved key stays
      ...(draft.apiKey.trim() ? { apiKey: draft.apiKey.trim() } : {}),
      ...(draft.webhookSecret.trim() ? { webhookSecret: draft.webhookSecret.trim() } : {}),
      ...(draft.from.trim() ? { from: draft.from.trim() } : {}),
      ...Object.fromEntries(NUMBERS.map(({ key }) => [key, Number(draft[key])])),
    };
    try {
      const response = await authenticatedFetch('/api/admin/invitation-emails', {
        method: 'PUT',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify(change),
      });
      const body = await response.json();
      if (!response.ok) throw new Error(body?.details?.[0]?.message ?? body?.error ?? (ar ? 'تعذّر الحفظ.' : 'Couldn’t save.'));
      setSettings(body as Settings);
      setDraft(draftOf(body as Settings));
      addToast({ description: (ar ? 'تم الحفظ.' : 'Saved.'), variant: 'success' });
    } catch (cause) {
      setError(cause instanceof Error ? cause.message : (ar ? 'تعذّر الحفظ.' : 'Couldn’t save.'));
    } finally {
      setBusy(null);
    }
  }

  async function test() {
    if (busy) return;
    setBusy('test');
    setError(null);
    try {
      const response = await authenticatedFetch('/api/admin/invitation-emails/test', { method: 'POST' });
      const body = await response.json();
      if (!response.ok) throw new Error(body?.error ?? (ar ? 'لم تُرسل الرسالة.' : 'Not sent.'));
      addToast({ description: (ar ? `أُرسلت رسالة تجريبية إلى ${body.to}.` : `Test email sent to ${body.to}.`), variant: 'success' });
    } catch (cause) {
      setError(cause instanceof Error ? cause.message : (ar ? 'لم تُرسل الرسالة.' : 'Not sent.'));
    } finally {
      setBusy(null);
    }
  }

  const ready = settings.hasApiKey && !!settings.from;

  return (
    <div dir={ar ? 'rtl' : 'ltr'} className="space-y-6"  data-testid="invitation-emails">
      <PageHeader
        icon={<Mail className="h-6 w-6" aria-hidden="true" />}
        title={ar ? 'رسائل الدعوة' : 'Invitation emails'}
        context={
          <span className="text-sm text-muted-foreground">
            {!ready
              ? (ar ? 'احفظ المفتاح وعنوان الإرسال ليتمكن الأشخاص من إرسال دعوات بالبريد الإلكتروني.' : 'Save a key and a sending address to let people invite by email.')
              : settings.signInConfirms
                ? (ar ? 'يمكن إرسال الدعوات بالبريد الإلكتروني.' : 'People can be invited by email.')
                : (ar ? 'تم الحفظ. يبدأ إرسال الدعوات عندما تؤكد خدمة تسجيل الدخول التحقق من عنوان بريد إلكتروني (email_verified) ليتمكن الأشخاص من قبولها.' : 'Saved. Inviting by email starts once sign-in says it has checked an address (email_verified), so that people can accept.')}
          </span>
        }
      />

      <form onSubmit={save} className="grid gap-4 rounded-[18px] border bg-card p-5">
        <div className="grid gap-1.5">
          <Label htmlFor="apiKey">{ar ? 'مفتاح Resend' : 'Resend key'}</Label>
          <Input id="apiKey" type="password" autoComplete="off" className="h-11" value={draft.apiKey} onChange={(event) => set('apiKey')(event.target.value)} placeholder={settings.hasApiKey ? (ar ? 'محفوظ. اكتب لاستبداله.' : 'Saved. Type to replace it.') : 're_…'} />
        </div>
        <div className="grid gap-1.5">
          <Label htmlFor="from">{ar ? 'عنوان الإرسال' : 'Sending address'}</Label>
          <Input id="from" className="h-11" value={draft.from} onChange={(event) => set('from')(event.target.value)} placeholder="Universe <invites@example.com>" />
          <p className="text-[13px] text-muted-foreground">{ar ? 'يجب التحقق من النطاق في Resend.' : 'Its domain has to be verified in Resend.'}</p>
        </div>
        {NUMBERS.map(({ key, label, hint, arLabel, arHint, min, max }) => (
          <div key={key} className="grid gap-1.5">
            <Label htmlFor={key}>{ar ? arLabel : label}</Label>
            <Input id={key} type="number" inputMode="numeric" required min={min} max={max} className="h-11" value={draft[key]} onChange={(event) => set(key)(event.target.value)} />
            <p className="text-[13px] text-muted-foreground">{ar ? arHint : hint}</p>
          </div>
        ))}
        <div className="grid gap-1.5">
          <Label htmlFor="webhookSecret">{ar ? 'سر توقيع إشعارات الويب · اختياري' : 'Webhook signing secret · optional'}</Label>
          <Input id="webhookSecret" type="password" autoComplete="off" className="h-11" value={draft.webhookSecret} onChange={(event) => set('webhookSecret')(event.target.value)} placeholder={settings.hasWebhookSecret ? (ar ? 'محفوظ. اكتب لاستبداله.' : 'Saved. Type to replace it.') : 'whsec_…'} />
          <p className="break-all text-[13px] text-muted-foreground">
            {ar ? `يعرض الرسائل المرتدة في الدعوة. أضف في Resend إشعار ويب إلى ${settings.webhookUrl} لحالات الارتداد والفشل والشكوى.` : `Shows bounced emails on the invitation. In Resend, add a webhook to ${settings.webhookUrl} for bounced, failed and complained.`}
          </p>
        </div>
        {error && <p role="alert" className="text-sm text-destructive">{error}</p>}
        <div className="flex flex-wrap justify-end gap-2">
          <Button type="button" variant="outline" className="h-11 px-5" disabled={!ready || busy !== null} onClick={() => void test()}>
            {busy === 'test' ? (ar ? 'جارٍ الإرسال…' : 'Sending…') : (ar ? 'أرسل لي رسالة تجريبية' : 'Send me a test email')}
          </Button>
          <Button type="submit" className="h-11 px-6" disabled={busy !== null}>
            {busy === 'save' ? (ar ? 'جارٍ الحفظ…' : 'Saving…') : (ar ? 'حفظ' : 'Save')}
          </Button>
        </div>
      </form>

      {settings.reports.length > 0 && (
        <section aria-labelledby="reported" className="space-y-3">
          <SectionHeader id="reported" title={ar ? 'الدعوات المبلّغ عنها' : 'Reported invitations'} count={settings.reports.length} />
          <ul className="grid gap-2">
            {settings.reports.map((report) => (
              <li key={report.id} className="grid gap-1 rounded-[18px] border bg-card p-4 text-sm">
                <strong>
                  {report.invitedBy.name || (ar ? 'شخص ما' : 'Someone')} · {report.universe.name}
                </strong>
                <span className="text-muted-foreground">{ar ? `تاريخ البلاغ ${new Date(report.reportedAt).toLocaleDateString('ar-SA-u-ca-gregory')}` : `Reported ${timeAgo(new Date(report.reportedAt))}`}</span>
                {report.message && <span>{ar ? 'الرسالة' : 'Their message'}: “{report.message}”</span>}
                {report.reportReason && <span>{ar ? 'السبب' : 'Why'}: “{report.reportReason}”</span>}
              </li>
            ))}
          </ul>
        </section>
      )}
    </div>
  );
}
