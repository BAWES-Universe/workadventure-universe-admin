/**
 * A tiny app running under Orbit's own server Sentry config, for __tests__/lib/sentry-request.test.ts. It runs in its
 * own process, so the sink that reads what it sends is never traced itself.
 */
import '../../sentry.server.config';
import * as Sentry from '@sentry/nextjs';
import http from 'node:http';

const server = http.createServer((request, response) => {
  // Next.js writes these itself for a real route; here they are put on the trace the way it names them
  void Sentry.startSpan(
    {
      name: `${request.method} ${request.url}`,
      op: 'http.server',
      forceTransaction: true,
      attributes: {
        'http.target': request.url,
        'http.client_ip': String(request.headers['x-forwarded-for']),
        'http.request.header.cookie.all': String(request.headers.cookie),
        'http.request.header.cf_connecting_ip': String(request.headers['cf-connecting-ip']),
        'http.route': '/api/proof/[id]',
      },
    },
    async () => {
      const chunks: Buffer[] = [];
      for await (const chunk of request) chunks.push(chunk as Buffer);
      await fetch(String(process.env.PROOF_OUTGOING));
      // A console line a route might print: none may go out with the error
      console.info('signed in with', String(request.headers.authorization));
      Sentry.captureException(new Error(`the proof route failed on ${request.url}`));
      response.end('ok');
    },
  );
});

server.listen(0, '127.0.0.1', () => process.send?.((server.address() as { port: number }).port));
process.on('message', async () => {
  await Sentry.flush(5000);
  process.exit(0);
});
