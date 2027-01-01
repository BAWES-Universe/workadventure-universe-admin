'use client';

import { useArabic } from '@/app/admin/hooks/use-arabic';

import { useState } from 'react';
import { Textarea } from '@/components/ui/textarea';
import EmailAction from '../email-action';

export default function ReportInvitationPage() {
  const ar = useArabic();
  const [reason, setReason] = useState('');
  return (
    <EmailAction
      title={ar ? 'الإبلاغ عن هذه الدعوة' : 'Report this invitation'}
      text={ar ? 'سنسحب الدعوة ونوقف إرسال الدعوات إلى بريدك الإلكتروني، وسيطّلع فريق Universe على بلاغك.' : 'It is withdrawn, you get no more invitation emails, and the people who run Universe see your report.'}
      button={ar ? 'إرسال البلاغ' : 'Report it'}
      done={ar ? 'شكرًا لك. سحبنا الدعوة ولن نراسلك مرة أخرى.' : 'Thank you. The invitation is withdrawn and we won’t email you again.'}
      endpoint="/api/email/report"
      body={() => ({ reason: reason.trim() || undefined })}
    >
      <label className="grid gap-1.5 text-sm font-semibold">
        {ar ? 'ما المشكلة؟ · اختياري' : 'What’s wrong? · optional'}
        <Textarea rows={3} maxLength={500} value={reason} onChange={(event) => setReason(event.target.value)} />
      </label>
    </EmailAction>
  );
}
