'use client';

// Every technical limit, as it was on the Universe AI page: replies, files, computers, shared Apps, payments and voice.

import { PageHeader } from '../../components/ds';
import { UniverseAiLimits } from '../../components/limits';

export default function SafetyLimitsPage() {
  return (
    <div className="grid min-w-0 gap-5" data-testid="safety-limits-page">
      <PageHeader kind="provider" title="Safety limits" context={<span className="text-sm text-muted-foreground">Set to common values, so most people never change them. Tap one to change it.</span>} />
      <UniverseAiLimits />
    </div>
  );
}
