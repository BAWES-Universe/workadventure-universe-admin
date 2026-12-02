/**
 * An App's key is the provider's own name for it (its slug). Some start with an underscore (`_1password`, `_2chat`), so that is allowed
 * as a first character; every place that checks a key uses this one rule.
 */
export const APP_KEY = /^[a-z0-9_][a-z0-9_-]{0,59}$/;

export const isAppKey = (value: unknown): value is string => typeof value === 'string' && APP_KEY.test(value);
