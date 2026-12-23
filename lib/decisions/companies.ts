import type { Protocol } from './types';

/**
 * The companies a super admin can connect a decision model from. Plain data: the server and the add sheet read the same list.
 * Prices are US dollars per million tokens, read from each company's own pages on 23 Dec 2026. They are only used to enforce a
 * typed spending limit and to say what a test cost, so where a company had two prices the higher one is here.
 * In alphabetical order. No company is recommended and none is used until a super admin adds it, after its terms were shown.
 */
export const COMPANY_IDS = ['celeris', 'deepseek', 'openrouter', 'perplexity', 'typesafe', 'own'] as const;
export type CompanyId = (typeof COMPANY_IDS)[number];
export const isCompanyId = (value: unknown): value is CompanyId => typeof value === 'string' && (COMPANY_IDS as readonly string[]).includes(value);

export interface ModelInfo {
  id: string;
  name: string;
  inPerM: number;
  outPerM: number;
  /** The company says this model reads pictures. A picture job still proves it in its test. */
  image: boolean;
}

export interface Company {
  id: CompanyId;
  /** A brand name, written the same in every language. Empty for your own server (the screen words it). */
  name: string;
  /** What the add sheet says under the name. */
  offers: string;
  protocol: Protocol;
  /** The only addresses a key of this company is ever sent to. Empty: typed (your own server). */
  url: string;
  /** A second address that keeps processing in the United States, at its own price. */
  usUrl?: string;
  usPriceTimes?: number;
  /** The models it can be added with. `list` companies are asked for theirs with the key; these are what is offered when they cannot be. */
  models: ModelInfo[];
  list?: 'typesafe' | 'openrouter';
  /** The company's own pages, linked beside what it does with the words. */
  links: Array<{ key: 'terms' | 'privacy' | 'data' | 'guide' | 'api'; url: string }>;
}

export const TERMS_CHECKED = '2026-12-23';

export const COMPANIES: readonly Company[] = [
  {
    id: 'celeris',
    name: 'Celeris',
    offers: 'Celeris Decision',
    protocol: 'decision',
    url: 'https://inference.celeris.ai/celeris-1-decision/v1/systemone',
    models: [{ id: 'celeris-1.1-decision', name: 'Celeris 1.1 Decision', inPerM: 0.004, outPerM: 0, image: true }],
    links: [{ key: 'privacy', url: 'https://celeris.ai/privacy' }, { key: 'terms', url: 'https://celeris.ai/terms' }],
  },
  {
    id: 'deepseek',
    name: 'DeepSeek',
    offers: 'DeepSeek Flash',
    protocol: 'structured-chat',
    url: 'https://api.deepseek.com/chat/completions',
    // The peak price
    models: [{ id: 'deepseek-flash', name: 'DeepSeek Flash', inPerM: 0.3, outPerM: 1.2, image: false }],
    links: [
      { key: 'terms', url: 'https://cdn.deepseek.com/policies/en-US/deepseek-terms-of-use.html' },
      { key: 'privacy', url: 'https://cdn.deepseek.com/policies/en-US/deepseek-privacy-policy.html' },
    ],
  },
  {
    id: 'openrouter',
    name: 'OpenRouter',
    offers: 'Jev, Decider, Celeris',
    protocol: 'decision',
    url: 'https://openrouter.ai/api/v1/decisions',
    models: [],
    list: 'openrouter',
    links: [
      { key: 'privacy', url: 'https://openrouter.ai/privacy' },
      { key: 'data', url: 'https://www.openrouter.ai/docs/guides/privacy/data-collection.md' },
    ],
  },
  {
    id: 'perplexity',
    name: 'Perplexity',
    offers: 'Decider',
    protocol: 'decision',
    url: 'https://api.perplexity.ai/v1/decisions',
    models: [
      { id: 'pplx-decider-v1.3', name: 'Decider v1.3', inPerM: 0.02, outPerM: 0, image: true },
      { id: 'pplx-decider-flash-v1.3', name: 'Decider Flash v1.3', inPerM: 0.01, outPerM: 0, image: true },
    ],
    links: [
      { key: 'guide', url: 'https://docs.perplexity.ai/docs/decisions/decisions' },
      { key: 'api', url: 'https://www.perplexity.ai/hub/legal/perplexity-api-terms-of-service' },
    ],
  },
  {
    id: 'typesafe',
    name: 'TypeSafe',
    offers: 'Jev',
    protocol: 'decision',
    url: 'https://api.typesafe.ai/v1/systemone',
    usUrl: 'https://api.us.typesafe.ai/v1/systemone',
    usPriceTimes: 1.1,
    models: [{ id: 'jev-1.16.0', name: 'Jev 1.16', inPerM: 0.042, outPerM: 0, image: false }],
    list: 'typesafe',
    links: [
      { key: 'data', url: 'https://help.typesafe.ai/articles/5974925716-how-is-submitted-data-used-or-retained' },
      { key: 'privacy', url: 'https://typesafe.ai/legal/privacy-policy' },
    ],
  },
  { id: 'own', name: '', offers: '', protocol: 'decision', url: '', models: [], links: [] },
];

export const companyOf = (id: string): Company | null => COMPANIES.find((company) => company.id === id) ?? null;

/**
 * Who OpenRouter may pass the words to: only a company whose own terms are in this list, so what it does with them has been shown.
 * A model id is "<vendor>/<model>"; OpenRouter is told to use that company alone, and only if it keeps nothing.
 */
export const OPENROUTER_VENDORS: Record<string, CompanyId> = { typesafe: 'typesafe', perplexity: 'perplexity', celeris: 'celeris' };

export const vendorOfModel = (model: string): string => model.split('/')[0];
