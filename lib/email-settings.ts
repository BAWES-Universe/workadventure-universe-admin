/**
 * What a super admin sets for invitation emails (Orbit > Invitation emails). One AppSetting row; the keys are
 * encrypted and never leave the server.
 */
import { z } from 'zod';
import { prisma } from '@/lib/db';
import { decryptApiKey, encryptApiKey } from '@/lib/encryption';

export const EMAIL_SETTINGS_KEY = 'email.invitations';

/**
 * Starting values, each editable. Expiry: 14 days (approved). Per person and per universe a day: what GitHub allows an
 * organization (50 while new, 500 after). Per address a day: 3, so nobody's inbox can be filled.
 */
export const EMAIL_DEFAULTS = { expiryDays: 14, perInviterPerDay: 50, perUniversePerDay: 500, perAddressPerDay: 3 } as const;

export const EXPIRY_DAYS = { min: 7, max: 30 } as const;

interface Stored {
  apiKey?: string;
  webhookSecret?: string;
  from?: string;
  expiryDays?: number;
  perInviterPerDay?: number;
  perUniversePerDay?: number;
  perAddressPerDay?: number;
}

export interface EmailSettings {
  apiKey: string | null;
  webhookSecret: string | null;
  from: string | null;
  expiryDays: number;
  perInviterPerDay: number;
  perUniversePerDay: number;
  perAddressPerDay: number;
}

/** "whsec_" then base64 of a real key: anything that decodes to little or nothing would let anyone sign a report. */
export const isWebhookSecret = (value: string) =>
  /^whsec_[A-Za-z0-9+/]+={0,2}$/.test(value) && Buffer.from(value.slice(6), 'base64').length >= 16;

/** "name@host.tld" or "Name <name@host.tld>". */
export function isSender(value: string): boolean {
  const match = /^([^<>\r\n]{1,80})<([^<>\s]+)>$/.exec(value.trim());
  return z.email().safeParse(match ? match[2] : value.trim()).success;
}

const limit = z.number().int().min(1).max(100_000);

export const emailSettingsChange = z
  .object({
    apiKey: z.string().trim().min(8).max(200),
    webhookSecret: z.string().trim().max(200).refine(isWebhookSecret, 'Paste the signing secret that starts with whsec_'),
    from: z.string().trim().max(200).refine(isSender, 'Enter an address such as Universe <invites@example.com>'),
    expiryDays: z.number().int().min(EXPIRY_DAYS.min).max(EXPIRY_DAYS.max),
    perInviterPerDay: limit,
    perUniversePerDay: limit,
    perAddressPerDay: limit,
  })
  .partial()
  .strict();

async function stored(): Promise<Stored> {
  const row = await prisma.appSetting.findUnique({ where: { key: EMAIL_SETTINGS_KEY } });
  return row && row.value && typeof row.value === 'object' && !Array.isArray(row.value) ? (row.value as Stored) : {};
}

/** A saved key that can't be read any more (the encryption key changed) counts as not saved, so it can be entered again. */
function opened(value: string | undefined): string | null {
  if (!value) return null;
  try {
    return decryptApiKey(value);
  } catch (error) {
    console.error('[EmailSettings] A saved key can’t be read:', error instanceof Error ? error.message : error);
    return null;
  }
}

export async function getEmailSettings(): Promise<EmailSettings> {
  const value = await stored();
  return {
    apiKey: opened(value.apiKey),
    webhookSecret: opened(value.webhookSecret),
    from: value.from ?? null,
    expiryDays: value.expiryDays ?? EMAIL_DEFAULTS.expiryDays,
    perInviterPerDay: value.perInviterPerDay ?? EMAIL_DEFAULTS.perInviterPerDay,
    perUniversePerDay: value.perUniversePerDay ?? EMAIL_DEFAULTS.perUniversePerDay,
    perAddressPerDay: value.perAddressPerDay ?? EMAIL_DEFAULTS.perAddressPerDay,
  };
}

/** Invitations by email are offered once there is something to send them with. */
export function canSend(settings: EmailSettings): settings is EmailSettings & { apiKey: string; from: string } {
  return !!settings.apiKey && !!settings.from;
}

export async function saveEmailSettings(change: z.infer<typeof emailSettingsChange>, userId: string): Promise<void> {
  const next: Stored = { ...(await stored()) };
  const { apiKey, webhookSecret, ...plain } = change;
  Object.assign(next, plain);
  if (apiKey) next.apiKey = encryptApiKey(apiKey);
  if (webhookSecret) next.webhookSecret = encryptApiKey(webhookSecret);
  const value = next as Record<string, string | number>;
  await prisma.appSetting.upsert({
    where: { key: EMAIL_SETTINGS_KEY },
    create: { key: EMAIL_SETTINGS_KEY, value, updatedById: userId },
    update: { value, updatedById: userId },
  });
}
