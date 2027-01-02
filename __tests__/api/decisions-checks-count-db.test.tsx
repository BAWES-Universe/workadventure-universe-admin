/** @jest-environment jsdom */

import React from 'react';
import { randomUUID } from 'node:crypto';
import { clearImmediate, setImmediate } from 'node:timers';
import { TextDecoder, TextEncoder } from 'node:util';
import { cleanup, render, screen } from '@testing-library/react';

// The database driver needs these, and the page's environment has neither: they are set before anything that loads it
Object.assign(globalThis, { TextEncoder, TextDecoder, setImmediate, clearImmediate });
/* eslint-disable @typescript-eslint/no-require-imports */
const { ChecksSection } = require('@/app/admin/checks/section') as typeof import('@/app/admin/checks/section');
const { prisma } = require('@/lib/db') as typeof import('@/lib/db');
const { decisionScreen } = require('@/lib/decisions/screen') as typeof import('@/lib/decisions/screen');
/* eslint-enable @typescript-eslint/no-require-imports */

/** The day's unsure count on the Automatic checks page, from real records to the words shown: they hold whatever the model setup is now. */

const fetchMock = jest.fn();
jest.mock('@/lib/client-auth', () => ({ authenticatedFetch: (...args: unknown[]) => fetchMock(...args) }));
jest.mock('@/components/ui/toast', () => ({ useToast: () => ({ addToast: jest.fn() }) }));
jest.mock('next/navigation', () => ({ useRouter: () => ({ push: jest.fn() }), useParams: () => ({}), usePathname: () => '/' }));
jest.mock('@/app/admin/orbit-frame-context', () => ({ ...jest.requireActual('@/app/admin/orbit-frame-context'), useReplacePage: () => jest.fn() }));
jest.mock('@/app/admin/admin-bootstrap-context', () => ({ useIsSuperAdmin: () => true }));

const run = process.env.ROLES_DB_TEST === 'yes' ? describe : describe.skip;
const subjectRef = 'unsure-count-' + randomUUID();
const row = (verdict: string, reasonCode: string, usedFallback = false) => ({ jobId: randomUUID(), slot: 'discover-check', mode: 'live', subjectRef, verdict, reasonCode, usedFallback });

run('the unsure count of the Automatic checks page', () => {
  afterAll(async () => {
    await prisma.decisionLog.deleteMany({ where: { subjectRef } });
    await prisma.$disconnect();
  });
  afterEach(() => {
    cleanup();
    jest.restoreAllMocks();
  });

  it('counts each unsure record once and words it truthfully, with or without a second model now, in English and Arabic', async () => {
    const count = async () => (await decisionScreen()).unsureToday['discover-check']!;
    const before = await count();
    await prisma.decisionLog.createMany({
      data: [
        row('eligible', 'route_unsure'), // listed while unsure
        row('not_listed', 'policy_flag', true), // answered by a second model, not listed
        row('eligible', 'route_unsure', true), // both at once: counted once
        row('not_listed', 'doubt'), // kept off for a doubt
        row('eligible', 'clean'), // sure
        row('not_listed', 'policy_flag'), // sure
      ],
    });
    const real = await decisionScreen();
    const unsure = real.unsureToday['discover-check']!;
    expect(unsure).toBe(before + 4);

    for (const fallback of [undefined, { providerId: 'conn', protocol: 'decisions', model: 'second' }]) {
      const shown = { ...real, slots: real.slots.map((view) => (view.slot === 'discover-check' ? { ...view, live: { providerId: 'conn', model: 'first', fallback, validatedAt: null, validation: null, calibration: null } } : view)) };
      fetchMock.mockResolvedValue({ ok: true, status: 200, json: async () => JSON.parse(JSON.stringify(shown)) });
      for (const [language, words] of [['en', `${unsure} were unsure`], ['ar', `${unsure} غير مؤكدة`]]) {
        jest.spyOn(window.navigator, 'language', 'get').mockReturnValue(language);
        render(<ChecksSection />);
        const line = (await screen.findByTestId('decision-job-community')).textContent;
        expect(line).toContain(words);
        expect(line).not.toMatch(/passed|second model|واجتازت|نموذجك/);
        cleanup();
      }
    }
  });
});
