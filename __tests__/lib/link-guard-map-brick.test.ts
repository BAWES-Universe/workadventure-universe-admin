import { asMapBrickReads, neverOnMapBrick } from '@/lib/app-actions/link-guard';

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
});
