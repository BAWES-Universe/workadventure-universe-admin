/**
 * A new bot starts with short answers: the answer first, in one to three sentences, more when asked. If the caller says
 * how long, that wins. A missing value means "any length" everywhere it is read (the bot server, the bot page), so a bot
 * made before the setting existed answers as it did, until its owner picks.
 */
export function startWithShortAnswers<T extends Record<string, unknown>>(config: T): T & { answerLength: string } {
  return { ...config, answerLength: 'answerLength' in config ? (config.answerLength as string) : 'short' };
}
