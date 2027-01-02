import express from 'express';
import fs from 'fs';
import http from 'http';
import path from 'path';
import { WebSocket, WebSocketServer } from 'ws';
import type {
  NotificationItem,
  StrategyActionRecord,
  SystemLog,
  WsBroadcastMessage,
} from './shared/schemas/trading';
import { env } from './src/config/env';
import { openDatabase } from './src/db/database';
import { AccountManager, CONSOLIDATED_ACCOUNT_ID } from './src/features/accounts/accountManager';
import { createAccountRoutes } from './src/features/accounts/accountRoutes';
import { createAgentRoutes } from './src/features/agents/agentRoutes';
import { createBacktestRoutes } from './src/features/backtest/backtestRoutes';
import { BybitV5Client } from './src/features/market-data/bybitClient';
import { MarketDataRepository } from './src/features/market-data/marketDataRepository';
import { createMarketDataRoutes } from './src/features/market-data/marketDataRoutes';
import { MarketDataService } from './src/features/market-data/marketDataService';
import { createPortfolioRoutes } from './src/features/portfolio/portfolioRoutes';
import { createStrategyRoutes } from './src/features/strategy-engine/strategyRoutes';
import { createStrategyLabRoutes } from './src/features/strategy-lab/strategyLabRoutes';
import { createUtaPortfolioRoutes } from './src/features/uta-portfolio/utaPortfolioRoutes';
import { UtaPortfolioService } from './src/features/uta-portfolio/utaPortfolioService';
import { AuthService } from './src/middleware/auth';

async function startServer(): Promise<void> {
  const startedAt = Date.now();
  const db = openDatabase(env.SQLITE_PATH);

  const marketRepo = new MarketDataRepository(db);
  const authService = new AuthService(db, env.APP_AUTH_SECRET);

  let marketData!: MarketDataService;
  let accountManager!: AccountManager;
  let wsServer!: WebSocketServer;
  const clientScope = new Map<WebSocket, string>();
  let lastTickerBroadcastAt = 0;
  let shuttingDown = false;
  let dbClosed = false;

  const getEffectiveScope = (socket: WebSocket): string => {
    const scope = clientScope.get(socket) ?? CONSOLIDATED_ACCOUNT_ID;
    if (scope !== CONSOLIDATED_ACCOUNT_ID && !accountManager?.hasAccount(scope)) {
      clientScope.set(socket, CONSOLIDATED_ACCOUNT_ID);
      return CONSOLIDATED_ACCOUNT_ID;
    }
    return scope;
  };

  const broadcastFullState = (): void => {
    if (!wsServer || !accountManager) return;
    const cache = new Map<string, string>();
    for (const client of wsServer.clients) {
      if (client.readyState !== WebSocket.OPEN) continue;
      const scope = getEffectiveScope(client);
      let serialized = cache.get(scope);
      if (!serialized) {
        const msg: WsBroadcastMessage = {
          type: 'state:snapshot',
          payload: accountManager.getDashboardState(scope),
        };
        serialized = JSON.stringify(msg);
        cache.set(scope, serialized);
      }
      client.send(serialized);
    }
  };

  const broadcastTickerUpdate = (): void => {
    if (!wsServer || !accountManager) return;
    const cache = new Map<string, string>();
    for (const client of wsServer.clients) {
      if (client.readyState !== WebSocket.OPEN) continue;
      const scope = getEffectiveScope(client);
      let serialized = cache.get(scope);
      if (!serialized) {
        const msg: WsBroadcastMessage = {
          type: 'ticker:update',
          payload: accountManager.getTickerUpdatePayload(scope),
        };
        serialized = JSON.stringify(msg);
        cache.set(scope, serialized);
      }
      client.send(serialized);
    }
  };

  const broadcastLog = (entry: SystemLog): void => {
    if (!wsServer) return;
    const serialized = JSON.stringify({ type: 'log:append', payload: entry } satisfies WsBroadcastMessage);
    for (const client of wsServer.clients) {
      if (client.readyState !== WebSocket.OPEN) continue;
      const scope = getEffectiveScope(client);
      if (scope === CONSOLIDATED_ACCOUNT_ID || !entry.accountId || entry.accountId === scope) {
        client.send(serialized);
      }
    }
  };

  const broadcastAction = (action: StrategyActionRecord): void => {
    if (!wsServer) return;
    const serialized = JSON.stringify({ type: 'action:append', payload: action } satisfies WsBroadcastMessage);
    for (const client of wsServer.clients) {
      if (client.readyState !== WebSocket.OPEN) continue;
      const scope = getEffectiveScope(client);
      if (scope === CONSOLIDATED_ACCOUNT_ID || !action.accountId || action.accountId === scope) {
        client.send(serialized);
      }
    }
  };

  const broadcastNotification = (notification: NotificationItem): void => {
    if (!wsServer) return;
    const serialized = JSON.stringify({
      type: 'notification:append',
      payload: notification,
    } satisfies WsBroadcastMessage);
    for (const client of wsServer.clients) {
      if (client.readyState !== WebSocket.OPEN) continue;
      client.send(serialized);
    }
  };

  const broadcastUtaUpdate = (utaState: unknown): void => {
    if (!wsServer) return;
    const serialized = JSON.stringify({
      type: 'uta:update',
      payload: utaState as Record<string, unknown>,
    } satisfies WsBroadcastMessage);
    for (const client of wsServer.clients) {
      if (client.readyState !== WebSocket.OPEN) continue;
      client.send(serialized);
    }
  };

  const broadcastUtaAction = (utaAction: unknown): void => {
    if (!wsServer) return;
    const serialized = JSON.stringify({
      type: 'uta:action',
      payload: utaAction as Record<string, unknown>,
    } satisfies WsBroadcastMessage);
    for (const client of wsServer.clients) {
      if (client.readyState !== WebSocket.OPEN) continue;
      client.send(serialized);
    }
  };

  // Shared public market-data Bybit client (private feeds are managed per account inside AccountManager)
  const publicBybitClient = new BybitV5Client(
    env.TRADING_MODE,
    '',
    '',
    env.BYBIT_RECV_WINDOW,
    {
      onTicker: (ticker) => {
        marketData?.handleIncomingTicker(
          ticker.symbol,
          ticker.lastPrice,
          ticker.price24hPcnt,
          ticker.fundingRate,
          ticker.fundingIntervalHour
        );
      },
      onOrderbook: (quote) => {
        marketData?.handleIncomingOrderbook(quote);
      },
      onKline: (candle) => {
        marketData?.handleIncomingKline(candle);
      },
      onWsHealthChange: (patch) => {
        marketData?.updateWsHealth(patch);
      },
      onLog: (level, component, message) => {
        accountManager?.logToDefault(level, component, message);
      },
    }
  );

  marketData = new MarketDataService(
    marketRepo,
    publicBybitClient,
    {
      onPriceTick: (symbol, price) => {
        if (shuttingDown || !accountManager) return;
        void accountManager
          .onPriceTick(symbol, price)
          .then((closedAny) => {
            if (shuttingDown) return;
            if (closedAny) {
              broadcastFullState();
              return;
            }
            const now = Date.now();
            if (now - lastTickerBroadcastAt >= 1200) {
              lastTickerBroadcastAt = now;
              broadcastTickerUpdate();
            }
          })
          .catch((err) => {
            accountManager?.logToDefault(
              'ERROR',
              'TickLoop',
              `Unhandled error during price tick (${symbol} @ ${price}): ${
                err instanceof Error ? err.message : String(err)
              }`
            );
          });
      },
      onCandleClosed: (candle) => {
        if (shuttingDown) return;
        accountManager?.onCandleClosed(candle);
      },
      onLog: (level, component, message) => {
        accountManager?.logToDefault(level, component, message);
      },
    },
    env.TRADING_MODE
  );

  accountManager = new AccountManager(db, marketData, env);
  accountManager.setHooks({
    onStateChanged: () => broadcastFullState(),
    onLogAppended: (log) => broadcastLog(log),
    onActionAppended: (action) => broadcastAction(action),
    onNotificationAppended: (notification) => broadcastNotification(notification),
  });

  // Bootstrap shared public market data first, then initialize all configured Bybit accounts
  await marketData.bootstrap(env.TRADING_MODE);
  await accountManager.initializeAll();

  // Separate UTA 7-Engine Portfolio runtime (disabled by default; strictly mounted under /api/uta-portfolio/*)
  // Instantiate immediately after account runtimes initialize so UTA account isolation is active before HTTP routes mount.
  const utaPortfolioService = new UtaPortfolioService(
    db,
    accountManager,
    marketData,
    publicBybitClient,
    env,
    {
      getDiscordWebhookUrl: () => accountManager.resolveUtaDiscordWebhook(),
      resolveTelegram: () => accountManager.resolveTelegramChannel(),
      onNotification: (payload) => {
        accountManager.recordNotification({
          accountId: 'UTA_PORTFOLIO',
          accountName: 'UTA 7-Engine Portfolio',
          source: 'UTA',
          severity:
            payload.category === 'ERROR' || payload.category === 'KILL_SWITCH'
              ? 'CRITICAL'
              : payload.category === 'RISK'
                ? 'WARN'
                : 'INFO',
          title: payload.title,
          message: payload.details,
          meta: { category: payload.category },
        });
      },
      onStateChanged: (utaState) => broadcastUtaUpdate(utaState),
      onActionRecorded: (utaAction) => broadcastUtaAction(utaAction),
    }
  );

  accountManager.attachUtaIntegration({
    getTelemetrySummary: () => utaPortfolioService.getTelemetrySummary(),
    getLatestMmrPct: () => utaPortfolioService.getLatestMmrPct(),
    listClosedTrades: (filters) => utaPortfolioService.listClosedTrades(filters),
    toggleSleeve: (sleeveId, enabled) => {
      utaPortfolioService.updateConfig({ sleeveToggles: { [sleeveId]: enabled } });
    },
    updateSleeveWeight: (sleeveId, weight) => {
      utaPortfolioService.updateConfig({ sleeveWeights: { [sleeveId]: weight } });
    },
  });

  const app = express();
  app.set('trust proxy', 1);
  app.use((_req, res, next) => {
    res.setHeader('X-Content-Type-Options', 'nosniff');
    res.setHeader('Referrer-Policy', 'no-referrer');
    res.setHeader('X-Permitted-Cross-Domain-Policies', 'none');
    next();
  });
  // Allow up to 16 MB JSON payload for single CSV import and 32 MB for bulk CSV import; enforce 256 KB everywhere else
  app.use('/api/lab/datasets/import-csv', express.json({ limit: '16mb' }));
  app.use('/api/lab/datasets/import-bulk', express.json({ limit: '32mb' }));
  app.use((req, res, next) => {
    if (
      req.path === '/api/lab/datasets/import-csv' ||
      req.path === '/api/lab/datasets/import-bulk'
    ) {
      next();
      return;
    }
    express.json({ limit: '256kb' })(req, res, next);
  });

  // Docker & platform healthcheck endpoint
  app.get('/health', (_req, res) => {
    const accounts = accountManager.getAccountSummaries();
    res.status(200).json({
      status: 'ok',
      accountCount: accounts.length,
      uptimeSec: Math.floor((Date.now() - startedAt) / 1000),
      wsHealth: marketData.getWsHealth(),
    });
  });

  app.use('/api', createMarketDataRoutes(marketData, accountManager));
  app.use(
    '/api',
    createAccountRoutes({
      accountManager,
      auth: authService,
    })
  );
  app.use(
    '/api',
    createPortfolioRoutes({
      accountManager,
      marketData,
      auth: authService,
    })
  );
  app.use(
    '/api',
    createAgentRoutes({
      accountManager,
      auth: authService,
    })
  );
  app.use('/api', createBacktestRoutes({ marketData }));
  app.use(
    '/api',
    createStrategyRoutes({
      accountManager,
      marketData,
      auth: authService,
    })
  );
  app.use(
    '/api',
    createStrategyLabRoutes({
      db,
      accountManager,
      auth: authService,
    })
  );
  app.use(
    '/api/uta-portfolio',
    createUtaPortfolioRoutes({
      utaService: utaPortfolioService,
      auth: authService,
    })
  );

  app.use(
    '/api',
    (
      err: Error & { status?: number; statusCode?: number; type?: string },
      _req: express.Request,
      res: express.Response,
      next: express.NextFunction
    ) => {
      if (res.headersSent) {
        next(err);
        return;
      }
      if (err.type === 'entity.too.large' || err.status === 413) {
        res.status(413).json({ error: 'Request payload exceeds maximum allowed size' });
        return;
      }
      if (err instanceof SyntaxError && (err.status === 400 || err.statusCode === 400)) {
        res.status(400).json({ error: 'Malformed JSON request body' });
        return;
      }
      const status =
        typeof err.status === 'number' && err.status >= 400 && err.status < 600
          ? err.status
          : typeof err.statusCode === 'number' && err.statusCode >= 400 && err.statusCode < 600
            ? err.statusCode
            : 500;
      res.status(status).json({
        error: status >= 500 ? 'Internal server error' : err.message || 'Request failed',
      });
    }
  );

  const server = http.createServer(app);
  wsServer = new WebSocketServer({ noServer: true });

  server.on('upgrade', (request, socket, head) => {
    let pathname = '';
    try {
      pathname = new URL(request.url ?? '/', 'http://localhost').pathname;
    } catch {
      socket.destroy();
      return;
    }
    if (pathname === '/ws') {
      wsServer.handleUpgrade(request, socket, head, (ws) => {
        wsServer.emit('connection', ws, request);
      });
    }
  });

  wsServer.on('connection', (socket, request) => {
    const reqUrl = new URL(request.url ?? '/ws', 'http://localhost');
    const requestedScope = reqUrl.searchParams.get('accountId')?.trim() || CONSOLIDATED_ACCOUNT_ID;
    const effectiveScope =
      requestedScope === CONSOLIDATED_ACCOUNT_ID || accountManager.hasAccount(requestedScope)
        ? requestedScope
        : CONSOLIDATED_ACCOUNT_ID;

    clientScope.set(socket, effectiveScope);

    const initial: WsBroadcastMessage = {
      type: 'state:snapshot',
      payload: accountManager.getDashboardState(effectiveScope),
    };
    socket.send(JSON.stringify(initial));

    socket.on('message', (raw) => {
      try {
        const parsed = JSON.parse(raw.toString()) as { type?: string; accountId?: string };
        if (parsed.type === 'subscribe:account' && typeof parsed.accountId === 'string') {
          const next = parsed.accountId.trim();
          const validScope =
            next === CONSOLIDATED_ACCOUNT_ID || accountManager.hasAccount(next)
              ? next
              : CONSOLIDATED_ACCOUNT_ID;
          clientScope.set(socket, validScope);
          const snap: WsBroadcastMessage = {
            type: 'state:snapshot',
            payload: accountManager.getDashboardState(validScope),
          };
          if (socket.readyState === WebSocket.OPEN) {
            socket.send(JSON.stringify(snap));
          }
        }
      } catch {
        // Ignore malformed client WS messages
      }
    });

    socket.on('close', () => {
      clientScope.delete(socket);
    });
  });

  const isProd = env.NODE_ENV === 'production';
  if (!isProd) {
    const { createServer: createViteServer } = await import('vite');
    const vite = await createViteServer({
      server: {
        middlewareMode: true,
        allowedHosts: true,
        ws: { server },
      },
      appType: 'spa',
    });
    app.use(vite.middlewares);
  } else {
    const distDir = path.resolve(process.cwd(), 'dist');
    if (fs.existsSync(distDir)) {
      app.use(express.static(distDir));
      app.use('/api', (_req, res) => {
        res.status(404).json({ error: 'API route not found' });
      });
      app.get('*', (_req, res) => {
        res.sendFile(path.join(distDir, 'index.html'));
      });
    }
  }

  server.listen(env.PORT, '0.0.0.0', () => {
    const summaries = accountManager.getAccountSummaries();
    accountManager.logToDefault(
      'INFO',
      'Server',
      `ApexSleeve Bot listening on http://0.0.0.0:${env.PORT} (${summaries.length} configured accounts)`
    );
  });

  const closeDbOnce = (): void => {
    if (dbClosed) return;
    dbClosed = true;
    try {
      db.close();
    } catch {
      // Ignore already-closed SQLite handle
    }
  };

  const gracefulShutdown = (signal: string): void => {
    if (shuttingDown) return;
    shuttingDown = true;
    accountManager.logToDefault('INFO', 'Server', `Received ${signal}, shutting down gracefully...`);
    utaPortfolioService.shutdown();
    accountManager.shutdown();
    marketData.shutdown();
    for (const client of wsServer.clients) {
      try {
        client.terminate();
      } catch {
        // Ignore WS client close errors
      }
    }
    wsServer.close();
    server.close(() => {
      closeDbOnce();
      process.exit(0);
    });
    server.closeAllConnections?.();
    setTimeout(() => {
      closeDbOnce();
      process.exit(0);
    }, 5000).unref();
  };

  process.on('SIGTERM', () => gracefulShutdown('SIGTERM'));
  process.on('SIGINT', () => gracefulShutdown('SIGINT'));
}

void startServer().catch((err) => {
  console.error(
    JSON.stringify({
      ts: new Date().toISOString(),
      level: 'FATAL',
      component: 'Bootstrap',
      msg: err instanceof Error ? err.message : String(err),
    })
  );
  process.exit(1);
});
