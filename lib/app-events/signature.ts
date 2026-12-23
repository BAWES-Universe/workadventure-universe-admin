import crypto from 'node:crypto';

/**
 * Checks that an event delivery was signed by the sender that holds our secret (Standard Webhooks, standardwebhooks.com,
 * as the provider's own SDK verifies it): headers `webhook-id`, `webhook-timestamp` (seconds) and `webhook-signature`
 * ("v1,<base64>", several separated by spaces), signed HMAC-SHA256 over `id.timestamp.body` with the secret's own bytes.
 */

/** How far the signed time may be from ours: the provider SDK's default, and what Standard Webhooks libraries use. An older copy is a replay. */
export const TOLERANCE_SECONDS = 300;

/** The most a delivery may be (nginx's default client_max_body_size): an event is a small note, and nothing of it is kept. */
export const MAX_BODY_BYTES = 1024 * 1024;

export interface Delivery {
  id: string | null;
  timestamp: string | null;
  signature: string | null;
  /** The body exactly as it arrived. */
  body: Buffer;
}

/** The delivery's id when everything about it checks out, else null. Why it did not is never said to the sender. */
export function verifyDelivery(delivery: Delivery, secret: string, now: Date = new Date()): string | null {
  const { id, timestamp, signature, body } = delivery;
  if (!secret || !id || id.length > 255 || !timestamp || !signature || !/^\d{1,12}$/.test(timestamp)) return null;
  if (Math.abs(now.getTime() / 1000 - Number(timestamp)) > TOLERANCE_SECONDS) return null;
  const expected = crypto.createHmac('sha256', secret).update(`${id}.${timestamp}.`).update(body).digest();
  const matches = signature
    .split(' ')
    .slice(0, 10)
    .some((one) => {
      const [version, value] = one.split(',');
      if (version !== 'v1' || !value) return false;
      const given = Buffer.from(value, 'base64');
      return given.length === expected.length && crypto.timingSafeEqual(given, expected);
    });
  return matches ? id : null;
}
