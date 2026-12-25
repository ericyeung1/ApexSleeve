import express from 'express';
import fs from 'fs';
import http from 'http';
import path from 'path';
import { WebSocket, WebSocketServer } from 'ws';
import type { SystemLog, WsBroadcastMessage } from './shared/schemas/trading';
import { env } from './src/config/env';
import { openDatabase } from './src/db/database';
import { AlertService } from './src/features/alerts/alertService';
import { MultiAgentDeskService } from './src/features/agents/agentDeskService';
import { AgentRepository } from './src/features/agents/agentRepository';
import { createAgentRoutes } from './src/features/agents/agentRoutes';
import { createBacktestRoutes } from './src/features/backtest/backtestRoutes';
import { BacktestService } from './src/features/backtest/backtestService';
import { ExecutionRepository } from './src/features/execution/executionRepository';
import { ExecutionService } from './src/features/execution/executionService';
import { BybitV5Client } from './src/features/market-data/bybitClient';
import { MarketDataRepository } from './src/features/market-data/marketDataRepository';
import { createMarketDataRoutes } from './src/features/market-data/marketDataRoutes';
import { MarketDataService } from './src/features/market-data/marketDataService';
import { PortfolioRepository } from './src/features/portfolio/portfolioRepository';
import { createPortfolioRoutes } from './src/features/portfolio/portfolioRoutes';
import { PortfolioService } from './src/features/portfolio/portfolioService';
import { AuthService } from './src/middleware/auth';

async function startServer(): Promise<void> {
  const startedAt = Date.now();
  const db = openDatabase(env.SQLITE_PATH);

  const marketRepo = new MarketDataRepository(db);
  const execRepo = new ExecutionRepository(db);
  const portfolioRepo = new PortfolioRepository(db);
  const agentRepo = new AgentRepository(db);
  const authService = new AuthService(db, env.APP_AUTH_SECRET);

  let marketData!: MarketDataService;
  let portfolio!: PortfolioService;
  let execution!: ExecutionService;
  let wsServer!: WebSocketServer;
  let lastTickerBroadcastAt = 0;

  const broadcast = (message: WsBroadcastMessage): void => {
    if (!wsServer) return;
    const serialized = JSON.stringify(message);
    for (const client of wsServer.clients) {
      if (client.readyState === WebSocket.OPEN) {
        client.send(serialized);
      }
    }
  };

  const broadcastFullState = (): void => {
    if (!portfolio) return;
    broadcast({ type: 'state:snapshot', payload: portfolio.getDashboardState() });
  };

  const broadcastLog = (entry: SystemLog): void => {
    broadcast({ type: 'log:append', payload: entry });
  };

  const bybitClient = new BybitV5Client(
    env.TRADING_MODE,
    env.BYBIT_API_KEY,
    env.BYBIT_API_SECRET,
    env.BYBIT_RECV_WINDOW,
    {
      onTicker: (ticker) => {
        marketData?.handleIncomingTicker(ticker.symbol, ticker.lastPrice, ticker.price24hPcnt);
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
        portfolio?.log(level, component, message);
      },
    }
  );

  marketData = new MarketDataService(
    marketRepo,
    bybitClient,
    {
      onPriceTick: (symbol, price) => {
        if (!execution || !portfolio) return;
        void execution.evaluateLiveStops(symbol, price).then((closedAny) => {
          portfolio.checkAndUpdateDrawdownBreaker();
          if (closedAny) {
            portfolio.recordEquitySnapshot();
            broadcastFullState();
            return;
          }
          const now = Date.now();
          if (now - lastTickerBroadcastAt >= 1200) {
            lastTickerBroadcastAt = now;
            broadcast({
              type: 'ticker:update',
              payload: {
                tickers: marketData.getTickers(),
                orderbooks: marketData.getOrderbooks(),
                positions: execRepo.getPositions((sym) => marketData.getPrice(sym)),
                kpis: portfolio.computeKpis(),
                wsHealth: marketData.getWsHealth(),
                serverTime: now,
              },
            });
          }
        });
      },
      onCandleClosed: (candle) => {
        void portfolio?.onConfirmedClosedCandle(candle);
      },
      onLog: (level, component, message) => {
        portfolio?.log(level, component, message);
      },
    },
    env.TRADING_MODE
  );

  portfolio = new PortfolioService(portfolioRepo, execRepo, marketData, {
    mode: env.TRADING_MODE,
    initialPaperEquity: env.INITIAL_PAPER_EQUITY,
    discordWebhookUrl: env.DISCORD_WEBHOOK_URL,
    telegramEnabled: Boolean(env.TELEGRAM_BOT_TOKEN && env.TELEGRAM_CHAT_ID),
    hasBybitCredentials: Boolean(env.BYBIT_API_KEY && env.BYBIT_API_SECRET),
  });

  const alertService = new AlertService(
    () => portfolio.getConfig().discordWebhookUrl,
    env.TELEGRAM_BOT_TOKEN,
    env.TELEGRAM_CHAT_ID,
    (level, component, message) => {
      portfolio.log(level, component, message);
    }
  );

  execution = new ExecutionService(
    execRepo,
    marketData,
    bybitClient,
    alertService,
    () => portfolio.getConfig(),
    () => portfolio.getTotalEquity(),
    (level, component, message, meta) => {
      portfolio.log(level, component, message, meta);
    }
  );

  execution.setStateChangeListener(broadcastFullState);

  bybitClient.setPrivateListeners({
    onPrivateOrder: (ev) => execution.handlePrivateOrder(ev),
    onPrivateExecution: (ev) => {
      void execution.handlePrivateExecution(ev).then(() => {
        portfolio.checkAndUpdateDrawdownBreaker();
        portfolio.recordEquitySnapshot();
      });
    },
    onPrivatePosition: (pos) => execution.handlePrivatePosition(pos),
    onPrivateWallet: (wallet) => execution.handlePrivateWallet(wallet),
    onPrivateReconnected: () => {
      void execution.reconcileWithExchange().then(() => {
        portfolio.recordEquitySnapshot();
        broadcastFullState();
      });
    },
  });

  portfolio.attachExecutionService(execution, {
    onStateChanged: broadcastFullState,
    onLogAppended: broadcastLog,
  });

  const agentDesk = new MultiAgentDeskService(
    agentRepo,
    portfolio,
    execution,
    execRepo,
    marketData
  );
  const backtestService = new BacktestService(env.BACKTEST_RESULTS_DIR);
  agentDesk.setStateChangeListener(broadcastFullState);
  portfolio.attachAgentDeskSummary(() => ({
    agentRuns: agentDesk.getRecentRuns(12),
    pendingProposalCount: agentDesk.getPendingProposalCount(),
  }));

  // Bootstrap market data and portfolio warmup before accepting requests
  await marketData.bootstrap(portfolio.getConfig().mode);
  await portfolio.initializePortfolio();

  const app = express();
  app.set('trust proxy', 1);
  app.use(express.json({ limit: '256kb' }));

  // Docker & platform healthcheck endpoint
  app.get('/health', (_req, res) => {
    res.status(200).json({
      status: 'ok',
      mode: portfolio.getConfig().mode,
      uptimeSec: Math.floor((Date.now() - startedAt) / 1000),
      wsHealth: marketData.getWsHealth(),
    });
  });

  app.use('/api', createMarketDataRoutes(marketData, portfolio));
  app.use(
    '/api',
    createPortfolioRoutes({
      portfolio,
      execution,
      execRepo,
      portfolioRepo,
      marketData,
      auth: authService,
    })
  );
  app.use(
    '/api',
    createAgentRoutes({
      agentDesk,
      portfolio,
      auth: authService,
    })
  );
  app.use('/api', createBacktestRoutes(backtestService));

  const server = http.createServer(app);
  wsServer = new WebSocketServer({ noServer: true });

  server.on('upgrade', (request, socket, head) => {
    const pathname = new URL(request.url ?? '/', 'http://localhost').pathname;
    if (pathname === '/ws') {
      wsServer.handleUpgrade(request, socket, head, (ws) => {
        wsServer.emit('connection', ws, request);
      });
    }
  });

  wsServer.on('connection', (socket) => {
    const initial: WsBroadcastMessage = {
      type: 'state:snapshot',
      payload: portfolio.getDashboardState(),
    };
    socket.send(JSON.stringify(initial));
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
      app.get('*', (_req, res) => {
        res.sendFile(path.join(distDir, 'index.html'));
      });
    }
  }

  server.listen(env.PORT, '0.0.0.0', () => {
    portfolio.log(
      'INFO',
      'Server',
      `ApexSleeve Bot listening on http://0.0.0.0:${env.PORT} (mode=${portfolio.getConfig().mode})`
    );
  });

  const gracefulShutdown = (signal: string): void => {
    portfolio.log('INFO', 'Server', `Received ${signal}, shutting down gracefully...`);
    execution.shutdown();
    marketData.shutdown();
    portfolio.shutdown();
    wsServer.close();
    server.close(() => {
      db.close();
      process.exit(0);
    });
    setTimeout(() => {
      db.close();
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
