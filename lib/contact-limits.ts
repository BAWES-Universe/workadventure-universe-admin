import type { Prisma } from '@prisma/client';
import { CONTACT_LIMITS_START, readContactLimits, type ContactLimits } from '@/lib/contact-limit-values';
import { prisma } from '@/lib/db';

/**
 * The limits on writing to people you don't know (lib/contact-limit-values.ts), saved as one JSON value in app_settings. A
 * super admin sets them on Universe AI > Limits; nothing saved means the values they start with.
 */
const SETTING_KEY = 'contact-limits';

/** A read that fails is logged and gives the values they start with: nobody's chats stop over a limit. */
export async function getContactLimits(): Promise<ContactLimits> {
  try {
    return readContactLimits((await prisma.appSetting.findUnique({ where: { key: SETTING_KEY } }))?.value);
  } catch (error) {
    console.error('[ContactLimits] Could not read the saved limits:', error instanceof Error ? error.message : 'unknown');
    return CONTACT_LIMITS_START;
  }
}

/** Saves a change on top of what is saved (only the values it names change) and returns all of them. */
export async function saveContactLimits(change: Partial<ContactLimits>, userId: string): Promise<ContactLimits> {
  return prisma.$transaction(async (tx) => {
    const row = await tx.appSetting.findUnique({ where: { key: SETTING_KEY } });
    const next: ContactLimits = { ...readContactLimits(row?.value), ...change };
    const value = { ...next } satisfies Prisma.InputJsonObject;
    await tx.appSetting.upsert({
      where: { key: SETTING_KEY },
      create: { key: SETTING_KEY, value, updatedById: userId },
      update: { value, updatedById: userId },
    });
    return next;
  });
}
