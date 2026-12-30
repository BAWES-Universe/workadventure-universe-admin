'use client';

import EmailAction from '../email-action';

export default function StopEmailsPage() {
  return (
    <EmailAction
      title="Don’t email me again"
      text="No more invitation emails will be sent to your address."
      button="Stop these emails"
      done="Done. You won’t get invitation emails at this address again."
      endpoint="/api/email/stop"
    />
  );
}
