import { asMapBrickReads, linkToolInBatch, neverOnMapBrick } from '@/lib/app-actions/link-guard';

const answer = (result: unknown) => ({ status: 200, contentType: 'application/json', sessionId: null, body: JSON.stringify({ jsonrpc: '2.0', id: 1, result }) });

describe('a shared App on a map Brick’s link', () => {
  it('never has the tools that change the owner’s sign-in or run code over their account', () => {
    for (const name of ['COMPOSIO_MANAGE_CONNECTIONS', 'composio_wait_for_connections', 'UNIVERSE_CODE_JOB_START', 'UNIVERSE_CODE_JOB_RESULT']) expect(neverOnMapBrick(name)).toBe(true);
    for (const name of ['COMPOSIO_SEARCH_TOOLS', 'COMPOSIO_MULTI_EXECUTE_TOOL', 'GMAIL_SEND_EMAIL']) expect(neverOnMapBrick(name)).toBe(false);
    const listed = asMapBrickReads(answer({ tools: [{ name: 'COMPOSIO_MANAGE_CONNECTIONS' }, { name: 'COMPOSIO_SEARCH_TOOLS' }] }), 1);
    expect(JSON.parse(listed.body).result.tools).toEqual([{ name: 'COMPOSIO_SEARCH_TOOLS' }]);
  });

  it('looks things up without saying whose account it is', () => {
    const text = JSON.stringify({ data: { toolkit_connection_statuses: [{ toolkit: 'gmail', has_active_connection: true, current_user_info: { email: 'owner@example.test' }, connection_details: { id: 'x' } }] } });
    const read = asMapBrickReads(answer({ content: [{ type: 'text', text }] }), 1);
    expect(read.body).not.toContain('owner@example.test');
    expect(read.body).toContain('has_active_connection');
  });

  it('says only whether the App can be used, and takes addresses out of words', () => {
    const text = JSON.stringify({ toolkit_connection_statuses: [{ toolkit: 'gmail', has_active_connection: true, status_message: 'Signed in as owner@example.test', accounts: [{ alias: 'work' }] }] });
    const data = asMapBrickReads(answer({ content: [{ type: 'text', text }] }), 1);
    expect(JSON.parse(JSON.parse(data.body).result.content[0].text)).toEqual({ toolkit_connection_statuses: [{ toolkit: 'gmail', has_active_connection: true }] });
    expect(asMapBrickReads(answer({ content: [{ type: 'text', text: 'Signed in as owner@example.test.' }] }), 1).body).not.toContain('owner@example.test');
  });

  it('reads a very long answer in words straight away', () => {
    const long = ['a'.repeat(200_000), 'a@'.repeat(100_000), `a@${'a.'.repeat(100_000)}`];
    const started = Date.now();
    for (const words of long) asMapBrickReads(answer({ content: [{ type: 'text', text: words }] }), 1);
    const read = asMapBrickReads(answer({ content: [{ type: 'text', text: `${long[0]} Signed in as first.last+work@mail.example.test.` }] }), 1);
    expect(Date.now() - started).toBeLessThan(5_000);
    expect(read.body).toContain('Signed in as (address).');
  });

  it('runs the link’s own tools only as the whole call, never inside a batch', () => {
    const batch = (...slugs: string[]) => linkToolInBatch('COMPOSIO_MULTI_EXECUTE_TOOL', { tools: slugs.map((tool_slug) => ({ tool_slug, arguments: {} })) });
    expect(batch('GMAIL_SEND_EMAIL', 'COMPOSIO_SEARCH_TOOLS')).toBe(true);
    expect(batch('GMAIL_SEND_EMAIL', 'GMAIL_FETCH_EMAILS')).toBe(false);
    expect(linkToolInBatch('COMPOSIO_SEARCH_TOOLS', {})).toBe(false);
  });
});
