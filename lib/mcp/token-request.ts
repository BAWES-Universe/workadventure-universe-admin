/** How the POST is sent: a caller that holds the App to the addresses its owner approved sends it its own way. */
type Request = (address: string, options: { method: string; headers: Record<string, string>; body: string; signal?: AbortSignal; redirect?: RequestRedirect }) => Promise<Response>;

/**
 * One POST to an app's token endpoint. The client's secret goes in the form body first, as most apps take it. Some take it
 * only in a Basic header (RFC 6749 2.3.1), which is also what a client is registered as when the app lists no method
 * (RFC 7591 2), so a refusal of the client is asked once more that way. The secret is never sent twice in one request.
 *
 * Only a refusal of the client (`invalid_client`, or a 401 that names no error) is asked again: there the app has not looked
 * at the code or the refresh token yet, so sending it a second time cannot use it up. A 401 that names something else, such
 * as `invalid_grant`, is the app's answer and is kept, so a dead sign-in still reads as one.
 */
export async function postToTokenEndpoint(
  url: string,
  form: URLSearchParams,
  init: { signal?: AbortSignal; redirect?: RequestRedirect },
  request: Request = (address, options) => fetch(address, options),
): Promise<Response> {
  const send = (headers: Record<string, string>, body: URLSearchParams) =>
    request(url, {
      ...init,
      method: 'POST',
      headers: { 'Content-Type': 'application/x-www-form-urlencoded', Accept: 'application/json', ...headers },
      body: body.toString(),
    });

  const response = await send({}, form);
  const clientId = form.get('client_id');
  const clientSecret = form.get('client_secret');
  if (response.ok || !clientId || !clientSecret || !(await refusedTheClient(response))) return response;

  const withoutSecret = new URLSearchParams(form);
  withoutSecret.delete('client_secret');
  const basic = Buffer.from(`${formEncode(clientId)}:${formEncode(clientSecret)}`).toString('base64');
  return send({ Authorization: `Basic ${basic}` }, withoutSecret);
}

async function refusedTheClient(response: Response): Promise<boolean> {
  if (response.status !== 400 && response.status !== 401) return false;
  const code = await errorCodeOf(response);
  return code === 'invalid_client' || (response.status === 401 && !code);
}

/** The error the app named, also when it is written as `{ error: { code } }`. */
async function errorCodeOf(response: Response): Promise<string | null> {
  try {
    const { error } = ((await response.clone().json()) ?? {}) as { error?: unknown };
    const code = error && typeof error === 'object' ? (error as { code?: unknown }).code : error;
    return typeof code === 'string' && code.trim() ? code.trim() : null;
  } catch {
    return null;
  }
}

/** RFC 6749 2.3.1: each half is form-encoded before the two are joined. */
const formEncode = (value: string) => new URLSearchParams({ v: value }).toString().slice(2);
