'use client';

import { useState, useEffect, useCallback, useRef, useSyncExternalStore } from 'react';
import { issuerForEndpoints } from '@/lib/mcp/oauth-token';
import { useRouter } from 'next/navigation';
import { connectWords } from '@/lib/app-demand-words';
import { Button } from '@/components/ui/button';
import { Input } from '@/components/ui/input';
import { Label } from '@/components/ui/label';
import { Alert, AlertDescription } from '@/components/ui/alert';
import { Switch } from '@/components/ui/switch';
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
import { Pill } from '../../bots-ui';
import { resultFromTestAnswer, summarizeTestResult, type McpTestResult } from '@/lib/mcp/test-result';
import {
  AlertDialog,
  AlertDialogAction,
  AlertDialogCancel,
  AlertDialogContent,
  AlertDialogDescription,
  AlertDialogFooter,
  AlertDialogHeader,
  AlertDialogTitle,
  AlertDialogTrigger,
} from '@/components/ui/alert-dialog';
import {
  Loader2,
  Plus,
  Trash2,
  TestTube,
  ExternalLink,
} from 'lucide-react';

type AppTestResult = McpTestResult & { checkKind?: 'catalog' };

const languageChanges = (notify: () => void) => {
  window.addEventListener('languagechange', notify);
  return () => window.removeEventListener('languagechange', notify);
};

interface McpServer {
  id: string;
  botId: string;
  name: string;
  serverUrl: string;
  authType: string;
  oauthConnected?: boolean;
  /** True when refreshing is impossible and only a human re-authorization can fix it. */
  oauthReconnectRequired?: boolean;
  oauthReconnectReason?: string | null;
  /** Access-token expiry (ISO). Absent for non-OAuth and for configs predating expiry capture. */
  oauthExpiresAt?: string | null;
  enabled: boolean;
  headers?: Record<string, string>;
  lastTestedAt?: string | null;
  lastTestResult?: AppTestResult | null;
  /** What the bot server saw when it really used the server (game #1819) */
  signInLostAt?: string | null;
  noAnswerAt?: string | null;
  createdAt: string;
  updatedAt: string;
}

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

export default function BotMcpServersPage({ params }: { params: Promise<{ id: string }> }) {
  const router = useRouter();
  const arabic = useSyncExternalStore(languageChanges, () => navigator.language.startsWith('ar'), () => false);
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
  // An address that is sent without encryption is allowed: the person is told, and chooses
  const notSecure = /^http:\/\//i.test(formData.serverUrl.trim());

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
      setRegisteredClient(null);
    }
    setAddDialogOpen(open);
  }, []);

  // Delete dialog state
  const [deleteServerId, setDeleteServerId] = useState<string | null>(null);

  // OAuth discovery state
  const [oauthDiscovery, setOauthDiscovery] = useState<'idle' | 'discovering' | 'discovered' | 'not_found'>('idle');
  const [discoveredAuthUrl, setDiscoveredAuthUrl] = useState('');
  const [discoveredTokenUrl, setDiscoveredTokenUrl] = useState('');
  const [discoveredScopes, setDiscoveredScopes] = useState<string[] | null>(null);
  const [discoveryRegistration, setDiscoveryRegistration] = useState<'auto' | 'manual' | null>(null);
  const [registeredClient, setRegisteredClient] = useState<{ id: string; method: string } | null>(null);
  // Who the sign-in said it is, and the host that gets the code when it is of another site than the sign-in page
  const [discoveredIssuer, setDiscoveredIssuer] = useState<string | null>(null);
  const [discoveredElsewhere, setDiscoveredElsewhere] = useState<string | null>(null);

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
    setRegisteredClient(null);
    setDiscoveredIssuer(null);
    setDiscoveredElsewhere(null);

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
          setRegisteredClient(data.clientId && data.registeredAuthMethod ? { id: data.clientId, method: data.registeredAuthMethod } : null);
          setDiscoveredIssuer(data.issuer || null);
          setDiscoveredElsewhere(data.tokenElsewhere ? data.tokenHost : null);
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
  const [testResults, setTestResults] = useState<
    Record<string, { result: AppTestResult; testedAt: Date }>
  >({});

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
      setServers(data);
    } catch (err) {
      setError(err instanceof Error ? err.message : 'An error occurred');
    } finally {
      setLoading(false);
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
                tokenAuthMethod: registeredClient?.method === 'client_secret_basic' && registeredClient.id === formData.oauthClientId?.trim() &&
                  formData.oauthAuthorizeUrl?.trim() === discoveredAuthUrl && formData.oauthTokenUrl?.trim() === discoveredTokenUrl
                  ? registeredClient.method : undefined,
                scopes: formData.oauthScopes?.trim() || null,
                // What the authorization server says it publishes. Recorded so the
                // authorize request can ask for `offline_access` only when the server
                // actually offers it (#187).
                scopesSupported: discoveredScopes && discoveredScopes.length > 0 ? discoveredScopes : undefined,
                // Checked against what the sign-in says when it comes back, for the addresses it was said with
                issuer: issuerForEndpoints({ issuer: discoveredIssuer, authorizeUrl: discoveredAuthUrl, tokenUrl: discoveredTokenUrl }, formData.oauthAuthorizeUrl, formData.oauthTokenUrl),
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
    } catch (err) {
      console.error('Error toggling server:', err);
    }
  }

  async function handleDelete() {
    if (!deleteServerId) return;

    try {
      const { authenticatedFetch } = await import('@/lib/client-auth');
      const response = await authenticatedFetch(`/api/bots/${botId}/mcp-servers/${deleteServerId}`, {
        method: 'DELETE',
      });

      if (!response.ok) throw new Error('Failed to delete');

      setDeleteServerId(null);
      setServers((prev) => prev.filter((s) => s.id !== deleteServerId));
    } catch (err) {
      console.error('Error deleting server:', err);
    }
  }

  // Bumped for a server when it is reconnected. A test started before the reconnect
  // describes the old authorization, so its result is discarded when it lands (#193 review).
  const testGenerationRef = useRef<Record<string, number>>({});

  async function handleTestConnection(server: McpServer) {
    setTestingId(server.id);
    const generation = testGenerationRef.current[server.id] ?? 0;
    const isCurrent = () => (testGenerationRef.current[server.id] ?? 0) === generation;

    try {
      const { authenticatedFetch } = await import('@/lib/client-auth');
      const response = await authenticatedFetch(`/api/bots/${botId}/mcp-servers/${server.id}/test`, {
        method: 'POST',
      });

      if (!response.ok) {
        const text = await response.text().catch(() => '');
        throw new Error(`HTTP ${response.status}: ${response.statusText}${text ? ' — ' + text : ''}`);
      }

      const data = await response.json();

      // Keep the failure detail the API captured (error code, WWW-Authenticate)
      // so the row shows the cause immediately, not just the status text (#186).
      const result: AppTestResult = resultFromTestAnswer(data);
      if (data.checkKind === 'catalog') result.checkKind = 'catalog';

      if (isCurrent()) {
        setTestResults((prev) => ({ ...prev, [server.id]: { result, testedAt: new Date() } }));
      }
    } catch (err) {
      if (!isCurrent()) return;
      setTestResults((prev) => ({
        ...prev,
        [server.id]: {
          result: {
            success: false,
            toolCount: 0,
            toolNames: [],
            error: err instanceof Error ? err.message : 'Connection failed',
          },
          testedAt: new Date(),
        },
      }));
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
            // A test run before the reconnect describes the old authorization. Drop it so
            // the row is shown from the reloaded state, not a stale live result (#193 review).
            // A test still in flight is from before the reconnect too, so its result is
            // discarded when it lands.
            testGenerationRef.current[server.id] = (testGenerationRef.current[server.id] ?? 0) + 1;
            setTestResults((prev) => {
              const next = { ...prev };
              delete next[server.id];
              return next;
            });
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
        title={arabic ? 'التطبيقات' : 'Apps'}
        context={
          <span>
            {arabic ? 'يمنح التطبيق هذا الـBrick قدرات إضافية. يمكنك إضافة خمسة تطبيقات كحدّ أقصى.' : 'An app gives this Brick more it can do. A Brick can have up to five.'}
          </span>
        }
        stats={
          <Figures>
            <Figure value={arabic ? `${servers.length} من 5` : `${servers.length} of 5`} label={arabic ? 'قيد الاستخدام' : 'in use'} />
          </Figures>
        }
        actions={
          <Dialog open={addDialogOpen} onOpenChange={handleAddDialogOpenChange}>
            <DialogTrigger asChild>
              <Button disabled={servers.length >= 5}>
                <Plus aria-hidden="true" /> {arabic ? 'إضافة تطبيق مخصص' : 'Add your own app'}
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
                {notSecure && (
                  <p className="text-sm text-amber-600 dark:text-amber-400" data-testid="mcp-not-secure">
                    This address isn’t secure. Others could read what is sent to it, including sign-ins.
                  </p>
                )}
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

                  {oauthDiscovery === 'discovered' && discoveredElsewhere && (
                    <p role="status" className="text-sm text-amber-400 [overflow-wrap:anywhere]" data-testid="oauth-elsewhere">
                      {connectWords.elsewhere(discoveredElsewhere)}
                    </p>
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
                  {notSecure ? 'Add anyway' : 'Add app'}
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
              <Plus aria-hidden="true" /> {arabic ? 'إضافة تطبيق مخصص' : 'Add your own app'}
            </Button>
          </div>
        </div>
      ) : (
        <section aria-labelledby="mcp-list" className="min-w-0">
          {arabic
            ? <SectionHeader id="mcp-list" title="تطبيقات هذا Brick" count={servers.length} />
            : <SectionHeader id="mcp-list" title="Apps" count={servers.length} />}
          <div className="grid min-w-0 gap-3">
            {servers.map((server) => {
              const live = testResults[server.id];
              const tested = live ? live.result : server.lastTestResult;
              const summary = summarizeTestResult(
                tested,
                {
                  testedAt: live ? live.testedAt : server.lastTestedAt,
                  // A stored result is judged against the connection's token state:
                  // an expired but renewable token is flagged without a re-authorize
                  // prompt, and a recorded verdict (which clears the expiry) is never
                  // shown as green. A test run just now is newer than that state,
                  // which is not reloaded after a test (a test can renew the token),
                  // so it is shown as it came back.
                  oauthExpiresAt: live ? null : server.oauthExpiresAt,
                  reconnectRequired: live ? undefined : server.oauthReconnectRequired,
                }
              );
              // A live success names the tools inline; a stored one does not.
              const detail =
                live && live.result.success && live.result.toolNames.length > 0
                  ? `${summary.detail ?? `tested ${'just now'}`} · ${live.result.toolNames.join(', ')}`
                  : summary.detail;
              const toneClass =
                summary.tone === 'ok'
                  ? 'text-green-600 dark:text-green-400'
                  : summary.tone === 'stale'
                    ? 'text-amber-600 dark:text-amber-400'
                    : summary.tone === 'error'
                      ? 'text-red-600 dark:text-red-400'
                      : 'text-muted-foreground';
              return (
                <article key={server.id} className="grid min-w-0 gap-4 rounded-2xl border bg-card p-4 sm:p-5">
                  <div className="flex flex-wrap items-start justify-between gap-3">
                    <div className="min-w-0 space-y-1">
                      <h3 className="orbit-display text-base font-semibold [overflow-wrap:anywhere]">{server.name}</h3>
                      <a
                        href={server.serverUrl}
                        target="_blank"
                        rel="noopener noreferrer"
                        className="inline-flex max-w-full items-center gap-1 text-sm text-muted-foreground underline-offset-4 hover:text-foreground hover:underline"
                      >
                        <span className="truncate">{server.serverUrl}</span>
                        <ExternalLink className="h-3 w-3 shrink-0" aria-hidden="true" />
                      </a>
                      <div className="flex flex-wrap gap-1.5 pt-1">
                        <Pill>{server.authType === 'none' ? (arabic ? 'بلا تسجيل دخول' : 'No auth') : server.authType}</Pill>
                        {server.authType === 'oauth' && server.oauthConnected && !server.signInLostAt && <Pill tone="ok">Connected</Pill>}
                      </div>
                    </div>
                    <label className="flex min-h-11 items-center gap-2 text-sm">
                      <Switch
                        aria-label={arabic ? `تفعيل ${server.name}` : `Toggle ${server.name} enabled`}
                        checked={server.enabled}
                        onCheckedChange={() => handleToggle(server)}
                      />
                      {server.enabled ? (arabic ? 'مفعّل' : 'Enabled') : (arabic ? 'معطّل' : 'Disabled')}
                    </label>
                  </div>

                  <div className="min-w-0 text-xs">
                    <span className="font-medium text-muted-foreground">{arabic ? 'ما يمكنه فعله: ' : 'What it can do: '}</span>
                    {testingId === server.id ? (
                      <span className="text-muted-foreground">Testing…</span>
                    ) : (
                      <>
                        <span className={toneClass} title={detail}>
                          {tested?.checkKind === 'catalog' && tested.success
                            ? arabic
                              ? <bdi dir="rtl">تمّ التحقّق من الدليل · عدد الإجراءات {tested.toolCount}</bdi>
                              : `Catalog checked · ${tested.toolCount} ${tested.toolCount === 1 ? 'action' : 'actions'}`
                            : summary.label}
                        </span>
                        {detail && (
                          <span className="mt-0.5 block break-all text-muted-foreground" title={detail}>
                            {arabic && tested?.checkKind === 'catalog' && detail === 'tested just now' ? 'اختُبر الآن' : detail}
                          </span>
                        )}
                      </>
                    )}
                    {testingId !== server.id && (server.signInLostAt || server.noAnswerAt) && (
                      <span className="mt-1 block text-red-600 dark:text-red-400" data-testid="mcp-live-state">
                        {server.signInLostAt
                          ? `Sign-in expired · since ${new Date(server.signInLostAt).toLocaleTimeString([], { hour: 'numeric', minute: '2-digit' })}`
                          : `Didn’t answer · ${new Date(server.noAnswerAt as string).toLocaleTimeString([], { hour: 'numeric', minute: '2-digit' })}`}
                      </span>
                    )}
                    {server.authType === 'oauth' && server.oauthReconnectRequired && server.oauthReconnectReason && (
                      <span className="mt-1 block text-amber-600 dark:text-amber-400">{server.oauthReconnectReason}</span>
                    )}
                  </div>

                  <div className="flex flex-wrap gap-2 border-t pt-4">
                    <Button
                      variant="outline"
                      className="h-11"
                      onClick={() => handleTestConnection(server)}
                      disabled={testingId === server.id}
                    >
                      {testingId === server.id ? (
                        <Loader2 className="animate-spin" aria-hidden="true" />
                      ) : (
                        <TestTube aria-hidden="true" />
                      )}
                      {arabic ? 'اختبار' : 'Test'}
                    </Button>

                    {server.authType === 'oauth' && (!server.oauthConnected || !!server.signInLostAt) && (
                      <Button
                        variant="outline"
                        className="h-11"
                        onClick={() => handleOAuthConnect(server)}
                        disabled={oauthConnectingId === server.id}
                      >
                        {oauthConnectingId === server.id && <Loader2 className="animate-spin" aria-hidden="true" />}
                        {server.oauthReconnectRequired || server.signInLostAt ? 'Reconnect' : 'Connect with OAuth'}
                      </Button>
                    )}

                    <AlertDialog>
                      <AlertDialogTrigger asChild>
                        <Button
                          variant="ghost"
                          className="h-11 text-destructive hover:text-destructive"
                          aria-label={arabic ? `حذف ${server.name}` : `Delete ${server.name}`}
                          onClick={() => setDeleteServerId(server.id)}
                        >
                          <Trash2 aria-hidden="true" />
                          {arabic ? 'حذف' : 'Delete'}
                        </Button>
                      </AlertDialogTrigger>
                      <AlertDialogContent>
                        <AlertDialogHeader>
                          <AlertDialogTitle>Delete app</AlertDialogTitle>
                          <AlertDialogDescription>
                            Are you sure you want to delete &ldquo;{server.name}&rdquo;? This action cannot be
                            undone. The Brick will lose access to this app.
                          </AlertDialogDescription>
                        </AlertDialogHeader>
                        <AlertDialogFooter>
                          <AlertDialogCancel onClick={() => setDeleteServerId(null)}>
                            Cancel
                          </AlertDialogCancel>
                          <AlertDialogAction
                            className="bg-destructive text-destructive-foreground hover:bg-destructive/90"
                            onClick={handleDelete}
                          >
                            {arabic ? 'حذف' : 'Delete'}
                          </AlertDialogAction>
                        </AlertDialogFooter>
                      </AlertDialogContent>
                    </AlertDialog>
                  </div>
                </article>
              );
            })}
          </div>
        </section>
      )}
    </div>
  );
}
