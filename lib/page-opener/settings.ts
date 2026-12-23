import { z } from 'zod';
import type { Prisma } from '@prisma/client';

/**
 * How pages are opened. Each number has a working starting value taken from a published source and can be changed in Orbit
 * (Universe AI, Community pages, More). Nothing here turns opening on or off.
 */
export const OPENER_SETTINGS = {
  /** How long a page may take to load. Playwright's default navigation timeout. */
  loadSeconds: { start: 30, min: 5, max: 60, source: 'https://playwright.dev/docs/api/class-page#page-set-default-navigation-timeout' },
  /** The wait before the second picture: past 4 seconds a page's main content counts as slow (web.dev, Largest Contentful Paint). */
  laterSeconds: { start: 4, min: 1, max: 30, source: 'https://web.dev/articles/lcp' },
  /** Pages open at the same time. Playwright starts half as many browsers as the machine has cores; the box has 2. */
  atOnce: { start: 1, min: 1, max: 4, source: 'https://playwright.dev/docs/test-parallel' },
  /** The page and its files together: Orbit's recommended page size (2 MB) and media size (50 MB). */
  maxPageMb: { start: 52, min: 1, max: 60, source: 'lib/bot-limit-values.ts' },
  /** Pictures of one page: the most Perplexity's Decider reads in one request. The box always takes 5 of the page itself. */
  maxPictures: { start: 8, min: 5, max: 8, source: 'https://docs.perplexity.ai/docs/decisions/decisions' },
  /**
   * The page's words and code that the text check reads, in KB. About 20,000 tokens at 4 bytes a token, inside the 32,000 tokens
   * of TypeSafe's Jev, the smallest decision model offered. A longer page is read only in part and waits.
   */
  maxTextKb: { start: 80, min: 20, max: 500, source: 'https://vercel.com/ai-gateway/models/typesafe-ai/jev' },
  /** More tries for a page that was slow or crashed: the default of OpenAI's client libraries. */
  retries: { start: 2, min: 0, max: 5, source: 'https://github.com/openai/openai-node#retries' },
} as const;

export type OpenerSetting = keyof typeof OPENER_SETTINGS;
export type OpenerValues = Record<OpenerSetting, number>;
export const OPENER_SETTING_NAMES = Object.keys(OPENER_SETTINGS) as OpenerSetting[];

const ROW = 'all';
const field = (name: OpenerSetting) => z.number().int().min(OPENER_SETTINGS[name].min).max(OPENER_SETTINGS[name].max).nullable();

/** A change from the screen: null puts a setting back to its starting value. */
export const OPENER_BODY = z.object({
  loadSeconds: field('loadSeconds'),
  laterSeconds: field('laterSeconds'),
  atOnce: field('atOnce'),
  maxPageMb: field('maxPageMb'),
  maxPictures: field('maxPictures'),
  maxTextKb: field('maxTextKb'),
  retries: field('retries'),
}).strict();
export type OpenerChange = z.infer<typeof OPENER_BODY>;

type Db = Pick<Prisma.TransactionClient, 'pageOpenerSettings'>;

export async function readOpenerSettings(db: Db): Promise<{ values: OpenerValues; typed: OpenerChange }> {
  const row = await db.pageOpenerSettings.findUnique({ where: { id: ROW } });
  const values = {} as OpenerValues;
  const typed = {} as OpenerChange;
  for (const name of OPENER_SETTING_NAMES) {
    const saved = row?.[name] ?? null;
    const { start, min, max } = OPENER_SETTINGS[name];
    typed[name] = saved;
    values[name] = saved === null ? start : Math.min(max, Math.max(min, saved));
  }
  return { values, typed };
}

export async function saveOpenerSettings(db: Db, change: OpenerChange): Promise<void> {
  await db.pageOpenerSettings.upsert({ where: { id: ROW }, create: { id: ROW, ...change }, update: { ...change, updatedAt: new Date() } });
}
