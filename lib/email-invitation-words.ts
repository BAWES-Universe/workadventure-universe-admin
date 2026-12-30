/**
 * The invitation email, worded as the approved picture. Names and the message are the inviter's own words: they are
 * escaped, and broken so that mail apps don't turn an address inside them into a link.
 */

/** A zero-width space after dots, colons and @ inside a word: it reads the same and no longer links. */
export const unlinked = (value: string) => value.replace(/([.:@])(?=[^\s.:@])/g, '$1\u200b');

const oneLine = (value: string) => value.replace(/\s+/g, ' ').trim();

const escapeHtml = (value: string) =>
  value.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;').replace(/'/g, '&#39;');

const longDate = (date: Date) => date.toLocaleDateString('en-GB', { day: 'numeric', month: 'long', year: 'numeric', timeZone: 'UTC' });

export interface InvitationEmailInput {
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
  const inviter = unlinked(oneLine(input.inviter ?? '') || 'Someone');
  const universe = unlinked(oneLine(input.universe));
  const message = input.message?.trim() ? unlinked(input.message.trim()) : null;
  const heading = `${inviter} invited you to ${universe}`;
  const what = `${universe} is a virtual place where you walk around and talk to people.`;
  const signIn = `Sign in with ${input.email} to accept.`;
  const expires = `This invitation expires on ${longDate(input.expiresAt)}.`;
  const unknown = `Don’t know ${inviter}? You can ignore this email.`;

  const text = [
    heading,
    what,
    ...(message ? [`“${message}”`] : []),
    `View invitation: ${input.viewUrl}`,
    `${signIn}\n${expires}`,
    unknown,
    `Don’t email me again: ${input.optOutUrl}\nReport this invitation: ${input.reportUrl}`,
  ].join('\n\n');

  const paragraph = (value: string, style = '') => `<p style="margin:0 0 16px;font-size:15px;line-height:1.5;${style}">${value}</p>`;
  const small = 'color:#55525f;font-size:13px;';
  const html = `<!doctype html><html lang="en"><body style="margin:0;background:#f2f0f7;padding:24px 12px;font-family:-apple-system,Segoe UI,Roboto,Helvetica,Arial,sans-serif;color:#16131f;">
<div style="max-width:480px;margin:0 auto;background:#ffffff;border-radius:16px;padding:28px 24px;">
<h1 style="margin:0 0 16px;font-size:22px;line-height:1.3;">${escapeHtml(heading)}</h1>
${paragraph(escapeHtml(what))}
${message ? paragraph(escapeHtml(message).replace(/\n/g, '<br>'), 'border-left:3px solid #b9a6f2;padding-left:12px;color:#38343f;') : ''}
<a href="${escapeHtml(input.viewUrl)}" style="display:block;text-align:center;background:#6d2ee0;color:#ffffff;text-decoration:none;font-weight:700;border-radius:999px;padding:14px 20px;margin:0 0 16px;">View invitation</a>
${paragraph(`${escapeHtml(signIn)}<br><strong>${escapeHtml(expires)}</strong>`, small)}
<hr style="border:0;border-top:1px solid #e6e3ee;margin:0 0 16px;">
${paragraph(escapeHtml(unknown), small)}
${paragraph(`<a href="${escapeHtml(input.optOutUrl)}" style="color:#55525f;">Don’t email me again</a> · <a href="${escapeHtml(input.reportUrl)}" style="color:#55525f;">Report this invitation</a>`, `${small}margin-bottom:0;`)}
</div></body></html>`;

  return { subject: heading, html, text };
}
