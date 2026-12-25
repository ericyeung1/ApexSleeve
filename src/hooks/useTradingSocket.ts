import { useCallback, useEffect, useRef, useState } from 'react';
import type {
  AuthStatus,
  DashboardState,
  TradingMode,
  UpdateBotConfigInput,
  WsBroadcastMessage,
} from '../../shared/schemas/trading';

export interface MutationResult<T = unknown> {
  ok: boolean;
  data?: T;
  error?: string;
  needsAuth?: boolean;
}

export function useTradingSocket() {
  const [state, setState] = useState<DashboardState | null>(null);
  const [authStatus, setAuthStatus] = useState<AuthStatus>({
    configured: false,
    source: 'UNCONFIGURED',
    authenticated: false,
  });
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState<string | null>(null);
  const [wsConnected, setWsConnected] = useState(false);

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

  const fetchState = useCallback(async () => {
    try {
      setError(null);
      const res = await fetch('/api/state');
      if (!res.ok) {
        throw new Error(`Server returned HTTP ${res.status}`);
      }
      const data = (await res.json()) as DashboardState;
      setState(data);
      setLoading(false);
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Unable to reach trading bot backend');
      setLoading(false);
    }
  }, []);

  useEffect(() => {
    void fetchState();
    void fetchAuthStatus();
  }, [fetchState, fetchAuthStatus]);

  useEffect(() => {
    let ws: WebSocket | null = null;
    let reconnectTimer: number | null = null;
    let closed = false;

    const connect = () => {
      if (closed) return;
      const protocol = window.location.protocol === 'https:' ? 'wss:' : 'ws:';
      ws = new WebSocket(`${protocol}//${window.location.host}/ws`);

      ws.onopen = () => {
        setWsConnected(true);
      };

      ws.onmessage = (event) => {
        try {
          const msg = JSON.parse(String(event.data)) as WsBroadcastMessage;
          if (msg.type === 'state:snapshot') {
            setState(msg.payload);
            setLoading(false);
            setError(null);
          } else if (msg.type === 'ticker:update') {
            setState((prev) =>
              prev
                ? {
                    ...prev,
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
            setState((prev) => {
              if (!prev) return prev;
              const exists = prev.recentLogs.some((l) => l.id === msg.payload.id);
              if (exists) return prev;
              return {
                ...prev,
                recentLogs: [msg.payload, ...prev.recentLogs].slice(0, 150),
              };
            });
          }
        } catch {
          // Ignore invalid WS frames
        }
      };

      ws.onclose = () => {
        setWsConnected(false);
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
    };
  }, []);

  const authorizedRequest = useCallback(
    async <T,>(
      url: string,
      method: 'POST' | 'PATCH',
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
    (patch: UpdateBotConfigInput) => authorizedRequest('/api/config', 'PATCH', patch),
    [authorizedRequest]
  );

  const toggleSleeve = useCallback(
    (sleeveId: string, enabled: boolean) =>
      authorizedRequest(`/api/sleeves/${encodeURIComponent(sleeveId)}`, 'PATCH', { enabled }),
    [authorizedRequest]
  );

  const switchMode = useCallback(
    (mode: TradingMode, confirmationText?: string) =>
      authorizedRequest('/api/mode', 'POST', { mode, confirmationText }),
    [authorizedRequest]
  );

  const triggerRebalance = useCallback(
    () => authorizedRequest('/api/rebalance', 'POST'),
    [authorizedRequest]
  );

  const triggerSync = useCallback(
    () => authorizedRequest('/api/sync', 'POST'),
    [authorizedRequest]
  );

  const resetDrawdownBreaker = useCallback(
    () => authorizedRequest('/api/risk/reset-breaker', 'POST'),
    [authorizedRequest]
  );

  const resumeBot = useCallback(
    () => authorizedRequest('/api/bot/resume', 'POST'),
    [authorizedRequest]
  );

  const closePosition = useCallback(
    (sleeveId: string) =>
      authorizedRequest(`/api/positions/${encodeURIComponent(sleeveId)}/close`, 'POST'),
    [authorizedRequest]
  );

  const cancelOrder = useCallback(
    (orderId: string) =>
      authorizedRequest(`/api/orders/${encodeURIComponent(orderId)}/cancel`, 'POST'),
    [authorizedRequest]
  );

  const triggerKillSwitch = useCallback(
    () => authorizedRequest('/api/kill-switch', 'POST'),
    [authorizedRequest]
  );

  const runAgentReview = useCallback(
    (focusPrompt?: string) =>
      authorizedRequest('/api/agents/review', 'POST', focusPrompt ? { focusPrompt } : {}),
    [authorizedRequest]
  );

  const approveAgentProposal = useCallback(
    (proposalId: string) =>
      authorizedRequest(`/api/agents/proposals/${encodeURIComponent(proposalId)}/approve`, 'POST'),
    [authorizedRequest]
  );

  const rejectAgentProposal = useCallback(
    (proposalId: string) =>
      authorizedRequest(`/api/agents/proposals/${encodeURIComponent(proposalId)}/reject`, 'POST'),
    [authorizedRequest]
  );

  return {
    state,
    authStatus,
    isAuthenticated,
    loading,
    error,
    wsConnected,
    retry: fetchState,
    submitAuth,
    lockSession,
    updateConfig,
    toggleSleeve,
    switchMode,
    triggerRebalance,
    triggerSync,
    resetDrawdownBreaker,
    resumeBot,
    closePosition,
    cancelOrder,
    triggerKillSwitch,
    runAgentReview,
    approveAgentProposal,
    rejectAgentProposal,
  };
}
