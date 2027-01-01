import { randomBytes } from 'node:crypto';
import { Prisma, type WebsiteBrick } from '@prisma/client';
import { z } from 'zod';
import { prisma } from '@/lib/db';
import { AddressError, checkPublicHttpsUrl, parsePublicHttpsUrl, safeGet } from '@/lib/ai-key-fetch';
import { chatBar } from '@/lib/meter-usage';
import { runningExtra } from '@/lib/meter-grants';
import { openRequestFor } from '@/lib/meter-requests';
import { requestExtraUsage } from '@/lib/meter-ask';
import { PLAY_URL } from '@/lib/play-origin';

/**
 * The website Brick (item 73), its owner's side: where the bubble may show, what the Brick may use for visitors, who pays and
 * how much, and the visitors' chats. The visitors' side is lib/website-visitors.ts.
 *
 * Two rules hold everything here:
 *  - Nothing of the owner's own is ever used for a visitor: no chat, memory, file, App, computer, key they did not pick for
 *    this, or instruction. A visitor is answered from what is written on this page and nothing else, and every field starts
 *    empty.
 *  - Nothing is spent until the owner picked who pays and typed how many replies all visitors may get together. Neither is
 *    preselected or prefilled.
 */

export class WebsiteError extends Error {
  constructor(
    message: string,
    readonly status: 400 | 403 | 404 | 409 | 411 | 413 | 429 | 503,
    readonly code?: string,
    /** Said beside the code, for a caller that must name what was refused. */
    readonly details?: Record<string, unknown>,
  ) {
    super(message);
  }
}

export type WebsitePayer = 'universe-ai' | 'own-key';

/** The owner can change the per-visitor window. The payer and site-wide limit have no defaults. */
export const WEBSITE_STARTS = { perVisitorReplies: 20, perVisitorSeconds: 240, keepMonths: 12 } as const;

// Technical bounds on what one request may carry, never a usage limit. The origins go into one response header: servers
// commonly refuse a header line past 8 KB (nginx large_client_header_buffers)
const SITES_HEADER_MAX = 6000;

export interface WebsitePage {
  url: string;
  title: string;
  text: string;
  readAt: string | null;
  failed: boolean;
}

export const pagesOf = (value: Prisma.JsonValue): WebsitePage[] =>
  Array.isArray(value)
    ? value.flatMap((one) => {
        if (!one || typeof one !== 'object' || Array.isArray(one)) return [];
        const page = one as Record<string, unknown>;
        return typeof page.url === 'string'
          ? [{ url: page.url, title: typeof page.title === 'string' ? page.title : '', text: typeof page.text === 'string' ? page.text : '', readAt: typeof page.readAt === 'string' ? page.readAt : null, failed: page.failed === true }]
          : [];
      })
    : [];

export type SiteChecks = Record<string, { found: boolean; at: string }>;
export const checksOf = (value: Prisma.JsonValue): SiteChecks =>
  value && typeof value === 'object' && !Array.isArray(value) ? (value as unknown as SiteChecks) : {};

/** A site as the owner typed it ("lumen.example", "https://help.lumen.example/x") as the origin the browser names. */
export function siteOrigin(raw: string): string {
  const text = raw.trim();
  try {
    return parsePublicHttpsUrl(/^[a-z][a-z0-9+.-]*:\/\//i.test(text) ? text : `https://${text}`).origin;
  } catch (error) {
    if (error instanceof AddressError) throw new WebsiteError(`“${text.slice(0, 80)}” is not a website address. Use one like example.com.`, 400, 'bad_site');
    throw error;
  }
}

const link = z
  .string()
  .trim()
  .max(500)
  .refine((value) => value === '' || /^https:\/\/[^\s]+$/i.test(value), 'Links start with https://');

export const websiteSettingsSchema = z
  .object({
    sites: z.array(z.string().max(300)).max(100),
    companyName: z.string().trim().max(100),
    hello: z.string().trim().max(300),
    questions: z.array(z.string().trim().min(1).max(200)).max(10),
    linkLabel: z.string().trim().max(60),
    linkUrl: link,
    instructions: z.string().max(100_000),
    notes: z.array(z.string().trim().min(1).max(20_000)).max(200),
    pages: z.array(z.string().trim().min(1).max(500)).max(100),
    privacyUrl: link,
    filesOn: z.boolean(),
    payer: z.enum(['universe-ai', 'own-key']),
    keyId: z.string().max(100).nullable(),
    perVisitorReplies: z.number().int().min(1).max(1_000_000),
    perVisitorSeconds: z.number().int().min(1).max(31 * 24 * 3600),
    totalReplies: z.number().int().min(1).max(1_000_000_000).nullable(),
    totalHours: z.number().int().min(1).max(366 * 24).nullable(),
    fileMbPerVisitor: z.number().int().min(1).max(1_000_000).nullable(),
    fileMbTotal: z.number().int().min(1).max(1_000_000).nullable(),
    keepMonths: z.number().int().min(1).max(120),
  })
  .partial()
  .strict();

export type WebsiteSettingsChange = z.infer<typeof websiteSettingsSchema>;

/** A Brick its owner has, as the website needs it. Null for anything else: someone else's, a room bot, a deleted one. */
export async function ownedBrick(botId: string, userId: string) {
  const bot = await prisma.bot.findUnique({ where: { id: botId }, select: { id: true, name: true, ownerId: true, roomId: true, deletedAt: true, enabled: true, aiProviderRef: true } });
  return bot && bot.ownerId === userId && bot.roomId === null && !bot.deletedAt ? bot : null;
}

const newSiteKey = () => `pub_${randomBytes(12).toString('base64url')}`;

export const orbitUrl = (fallback: string) => (process.env.NEXT_PUBLIC_API_URL || fallback).replace(/\/+$/, '');

export const snippetFor = (orbit: string, siteKey: string) => `<script async src="${orbit}/brick.js"\n  data-brick="${siteKey}"></script>`;

/** The bot server's public address, for the bubble: the one set, else the one the game's address implies (the game front's rule). */
export function botServerUrl(env: NodeJS.ProcessEnv = process.env): string {
  const set = (env.BOT_SERVER_URL || '').trim().replace(/\/+$/, '');
  if (set) return set;
  const play = new URL(PLAY_URL);
  const labels = play.hostname.split('.');
  if (labels.length >= 3) labels[0] = 'bot-server';
  return `${play.protocol}//${labels.join('.')}${play.port ? `:${play.port}` : ''}`;
}

const RAW_BLOCKS = new Set(['script', 'style', 'noscript', 'template', 'svg', 'head']);
// Each is anchored to one whole tag, so it looks at that tag once
const LINE_END_TAG = /^(?:<\/(?:p|div|li|h[1-6]|tr|section|article|br)\s*>|<br\s*\/?>)$/i;
const TAG_NAME = /<([a-z][a-z0-9]*)/y;

/**
 * The page without its tags, comments and script or style blocks. One pass from start to end, so the time taken grows with the
 * page's length and no more, whatever the page holds: a pattern run over the whole page can look through the rest of it again
 * from every `<`, and one page would then hold the whole server.
 */
function withoutMarkup(html: string, lower: string): string {
  const out: string[] = [];
  // A closing mark that is nowhere ahead is nowhere ahead of any later place either, so it is looked for once
  const absent = new Set<string>();
  const after = (mark: string, from: number): number => {
    if (absent.has(mark)) return -1;
    const at = lower.indexOf(mark, from);
    if (at < 0) absent.add(mark);
    return at;
  };
  /** Just past `</name >`, or -1. */
  const closeOf = (name: string, from: number): number => {
    for (let at = after(`</${name}`, from); at >= 0; at = after(`</${name}`, at + 2)) {
      let end = at + name.length + 2;
      while (end < lower.length && /\s/.test(lower[end])) end++;
      if (lower[end] === '>') return end + 1;
    }
    return -1;
  };
  let from = 0;
  for (let at = lower.indexOf('<'); at >= 0; at = lower.indexOf('<', from)) {
    out.push(html.slice(from, at));
    if (lower.startsWith('<!--', at)) {
      const close = after('-->', at + 4);
      if (close >= 0) {
        out.push(' ');
        from = close + 3;
        continue;
      }
    }
    const end = lower.indexOf('>', at + 1);
    if (end < 0) {
      from = at;
      break;
    }
    if (end === at + 1) {
      out.push('<>');
      from = end + 1;
      continue;
    }
    TAG_NAME.lastIndex = at;
    const name = TAG_NAME.exec(lower)?.[1];
    if (name && RAW_BLOCKS.has(name)) {
      const past = closeOf(name, at + name.length + 1);
      if (past >= 0) {
        out.push(' ');
        from = past;
        continue;
      }
    }
    out.push(LINE_END_TAG.test(html.slice(at, end + 1)) ? '\n' : ' ');
    from = end + 1;
  }
  out.push(html.slice(from));
  return out.join('');
}

/** Plain words of a public page: scripts, styles and tags left out. Never run, only read. */
export function pageText(html: string): { title: string; text: string } {
  const decode = (value: string) =>
    value
      .replace(/&nbsp;/g, ' ')
      .replace(/&lt;/g, '<')
      .replace(/&gt;/g, '>')
      .replace(/&quot;/g, '"')
      .replace(/&#39;|&apos;/g, "'")
      .replace(/&#(\d+);/g, (_, code) => (Number(code) <= 0x10ffff ? String.fromCodePoint(Number(code)) : ''))
      .replace(/&amp;/g, '&');
  // Only A to Z are lowered, so every place in this copy is the same place in the page
  const lower = html.replace(/[A-Z]+/g, (letters) => letters.toLowerCase());
  const open = lower.indexOf('<title');
  const start = open < 0 ? -1 : lower.indexOf('>', open + 6);
  const close = start < 0 ? -1 : lower.indexOf('</title>', start + 1);
  const title = decode(close < 0 ? '' : html.slice(start + 1, close)).replace(/\s+/g, ' ').trim().slice(0, 200);
  const text = decode(withoutMarkup(html, lower))
    .replace(/[^\S\n]+/g, ' ')
    .replace(/ ?\n[ \n]*/g, '\n')
    .trim();
  return { title, text };
}

/** GET one of the owner's public pages the way Orbit calls any address a person typed: checked, pinned, no redirect. */
async function fetchPage(url: string): Promise<string | null> {
  try {
    const checked = await checkPublicHttpsUrl(url);
    const answer = await safeGet(checked, { headers: { Accept: 'text/html,text/plain' }, maxBytes: 2_000_000 });
    return answer.ok && answer.status >= 200 && answer.status < 300 ? answer.body : null;
  } catch (error) {
    if (error instanceof AddressError) return null;
    throw error;
  }
}

async function readPages(wanted: string[], sites: string[], known: WebsitePage[], now: Date, fetcher: typeof fetchPage): Promise<WebsitePage[]> {
  const urls = [...new Set(wanted)].map((raw) => {
    const full = /^https?:\/\//i.test(raw) ? raw : `https://${raw}`;
    let url: URL;
    try {
      url = parsePublicHttpsUrl(full);
    } catch {
      throw new WebsiteError(`“${raw.slice(0, 80)}” is not a page address.`, 400, 'bad_page');
    }
    if (!sites.includes(url.origin)) throw new WebsiteError(`Add ${url.host} to your sites first: only pages of your own sites are read.`, 400, 'page_not_yours');
    url.hash = '';
    return url.toString();
  });
  const before = new Map(known.map((page) => [page.url, page]));
  const out: WebsitePage[] = [];
  // Four at a time, so a long list never opens a hundred connections
  for (let start = 0; start < urls.length; start += 4) {
    out.push(
      ...(await Promise.all(
        urls.slice(start, start + 4).map(async (url) => {
          const kept = before.get(url);
          if (kept && !kept.failed) return kept;
          const html = await fetcher(url);
          const read = html === null ? null : pageText(html);
          return read && read.text
            ? { url, title: read.title, text: read.text.slice(0, 100_000), readAt: now.toISOString(), failed: false }
            : { url, title: '', text: '', readAt: null, failed: true };
        }),
      )),
    );
  }
  return out;
}

/** The person's own AI keys that can pay for visitors. */
export async function ownKeys(ownerId: string) {
  const keys = await prisma.botsAiProvider.findMany({ where: { ownerId, enabled: true }, orderBy: { createdAt: 'asc' }, select: { providerId: true, name: true, model: true, downSince: true } });
  return keys.map((key) => ({ id: key.providerId, name: key.name, model: key.model, down: !!key.downSince }));
}

/** Saves what the owner changed, making the row (and the public key) the first time. */
export async function saveWebsite(botId: string, ownerId: string, change: WebsiteSettingsChange, now: Date = new Date(), fetcher: typeof fetchPage = fetchPage): Promise<WebsiteBrick> {
  const current = await prisma.websiteBrick.findUnique({ where: { botId } });
  const sites = change.sites ? [...new Set(change.sites.filter((site) => site.trim()).map(siteOrigin))] : (current?.sites ?? []);
  if (sites.join(' ').length > SITES_HEADER_MAX) throw new WebsiteError('Too many sites for one Brick. Remove one first.', 400, 'too_many_sites');

  const data: Prisma.WebsiteBrickUncheckedUpdateInput = {};
  if (change.sites) data.sites = sites;
  if (change.companyName !== undefined) data.companyName = change.companyName || null;
  if (change.hello !== undefined) data.hello = change.hello || null;
  if (change.questions !== undefined) data.questions = change.questions;
  if (change.linkLabel !== undefined) data.linkLabel = change.linkLabel || null;
  if (change.linkUrl !== undefined) data.linkUrl = change.linkUrl || null;
  if (change.instructions !== undefined) data.instructions = change.instructions.trim() ? change.instructions : null;
  if (change.notes !== undefined) data.notes = change.notes;
  if (change.privacyUrl !== undefined) data.privacyUrl = change.privacyUrl || null;
  if (change.filesOn !== undefined) data.filesOn = change.filesOn;
  if (change.payer !== undefined) data.payer = change.payer;
  if (change.keyId !== undefined) {
    if (change.keyId !== null && !(await ownKeys(ownerId)).some((key) => key.id === change.keyId)) throw new WebsiteError('That key isn’t one of yours.', 400, 'bad_key');
    data.keyId = change.keyId;
  }
  if (change.perVisitorReplies !== undefined) data.perVisitorReplies = change.perVisitorReplies;
  if (change.perVisitorSeconds !== undefined) data.perVisitorSeconds = change.perVisitorSeconds;
  const totalChanged = change.totalReplies !== undefined || change.totalHours !== undefined;
  const replies = change.totalReplies !== undefined ? change.totalReplies : (current?.totalReplies ?? null);
  const hours = change.totalHours !== undefined ? change.totalHours : (current?.totalHours ?? null);
  if (totalChanged) {
    if ((replies === null) !== (hours === null)) throw new WebsiteError('Set both the number of replies and the hours, or neither.', 400, 'total_needs_both');
    data.totalReplies = replies;
    data.totalHours = hours;
  }
  if ((change.payer !== undefined || totalChanged) && (change.payer ?? current?.payer) && (replies === null || hours === null)) {
    throw new WebsiteError('Say how many replies all visitors may get together.', 400, 'total_needed');
  }
  const perReplies = change.perVisitorReplies ?? (current ? current.perVisitorReplies : WEBSITE_STARTS.perVisitorReplies);
  const perSeconds = change.perVisitorSeconds ?? (current ? current.perVisitorSeconds : WEBSITE_STARTS.perVisitorSeconds);
  if ((change.payer ?? current?.payer) || change.perVisitorReplies !== undefined || change.perVisitorSeconds !== undefined) {
    if (!perReplies || !perSeconds) throw new WebsiteError('Set both the replies per visitor and the seconds.', 400, 'visitor_needed');
  }
  const spaceChanged = change.fileMbPerVisitor !== undefined || change.fileMbTotal !== undefined;
  if (change.fileMbPerVisitor !== undefined) data.fileMbPerVisitor = change.fileMbPerVisitor;
  if (change.fileMbTotal !== undefined) data.fileMbTotal = change.fileMbTotal;
  const perVisitorMb = change.fileMbPerVisitor !== undefined ? change.fileMbPerVisitor : (current?.fileMbPerVisitor ?? null);
  const totalMb = change.fileMbTotal !== undefined ? change.fileMbTotal : (current?.fileMbTotal ?? null);
  if ((change.filesOn !== undefined || spaceChanged) && (change.filesOn ?? current?.filesOn) && (perVisitorMb === null || totalMb === null)) {
    throw new WebsiteError('Say how much space visitors’ files may take.', 400, 'file_space_needed');
  }
  if (change.keepMonths !== undefined) data.keepMonths = change.keepMonths;
  if (change.pages !== undefined) data.pages = (await readPages(change.pages, sites, pagesOf(current?.pages ?? []), now, fetcher)) as unknown as Prisma.InputJsonValue;
  // A site that was removed takes its check and its pages with it
  if (change.sites && current) {
    data.siteChecks = Object.fromEntries(Object.entries(checksOf(current.siteChecks)).filter(([site]) => sites.includes(site)));
    if (change.pages === undefined) data.pages = pagesOf(current.pages).filter((page) => sites.includes(new URL(page.url).origin)) as unknown as Prisma.InputJsonValue;
  }

  return prisma.websiteBrick.upsert({
    where: { botId },
    create: { ...WEBSITE_STARTS, ...(data as Prisma.WebsiteBrickUncheckedCreateInput), botId, siteKey: newSiteKey() },
    update: data,
  });
}

/** Looks at a site's home page for the snippet with this key: "Bubble found" or "Not found yet". */
export async function checkSite(botId: string, rawSite: string, now: Date = new Date(), fetcher: typeof fetchPage = fetchPage): Promise<{ site: string; found: boolean; at: string }> {
  const website = await prisma.websiteBrick.findUnique({ where: { botId } });
  const site = siteOrigin(rawSite);
  if (!website || !website.sites.includes(site)) throw new WebsiteError('That site is not on the list.', 404);
  const html = await fetcher(`${site}/`);
  const result = { found: html !== null && html.includes(website.siteKey), at: now.toISOString() };
  // Merged in the database, so two checks at once keep both answers
  await prisma.$executeRaw(Prisma.sql`UPDATE "website_bricks" SET "site_checks" = "site_checks" || ${JSON.stringify({ [site]: result })}::jsonb WHERE "bot_id" = ${botId}`);
  return { site, ...result };
}

/** Why visitors are not answered, or null when they are. */
export type WebsiteProblem = 'off' | 'no-sites' | 'no-payer' | 'no-total' | 'no-key';

export async function websiteProblem(website: WebsiteBrick, brick: { enabled: boolean; deletedAt: Date | null; ownerId: string | null }): Promise<WebsiteProblem | null> {
  if (!brick.enabled || brick.deletedAt || !brick.ownerId) return 'off';
  if (website.sites.length === 0) return 'no-sites';
  if (website.payer !== 'universe-ai' && website.payer !== 'own-key') return 'no-payer';
  if (!website.perVisitorReplies || !website.perVisitorSeconds || !website.totalReplies || !website.totalHours) return 'no-total';
  if (website.payer === 'own-key' && !(await ownKeys(brick.ownerId)).some((key) => key.id === website.keyId)) return 'no-key';
  return null;
}

/** The owner's Universe AI replies are used up right now (their own window, the same one their chats count in). */
export async function ownerOutOfReplies(ownerId: string, now: Date = new Date()): Promise<{ out: boolean; resetsAt: string | null }> {
  const bar = await chatBar(ownerId, now, await runningExtra(ownerId, now));
  return { out: bar.left === 0, resetsAt: bar.left === 0 ? bar.fullAgainAt : null };
}

/** What the Website page and the two rows on the Brick page are drawn from. */
export async function websiteView(botId: string, ownerId: string, orbit: string, now: Date = new Date()) {
  const bot = await ownedBrick(botId, ownerId);
  if (!bot) throw new WebsiteError('Brick not found', 404);
  const website = await prisma.websiteBrick.findUnique({ where: { botId } });
  const keys = await ownKeys(ownerId);
  const checks = website ? checksOf(website.siteChecks) : {};
  const [total, asking] = website ? await Promise.all([countChats(botId), countAsking(botId)]) : [0, 0];
  const owner = await prisma.user.findUnique({ where: { id: ownerId }, select: { name: true } });
  const allowance = website?.payer === 'universe-ai' ? await ownerOutOfReplies(ownerId, now) : { out: false, resetsAt: null };
  const asked = allowance.out ? (await openRequestFor(ownerId, 'replies')) !== null : false;
  return {
    brick: { id: bot.id, name: bot.name },
    saved: !!website,
    siteKey: website?.siteKey ?? null,
    snippet: website ? snippetFor(orbit, website.siteKey) : null,
    sites: (website?.sites ?? []).map((site) => ({ site, host: new URL(site).host, check: checks[site] ?? null })),
    companyName: website?.companyName ?? '',
    defaultCompanyName: owner?.name ?? '',
    hello: website?.hello ?? '',
    questions: website?.questions ?? [],
    linkLabel: website?.linkLabel ?? '',
    linkUrl: website?.linkUrl ?? '',
    instructions: website?.instructions ?? '',
    notes: website?.notes ?? [],
    pages: pagesOf(website?.pages ?? []).map(({ url, title, failed }) => ({ url, title, failed })),
    privacyUrl: website?.privacyUrl ?? '',
    filesOn: website?.filesOn ?? false,
    payer: (website?.payer ?? null) as WebsitePayer | null,
    keyId: website?.keyId ?? null,
    keys,
    perVisitorReplies: website ? website.perVisitorReplies : WEBSITE_STARTS.perVisitorReplies,
    perVisitorSeconds: website ? website.perVisitorSeconds : WEBSITE_STARTS.perVisitorSeconds,
    totalReplies: website?.totalReplies ?? null,
    totalHours: website?.totalHours ?? null,
    fileMbPerVisitor: website?.fileMbPerVisitor ?? null,
    fileMbTotal: website?.fileMbTotal ?? null,
    keepMonths: website?.keepMonths ?? WEBSITE_STARTS.keepMonths,
    problem: website ? await websiteProblem(website, { enabled: bot.enabled, deletedAt: bot.deletedAt, ownerId: bot.ownerId }) : ('no-sites' as WebsiteProblem),
    allowance: { out: allowance.out, resetsAt: allowance.resetsAt, asked },
    chats: { total, asking },
  };
}

/** Chats that hold something: a visitor who only tapped Start and left is not listed. */
const WITH_WORDS: Prisma.WebsiteVisitorWhereInput = { OR: [{ messages: { some: {} } }, { handoffs: { some: { state: 'received' } } }] };

const countChats = (botId: string) => prisma.websiteVisitor.count({ where: { botId, ...WITH_WORDS } });

async function countAsking(botId: string): Promise<number> {
  const rows = await prisma.$queryRaw<{ n: bigint }[]>(Prisma.sql`
    SELECT COUNT(*)::bigint AS n FROM "website_visitors" v
    WHERE v."bot_id" = ${botId} AND EXISTS (SELECT 1 FROM "website_handoffs" h
      WHERE h."visitor_id" = v."id" AND h."state" = 'received' AND h."again_of" IS NULL AND (v."handled_at" IS NULL OR h."delivered_at" > v."handled_at"))`);
  return Number(rows[0]?.n ?? 0);
}

export const visitorLabel = (id: string) => `Visitor ${id.replace(/-/g, '').slice(0, 4).toUpperCase()}`;

const isAsking = (handledAt: Date | null, deliveredAt: Date | null | undefined) => !!deliveredAt && (!handledAt || deliveredAt > handledAt);

/** Where the next page of chats begins: past the last one shown. Several chats can share a moment, so the chat is named too. */
function olderThan(cursor: string | undefined): Prisma.WebsiteVisitorWhereInput {
  const [when, id] = (cursor ?? '').split('~');
  const at = new Date(when);
  if (Number.isNaN(at.getTime())) return {};
  return id ? { OR: [{ lastAt: { lt: at } }, { lastAt: at, id: { lt: id } }] } : { lastAt: { lt: at } };
}

/** The visitors' chats, newest first. `before` is the `next` of the page before. */
export async function listChats(botId: string, ownerId: string, before?: string) {
  if (!(await ownedBrick(botId, ownerId))) throw new WebsiteError('Brick not found', 404);
  const rows = await prisma.websiteVisitor.findMany({
    where: { botId, AND: [WITH_WORDS, olderThan(before)] },
    orderBy: [{ lastAt: 'desc' }, { id: 'desc' }],
    take: 50,
    include: {
      messages: { where: { sender: 'visitor' }, orderBy: { createdAt: 'asc' }, take: 1 },
      // A send of only a file again is not another question: it never stands in for one
      handoffs: { where: { state: 'received', againOf: null }, orderBy: { deliveredAt: 'desc' }, take: 1 },
      _count: { select: { messages: { where: { sender: 'brick' } } } },
    },
  });
  return {
    chats: rows.map((row) => ({
      id: row.id,
      label: visitorLabel(row.id),
      preview: (row.handoffs[0]?.question || row.messages[0]?.text || '').slice(0, 120),
      site: new URL(row.site).host,
      lastAt: row.lastAt.toISOString(),
      asking: isAsking(row.handledAt, row.handoffs[0]?.deliveredAt),
      // A chat can hold a question the Brick never answered (a limit, a failed call): the list must not say it did
      answered: row._count.messages > 0,
    })),
    next: rows.length === 50 ? `${rows[rows.length - 1].lastAt.toISOString()}~${rows[rows.length - 1].id}` : null,
  };
}

async function visitorOf(botId: string, ownerId: string, visitorId: string) {
  if (!(await ownedBrick(botId, ownerId))) throw new WebsiteError('Brick not found', 404);
  const visitor = await prisma.websiteVisitor.findUnique({
    where: { id: visitorId },
    include: {
      messages: { orderBy: { createdAt: 'desc' }, take: 500 },
      handoffs: { where: { state: 'received', againOf: null }, orderBy: { deliveredAt: 'desc' } },
    },
  });
  if (!visitor || visitor.botId !== botId) throw new WebsiteError('That chat is gone.', 404, 'chat_gone');
  // The newest were read, and are shown oldest first
  visitor.messages.reverse();
  return visitor;
}

export async function readChat(botId: string, ownerId: string, visitorId: string) {
  const visitor = await visitorOf(botId, ownerId, visitorId);
  const handoff = visitor.handoffs[0];
  return {
    id: visitor.id,
    label: visitorLabel(visitor.id),
    site: new URL(visitor.site).host,
    email: visitor.handoffs.find((one) => one.email)?.email ?? null,
    asking: isAsking(visitor.handledAt, handoff?.deliveredAt),
    sentAt: handoff?.deliveredAt?.toISOString() ?? null,
    question: handoff?.question ?? null,
    messages: visitor.messages.map((message) => ({ from: message.sender, text: message.text, files: (message.files as { name: string }[] | null)?.map((file) => file.name) ?? [], at: message.createdAt.toISOString() })),
  };
}

/** "Let <Brick> carry on": the request for a person is dealt with. */
export async function carryOn(botId: string, ownerId: string, visitorId: string, now: Date = new Date()) {
  await visitorOf(botId, ownerId, visitorId);
  await prisma.websiteVisitor.update({ where: { id: visitorId }, data: { handledAt: now } });
  return { ok: true };
}

/** "Ask for more" for the Universe AI replies the website ran out of. It is a request only: no debt and no grant. */
export async function askForReplies(botId: string, ownerId: string, lang: string) {
  if (!(await ownedBrick(botId, ownerId))) throw new WebsiteError('Brick not found', 404);
  if (!(await prisma.websiteBrick.findUnique({ where: { botId }, select: { botId: true } }))) throw new WebsiteError('Set up the website first.', 409);
  // Where the news goes once it is answered is kept in the same write as the ask, so an admin who answers at once is not missed
  const result = await requestExtraUsage(ownerId, 'replies', botId, (tx, requestId) =>
    tx.websiteBrick.update({ where: { botId }, data: { askedRequestId: requestId, askedLang: lang === 'ar' ? 'ar' : 'en' } }),
  );
  if (result.status === 'unreadable') throw new WebsiteError('Your usage cannot be read right now, try again in a moment.', 503);
  if (result.status !== 'asked') throw new WebsiteError('Your Universe AI replies are not used up.', 409, 'not_used_up');
  return { asked: true, askedAt: result.askedAt };
}
