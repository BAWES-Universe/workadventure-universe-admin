'use client';

import { useArabic } from '@/app/admin/hooks/use-arabic';

import EmailAction from '../email-action';

export default function StopEmailsPage() {
  const ar = useArabic();
  return (
    <EmailAction
      title={ar ? 'لا تراسلني مرة أخرى' : 'Don’t email me again'}
      text={ar ? 'لن نرسل المزيد من الدعوات إلى بريدك الإلكتروني.' : 'No more invitation emails will be sent to your address.'}
      button={ar ? 'إيقاف هذه الرسائل' : 'Stop these emails'}
      done={ar ? 'تم. لن تتلقى دعوات على هذا البريد الإلكتروني مرة أخرى.' : 'Done. You won’t get invitation emails at this address again.'}
      endpoint="/api/email/stop"
    />
  );
}
