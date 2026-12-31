'use client';

import { useAdminLanguage } from '../../use-admin-language';

// Every technical limit, as it was on the Universe AI page: replies, files, computers, shared Apps, payments and voice.

import { PageHeader } from '../../components/ds';
import { UniverseAiLimits } from '../../components/limits';

export default function SafetyLimitsPage() {
  const { ar, dir, lang } = useAdminLanguage();
  return (
    <div dir={dir} lang={lang} className="grid min-w-0 gap-5" data-testid="safety-limits-page">
      <PageHeader kind="provider" title={ar ? 'حدود الأمان' : 'Safety limits'} context={<span className="text-sm text-muted-foreground">{ar ? 'القيم الشائعة مضبوطة مسبقًا، ونادرًا ما يحتاج أحد إلى تغييرها. اضغط على أي حد لتعديله.' : 'Set to common values, so most people never change them. Tap one to change it.'}</span>} />
      <UniverseAiLimits />
    </div>
  );
}
