import { useCallback, useEffect, useRef, useState } from 'react';
import type {
  AccountConnectionTestResult,
  AccountProvisionResult,
  AuthStatus,
  CreateAlertRuleInput,
  CreateBybitAccountInput,
  DashboardState,
  ManualOrderInput,
  PortfolioRefreshResponse,
  StrategyActionRecord,
  SystemLog,
  TestAlertResult,
  TradingMode,
  UpdateAlertRuleInput,
  UpdateBotConfigInput,
  UpdateBybitAccountInput,
  UpdatePositionStopsInput,
  WsBroadcastMessage,
} from '../../shared/schemas/trading';

export interface MutationResult<T = unknown> {
  ok: boolean;
  data?: T;
  error?: string;
  needsAuth?: boolean;
}

export function useTradingSocket() {
  const [selectedAccountId, setSelectedAccountId] = useState<string>('ALL');
  const selectedAccountRef = useRef<string>('ALL');
  const wsRef = useRef<WebSocket | null>(null);

  const [state, setState] = useState<DashboardState | null>(null);
  const [authStatus, setAuthStatus] = useState<AuthStatus>({
    configured: false,
    source: 'UNCONFIGURED',
    authenticated: false,
  });
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState<string | null>(null);
  const [wsConnected, setWsConnected] = useState(false);
  const [alertBanner, setAlertBanner] = useState<SystemLog | null>(null);
  const [latestStrategyAction, setLatestStrategyAction] = useState<StrategyActionRecord | null>(null);

  // Keep operator session token strictly in React memory (never localStorage/sessionStorage)
  const authTokenRef = useRef<string | null>(null);
  const [isAuthenticated, setIsAuthenticated] = useState(false);

  const fetchAuthStatus = useCallback(async () => {
    try {
      const headers: Record<string, string> = {};
      if (authTokenRef.current) {
        headers.Authorization = `Bearer ${authTokenRef.current}`;
      }
      const res = await fetch('/api/auth/status', { headers });
      if (res.ok) {
        const data = (await res.json()) as AuthStatus;
        setAuthStatus(data);
        setIsAuthenticated(data.authenticated);
      }
    } catch {
      // Handled by main state fetch
    }
  }, []);

  const fetchState = useCallback(async (overrideAccountId?: string) => {
    const scope = overrideAccountId ?? selectedAccountRef.current;
    try {
      setError(null);
      const res = await fetch(`/api/state?accountId=${encodeURIComponent(scope)}`);
      if (!res.ok) {
        throw new Error(`Server returned HTTP ${res.status}`);
      }
      const data = (await res.json()) as DashboardState;
      setState(data);
      if (data.selectedAccountId !== selectedAccountRef.current) {
        selectedAccountRef.current = data.selectedAccountId;
        setSelectedAccountId(data.selectedAccountId);
      }
      setLoading(false);
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Unable to reach trading bot backend');
      setLoading(false);
    }
  }, []);

  const selectAccount = useCallback(
    (accountId: string) => {
      const next = accountId.trim() || 'ALL';
      selectedAccountRef.current = next;
      setSelectedAccountId(next);
      if (wsRef.current && wsRef.current.readyState === WebSocket.OPEN) {
        wsRef.current.send(JSON.stringify({ type: 'subscribe:account', accountId: next }));
      }
      void fetchState(next);
    },
    [fetchState]
  );

  useEffect(() => {
    void fetchState('ALL');
    void fetchAuthStatus();
  }, [fetchState, fetchAuthStatus]);

  useEffect(() => {
    let ws: WebSocket | null = null;
    let reconnectTimer: number | null = null;
    let closed = false;

    const connect = () => {
      if (closed) return;
      const protocol = window.location.protocol === 'https:' ? 'wss:' : 'ws:';
      const scope = encodeURIComponent(selectedAccountRef.current);
      ws = new WebSocket(`${protocol}//${window.location.host}/ws?accountId=${scope}`);
      wsRef.current = ws;

      ws.onopen = () => {
        setWsConnected(true);
        ws?.send(
          JSON.stringify({
            type: 'subscribe:account',
            accountId: selectedAccountRef.current,
          })
        );
      };

      ws.onmessage = (event) => {
        try {
          const msg = JSON.parse(String(event.data)) as WsBroadcastMessage;
          if (msg.type === 'state:snapshot') {
            if (
              msg.payload.selectedAccountId === selectedAccountRef.current ||
              msg.payload.selectedAccountId === 'ALL'
            ) {
              setState(msg.payload);
              if (msg.payload.selectedAccountId !== selectedAccountRef.current) {
                selectedAccountRef.current = msg.payload.selectedAccountId;
                setSelectedAccountId(msg.payload.selectedAccountId);
              }
              setLoading(false);
              setError(null);
            }
          } else if (msg.type === 'ticker:update') {
            if (msg.payload.selectedAccountId !== selectedAccountRef.current) {
              return;
            }
            setState((prev) =>
              prev
                ? {
                    ...prev,
                    accounts: msg.payload.accounts,
                    tickers: msg.payload.tickers,
                    orderbooks: msg.payload.orderbooks,
                    positions: msg.payload.positions,
                    kpis: msg.payload.kpis,
                    wsHealth: msg.payload.wsHealth,
                    serverTime: msg.payload.serverTime,
                  }
                : prev
            );
          } else if (msg.type === 'log:append') {
            if (msg.payload.component === 'AlertRule' && msg.payload.level === 'RISK') {
              setAlertBanner(msg.payload);
            }
            setState((prev) => {
              if (!prev) return prev;
              const scope = selectedAccountRef.current;
              if (scope !== 'ALL' && msg.payload.accountId && msg.payload.accountId !== scope) {
                return prev;
              }
              const exists = prev.recentLogs.some((l) => l.id === msg.payload.id);
              if (exists) return prev;
              return {
                ...prev,
                recentLogs: [msg.payload, ...prev.recentLogs].slice(0, 150),
              };
            });
          } else if (msg.type === 'action:append') {
            const scope = selectedAccountRef.current;
            if (scope === 'ALL' || msg.payload.accountId === scope) {
              setLatestStrategyAction(msg.payload);
            }
          }
        } catch {
          // Ignore invalid WS frames
        }
      };

      ws.onclose = () => {
        setWsConnected(false);
        wsRef.current = null;
        if (!closed) {
          reconnectTimer = window.setTimeout(connect, 2500);
        }
      };

      ws.onerror = () => {
        ws?.close();
      };
    };

    connect();
    return () => {
      closed = true;
      if (reconnectTimer !== null) {
        window.clearTimeout(reconnectTimer);
      }
      ws?.close();
      wsRef.current = null;
    };
  }, []);

  const withScopeQuery = useCallback((baseUrl: string, targetAccountId?: string) => {
    const params = new URLSearchParams();
    const viewScope = selectedAccountRef.current;
    params.set('viewAccountId', viewScope);
    if (targetAccountId) {
      params.set('accountId', targetAccountId);
    } else if (viewScope !== 'ALL') {
      params.set('accountId', viewScope);
    }
    const sep = baseUrl.includes('?') ? '&' : '?';
    return `${baseUrl}${sep}${params.toString()}`;
  }, []);

  const authorizedRequest = useCallback(
    async <T,>(
      url: string,
      method: 'POST' | 'PUT' | 'PATCH' | 'DELETE',
      body?: Record<string, unknown>
    ): Promise<MutationResult<T>> => {
      const headers: Record<string, string> = {
        'Content-Type': 'application/json',
      };
      if (authTokenRef.current) {
        headers.Authorization = `Bearer ${authTokenRef.current}`;
      }

      try {
        const res = await fetch(url, {
          method,
          headers,
          body: body ? JSON.stringify(body) : undefined,
        });
        const data = (await res.json()) as {
          error?: string;
          code?: string;
          state?: DashboardState;
        } & T;

        if (res.status === 401) {
          return {
            ok: false,
            error: data.error ?? 'Authentication required',
            needsAuth: true,
          };
        }
        if (!res.ok) {
          return { ok: false, error: data.error ?? `Request failed (${res.status})` };
        }
        if (data.state) {
          setState(data.state);
          if (data.state.selectedAccountId !== selectedAccountRef.current) {
            selectedAccountRef.current = data.state.selectedAccountId;
            setSelectedAccountId(data.state.selectedAccountId);
          }
        }
        return { ok: true, data };
      } catch (err) {
        return {
          ok: false,
          error: err instanceof Error ? err.message : 'Network request failed',
        };
      }
    },
    []
  );

  const submitAuth = useCallback(
    async (mode: 'setup' | 'login', passcode: string): Promise<MutationResult> => {
      try {
        const res = await fetch(`/api/auth/${mode}`, {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ passcode }),
        });
        const data = (await res.json()) as {
          token?: string;
          status?: AuthStatus;
          error?: string;
        };
        if (!res.ok || !data.token) {
          return { ok: false, error: data.error ?? 'Authentication failed' };
        }
        authTokenRef.current = data.token;
        setIsAuthenticated(true);
        if (data.status) {
          setAuthStatus(data.status);
        } else {
          await fetchAuthStatus();
        }
        return { ok: true };
      } catch (err) {
        return { ok: false, error: err instanceof Error ? err.message : 'Auth request failed' };
      }
    },
    [fetchAuthStatus]
  );

  const lockSession = useCallback(() => {
    authTokenRef.current = null;
    setIsAuthenticated(false);
    setAuthStatus((prev) => ({ ...prev, authenticated: false }));
  }, []);

  const updateConfig = useCallback(
    (patch: UpdateBotConfigInput, targetAccountId?: string) =>
      authorizedRequest(withScopeQuery('/api/config', targetAccountId), 'PATCH', patch),
    [authorizedRequest, withScopeQuery]
  );

  const toggleSleeve = useCallback(
    (sleeveId: string, enabled: boolean, targetAccountId?: string) =>
      authorizedRequest(
        withScopeQuery(`/api/sleeves/${encodeURIComponent(sleeveId)}`, targetAccountId),
        'PATCH',
        { enabled }
      ),
    [authorizedRequest, withScopeQuery]
  );

  const switchMode = useCallback(
    (mode: TradingMode, confirmationText?: string, targetAccountId?: string) =>
      authorizedRequest(withScopeQuery('/api/mode', targetAccountId), 'POST', {
        mode,
        confirmationText,
      }),
    [authorizedRequest, withScopeQuery]
  );

  const triggerRebalance = useCallback(
    (targetAccountId?: string) =>
      authorizedRequest(withScopeQuery('/api/rebalance', targetAccountId), 'POST'),
    [authorizedRequest, withScopeQuery]
  );

  const triggerSync = useCallback(
    (targetAccountId?: string) =>
      authorizedRequest(withScopeQuery('/api/sync', targetAccountId), 'POST'),
    [authorizedRequest, withScopeQuery]
  );

  const triggerStrategyScanSnapshot = useCallback(
    (targetAccountId?: string) =>
      authorizedRequest<{ ok: boolean; action: StrategyActionRecord }>(
        withScopeQuery('/api/strategy-actions/scan-now', targetAccountId),
        'POST'
      ),
    [authorizedRequest, withScopeQuery]
  );

  const resetDrawdownBreaker = useCallback(
    (targetAccountId?: string) =>
      authorizedRequest(withScopeQuery('/api/risk/reset-breaker', targetAccountId), 'POST'),
    [authorizedRequest, withScopeQuery]
  );

  const resumeBot = useCallback(
    (targetAccountId?: string) =>
      authorizedRequest(withScopeQuery('/api/bot/resume', targetAccountId), 'POST'),
    [authorizedRequest, withScopeQuery]
  );

  const closePosition = useCallback(
    (sleeveId: string, targetAccountId?: string) =>
      authorizedRequest(
        withScopeQuery(`/api/positions/${encodeURIComponent(sleeveId)}/close`, targetAccountId),
        'POST'
      ),
    [authorizedRequest, withScopeQuery]
  );

  const updatePositionStops = useCallback(
    (sleeveId: string, input: UpdatePositionStopsInput, targetAccountId?: string) =>
      authorizedRequest(
        withScopeQuery(`/api/positions/${encodeURIComponent(sleeveId)}/stops`, targetAccountId),
        'PATCH',
        input as unknown as Record<string, unknown>
      ),
    [authorizedRequest, withScopeQuery]
  );

  const partialClosePosition = useCallback(
    (sleeveId: string, closePct: number, targetAccountId?: string) =>
      authorizedRequest(
        withScopeQuery(`/api/positions/${encodeURIComponent(sleeveId)}/partial-close`, targetAccountId),
        'POST',
        { closePct }
      ),
    [authorizedRequest, withScopeQuery]
  );

  const placeManualOrder = useCallback(
    (input: ManualOrderInput, targetAccountId?: string) =>
      authorizedRequest(
        withScopeQuery('/api/orders/manual', targetAccountId),
        'POST',
        input as unknown as Record<string, unknown>
      ),
    [authorizedRequest, withScopeQuery]
  );

  const testAlert = useCallback(
    (discordWebhookUrl?: string, targetAccountId?: string) =>
      authorizedRequest<TestAlertResult>(
        withScopeQuery('/api/alerts/test', targetAccountId),
        'POST',
        discordWebhookUrl !== undefined ? { discordWebhookUrl } : {}
      ),
    [authorizedRequest, withScopeQuery]
  );

  const createAlertRule = useCallback(
    (input: CreateAlertRuleInput, targetAccountId?: string) =>
      authorizedRequest(
        withScopeQuery('/api/alert-rules', targetAccountId),
        'POST',
        input as unknown as Record<string, unknown>
      ),
    [authorizedRequest, withScopeQuery]
  );

  const updateAlertRule = useCallback(
    (ruleId: string, patch: UpdateAlertRuleInput) =>
      authorizedRequest(
        withScopeQuery(`/api/alert-rules/${encodeURIComponent(ruleId)}`),
        'PATCH',
        patch as unknown as Record<string, unknown>
      ),
    [authorizedRequest, withScopeQuery]
  );

  const deleteAlertRule = useCallback(
    (ruleId: string) =>
      authorizedRequest(
        withScopeQuery(`/api/alert-rules/${encodeURIComponent(ruleId)}`),
        'DELETE'
      ),
    [authorizedRequest, withScopeQuery]
  );

  const cancelOrder = useCallback(
    (orderId: string, targetAccountId?: string) =>
      authorizedRequest(
        withScopeQuery(`/api/orders/${encodeURIComponent(orderId)}/cancel`, targetAccountId),
        'POST'
      ),
    [authorizedRequest, withScopeQuery]
  );

  const triggerKillSwitch = useCallback(
    (targetAccountId?: string) => {
      const scope = targetAccountId ?? selectedAccountRef.current;
      return authorizedRequest(withScopeQuery('/api/kill-switch', scope), 'POST');
    },
    [authorizedRequest, withScopeQuery]
  );

  const runAgentReview = useCallback(
    (focusPrompt?: string, targetAccountId?: string) =>
      authorizedRequest(
        withScopeQuery('/api/agents/review', targetAccountId),
        'POST',
        focusPrompt ? { focusPrompt } : {}
      ),
    [authorizedRequest, withScopeQuery]
  );

  const approveAgentProposal = useCallback(
    (proposalId: string, targetAccountId?: string) =>
      authorizedRequest(
        withScopeQuery(`/api/agents/proposals/${encodeURIComponent(proposalId)}/approve`, targetAccountId),
        'POST'
      ),
    [authorizedRequest, withScopeQuery]
  );

  const rejectAgentProposal = useCallback(
    (proposalId: string, targetAccountId?: string) =>
      authorizedRequest(
        withScopeQuery(`/api/agents/proposals/${encodeURIComponent(proposalId)}/reject`, targetAccountId),
        'POST'
      ),
    [authorizedRequest, withScopeQuery]
  );

  // Account management actions
  const createAccount = useCallback(
    (input: CreateBybitAccountInput) =>
      authorizedRequest(
        withScopeQuery('/api/accounts'),
        'POST',
        input as unknown as Record<string, unknown>
      ),
    [authorizedRequest, withScopeQuery]
  );

  const updateAccount = useCallback(
    (accountId: string, input: UpdateBybitAccountInput) =>
      authorizedRequest(
        withScopeQuery(`/api/accounts/${encodeURIComponent(accountId)}`),
        'PATCH',
        input as unknown as Record<string, unknown>
      ),
    [authorizedRequest, withScopeQuery]
  );

  const deleteAccount = useCallback(
    (accountId: string) =>
      authorizedRequest(withScopeQuery(`/api/accounts/${encodeURIComponent(accountId)}`), 'DELETE'),
    [authorizedRequest, withScopeQuery]
  );

  const testAccountConnection = useCallback(
    (accountId: string) =>
      authorizedRequest<AccountConnectionTestResult>(
        withScopeQuery(`/api/accounts/${encodeURIComponent(accountId)}/test-connection`),
        'POST'
      ),
    [authorizedRequest, withScopeQuery]
  );

  const refreshAccountPortfolio = useCallback(
    (accountId?: string) => {
      const target = accountId ?? selectedAccountRef.current;
      if (!target || target === 'ALL') {
        return authorizedRequest<PortfolioRefreshResponse>(
          withScopeQuery('/api/accounts/refresh-portfolios'),
          'POST'
        );
      }
      return authorizedRequest<PortfolioRefreshResponse>(
        withScopeQuery(`/api/accounts/${encodeURIComponent(target)}/refresh-portfolio`),
        'POST'
      );
    },
    [authorizedRequest, withScopeQuery]
  );

  const toggleAccountPause = useCallback(
    (accountId: string, paused: boolean) =>
      authorizedRequest(
        withScopeQuery(`/api/accounts/${encodeURIComponent(accountId)}/toggle-pause`),
        'POST',
        { paused }
      ),
    [authorizedRequest, withScopeQuery]
  );

  const copyStrategyFrom = useCallback(
    (targetAccountId: string, sourceAccountId: string) =>
      authorizedRequest(
        withScopeQuery(`/api/accounts/${encodeURIComponent(targetAccountId)}/copy-strategy`),
        'POST',
        { sourceAccountId }
      ),
    [authorizedRequest, withScopeQuery]
  );

  const resetPaperAccount = useCallback(
    (accountId: string) =>
      authorizedRequest(
        withScopeQuery(`/api/accounts/${encodeURIComponent(accountId)}/reset-paper`),
        'POST'
      ),
    [authorizedRequest, withScopeQuery]
  );

  const syncAccountToStrategy = useCallback(
    (accountId: string, options?: { executeInitialSpotRebalance?: boolean }) =>
      authorizedRequest<{ accountId: string; provisioning: AccountProvisionResult }>(
        withScopeQuery(`/api/accounts/${encodeURIComponent(accountId)}/sync-strategy`),
        'POST',
        options?.executeInitialSpotRebalance !== undefined
          ? { executeInitialSpotRebalance: options.executeInitialSpotRebalance }
          : {}
      ),
    [authorizedRequest, withScopeQuery]
  );

  // Uploadable Strategy Engine actions
  const validateStrategySpec = useCallback(
    (specJson: string) =>
      authorizedRequest('/api/strategies/validate', 'POST', { specJson }),
    [authorizedRequest]
  );

  const uploadStrategySpec = useCallback(
    (specJson: string) =>
      authorizedRequest('/api/strategies', 'POST', { specJson }),
    [authorizedRequest]
  );

  const updateStrategySpec = useCallback(
    (id: string, specJson: string) =>
      authorizedRequest(`/api/strategies/${encodeURIComponent(id)}`, 'PUT', { specJson }),
    [authorizedRequest]
  );

  const activateStrategySpec = useCallback(
    (
      id: string,
      targetAccountId?: string,
      options?: { executeInitialSpotRebalance?: boolean }
    ) =>
      authorizedRequest<{ notices?: string[]; provisioning?: AccountProvisionResult }>(
        `/api/strategies/${encodeURIComponent(id)}/activate`,
        'POST',
        {
          ...(targetAccountId ? { accountId: targetAccountId } : {}),
          ...(options?.executeInitialSpotRebalance !== undefined
            ? { executeInitialSpotRebalance: options.executeInitialSpotRebalance }
            : {}),
        }
      ),
    [authorizedRequest]
  );

  const deactivateStrategySpec = useCallback(
    (id: string, targetAccountId?: string) =>
      authorizedRequest(
        `/api/strategies/${encodeURIComponent(id)}/deactivate`,
        'POST',
        targetAccountId ? { accountId: targetAccountId } : {}
      ),
    [authorizedRequest]
  );

  const deleteStrategySpec = useCallback(
    (id: string) =>
      authorizedRequest(`/api/strategies/${encodeURIComponent(id)}`, 'DELETE'),
    [authorizedRequest]
  );

  return {
    state,
    selectedAccountId,
    selectAccount,
    authStatus,
    isAuthenticated,
    loading,
    error,
    wsConnected,
    alertBanner,
    latestStrategyAction,
    dismissAlertBanner: () => setAlertBanner(null),
    retry: () => fetchState(),
    submitAuth,
    lockSession,
    updateConfig,
    toggleSleeve,
    switchMode,
    triggerRebalance,
    triggerSync,
    triggerStrategyScanSnapshot,
    resetDrawdownBreaker,
    resumeBot,
    closePosition,
    updatePositionStops,
    partialClosePosition,
    placeManualOrder,
    testAlert,
    createAlertRule,
    updateAlertRule,
    deleteAlertRule,
    cancelOrder,
    triggerKillSwitch,
    runAgentReview,
    approveAgentProposal,
    rejectAgentProposal,
    createAccount,
    updateAccount,
    deleteAccount,
    testAccountConnection,
    refreshAccountPortfolio,
    toggleAccountPause,
    copyStrategyFrom,
    resetPaperAccount,
    syncAccountToStrategy,
    validateStrategySpec,
    uploadStrategySpec,
    updateStrategySpec,
    activateStrategySpec,
    deactivateStrategySpec,
    deleteStrategySpec,
    authorizedRequest,
  };
}
