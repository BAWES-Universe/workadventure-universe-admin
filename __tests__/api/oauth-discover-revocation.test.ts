import { NextRequest } from 'next/server';
import { GET } from '@/app/api/mcp/oauth-discover/route';
import { pinnedFetch } from '@/lib/mcp/outbound-guard';

jest.mock('@/lib/mcp/outbound-guard', () => ({ pinnedFetch: jest.fn() }));

it('a legacy discovery request cannot contact the App or register a client without owner consent', async () => {
  const fetch = jest.spyOn(global, 'fetch').mockRejectedValue(new Error('No requests'));
  try {
    const response = await GET(new NextRequest('https://admin.example/api/mcp/oauth-discover?serverUrl=https://app.example/mcp'));
    expect(response.status).toBe(409);
    expect(await response.json()).toMatchObject({ check: '/apps/check' });
    expect(pinnedFetch).not.toHaveBeenCalled();
    expect(fetch).not.toHaveBeenCalled();
  } finally {
    fetch.mockRestore();
  }
});
