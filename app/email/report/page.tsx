'use client';

import { useState } from 'react';
import { Textarea } from '@/components/ui/textarea';
import EmailAction from '../email-action';

export default function ReportInvitationPage() {
  const [reason, setReason] = useState('');
  return (
    <EmailAction
      title="Report this invitation"
      text="It is withdrawn, you get no more invitation emails, and the people who run Universe see your report."
      button="Report it"
      done="Thank you. The invitation is withdrawn and we won’t email you again."
      endpoint="/api/email/report"
      body={() => ({ reason: reason.trim() || undefined })}
    >
      <label className="grid gap-1.5 text-sm font-semibold">
        What’s wrong? · optional
        <Textarea rows={3} maxLength={500} value={reason} onChange={(event) => setReason(event.target.value)} />
      </label>
    </EmailAction>
  );
}
