'use client';

import { useState, useEffect, useCallback, useRef, useSyncExternalStore } from 'react';
import { useRouter } from 'next/navigation';
import { Button } from '@/components/ui/button';
import { Input } from '@/components/ui/input';
import { Label } from '@/components/ui/label';
import { Alert, AlertDescription } from '@/components/ui/alert';
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogTitle,
  DialogTrigger,
} from '@/components/ui/dialog';
import {
  Select,
  SelectContent,
  SelectItem,
  SelectTrigger,
  SelectValue,
} from '@/components/ui/select';
import { EmptyCard, Figure, Figures, LoadError, LoadingRows, PageHeader, SectionHeader, SettingSwitch } from '../../../components/ds';
import { AppCard, type McpServer } from './app-card';
import type { CardTestResult } from '@/lib/mcp/app-status';
import * as cardWords from './app-card-words';
import { ReplaceKeySheet } from './replace-key-sheet';
import {
  Loader2,
  Plus,
  Trash2,
} from 'lucide-react';

interface McpServerFormData {
  name: string;
  serverUrl: string;
  authType: string;
  authConfig: string;
  headers: { key: string; value: string }[];
  enabled: boolean;
  // OAuth-specific fields (serialized into authConfig on save)
  oauthAuthorizeUrl?: string;
  oauthTokenUrl?: string;
  oauthClientId?: string;
  oauthClientSecret?: string;
  oauthScopes?: string;
}

const emptyForm: McpServerFormData = {
  name: '',
  serverUrl: '',
  authType: 'none',
  authConfig: '',
  headers: [],
  enabled: true,
  oauthAuthorizeUrl: '',
  oauthTokenUrl: '',
  oauthClientId: '',
  oauthClientSecret: '',
  oauthScopes: '',
};

const onLanguage = (changed: () => void) => {
  window.addEventListener('languagechange', changed);
  return () => window.removeEventListener('languagechange', changed);
};

/** The App as the card shows it: with the Test's own answer while the list's is older. A key saved later outdates both. */
function withLiveTest(server: McpServer, live: { result: CardTestResult; testedAt: string } | undefined): McpServer {
  if (!live) return server;
  const at = Date.parse(live.testedAt);
  // A save since the Test clears the list's result, so it is the reconnect's time that says the answer is old
  if (Date.parse(server.lastTestedAt ?? '') >= at || Date.parse(server.reconnectedAt ?? '') > at) return server;
  return { ...server, lastTestResult: live.result, lastTestedAt: live.testedAt };
}

export default function BotMcpServersPage({ params }: { params: Promise<{ id: string }> }) {
  const router = useRouter();
  const [botId, setBotId] = useState<string>('');
  const [servers, setServers] = useState<McpServer[]>([]);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState<string | null>(null);
  const [authChecked, setAuthChecked] = useState(false);

  // Add dialog state
  const [addDialogOpen, setAddDialogOpen] = useState(false);
  const [formData, setFormData] = useState<McpServerFormData>(emptyForm);
  const [submitting, setSubmitting] = useState(false);
  const [formError, setFormError] = useState<string | null>(null);

  // Reset add-dialog state when closed so stale discovery/form data
  // doesn't persist to the next open (e.g., "Auto-configured" showing
  // for a new URL before discovery actually runs)
  const handleAddDialogOpenChange = useCallback((open: boolean) => {
    if (!open) {
      setFormData(emptyForm);
      setFormError(null);
      setOauthDiscovery('idle');
      setDiscoveredAuthUrl('');
      setDiscoveredTokenUrl('');
      setDiscoveredScopes(null);
      setDiscoveryRegistration(null);
      setDiscoveryAuthMethod(null);
    }
    setAddDialogOpen(open);
  }, []);

  const arabic = useSyncExternalStore(onLanguage, () => navigator.language.startsWith('ar'), () => false);
  const words = arabic ? cardWords.ar : cardWords.en;

  // The app whose Replace key box is open. A notice links here with ?replace=<id>
  const [replaceId, setReplaceId] = useState<string | null>(null);
  useEffect(() => {
    setReplaceId(new URLSearchParams(window.location.search).get('replace'));
  }, []);

  // OAuth discovery state
  const [oauthDiscovery, setOauthDiscovery] = useState<'idle' | 'discovering' | 'discovered' | 'not_found'>('idle');
  const [discoveredAuthUrl, setDiscoveredAuthUrl] = useState('');
  const [discoveredTokenUrl, setDiscoveredTokenUrl] = useState('');
  const [discoveredScopes, setDiscoveredScopes] = useState<string[] | null>(null);
  const [discoveryRegistration, setDiscoveryRegistration] = useState<'auto' | 'manual' | null>(null);
  const [discoveryAuthMethod, setDiscoveryAuthMethod] = useState<string | null>(null);

  // Trigger OAuth discovery when serverUrl + authType = oauth
  // Debounce: only fire when user stops typing for 500ms
  useEffect(() => {
    // Reset discovery state whenever serverUrl changes to avoid carrying
    // stale OAuth endpoints from a previous URL (CodeRabbit Major)
    setOauthDiscovery('idle');
    setDiscoveredAuthUrl('');
    setDiscoveredTokenUrl('');
    setDiscoveredScopes(null);
    setDiscoveryRegistration(null);
    setDiscoveryAuthMethod(null);

    if (formData.authType !== 'oauth' || !formData.serverUrl.trim()) {
      return;
    }
    // Only trigger discovery if URL looks valid
    if (!/^https?:\/\/.+/i.test(formData.serverUrl.trim())) {
      setOauthDiscovery('not_found');
      return;
    }
    const abortController = new AbortController();
    const timer = setTimeout(async () => {
      setOauthDiscovery('discovering');
      try {
        const { authenticatedFetch } = await import('@/lib/client-auth');
        const res = await authenticatedFetch(
          `/api/mcp/oauth-discover?serverUrl=${encodeURIComponent(formData.serverUrl)}`,
          { signal: abortController.signal }
        );
        if (abortController.signal.aborted) return;
        if (!res.ok) {
          setOauthDiscovery('not_found');
          return;
        }
        const data = await res.json();
        if (abortController.signal.aborted) return;
        if (data.discovered) {
          setDiscoveredAuthUrl(data.authorizeUrl || '');
          setDiscoveredTokenUrl(data.tokenUrl || '');
          setDiscoveredScopes(data.scopesSupported || null);
          setDiscoveryRegistration(data.registrationStatus || null);
          setDiscoveryAuthMethod(data.registeredAuthMethod || null);
          setOauthDiscovery('discovered');
          // Auto-fill form with discovered endpoints + any registered credentials
          setFormData((prev) => ({
            ...prev,
            oauthAuthorizeUrl: prev.oauthAuthorizeUrl || data.authorizeUrl || '',
            oauthTokenUrl: prev.oauthTokenUrl || data.tokenUrl || '',
            oauthClientId: prev.oauthClientId || data.clientId || '',
            oauthClientSecret: prev.oauthClientSecret || data.clientSecret || '',
          }));
        } else {
          setOauthDiscovery('not_found');
        }
      } catch {
        if (!abortController.signal.aborted) setOauthDiscovery('not_found');
      }
    }, 500);
    return () => {
      clearTimeout(timer);
      abortController.abort();
    };
  }, [formData.serverUrl, formData.authType]);
  const [testingId, setTestingId] = useState<string | null>(null);
  // The app whose Test could not be run at all (what a Test finds is kept by Orbit and read back with the app)
  const [testBrokeId, setTestBrokeId] = useState<string | null>(null);
  // What a Test just answered, shown until the list holds a result at least as new (Orbit may not have been able to keep it)
  const [liveTests, setLiveTests] = useState<Record<string, { result: CardTestResult; testedAt: string }>>({});
  // Only the newest read of the list is applied, so one still on its way never puts back what changed since
  const latestRead = useRef(0);
  const readsUnderWay = useRef(0);

  useEffect(() => {
    async function init() {
      const resolvedParams = await params;
      setBotId(resolvedParams.id);

      try {
        const { authenticatedFetch } = await import('@/lib/client-auth');
        const response = await authenticatedFetch('/api/auth/me');
        if (!response.ok) {
          router.push('/admin/login');
          return;
        }
        setAuthChecked(true);
      } catch {
        router.push('/admin/login');
      }
    }
    init();
  }, [params, router]);

  const fetchServers = useCallback(async () => {
    if (!botId || !authChecked) return;
    const read = ++latestRead.current;
    readsUnderWay.current += 1;
    try {
      setLoading(true);
      setError(null);
      const { authenticatedFetch } = await import('@/lib/client-auth');
      const response = await authenticatedFetch(`/api/bots/${botId}/mcp-servers`);
      if (!response.ok) {
        if (response.status === 404) {
          setError('Brick not found');
          return;
        }
        throw new Error('Failed to fetch apps');
      }
      const data = await response.json();
      if (read === latestRead.current) setServers(data);
    } catch (err) {
      if (read === latestRead.current) setError(err instanceof Error ? err.message : 'An error occurred');
    } finally {
      readsUnderWay.current -= 1;
      if (read === latestRead.current) setLoading(false);
    }
  }, [botId, authChecked]);

  useEffect(() => {
    if (botId && authChecked) {
      fetchServers();
    }
  }, [botId, authChecked, fetchServers]);

  async function handleCreate() {
    setSubmitting(true);
    setFormError(null);

    try {
      const { authenticatedFetch } = await import('@/lib/client-auth');
      const response = await authenticatedFetch(`/api/bots/${botId}/mcp-servers`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          name: formData.name,
          serverUrl: formData.serverUrl,
          authType: formData.authType,
          authConfig: formData.authType === 'oauth'
            ? JSON.stringify({
                authorizeUrl: formData.oauthAuthorizeUrl?.trim() || null,
                tokenUrl: formData.oauthTokenUrl?.trim() || null,
                clientId: (discoveryRegistration === 'auto' && !formData.oauthClientId?.trim()) ? null : (formData.oauthClientId?.trim() || null),
                clientSecret: (discoveryRegistration === 'auto' && !formData.oauthClientSecret?.trim()) ? null : (formData.oauthClientSecret?.trim() || null),
                scopes: formData.oauthScopes?.trim() || null,
                // What the authorization server says it publishes. Recorded so the
                // authorize request can ask for `offline_access` only when the server
                // actually offers it (#187).
                scopesSupported: discoveredScopes && discoveredScopes.length > 0 ? discoveredScopes : undefined,
              })
            : formData.authConfig || null,
          headers: formData.headers.length > 0
            ? Object.fromEntries(formData.headers.filter(h => h.key.trim()).map(h => [h.key.trim(), h.value]))
            : undefined,
          enabled: formData.enabled,
        }),
      });

      if (!response.ok) {
        const data = await response.json();
        if (response.status === 422) {
          setFormError('Maximum of 5 apps per Brick reached');
        } else {
          setFormError(data.error || 'Failed to add the app');
        }
        return;
      }

      handleAddDialogOpenChange(false);
      await fetchServers();
    } catch (err) {
      setFormError(err instanceof Error ? err.message : 'An error occurred');
    } finally {
      setSubmitting(false);
    }
  }

  async function handleToggle(server: McpServer) {
    try {
      const { authenticatedFetch } = await import('@/lib/client-auth');
      const response = await authenticatedFetch(`/api/bots/${botId}/mcp-servers/${server.id}`, {
        method: 'PATCH',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ enabled: !server.enabled }),
      });

      if (!response.ok) throw new Error('Failed to update');

      setServers((prev) =>
        prev.map((s) => (s.id === server.id ? { ...s, enabled: !s.enabled } : s))
      );
      // A read that left before this change would undo it: it is read again instead
      if (readsUnderWay.current > 0) void fetchServers();
    } catch (err) {
      console.error('Error toggling server:', err);
    }
  }

  async function handleDelete(serverId: string) {
    try {
      const { authenticatedFetch } = await import('@/lib/client-auth');
      const response = await authenticatedFetch(`/api/bots/${botId}/mcp-servers/${serverId}`, {
        method: 'DELETE',
      });

      if (!response.ok) throw new Error('Failed to delete');

      setServers((prev) => prev.filter((s) => s.id !== serverId));
      if (readsUnderWay.current > 0) void fetchServers();
    } catch (err) {
      console.error('Error deleting server:', err);
    }
  }

  async function handleTestConnection(server: McpServer) {
    setTestingId(server.id);
    setTestBrokeId(null);
    try {
      const { authenticatedFetch } = await import('@/lib/client-auth');
      const response = await authenticatedFetch(`/api/bots/${botId}/mcp-servers/${server.id}/test`, {
        method: 'POST',
      });
      if (!response.ok) throw new Error(`HTTP ${response.status}`);
      const answer = await response.json().catch(() => null);
      if (answer?.testedAt) setLiveTests((prev) => ({ ...prev, [server.id]: { result: answer, testedAt: answer.testedAt } }));
      await fetchServers();
    } catch (err) {
      console.error('Error testing app:', err);
      setTestBrokeId(server.id);
    } finally {
      setTestingId(null);
    }
  }

  // OAuth connect state
  const [oauthConnectingId, setOauthConnectingId] = useState<string | null>(null);
  const pollRef = useRef<NodeJS.Timeout | null>(null);

  // Clean up poll interval on unmount
  useEffect(() => {
    return () => {
      if (pollRef.current) {
        clearInterval(pollRef.current);
        pollRef.current = null;
      }
    };
  }, []);

  // Close popup window after OAuth completes — only if this window
  // was opened programmatically (window.opener is set), so we don't
  // accidentally close the main admin page if someone navigates here
  // with a stale ?oauth= param from a bookmark or shared link.
  useEffect(() => {
    const params = new URLSearchParams(window.location.search);
    const oauthResult = params.get('oauth');
    if ((oauthResult === 'success' || oauthResult === 'error') && window.opener) {
      window.close();
    }
  }, []);

  async function handleOAuthConnect(server: { id: string; name: string }) {
    // Clear any existing poll interval before starting a new one
    if (pollRef.current) {
      clearInterval(pollRef.current);
      pollRef.current = null;
    }
    setOauthConnectingId(server.id);

    try {
      const { authenticatedFetch } = await import('@/lib/client-auth');
      const redirectUrl = window.location.href.split('?')[0].split('#')[0];
      const response = await authenticatedFetch(
        `/api/bots/${botId}/mcp-servers/${server.id}/oauth/start?redirectUrl=${encodeURIComponent(redirectUrl)}`,
      );

      if (!response.ok) {
        const data = await response.json().catch(() => ({}));
        throw new Error(data.error || 'Failed to start OAuth connection');
      }

      const data = await response.json();
      const authorizeUrl = data.authorizeUrl;

      // Open OAuth popup
      const popup = window.open(authorizeUrl, 'oauth-popup', 'width=600,height=700');
      if (!popup) {
        throw new Error('Popup blocked. Please allow popups for this site.');
      }

      // Poll for popup close
      pollRef.current = setInterval(async () => {
        try {
          if (popup.closed) {
            if (pollRef.current) {
              clearInterval(pollRef.current);
              pollRef.current = null;
            }
            setOauthConnectingId(null);
            await fetchServers();
          }
        } catch {
          // Cross-origin errors during redirect
        }
      }, 500);
    } catch (err) {
      console.error('OAuth connection error:', err);
      setOauthConnectingId(null);
    }
  }

  if (!authChecked || (loading && servers.length === 0 && !error)) {
    return (
      <div className="grid min-w-0 gap-6">
        <LoadingRows label="apps" rows={3} />
      </div>
    );
  }

  if (error) {
    return (
      <div className="grid min-w-0 gap-6">
        {error === 'Brick not found' ? (
          <EmptyCard kind="bot" title="This Brick doesn’t exist." text="It may have been deleted." href="/admin/bots" action="All Bricks" />
        ) : (
          <LoadError label="this Brick’s apps" retry={fetchServers} />
        )}
      </div>
    );
  }

  return (
    <div className="grid min-w-0 gap-6">
      <PageHeader
        kind="bot"
        title="Apps"
        context={
          <span>
            An app gives this Brick more it can do. A Brick can have up to five.
          </span>
        }
        stats={
          <Figures>
            <Figure value={`${servers.length} of 5`} label="in use" />
          </Figures>
        }
        actions={
          <Dialog open={addDialogOpen} onOpenChange={handleAddDialogOpenChange}>
            <DialogTrigger asChild>
              <Button disabled={servers.length >= 5}>
                <Plus aria-hidden="true" /> Add your own app
              </Button>
            </DialogTrigger>
            <DialogContent className="max-h-[90dvh] overflow-y-auto sm:max-w-[500px]">
              <DialogHeader>
                <DialogTitle>Add your own app</DialogTitle>
                <DialogDescription>Paste its MCP link, like Firecrawl</DialogDescription>
              </DialogHeader>

            {formError && (
              <Alert variant="destructive">
                <AlertDescription>{formError}</AlertDescription>
              </Alert>
            )}

            <div className="grid gap-4 py-4">
              <div className="grid gap-2">
                <Label htmlFor="name">Name</Label>
                <Input
                  className="h-11"
                  id="name"
                  placeholder="My app"
                  value={formData.name}
                  onChange={(e) => setFormData({ ...formData, name: e.target.value })}
                />
              </div>

              <div className="grid gap-2">
                <Label htmlFor="serverUrl">Link</Label>
                <Input
                  className="h-11"
                  id="serverUrl"
                  placeholder="https://example.com/mcp"
                  value={formData.serverUrl}
                  onChange={(e) => setFormData({ ...formData, serverUrl: e.target.value })}
                />
              </div>

              <div className="grid gap-2">
                <Label htmlFor="authType">Authentication</Label>
                <Select
                  value={formData.authType}
                  onValueChange={(value) => setFormData({ ...formData, authType: value })}
                >
                  <SelectTrigger id="authType" className="h-11">
                    <SelectValue placeholder="Select auth type" />
                  </SelectTrigger>
                  <SelectContent>
                    <SelectItem value="none">None</SelectItem>
                    <SelectItem value="bearer">Bearer token</SelectItem>
                    <SelectItem value="api-key">API key</SelectItem>
                    <SelectItem value="oauth">OAuth (Connect)</SelectItem>
                  </SelectContent>
                </Select>
              </div>

              {formData.authType !== 'none' && formData.authType !== 'oauth' && (
                <div className="grid gap-2">
                  <Label htmlFor="authConfig">
                    {formData.authType === 'bearer' ? 'Bearer token' : 'API key'}
                  </Label>
                  <Input
                    className="h-11"
                    id="authConfig"
                    type="password"
                    placeholder={
                      formData.authType === 'bearer' ? 'Enter bearer token' : 'Enter API key'
                    }
                    value={formData.authConfig}
                    onChange={(e) => setFormData({ ...formData, authConfig: e.target.value })}
                  />
                </div>
              )}

              {formData.authType === 'oauth' && (
                <>
                  {oauthDiscovery === 'discovering' && (
                    <div className="flex items-center gap-2 text-sm text-muted-foreground py-2">
                      <Loader2 className="h-4 w-4 animate-spin" />
                      Discovering OAuth endpoints…
                    </div>
                  )}

                  {oauthDiscovery === 'discovered' && discoveryRegistration === 'auto' && (
                    <>
                      <div className="flex items-center gap-2 text-sm text-emerald-600 dark:text-emerald-400 py-1">
                        <span className="h-2 w-2 rounded-full bg-emerald-500" />
                        Auto-configured
                        <span className="text-muted-foreground">— OAuth and credentials auto-discovered</span>
                      </div>

                      <div className="grid gap-2">
                        <Label htmlFor="oauthScopes">Scopes (optional)</Label>
                        <Input
                          className="h-11"
                          id="oauthScopes"
                          placeholder="read write"
                          value={formData.oauthScopes || ''}
                          onChange={(e) => setFormData({ ...formData, oauthScopes: e.target.value })}
                        />
                      </div>
                    </>
                  )}

                  {oauthDiscovery === 'discovered' && discoveryRegistration === 'manual' && (
                    <>
                      <div className="flex items-center gap-2 text-sm text-emerald-600 dark:text-emerald-400 py-1">
                        <span className="h-2 w-2 rounded-full bg-emerald-500" />
                        Endpoints discovered
                        <span className="text-muted-foreground">— provide client credentials from your provider</span>
                      </div>

                      <div className="grid gap-2">
                        <Label htmlFor="oauthClientId">Client ID</Label>
                        <Input
                          className="h-11"
                          id="oauthClientId"
                          placeholder="Client ID from the OAuth provider"
                          value={formData.oauthClientId || ''}
                          onChange={(e) => setFormData({ ...formData, oauthClientId: e.target.value })}
                        />
                      </div>
                      <div className="grid gap-2">
                        <Label htmlFor="oauthClientSecret">Client secret</Label>
                        <Input
                          className="h-11"
                          id="oauthClientSecret"
                          type="password"
                          placeholder="Client secret from the OAuth provider"
                          value={formData.oauthClientSecret || ''}
                          onChange={(e) => setFormData({ ...formData, oauthClientSecret: e.target.value })}
                        />
                      </div>
                      <div className="grid gap-2">
                        <Label htmlFor="oauthScopes">Scopes (optional)</Label>
                        <Input
                          className="h-11"
                          id="oauthScopes"
                          placeholder="read write"
                          value={formData.oauthScopes || ''}
                          onChange={(e) => setFormData({ ...formData, oauthScopes: e.target.value })}
                        />
                      </div>
                    </>
                  )}

                  {oauthDiscovery === 'not_found' && (
                    <>
                      <p className="text-sm text-muted-foreground py-1">
                        Could not auto-discover OAuth endpoints. Enter the details from your provider manually.
                      </p>
                      <div className="grid gap-2">
                        <Label htmlFor="oauthAuthorizeUrl">Authorize URL</Label>
                        <Input
                          className="h-11"
                          id="oauthAuthorizeUrl"
                          placeholder="https://app.provider.com/oauth/authorize"
                          value={formData.oauthAuthorizeUrl || ''}
                          onChange={(e) => setFormData({ ...formData, oauthAuthorizeUrl: e.target.value })}
                        />
                      </div>
                      <div className="grid gap-2">
                        <Label htmlFor="oauthTokenUrl">Token URL</Label>
                        <Input
                          className="h-11"
                          id="oauthTokenUrl"
                          placeholder="https://app.provider.com/oauth/token"
                          value={formData.oauthTokenUrl || ''}
                          onChange={(e) => setFormData({ ...formData, oauthTokenUrl: e.target.value })}
                        />
                      </div>
                      <div className="grid gap-2">
                        <Label htmlFor="oauthClientId">Client ID</Label>
                        <Input
                          className="h-11"
                          id="oauthClientId"
                          placeholder="Client ID from the OAuth provider"
                          value={formData.oauthClientId || ''}
                          onChange={(e) => setFormData({ ...formData, oauthClientId: e.target.value })}
                        />
                      </div>
                      <div className="grid gap-2">
                        <Label htmlFor="oauthClientSecret">Client secret</Label>
                        <Input
                          className="h-11"
                          id="oauthClientSecret"
                          type="password"
                          placeholder="Client secret from the OAuth provider"
                          value={formData.oauthClientSecret || ''}
                          onChange={(e) => setFormData({ ...formData, oauthClientSecret: e.target.value })}
                        />
                      </div>
                      <div className="grid gap-2">
                        <Label htmlFor="oauthScopes">Scopes (optional)</Label>
                        <Input
                          className="h-11"
                          id="oauthScopes"
                          placeholder="read write"
                          value={formData.oauthScopes || ''}
                          onChange={(e) => setFormData({ ...formData, oauthScopes: e.target.value })}
                        />
                      </div>
                    </>
                  )}
                </>
              )}

              {/* Extra Headers */}
              <div className="grid gap-2">
                <span className="text-sm font-medium leading-none">Extra headers</span>
                {formData.headers.map((header, index) => (
                  <div key={index} className="flex items-center gap-2">
                    <Input
                      aria-label="Header name"
                      placeholder="Header name"
                      value={header.key}
                      onChange={(e) => {
                        const newHeaders = [...formData.headers];
                        newHeaders[index] = { ...newHeaders[index], key: e.target.value };
                        setFormData({ ...formData, headers: newHeaders });
                      }}
                      className="h-11 min-w-0 flex-1"
                    />
                    <Input
                      aria-label="Header value"
                      placeholder="Value"
                      type="password"
                      value={header.value}
                      onChange={(e) => {
                        const newHeaders = [...formData.headers];
                        newHeaders[index] = { ...newHeaders[index], value: e.target.value };
                        setFormData({ ...formData, headers: newHeaders });
                      }}
                      className="h-11 min-w-0 flex-1"
                    />
                    <Button
                      type="button"
                      variant="ghost"
                      size="icon"
                      className="h-11 w-11 shrink-0"
                      aria-label="Remove header"
                      onClick={() => {
                        setFormData({
                          ...formData,
                          headers: formData.headers.filter((_, i) => i !== index),
                        });
                      }}
                    >
                      <Trash2 className="h-4 w-4" />
                    </Button>
                  </div>
                ))}
                <Button
                  type="button"
                  variant="outline"
                  onClick={() => {
                    setFormData({
                      ...formData,
                      headers: [...formData.headers, { key: '', value: '' }],
                    });
                  }}
                  className="w-fit"
                >
                  <Plus className="mr-2 h-4 w-4" />
                  Add header
                </Button>
              </div>

              <SettingSwitch
                id="enabled"
                label="Enabled"
                hint="On: the Brick can use this app as soon as it’s added. Off: added but unused."
                checked={formData.enabled}
                onChange={(checked) => setFormData({ ...formData, enabled: checked })}
              />
            </div>

              <DialogFooter className="gap-2">
                <Button type="button" variant="outline" className="h-11" onClick={() => handleAddDialogOpenChange(false)}>
                  Cancel
                </Button>
                <Button
                  className="h-11"
                  onClick={handleCreate}
                  disabled={submitting || oauthDiscovery === 'discovering' || (formData.authType === 'oauth' && oauthDiscovery === 'idle') || !formData.name || !formData.serverUrl}
                >
                  {submitting ? <Loader2 className="animate-spin" aria-hidden="true" /> : null}
                  Add app
                </Button>
              </DialogFooter>
            </DialogContent>
          </Dialog>
        }
      />

      {servers.length === 0 ? (
        <div className="grid gap-3">
          <EmptyCard kind="bot" title="No apps yet." text="Add one to give this Brick more it can do." />
          <div>
            <Button variant="outline" className="h-11" onClick={() => setAddDialogOpen(true)}>
              <Plus aria-hidden="true" /> Add your own app
            </Button>
          </div>
        </div>
      ) : (
        <section aria-labelledby="mcp-list" className="min-w-0">
          <SectionHeader id="mcp-list" title="Apps" count={servers.length} />
          <div className="grid min-w-0 gap-3">
            {servers.map((server) => (
              <AppCard
                key={server.id}
                server={withLiveTest(server, liveTests[server.id])}
                words={words}
                arabic={arabic}
                testing={testingId === server.id}
                testBroke={testBrokeId === server.id}
                signingIn={oauthConnectingId === server.id}
                onTest={() => handleTestConnection(server)}
                onToggle={() => handleToggle(server)}
                onDelete={() => handleDelete(server.id)}
                onReplaceKey={() => setReplaceId(server.id)}
                onSignIn={() => handleOAuthConnect(server)}
              />
            ))}
          </div>
        </section>
      )}

      {servers
        .filter((server) => server.id === replaceId && !server.connectionId && (server.authType === 'api-key' || server.authType === 'bearer'))
        .map((server) => (
          <ReplaceKeySheet
            key={server.id}
            botId={botId}
            server={server}
            words={words}
            arabic={arabic}
            onClose={(changed) => {
              setReplaceId(null);
              // Opened from a notice: the address is left as the page's own, so a reload does not open it again
              window.history.replaceState(null, '', window.location.pathname);
              if (changed) void fetchServers();
            }}
          />
        ))}
    </div>
  );
}
