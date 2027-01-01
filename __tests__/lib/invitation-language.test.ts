import { invitationEmail } from '@/lib/email-invitation-words';

it.each([
  [true, 'ar-SA', 'rtl', 'عرض الدعوة', 'لا تراسلني مرة أخرى', 'الإبلاغ عن هذه الدعوة'],
  [false, 'en-US', 'ltr', 'View invitation', 'Don’t email me again', 'Report this invitation'],
] as const)('renders %s invitation links in %s', (arabic, lang, dir, view, stop, report) => {
  const input = {
    arabic, inviter: 'Noor', universe: 'Studio', message: null, email: 'member@example.com',
    viewUrl: 'https://example.com/view', optOutUrl: 'https://example.com/stop',
    reportUrl: 'https://example.com/report', expiresAt: new Date('2027-01-15T00:00:00Z'),
  };
  const { html, text } = invitationEmail(input);
  expect(html).toContain(`lang="${lang}" dir="${dir}"`);
  for (const [label, href] of [[view, input.viewUrl], [stop, input.optOutUrl], [report, input.reportUrl]]) {
    expect(html).toContain(`href="${href}"`);
    expect(html).toContain(`>${label}</a>`);
    expect(text).toContain(`${label}: ${href}`);
  }
});
