/** The token of an emailed invitation rides after a # in Orbit's address: it is taken out of anything sent to error reporting. */
const TOKEN = /(#t=|%23t%3D)[A-Za-z0-9_-]+/;

export function withoutInviteToken<T>(value: T): T {
  if (value === null || value === undefined) return value;
  try {
    const text = JSON.stringify(value);
    return TOKEN.test(text) ? (JSON.parse(text.replace(new RegExp(TOKEN, 'g'), '$1removed')) as T) : value;
  } catch {
    // Not something that can be rewritten: leave it as it is
    return value;
  }
}
