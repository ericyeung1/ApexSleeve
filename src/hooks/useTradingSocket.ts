import { useCallback, useEffect, useRef, useState } from 'react';
import type {
  AccountConnectionTestResult,
  AccountProvisionResult,
  AiDeskSchedule,
  AuthStatus,
  CreateAlertRuleInput,
  CreateBybitAccountInput,
  DashboardState,
  ManualOrderInput,
  MarketFeedPreference,
  NotificationItem,
  NotificationSettings,
  PortfolioRefreshResponse,
  StrategyActionRecord,
  SystemLog,
  TestAlertResult,
  TradeJournal,
  TradeRecord,
  TradingMode,
  UpdateAiDeskScheduleInput,
  UpdateAlertRuleInput,
  UpdateBotConfigInput,
  UpdateBybitAccountInput,
  UpdateNotificationSettingsInput,
  UpdatePositionStopsInput,
  UpdateTradeJournalInput,
  WsBroadcastMessage,
} from '../../shared/schemas/trading';
import type {
  UtaActionRecord,
  UtaPortfolioStateResponse,
} from '../../shared/schemas/utaPortfolioSpec';

export interface MutationResult<T = unknown> {
  ok: boolean;
  data?: T;
  error?: string;
  needsAuth?: boolean;
}

export interface TradesQueryParams {
  accountId?: string;
  symbol?: string;
  side?: string;
  exitReason?: string;
  startTs?: number;
  endTs?: number;
  tag?: string;
  reviewed?: 'all' | 'reviewed' | 'unreviewed';
  search?: string;
  includeUta?: boolean;
  limit?: number;
}

export interface FilteredTradesResponse {
  trades: TradeRecord[];
  journalTags: string[];
  total: number;
}

export function useTradingSocket() {
  const [selectedAccountId, setSelectedAccountId] = useState<string>('ALL');
  const selectedAccountRef = useRef<string>('ALL');
  const fetchSeqRef = useRef<number>(0);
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
  const [latestNotification, setLatestNotification] = useState<NotificationItem | null>(null);
  const [liveUtaState, setLiveUtaState] = useState<UtaPortfolioStateResponse | null>(null);
  const [latestUtaAction, setLatestUtaAction] = useState<UtaActionRecord | null>(null);
  const [utaActionSeq, setUtaActionSeq] = useState(0);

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
    const seq = ++fetchSeqRef.current;
    try {
      setError(null);
      const res = await fetch(`/api/state?accountId=${encodeURIComponent(scope)}`);
      if (seq !== fetchSeqRef.current) return;
      if (!res.ok) {
        throw new Error(`Server returned HTTP ${res.status}`);
      }
      const data = (await res.json()) as DashboardState;
      if (seq !== fetchSeqRef.current) return;
      setState(data);
      if (data.selectedAccountId !== selectedAccountRef.current) {
        selectedAccountRef.current = data.selectedAccountId;
        setSelectedAccountId(data.selectedAccountId);
        if (wsRef.current && wsRef.current.readyState === WebSocket.OPEN) {
          wsRef.current.send(
            JSON.stringify({ type: 'subscribe:account', accountId: data.selectedAccountId })
          );
        }
      }
      setLoading(false);
    } catch (err) {
      if (seq !== fetchSeqRef.current) return;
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
            if (msg.payload.selectedAccountId !== selectedAccountRef.current) {
              return;
            }
            setState(msg.payload);
            setLoading(false);
            setError(null);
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
          } else if (msg.type === 'notification:append') {
            const item = msg.payload;
            setLatestNotification(item);
            setState((prev) =>
              prev
                ? {
                    ...prev,
                    unreadNotificationCount: (prev.unreadNotificationCount ?? 0) + 1,
                  }
                : prev
            );
            if (
              item.severity === 'CRITICAL' ||
              item.severity === 'WARN' ||
              item.source === 'ALERT_RULE'
            ) {
              setAlertBanner({
                id: item.createdAt,
                accountId: item.accountId ?? undefined,
                accountName: item.accountName ?? undefined,
                timestamp: item.createdAt,
                level: item.severity === 'CRITICAL' ? 'RISK' : 'WARN',
                component: item.source,
                message: `${item.title}: ${item.message}`,
              });
            }
          } else if (msg.type === 'uta:update') {
            setLiveUtaState(msg.payload as unknown as UtaPortfolioStateResponse);
          } else if (msg.type === 'uta:action') {
            setLatestUtaAction(msg.payload as unknown as UtaActionRecord);
            setUtaActionSeq((n) => n + 1);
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
      method: 'GET' | 'POST' | 'PUT' | 'PATCH' | 'DELETE',
      body?: Record<string, unknown>
    ): Promise<MutationResult<T>> => {
      const headers: Record<string, string> = {};
      if (method !== 'GET') {
        headers['Content-Type'] = 'application/json';
      }
      if (authTokenRef.current) {
        headers.Authorization = `Bearer ${authTokenRef.current}`;
      }

      try {
        const res = await fetch(url, {
          method,
          headers,
          body: method !== 'GET' && body ? JSON.stringify(body) : undefined,
        });
        const rawText = await res.text();
        let data = {} as {
          error?: string;
          code?: string;
          state?: DashboardState;
        } & T;
        if (rawText) {
          try {
            data = JSON.parse(rawText) as typeof data;
          } catch {
            // Non-JSON gateway or proxy error response
          }
        }

        if (res.status === 401) {
          if (authTokenRef.current) {
            authTokenRef.current = null;
            setIsAuthenticated(false);
            setAuthStatus((prev) => ({ ...prev, authenticated: false }));
          }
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
            if (wsRef.current && wsRef.current.readyState === WebSocket.OPEN) {
              wsRef.current.send(
                JSON.stringify({
                  type: 'subscribe:account',
                  accountId: data.state.selectedAccountId,
                })
              );
            }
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
        const rawText = await res.text();
        let data: {
          token?: string;
          status?: AuthStatus;
          error?: string;
        } = {};
        if (rawText) {
          try {
            data = JSON.parse(rawText) as typeof data;
          } catch {
            // Non-JSON response
          }
        }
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

  const selectMarketFeed = useCallback(
    (preferredFeed: MarketFeedPreference) =>
      authorizedRequest(withScopeQuery('/api/market-data/feed'), 'POST', {
        preferredFeed,
      }),
    [authorizedRequest, withScopeQuery]
  );

  const triggerStrategyScanSnapshot = useCallback(
    (targetAccountId?: string) =>
      authorizedRequest<{
        ok: boolean;
        count?: number;
        actions?: StrategyActionRecord[];
        action: StrategyActionRecord | null;
      }>(withScopeQuery('/api/strategy-actions/scan-now', targetAccountId), 'POST'),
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
    (focusPrompt?: string, targetAccountId?: string, includeUta = true) =>
      authorizedRequest(
        withScopeQuery('/api/agents/review', targetAccountId),
        'POST',
        {
          ...(focusPrompt ? { focusPrompt } : {}),
          includeUta,
        }
      ),
    [authorizedRequest, withScopeQuery]
  );

  const fetchAiDeskSchedule = useCallback(
    (targetAccountId?: string) =>
      authorizedRequest<{ schedule: AiDeskSchedule }>(
        withScopeQuery('/api/agents/schedule', targetAccountId),
        'GET'
      ),
    [authorizedRequest, withScopeQuery]
  );

  const updateAiDeskSchedule = useCallback(
    (input: UpdateAiDeskScheduleInput, targetAccountId?: string) =>
      authorizedRequest<{ ok: boolean; schedule: AiDeskSchedule }>(
        withScopeQuery('/api/agents/schedule', targetAccountId),
        'PUT',
        input as unknown as Record<string, unknown>
      ),
    [authorizedRequest, withScopeQuery]
  );

  const dispatchAiDeskBriefing = useCallback(
    (runId: string, targetAccountId?: string) =>
      authorizedRequest<{
        ok: boolean;
        sent?: boolean;
        message: string;
        channels?: Array<{ channel: 'DISCORD' | 'TELEGRAM'; sent: boolean; message: string }>;
      }>(
        withScopeQuery(`/api/agents/runs/${encodeURIComponent(runId)}/dispatch`, targetAccountId),
        'POST'
      ),
    [authorizedRequest, withScopeQuery]
  );

  const fetchNotificationSettings = useCallback(
    () =>
      authorizedRequest<{ settings: NotificationSettings }>(
        '/api/notifications/settings',
        'GET'
      ),
    [authorizedRequest]
  );

  const updateNotificationSettings = useCallback(
    (input: UpdateNotificationSettingsInput) =>
      authorizedRequest<{ ok: boolean; settings: NotificationSettings }>(
        '/api/notifications/settings',
        'PUT',
        input as unknown as Record<string, unknown>
      ),
    [authorizedRequest]
  );

  const fetchNotifications = useCallback(
    (filters?: { source?: string; unreadOnly?: boolean; limit?: number }) => {
      const params = new URLSearchParams();
      if (filters?.source && filters.source !== 'ALL') params.set('source', filters.source);
      if (filters?.unreadOnly) params.set('unreadOnly', 'true');
      if (filters?.limit) params.set('limit', String(filters.limit));
      const qs = params.toString();
      return authorizedRequest<{ notifications: NotificationItem[]; unreadCount: number }>(
        `/api/notifications${qs ? `?${qs}` : ''}`,
        'GET'
      ).then((res) => {
        if (res.ok && res.data && typeof res.data.unreadCount === 'number') {
          setState((prev) =>
            prev ? { ...prev, unreadNotificationCount: res.data!.unreadCount } : prev
          );
        }
        return res;
      });
    },
    [authorizedRequest]
  );

  const markNotificationRead = useCallback(
    (id: string) =>
      authorizedRequest<{ ok: boolean; unreadCount: number }>(
        `/api/notifications/${encodeURIComponent(id)}/read`,
        'POST'
      ).then((res) => {
        if (res.ok && res.data && typeof res.data.unreadCount === 'number') {
          setState((prev) =>
            prev ? { ...prev, unreadNotificationCount: res.data!.unreadCount } : prev
          );
        }
        return res;
      }),
    [authorizedRequest]
  );

  const markAllNotificationsRead = useCallback(
    () =>
      authorizedRequest<{ ok: boolean; unreadCount: number }>(
        '/api/notifications/read-all',
        'POST'
      ).then((res) => {
        if (res.ok && res.data && typeof res.data.unreadCount === 'number') {
          setState((prev) =>
            prev ? { ...prev, unreadNotificationCount: res.data!.unreadCount } : prev
          );
        }
        return res;
      }),
    [authorizedRequest]
  );

  const clearNotifications = useCallback(
    () =>
      authorizedRequest<{ ok: boolean; unreadCount: number }>(
        '/api/notifications',
        'DELETE'
      ).then((res) => {
        if (res.ok) {
          setState((prev) =>
            prev ? { ...prev, unreadNotificationCount: 0 } : prev
          );
        }
        return res;
      }),
    [authorizedRequest]
  );

  const fetchFilteredTrades = useCallback(
    (query: TradesQueryParams) => {
      const params = new URLSearchParams();
      if (query.accountId) params.set('accountId', query.accountId);
      if (query.symbol && query.symbol !== 'ALL') params.set('symbol', query.symbol);
      if (query.side && query.side !== 'ALL') params.set('side', query.side);
      if (query.exitReason && query.exitReason !== 'ALL') params.set('exitReason', query.exitReason);
      if (query.startTs !== undefined) params.set('startTs', String(query.startTs));
      if (query.endTs !== undefined) params.set('endTs', String(query.endTs));
      if (query.tag && query.tag !== 'ALL') params.set('tag', query.tag);
      if (query.reviewed && query.reviewed !== 'all') {
        params.set('reviewed', query.reviewed.toUpperCase());
      }
      if (query.search && query.search.trim()) params.set('search', query.search.trim());
      if (query.includeUta !== undefined) params.set('includeUta', String(query.includeUta));
      if (query.limit !== undefined) params.set('limit', String(query.limit));
      const qs = params.toString();
      return authorizedRequest<FilteredTradesResponse>(
        `/api/trades${qs ? `?${qs}` : ''}`,
        'GET'
      );
    },
    [authorizedRequest]
  );

  const saveTradeJournal = useCallback(
    (tradeId: string, input: UpdateTradeJournalInput) =>
      authorizedRequest<{ ok?: boolean; journal: TradeJournal }>(
        withScopeQuery(`/api/trades/${encodeURIComponent(tradeId)}/journal`),
        'PUT',
        input as unknown as Record<string, unknown>
      ).then((res) => {
        if (res.ok && res.data?.journal) {
          const savedJournal = res.data.journal;
          const targetSource = input.tradeSource ?? 'ACCOUNT';
          setState((prev) =>
            prev
              ? {
                  ...prev,
                  recentTrades: prev.recentTrades.map((t) =>
                    t.id === tradeId && (t.tradeSource ?? 'ACCOUNT') === targetSource
                      ? { ...t, journal: savedJournal }
                      : t
                  ),
                }
              : prev
          );
        }
        return res;
      }),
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
        withScopeQuery(`/api/strategies/${encodeURIComponent(id)}/activate`, targetAccountId),
        'POST',
        {
          ...(targetAccountId ? { accountId: targetAccountId } : {}),
          ...(options?.executeInitialSpotRebalance !== undefined
            ? { executeInitialSpotRebalance: options.executeInitialSpotRebalance }
            : {}),
        }
      ),
    [authorizedRequest, withScopeQuery]
  );

  const deactivateStrategySpec = useCallback(
    (id: string, targetAccountId?: string) =>
      authorizedRequest(
        withScopeQuery(`/api/strategies/${encodeURIComponent(id)}/deactivate`, targetAccountId),
        'POST',
        targetAccountId ? { accountId: targetAccountId } : {}
      ),
    [authorizedRequest, withScopeQuery]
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
    latestNotification,
    liveUtaState,
    latestUtaAction,
    utaActionSeq,
    dismissAlertBanner: () => setAlertBanner(null),
    retry: () => fetchState(),
    submitAuth,
    lockSession,
    updateConfig,
    toggleSleeve,
    switchMode,
    triggerRebalance,
    triggerSync,
    selectMarketFeed,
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
    fetchAiDeskSchedule,
    updateAiDeskSchedule,
    dispatchAiDeskBriefing,
    fetchNotificationSettings,
    updateNotificationSettings,
    fetchNotifications,
    markNotificationRead,
    markAllNotificationsRead,
    clearNotifications,
    fetchFilteredTrades,
    saveTradeJournal,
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
