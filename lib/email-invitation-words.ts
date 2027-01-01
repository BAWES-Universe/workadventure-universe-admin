/**
 * The invitation email, worded as the approved picture. Names and the message are the inviter's own words: they are
 * escaped, and broken so that mail apps don't turn an address inside them into a link.
 */

/** A zero-width space after dots, colons and @ inside a word: it reads the same and no longer links. */
export const unlinked = (value: string) => value.replace(/([.:@])(?=[^\s.:@])/g, '$1\u200b');

const oneLine = (value: string) => value.replace(/\s+/g, ' ').trim();

const escapeHtml = (value: string) =>
  value.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;').replace(/'/g, '&#39;');

const longDate = (date: Date, ar: boolean) => date.toLocaleDateString(ar ? 'ar-SA-u-ca-gregory' : 'en-GB', { day: 'numeric', month: 'long', year: 'numeric', timeZone: 'UTC' });

export interface InvitationEmailInput {
  arabic?: boolean;
  inviter: string | null;
  universe: string;
  message: string | null;
  email: string;
  expiresAt: Date;
  viewUrl: string;
  optOutUrl: string;
  reportUrl: string;
}

export function invitationEmail(input: InvitationEmailInput): { subject: string; html: string; text: string } {
  const ar = input.arabic === true;
  const view = ar ? 'عرض الدعوة' : 'View invitation';
  const stop = ar ? 'لا تراسلني مرة أخرى' : 'Don’t email me again';
  const report = ar ? 'الإبلاغ عن هذه الدعوة' : 'Report this invitation';
  const inviter = unlinked(oneLine(input.inviter ?? '') || (ar ? 'شخص ما' : 'Someone'));
  const universe = unlinked(oneLine(input.universe));
  const message = input.message?.trim() ? unlinked(input.message.trim()) : null;
  const heading = ar ? `دعاك ${inviter} إلى ${universe}` : `${inviter} invited you to ${universe}`;
  const what = ar ? `${universe} مكان افتراضي تتجول فيه وتتحدث مع الآخرين.` : `${universe} is a virtual place where you walk around and talk to people.`;
  const signIn = ar ? `سجّل الدخول باستخدام ${input.email} لقبول الدعوة.` : `Sign in with ${input.email} to accept.`;
  const expires = ar ? `تنتهي صلاحية هذه الدعوة في ${longDate(input.expiresAt, ar)}.` : `This invitation expires on ${longDate(input.expiresAt, ar)}.`;
  const unknown = ar ? `لا تعرف ${inviter}؟ يمكنك تجاهل هذه الرسالة.` : `Don’t know ${inviter}? You can ignore this email.`;

  const text = [
    heading,
    what,
    ...(message ? [`“${message}”`] : []),
    `${view}: ${input.viewUrl}`,
    `${signIn}\n${expires}`,
    unknown,
    `${stop}: ${input.optOutUrl}\n${report}: ${input.reportUrl}`,
  ].join('\n\n');

  const paragraph = (value: string, style = '') => `<p style="margin:0 0 16px;font-size:15px;line-height:1.5;${style}">${value}</p>`;
  const small = 'color:#55525f;font-size:13px;';
  const html = `<!doctype html><html lang="${ar ? 'ar-SA' : 'en-US'}" dir="${ar ? 'rtl' : 'ltr'}"><body style="margin:0;background:#f2f0f7;padding:24px 12px;font-family:-apple-system,Segoe UI,Roboto,Helvetica,Arial,sans-serif;color:#16131f;">
<div style="max-width:480px;margin:0 auto;background:#ffffff;border-radius:16px;padding:28px 24px;">
<h1 style="margin:0 0 16px;font-size:22px;line-height:1.3;">${escapeHtml(heading)}</h1>
${paragraph(escapeHtml(what))}
${message ? paragraph(escapeHtml(message).replace(/\n/g, '<br>'), 'border-inline-start:3px solid #b9a6f2;padding-inline-start:12px;color:#38343f;') : ''}
<a href="${escapeHtml(input.viewUrl)}" style="display:block;text-align:center;background:#6d2ee0;color:#ffffff;text-decoration:none;font-weight:700;border-radius:999px;padding:14px 20px;margin:0 0 16px;">${view}</a>
${paragraph(`${escapeHtml(signIn)}<br><strong>${escapeHtml(expires)}</strong>`, small)}
<hr style="border:0;border-top:1px solid #e6e3ee;margin:0 0 16px;">
${paragraph(escapeHtml(unknown), small)}
${paragraph(`<a href="${escapeHtml(input.optOutUrl)}" style="color:#55525f;">${stop}</a> · <a href="${escapeHtml(input.reportUrl)}" style="color:#55525f;">${report}</a>`, `${small}margin-bottom:0;`)}
</div></body></html>`;

  return { subject: heading, html, text };
}
