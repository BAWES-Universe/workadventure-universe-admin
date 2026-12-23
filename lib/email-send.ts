/**
 * Sending one email through the mail service, and checking that what it reports back really comes from it.
 */
import { createHmac, timingSafeEqual } from 'node:crypto';

/** Another address only outside production, so a local run can point at a stand-in. */
const endpoint = () => (process.env.NODE_ENV !== 'production' && process.env.EMAIL_API_URL) || 'https://api.resend.com';

const SEND_TIMEOUT_MS = 10_000;

export interface Email {
  from: string;
  to: string;
  subject: string;
  html: string;
  text: string;
  /** The one-click "don't email me" address (RFC 8058). */
  optOutUrl?: string;
  /** The same key sends once only, within a day. */
  key: string;
}

export type Sent = { ok: true; id: string | null } | { ok: false; reason: string };

export async function sendEmail(apiKey: string, email: Email): Promise<Sent> {
  try {
    const response = await fetch(`${endpoint()}/emails`, {
      method: 'POST',
      headers: { Authorization: `Bearer ${apiKey}`, 'Content-Type': 'application/json', 'Idempotency-Key': email.key },
      body: JSON.stringify({
        from: email.from,
        to: [email.to],
        subject: email.subject,
        html: email.html,
        text: email.text,
        ...(email.optOutUrl
          ? { headers: { 'List-Unsubscribe': `<${email.optOutUrl}>`, 'List-Unsubscribe-Post': 'List-Unsubscribe=One-Click' } }
          : {}),
      }),
      signal: AbortSignal.timeout(SEND_TIMEOUT_MS),
    });
    const body = (await response.json().catch(() => null)) as { id?: unknown; message?: unknown } | null;
    // The service's own words go to the log and the super admin's test send, never to an inviter
    if (!response.ok) return { ok: false, reason: typeof body?.message === 'string' ? body.message : `HTTP ${response.status}` };
    return { ok: true, id: typeof body?.id === 'string' ? body.id : null };
  } catch (error) {
    return { ok: false, reason: error instanceof Error ? error.message : 'unknown' };
  }
}

const TOLERANCE_SECONDS = 5 * 60;

/**
 * The service signs its reports the Svix way: HMAC-SHA256 of "id.timestamp.body" with the secret after "whsec_"
 * (base64), and one or more "v1,<signature>" in the header. Old timestamps are refused.
 */
export function signedByMailService(secret: string, headers: Headers, body: string, now = Date.now()): boolean {
  const id = headers.get('svix-id');
  const timestamp = headers.get('svix-timestamp');
  const signatures = headers.get('svix-signature');
  if (!id || !timestamp || !signatures) return false;
  const seconds = Number(timestamp);
  if (!Number.isFinite(seconds) || Math.abs(now / 1000 - seconds) > TOLERANCE_SECONDS) return false;
  const key = Buffer.from(secret.replace(/^whsec_/, ''), 'base64');
  if (key.length < 16) return false;
  const expected = createHmac('sha256', key)
    .update(`${id}.${timestamp}.${body}`)
    .digest();
  return signatures.split(' ').some((entry) => {
    const [version, value] = entry.split(',');
    if (version !== 'v1' || !value) return false;
    const given = Buffer.from(value, 'base64');
    return given.length === expected.length && timingSafeEqual(given, expected);
  });
}
