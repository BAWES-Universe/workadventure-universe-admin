import { linkEvidence, linkJson, useEvidence } from '@/lib/app-adapter/link-json';

const pending = { outcome: 'unknown', providerCallId: null };
const ok = { outcome: 'ok', providerCallId: 'log_1' };
const answer = (body: string, status = 200, contentType = 'application/json') => ({ body, status, contentType, sessionId: null });
const result = { content: [{ type: 'text', text: 'example' }] };
const reply = { jsonrpc: '2.0', id: 7, log_id: 'log_1', result };

describe('evidence for a single App use', () => {
  it('keeps the receipt without treating uncertain or partial execution as failure', () => {
    const direct = { ok: true, providerCallId: 'log_1', data: null, error: null };
    expect(useEvidence(direct)).toEqual(ok);
    expect(useEvidence({ ...direct, ok: false })).toEqual({ ...ok, outcome: 'failed' });
    expect(useEvidence({ ...direct, ok: false, unknown: true })).toEqual({ ...ok, outcome: 'unknown' });
    expect(useEvidence(direct, true)).toEqual({ ...ok, outcome: 'unknown' });
    expect(linkEvidence(answer(JSON.stringify(reply)), 7, true)).toEqual({ ...ok, outcome: 'unknown' });
  });

  it('never normalizes a malformed or oversized provider ID into another receipt', () => {
    for (const log_id of ['', ' log_1', 'id\nx', 'x'.repeat(256), 7, null]) {
      expect(linkEvidence(answer(JSON.stringify({ ...reply, log_id })), 7)).toEqual({ outcome: 'ok', providerCallId: null });
    }
  });

  it('matches one precise JSON-RPC response with its own top-level receipt', () => {
    expect(linkEvidence(answer(JSON.stringify(reply)), 7)).toEqual(ok);
    for (const id of ['7', 8, undefined, null]) {
      expect(linkEvidence(answer(JSON.stringify({ ...reply, id })), 7)).toEqual(pending);
    }
    expect(linkEvidence(answer(JSON.stringify(reply)), undefined)).toEqual(pending);
    // Session inspection can still read the server's response to an unparseable request.
    const unbound = JSON.stringify({ jsonrpc: '2.0', id: null, error: { code: -32600, message: 'invalid' } });
    expect(linkJson(unbound, 7)?.error).toBeDefined();
    expect(linkEvidence(answer(unbound), 7)).toEqual(pending);
  });

  it('does not mistake tool data for execution receipts or outcome flags', () => {
    const data = { log_id: 'untrusted', isError: true };
    const content = [{ type: 'text', text: JSON.stringify(data) }];
    const body = JSON.stringify({ jsonrpc: '2.0', id: 'demo', result: { content, structuredContent: data, _meta: data } });
    expect(linkEvidence(answer(body), 'demo')).toEqual({ outcome: 'ok', providerCallId: null });
  });

  it('recognizes a confirmed tool error and invalid parameters, leaving an internal fault pending', () => {
    const failed = { ...ok, outcome: 'failed' };
    const error = (code: number) => JSON.stringify({ jsonrpc: '2.0', id: 7, log_id: 'log_1', error: { code, message: 'example' } });
    expect(linkEvidence(answer(JSON.stringify({ ...reply, result: { ...result, isError: true } })), 7)).toEqual(failed);
    expect(linkEvidence(answer(error(-32602)), 7)).toEqual(failed);
    expect(linkEvidence(answer(error(-32603)), 7)).toEqual({ ...ok, outcome: 'unknown' });
  });

  it('rejects empty, malformed, incomplete or conflicting replies', () => {
    for (const body of ['', '{', 'null', '[]', '{}', JSON.stringify({ id: 7, result })]) {
      expect(linkEvidence(answer(body), 7)).toEqual(pending);
    }
    for (const bad of [{}, { content: [null] }, { ...result, isError: 'false' }, { content: [{ type: 'text' }] }]) {
      expect(linkEvidence(answer(JSON.stringify({ ...reply, result: bad })), 7)).toEqual({ ...ok, outcome: 'unknown' });
    }
    const both = { ...reply, error: { code: -32601, message: 'example' } };
    expect(linkEvidence(answer(JSON.stringify(both)), 7)).toEqual({ ...ok, outcome: 'unknown' });
    for (const status of [202, 206, 429, 503]) {
      expect(linkEvidence(answer(JSON.stringify(reply), status), 7)).toEqual({ ...ok, outcome: 'unknown' });
    }
  });

  const stream = (body: string) => answer(body, 200, 'text/event-stream; charset=utf-8');

  it.each([
    { jsonrpc: '2.0', id: 7, error: { code: -32602, message: 'invalid' } },
    { ...reply, result: { ...result, isError: true } },
  ])('keeps the actual error visible to answer-size checks despite a same-ID ping (%#)', (failure) => {
    const ping = 'data: {"jsonrpc":"2.0","id":7,"method":"ping"}\n\n';
    const response = 'data: ' + JSON.stringify(failure) + '\n\n';
    expect(linkJson(ping + response, 7)).toEqual(failure);
    expect(linkJson(response + ping, 7)).toEqual(failure);
    expect(linkJson(ping + response)).toEqual(failure);
  });

  it('reads a multiline error as one event and leaves the ping parameters in their request', () => {
    const ping = 'data: {"jsonrpc":"2.0","id":7,"method":"ping","params":\r\ndata: {"id":7,"result":{}}\r\ndata: }\r\n\r\n';
    const failure = 'data: {"jsonrpc":"2.0","id":7,\r\ndata: "error":{"code":-32602,"message":"invalid"}}\r\n\r\n';
    expect(linkJson(ping, 7)).toBeNull();
    expect(linkJson(ping + failure, 7)?.error).toEqual({ code: -32602, message: 'invalid' });
    expect(linkEvidence(stream(ping + failure), 7)).toEqual({ outcome: 'failed', providerCallId: null });
  });

  it('does not use a server request as the answer when the response is absent or unbound', () => {
    const ping = JSON.stringify({ jsonrpc: '2.0', id: 7, method: 'ping' });
    const request = 'data: ' + ping + '\n\n';
    const unbound = { jsonrpc: '2.0', id: null, error: { code: -32600, message: 'invalid' } };
    expect(linkJson(request, 7)).toBeNull();
    expect(linkJson(ping, 7)).toBeNull();
    expect(linkJson(request + 'data: ' + JSON.stringify(unbound) + '\n\n', 7)).toEqual(unbound);
  });

  it('rejects malformed neighbors on either side of a matched SSE reply', () => {
    const event = (data: object) => 'data: ' + JSON.stringify(data) + '\n\n';
    for (const data of [
      {}, { method: 'ping' }, { id: 4, jsonrpc: '2.0' }, { ...reply, id: null },
      { jsonrpc: '2.0', method: 'notifications/progress', id: 2 },
      { jsonrpc: '2.0', method: 'ping', params: 10 },
      { jsonrpc: '2.0', id: 3, result: {}, error: {} },
      { jsonrpc: '2.0', id: 4, error: { code: 123 } },
    ]) {
      expect(linkEvidence(stream(event(data) + event(reply)), 7)).toEqual(pending);
      expect(linkEvidence(stream(event(reply) + event(data)), 7)).toEqual(pending);
    }
    expect(linkEvidence(stream(event({ jsonrpc: '2.0', id: 5, method: 'ping' }) + event(reply)), 7)).toEqual(ok);
    const ping = event({ jsonrpc: '2.0', id: 7, method: 'ping' });
    expect(linkEvidence(stream(ping + event(reply)), 7)).toEqual(ok);
    expect(linkEvidence(stream(event(reply) + ping), 7)).toEqual(ok);
    expect(linkEvidence(stream(ping), 7)).toEqual(pending);
  });

  it.each(['\n', '\r\n', '\r'])('requires a blank line to finish an SSE reply with %p line endings', (eol) => {
    const progress = `data: {"jsonrpc":"2.0","method":"notifications/progress"}${eol}${eol}`;
    const data = 'data: ' + JSON.stringify(reply);
    const complete = data + eol + eol;
    expect(linkEvidence(stream(progress + complete), 7)).toEqual(ok);
    expect(linkEvidence(stream(complete + ': keepalive'), 7)).toEqual(ok);
    for (const tail of [data, data + eol]) {
      expect(linkEvidence(stream(progress + tail), 7)).toEqual(pending);
      expect(linkEvidence(stream(complete + tail), 7)).toEqual(pending);
    }
  });

  it('requires exactly one matching event in an SSE stream, ignoring other requests and notifications', () => {
    const other = 'data: ' + JSON.stringify({ ...reply, id: 8 }) + '\r\n\r\n';
    const notification = 'data: {"jsonrpc":"2.0","method":"progress"}\n\n';
    const match = 'event: message\ndata: ' + JSON.stringify(reply).replace(',"id"', ',\ndata: "id"') + '\n\n';
    expect(linkEvidence(stream(other + notification + match), 7)).toEqual(ok);
    expect(linkEvidence(stream(other + notification), 7)).toEqual(pending);
    expect(linkEvidence(stream(match + match), 7)).toEqual(pending);
    expect(linkEvidence(stream(match + 'data: {'), 7)).toEqual(pending);
    expect(linkEvidence(stream(match + 'data: {\n\n'), 7)).toEqual(pending);
    expect(linkEvidence(stream('data:\n\n' + match), 7)).toEqual(pending);
    expect(linkEvidence(stream(match + notification.trimEnd()), 7)).toEqual(pending);
  });

  it('counts a whole request refused for an empty provider account as not run, a batch too', () => {
    const refused = { ...stream(''), status: 402 };
    expect(linkEvidence(refused, 7)).toEqual({ outcome: 'failed', providerCallId: null });
    expect(linkEvidence(refused, 7, true)).toEqual({ outcome: 'failed', providerCallId: null });
  });
});
