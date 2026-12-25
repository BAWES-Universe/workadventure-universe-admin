/**
 * The Apps that only look something up (Exa, Tavily): nothing is sent or delivered anywhere by them, so no line about one of them says
 * "sent" or "delivered": they confirm a step completed. Every App of the Instant table is here (a test holds that); an App that sends something is not.
 */
export const SEARCH_TOOLKITS: readonly string[] = ['exa', 'tavily'];
export const isSearchToolkit = (toolkit: string): boolean => SEARCH_TOOLKITS.includes(toolkit.trim().toLowerCase());

/**
 * The Apps a Brick looks the web up with, for the Search Apps list (game #2318, Khalid 18 Dec 2026): the two Universe pays for (Exa, Tavily)
 * and the ones a person connects their own account to. A name or key as the directory reads it (name_key / slug_key: lower case, letters and
 * digits only). An App of the list that the provider does not carry is just not there. A category the provider calls search joins them (group `search`, groups.ts).
 */
export const SEARCH_APP_KEYS: readonly string[] = ['exa', 'tavily', 'tinyfish', 'firecrawl', 'parallel', 'perplexity', 'perplexityai', 'brave', 'bravesearch', 'serper', 'serpapi'];
export const isSearchAppKey = (key: string): boolean => SEARCH_APP_KEYS.includes(key.toLowerCase().replace(/[^a-z0-9]/g, ''));
