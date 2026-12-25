# ApexSleeve — Bybit V5 USDT Perpetual Multi-Sleeve Auto-Trading Bot

Containerized Bybit V5 Linear Perpetual (`category: "linear"`) trading bot with an **Isolated-Sleeve Multi-Engine Strategy** (Keltner Breakout L/S + Supertrend/EMA200 L/S), SQLite virtual sleeve ledger, WebSocket real-time dashboard, and PWA-ready mobile interface.

## Strategy Specification

- **Zero Look-Ahead Bias:** Indicators and signals evaluate strictly on confirmed closed candles (`4H` default; optional `12H` override for `BTCUSDT`), executing orders at the next candle open.
- **Presets:**
  - `8Sleeve_Dual` (Default): 8 equal-capital virtual sleeves running Engine A + Engine B across `BTCUSDT`, `ETHUSDT`, `SOLUSDT`, and `DOGEUSDT`.
  - `4Coin_Keltner`: 4 equal-capital sleeves running Engine A across all 4 symbols on `4H`.
- **Engine A (Keltner Breakout L/S):** `EMA(20) ± 2.0 * Wilder ATR(14)`. Long on `close > upper`, Short on `close < lower`, signal exit when crossing `EMA(20)`.
- **Engine B (Supertrend + EMA200 L/S):** `Supertrend(14, 4.0)` aligned with `EMA(200)`. Exits to flat whenever Supertrend flips or price crosses against `EMA(200)`.
- **Risk & Execution:**
  - Mandatory clamped ATR Stop-Loss (`clamp(2.0 * ATR(14) / entry, 1.5%, 12%)`) attached exchange-natively (`tpslMode: "Full"`).
  - Fixed `3.0R` Take-Profit or optional `2.5x ATR` Trailing Stop.
  - Risk-based sizing (`effective_leverage = min(max_leverage, risk_per_trade / sl_distance)`), strictly rounded to Bybit `qtyStep`, `minOrderQty`, and `tickSize`.
  - Directional re-entry lockout after SL/TP hits until raw signal resets to `0` or flips sign.
  - Supports `MARKET` and `POST_ONLY_LIMIT` (with timeout fallback to `MARKET` or `CANCEL`).
  - Monthly automatic equal-capital rebalance on the 1st of each month plus manual **Rebalance Now**.

## Local Development

```bash
cp .env.example .env
npm install
npm run test       # Run unit tests for indicator math, sizing, rounding, lockout & kill-switch
npm run lint       # Strict TypeScript check (tsc --noEmit)
npm run dev        # Starts Express + WebSocket + Vite on http://localhost:3000 (PAPER mode default)
```

Verify health:

```bash
curl http://localhost:3000/health
```

## Docker Deployment (Linux / WSL2)

```bash
cp .env.example .env
# Edit .env to set APP_AUTH_SECRET (recommended for Tailscale / mobile access)
# Keep TRADING_MODE="PAPER" initially, or set BYBIT_API_KEY & BYBIT_API_SECRET for TESTNET/MAINNET
docker compose up -d --build
```

SQLite state (`candles`, `sleeves`, `positions`, `orders`, `fills`, `trades`, `equity_snapshots`, `audit_logs`) persists in the `bot_sqlite_data` Docker volume at `/app/data/trading_bot.db`.

## Remote Mobile / Tailscale Access & Security

- Set `APP_AUTH_SECRET` in `.env` (or claim a one-time operator passcode in the UI on first boot) to protect all write endpoints (`PATCH /api/config`, `POST /api/mode`, `PATCH /api/sleeves/:id`, `POST /api/rebalance`, `POST /api/kill-switch`).
- Switching to `MAINNET` requires both configured Bybit API credentials on the server and typing `ENABLE MAINNET` in the confirmation prompt.
- On mobile browsers (iOS Safari / Android Chrome), install the PWA from the **Risk & System Logs** tab or browser menu for standalone thumb-zone navigation.
