// Services are configured at runtime. Do not include credentials in fetch URLs or error messages.
export async function previewRequest(service: string, path: string, type: string, body: BodyInit, timeout: number, limit: number): Promise<Buffer> {
  const address = new URL(service);
  if (!address.username || !address.password) throw new Error('Missing preview service sign-in');
  const auth = Buffer.from(decodeURIComponent(address.username) + ':' + decodeURIComponent(address.password)).toString('base64');
  address.username = address.password = '';
  address.pathname = address.pathname.replace(/\/+$/, '') + path;
  const response = await fetch(address, {
    method: 'POST', headers: { Authorization: 'Basic ' + auth, 'Content-Type': type },
    body, signal: AbortSignal.timeout(timeout), redirect: 'error', cache: 'no-store',
  });
  if (!response.ok || !response.body) throw new Error('Preview service did not finish');
  const reader = response.body.getReader();
  const chunks: Uint8Array[] = [];
  let size = 0;
  for (let chunk = await reader.read(); !chunk.done; chunk = await reader.read()) {
    size += chunk.value.byteLength;
    if (size > limit) {
      await reader.cancel();
      throw new Error('Preview too large');
    }
    chunks.push(chunk.value);
  }
  return Buffer.concat(chunks);
}
