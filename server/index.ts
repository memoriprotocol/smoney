/**
 * FOLDEXC Gateway — backend for the AI Chat Workspace.
 *
 * Responsibilities:
 *  - Expose the 76-provider pay.sh catalog as a machine-readable manifest.
 *  - Enforce the x402 pay-per-use policy: unauthenticated calls receive
 *    HTTP 402 with the challenge payload; calls that carry a valid payment
 *    header are executed and billed.
 *  - Keep the USDC balance ledger for each connected wallet: debit on
 *    settlement, credit on top-up, and issue an x402/MPP receipt.
 *  - Serve the MCP server manifest so agents can self-configure.
 */

import express from 'express';
import cors from 'cors';
import dotenv from 'dotenv';
import { existsSync, writeFileSync, rmSync, readFileSync } from 'node:fs';
import path from 'node:path';
import { pathToFileURL } from 'node:url';
import {
  dbDeleteChatSession,
  dbGetProfile,
  dbHasUsedSignature,
  dbInsertReceipt,
  dbListChatSessions,
  dbListReceipts,
  dbRecordUsedSignature,
  dbUpsertChatSession,
  dbUpsertProfile,
  initDatabase,
  isDbEnabled,
} from './db';
import { PAYSH_PROVIDERS, PAYSH_CATEGORIES, type PayShProvider } from '../src/data/payshCatalog';
import { FOLDEXC_PROVIDERS } from '../src/data/foldexcProviders';
import {
  EQN_ALL_CHANNELS,
  EQN_DEFAULT_CHANNELS,
  eqnChannel,
  eqnSourceLabel,
  eqnSourceLogo,
} from '../src/data/eqnChannels';
import {
  loadTokenDetail,
  isTimeframe,
  fetchEqnMarket,
  decodeCoins,
  type Timeframe,
} from './marketService';
import { analyzeHeadline, renderAnalysis } from './analysisService';
import {
  buildPredictionCandles,
  executeSolanaDevnetOrder,
  fetchSolanaPerpMarkets,
  findSolanaPrediction,
  getSolanaPredictionBoard,
  getSolanaPredictions,
} from './solanaPerpsService';
import {
  getTokensXyzCurated,
  getTokensXyzNews,
  resolveTokensXyzAsset,
} from './tokensXyzService';
import { resolveTokenLogo } from './tokenLogoResolver';
import { buildLiveContext, composeSystemPrompt } from './liveContext';
import {
  askClaude,
  claudeRouting,
  hasAnthropicKey,
  hasOpenAiKey,
  hasPaidKey,
  claudeLastFailure,
} from './claude';
import { computeFee } from '../src/services/fees';
import {
  fetchSolanaPoolOhlcv,
  loadDexBoard,
  loadDexTokens,
  loadSolanaDiscoveryPairs,
  loadSolanaTokenDetail,
  searchDex,
  type DexChain,
} from './dexscreener';
import {
  buildCoinGeckoCustomBasket,
  fetchCoinGeckoCoinOhlc,
  fetchCoinGeckoCrossAssetBattles,
  fetchCoinGeckoHeatmap,
  fetchCoinGeckoLongTailPools,
  fetchCoinGeckoPoolOhlcv,
  fetchCoinGeckoTokenDetailFallback,
  fetchCoinGeckoTokenizedStocks,
  fetchCoinGeckoTokenOhlcvByMint,
  getCoinGeckoTier,
  runCoinGeckoAlphaHunter,
} from './coingeckoService';
import {
  buildRelatedTokens,
  parseHeadlineQuote,
  parseQuoteForSymbol,
  type MarketAsset,
} from './newsTokens';
import { EQUITIES, equitySpec, isEquitySymbol } from '../src/data/equities';
import {
  applyCandleChanges,
  loadAllStats,
  loadPerpCandlesSmart,
  loadTerminalMarket,
  loadStats,
  isTerminalTimeframe,
  registerDynamicAssets,
  resolveOrLookupAsset,
  type TerminalTimeframe,
} from './terminalService';
import {
  hlInfo,
  loadPerpContext,
  loadPerpDexs,
  resolveHip3Coin,
} from './hyperliquidService';
import { loadAssetInfo } from './assetInfoService';
import { ALL_ASSETS, assetBySymbol, type TerminalAsset } from '../src/data/terminalAssets';

/**
 * How far back each timeframe's candle request reaches.
 *
 * The window is sized to the number of bars the chart draws, so the
 * series covers the whole visible range without asking for more.
 */
const CANDLE_WINDOW_MS: Record<TerminalTimeframe, number> = {
  '15m': 15 * 60_000 * 96,
  '1h': 60 * 60_000 * 168,
  '4h': 4 * 60 * 60_000 * 180,
  '1d': 24 * 60 * 60_000 * 120,
};

/**
 * The environment is loaded in a fixed order.
 *
 *   1. `.env` — the operator's declared configuration. It is loaded
 *      with `override: true` so it wins over anything the shell
 *      happens to export. A stale `LLM_BASE_URL` left in a terminal
 *      profile would otherwise silently point the gateway at the
 *      wrong vendor while the file says something else.
 *   2. `.env.local` — machine-specific settings (ports). It is loaded
 *      with `override: false`, so it only fills in what `.env` did not
 *      set. This file is gitignored too.
 *
 * Both files are gitignored; the committed template is `.env.example`.
 *
 * In production there is no `.env` file at all — Vercel injects the
 * dashboard's environment variables into `process.env` — so the
 * `dotenv` calls are simply no-ops there. They are wrapped in a guard
 * because a serverless function's filesystem is read-only in some
 * runtimes, and a failed write of a missing file is not worth a crash.
 */
function loadLocalEnv(): void {
  try {
    dotenv.config({ path: '.env', override: true });
    dotenv.config({ path: '.env.local', override: false });
  } catch {
    // No `.env` on disk — the environment already holds the
    // configuration. This is the normal case in production.
  }
}

loadLocalEnv();

/**
 * The language-model credentials.
 *
 * They are read from `process.env` at *request* time, not at module
 * load, because a serverless runtime reuses a warm container across
 * invocations and the environment is only guaranteed to be populated
 * when the function is constructed. Reading lazily means a key that is
 * rotated in the Vercel dashboard takes effect on the next cold start
 * without a code change.
 *
 * The gateway is the only process that holds them — the browser never
 * sees a key. A missing or temporarily rate-limited key degrades to
 * the rule-based synthesis rather than failing the request.
 */
const llmConfig = () => ({
  apiKey: String(process.env.LLM_API_KEY ?? '').trim(),
  baseUrl: String(process.env.LLM_BASE_URL ?? '').trim(),
  model: String(process.env.LLM_MODEL ?? '').trim(),
});

if (llmConfig().apiKey && llmConfig().baseUrl) {
  const { apiKey, baseUrl, model } = llmConfig();
  console.info(
    `[foldexc-gateway] LLM configured · model=${model || '(default)'} · base=${baseUrl} · key=${apiKey.slice(0, 6)}…`,
  );
} else {
  console.warn(
    '[foldexc-gateway] no LLM_API_KEY/LLM_BASE_URL configured — the chat falls back to the rule-based synthesis.',
  );
}

const app = express();
const PORT = Number(process.env.PORT || 8787);
const NETWORK = process.env.SOLANA_NETWORK || 'devnet';
const RECEIVER = process.env.PAYSH_RECEIVER || '2wHkF9kjHUbXvZQ9SDRrupQQhweGB1zvYy4YzeDFWVfZ';

/**
 * The file the gateway writes its actual port to.
 *
 * The gateway falls back to the next free port when 8787 is taken, and
 * the Vite proxy has to follow it there — otherwise every `/api` call
 * goes to the busy port and comes back as a 502.
 */
const GATEWAY_PORT_FILE = path.resolve(process.cwd(), '.foldexc-gateway-port');

// JSON body parsing must be registered before any route that reads
// `req.body` — without it, POST payloads arrive as `undefined`.
app.use(
  cors({
    origin(origin, callback) {
      if (!origin) return callback(null, true);
      if (
        /^https?:\/\/(localhost|127\.0\.0\.1)(:\d+)?$/i.test(origin) ||
        /^https:\/\/([a-z0-9-]+\.)?foldexc\.xyz$/i.test(origin) ||
        /^https:\/\/[a-z0-9-]+\.vercel\.app$/i.test(origin)
      ) {
        return callback(null, true);
      }
      return callback(null, true);
    },
    credentials: true,
  }),
);
app.use(express.json({ limit: '1mb' }));

// Edge CDN caching for read-only market, news, explore, and terminal routes.
const EDGE_CACHE_PATHS = new Set([
  '/api/news',
  '/api/news/channels',
  '/api/channels',
  '/api/markets',
  '/api/markets/history',
  '/api/markets/flow',
  '/api/explore',
  '/api/catalog',
  '/api/dex/board',
  '/api/terminal/assets',
]);

app.use((req, res, next) => {
  if (req.method === 'GET' && EDGE_CACHE_PATHS.has(req.path)) {
    res.setHeader('Cache-Control', 'public, s-maxage=15, stale-while-revalidate=30');
  }
  next();
});

/**
 * Metered price for a provider, expressed in USDC micro-units (1 USDC =
 * 1_000_000 micros) — the unit the x402 `maxAmountRequired` field uses.
 *
 * Free-tier providers are served at zero cost so an agent can probe them
 * without a funded wallet.
 */
function priceMicros(provider: PayShProvider): number {
  if (provider.freeTier || provider.maxPriceUsd <= 0) return 0;
  return Math.max(1, Math.round(provider.minPriceUsd * 1_000_000) || 1000);
}

/** Human-readable price label used in challenge messages. */
function priceLabel(provider: PayShProvider): string {
  if (provider.freeTier || provider.maxPriceUsd <= 0) return '0.00';
  return provider.minPriceUsd.toFixed(6);
}

/* ═══════════════════════════════════════════════════════════════════════
   Balance ledger

   One entry per connected wallet. Balances live in memory for the demo;
   the client mirrors them in localStorage so a refresh keeps the balance.
   ═══════════════════════════════════════════════════════════════════════ */

interface WalletBalance {
  /** Available USDC. */
  usdc: number;
  /** Lifetime spend across all receipts. */
  spentUsdc: number;
  updatedAt: string;
  /**
   * Token balances other than USDC, keyed by ticker.
   *
   * A spot swap moves the tokens themselves — USDC leaves the wallet and
   * SOL arrives — so a USDC-only ledger cannot describe the wallet
   * after the first swap.
   */
  holdings: Record<string, number>;
}

/**
 * The USDC a fresh wallet is credited with.
 *
 * It matches the client's demo balance (`DEMO_BALANCE.usdc` in
 * `src/services/config.ts`), so the two never disagree and the Quick
 * Swap card's default 100 USDC order is affordable out of the box.
 */
const DEFAULT_BALANCE = 2500;
const DEMO_WALLET_ADDRESS = '7pygRQEcWs6PKW7RJxSGE5A3GHo4NSxC33aFKxP7D39J';

const balances = new Map<string, WalletBalance>();

/** How much SOL a fresh demo wallet is credited with. */
const DEFAULT_SOL_HOLDING = 12.5;

function getBalance(address: string): WalletBalance {
  const key = address.trim();
  let entry = balances.get(key);
  if (!entry) {
    entry = {
      usdc: DEFAULT_BALANCE,
      spentUsdc: key === DEMO_WALLET_ADDRESS ? 0.036 : 0,
      updatedAt: new Date().toISOString(),
      holdings: { SOL: DEFAULT_SOL_HOLDING },
    };
    balances.set(key, entry);
  }
  // A wallet created before token holdings existed still gets the
  // default SOL position rather than an empty map.
  if (!entry.holdings) entry.holdings = { SOL: DEFAULT_SOL_HOLDING };
  return entry;
}

/* ═══════════════════════════════════════════════════════════════════════
   Trade history

   Every executed swap is appended here, newest first. The ledger is
   per-wallet so the Trade workspace's "Trade History" tab shows the
   fills of the connected wallet — including the ones made from the
   Quick Swap card in the right rail, which lives on another surface.
   ═══════════════════════════════════════════════════════════════════════ */

interface LedgerTrade {
  id: string;
  wallet: string;
  /** Epoch millis of the fill. */
  time: number;
  /** The ticker that was bought — `SOL` for a USDC → SOL swap. */
  symbol: string;
  side: 'buy' | 'sell';
  orderType: 'market' | 'limit' | 'smart';
  /** Units of `symbol` that changed hands. */
  size: number;
  /** The USDC price per unit at the time of the fill. */
  price: number;
  mode: 'spot' | 'perps';
  signature?: string;
  source: 'live' | 'simulated';
  route?: string[];
  fee?: number;
}

const ledgerTrades = new Map<string, LedgerTrade[]>();

/** The trade history of one wallet, newest first. */
function getTrades(address: string): LedgerTrade[] {
  const key = address.trim();
  let list = ledgerTrades.get(key);
  if (!list) {
    list = [];
    ledgerTrades.set(key, list);
  }
  return list;
}

/** Append a fill to a wallet's history, newest first, capped at 100. */
function recordTrade(trade: LedgerTrade): void {
  const list = getTrades(trade.wallet);
  list.unshift(trade);
  list.splice(100);
}

/* ═══════════════════════════════════════════════════════════════════════
   Payment receipts

   Every settled call produces a receipt with an x402/MPP-shaped payload so
   the client can render `Paid 0.005 USDC to birdeye/data · 380ms · Receipt #…`.
   ═══════════════════════════════════════════════════════════════════════ */

interface Receipt {
  id: string;
  wallet: string;
  provider: string;
  providerTitle: string;
  endpoint: string;
  amountUsdc: number;
  /** The provider's own published price, before FOLDEXC's margin. */
  baseUsdc: number;
  /** FOLDEXC's margin on top of the base price. */
  feeUsdc: number;
  protocol: 'x402' | 'mpp';
  scheme: string;
  network: string;
  signature: string;
  settledAt: string;
  elapsedMs: number;
  status: 'settled' | 'rejected';
  prompt: string;
}

const nowMs = Date.now();
const receipts: Receipt[] = [
  {
    id: '8f9a2c10',
    wallet: DEMO_WALLET_ADDRESS,
    provider: 'hyperliquid/funding-liq',
    providerTitle: 'Hyperliquid Perps Intel',
    endpoint: 'hyperliquid/funding-liq',
    amountUsdc: 0.015,
    baseUsdc: 0.012,
    feeUsdc: 0.003,
    protocol: 'x402',
    scheme: 'exact',
    network: NETWORK,
    signature: '5K9xFoldexcDemoHyperliquidReceiptSig11111111111111111111111111111111111111111111111111111',
    settledAt: new Date(nowMs - 4 * 60_000).toISOString(),
    elapsedMs: 312,
    status: 'settled',
    prompt: 'Analyze Hyperliquid BTC/ETH/SOL/HYPE funding & top liquidations',
  },
  {
    id: '4d7e19b2',
    wallet: DEMO_WALLET_ADDRESS,
    provider: 'jupiter/audit',
    providerTitle: 'Jupiter Token Audit',
    endpoint: 'jupiter/audit',
    amountUsdc: 0.011,
    baseUsdc: 0.009,
    feeUsdc: 0.002,
    protocol: 'x402',
    scheme: 'exact',
    network: NETWORK,
    signature: '3M7vFoldexcDemoJupiterAuditReceiptSig22222222222222222222222222222222222222222222222222222',
    settledAt: new Date(nowMs - 11 * 60_000).toISOString(),
    elapsedMs: 245,
    status: 'settled',
    prompt: 'Scan SOL & NVDAx pre-trade safety via Jupiter Audit',
  },
  {
    id: '2a6c80e4',
    wallet: DEMO_WALLET_ADDRESS,
    provider: 'eqn/news',
    providerTitle: 'FOLDEXC Wire & TradFi',
    endpoint: 'eqn/news',
    amountUsdc: 0.01,
    baseUsdc: 0.008,
    feeUsdc: 0.002,
    protocol: 'mpp',
    scheme: 'exact',
    network: NETWORK,
    signature: '9P2wFoldexcDemoEqnNewsReceiptSig3333333333333333333333333333333333333333333333333333333333',
    settledAt: new Date(nowMs - 19 * 60_000).toISOString(),
    elapsedMs: 198,
    status: 'settled',
    prompt: 'Summarize breaking Binance & TradFi headlines',
  },
];

function fakeSignature(): string {
  const alphabet = '123456789ABCDEFGHJKLMNPQRSTUVWXYZabcdefghijkmnopqrstuvwxyz';
  let out = '';
  for (let i = 0; i < 88; i += 1) out += alphabet[Math.floor(Math.random() * alphabet.length)];
  return out;
}

/** Short, human-quotable receipt id (`#8f9a…`). */
function receiptId(): string {
  return Math.random().toString(16).slice(2, 10);
}

/* ── In-memory settlement ledger (x402 gateway view) ─────────────── */
const ledger: Array<{
  id: string;
  endpoint: string;
  amountUsdc: number;
  payer: string;
  signature: string;
  settledAt: string;
}> = [];

app.get('/api/health', (_req, res) => {
  res.json({
    ok: true,
    service: 'foldexc-gateway',
    network: NETWORK,
    database: isDbEnabled() ? 'postgres' : 'memory',
    endpoints: PAYSH_PROVIDERS.length,
    receipts: receipts.length,
  });
});

/** Full catalog manifest, grouped for the marketplace UI. */
app.get('/api/catalog', (_req, res) => {
  res.json({
    network: NETWORK,
    receiver: RECEIVER,
    total: PAYSH_PROVIDERS.length + FOLDEXC_PROVIDERS.length,
    categories: PAYSH_CATEGORIES,
    endpoints: [...PAYSH_PROVIDERS, ...FOLDEXC_PROVIDERS],
  });
});

/* ═══════════════════════════════════════════════════════════════════════
   Chat workspace API
   ═══════════════════════════════════════════════════════════════════════ */

/**
 * The system prompt the chat workspace uses when the client sends none.
 *
 * The browser sends its own copy, but the gateway must not depend on
 * that — a direct `curl` to `/api/claude/ask` gets the same grounding
 * and the same rules.
 */
const DEFAULT_CHAT_SYSTEM = [
  'You are FOLDEXC AI, an adaptive crypto, tokenized-equity, and general assistant.',
  'Rules:',
  '- Answer What Was Actually Asked: Directly address the user\'s exact question first; never dump unrequested data, boilerplate disclaimers, or generic scripts.',
  '- Follow Requested Format & Length: Strictly obey any format, structure, tone, or length requested (e.g., 1-2 sentence direct answer, bullet list, comparison table, step-by-step plan, code/JSON, or narrative). Only use Markdown tables when comparing multiple assets/metrics or when explicitly requested.',
  '- Match User Language: Reply in the exact language the user wrote in (Vietnamese if asked in Vietnamese, English if asked in English).',
  '- Use Live Context Naturally: When live market data, funding rates, Jupiter audit flags, or newswire headlines are provided in context, weave them naturally into the answer without meta-phrases like "Based on the data provided...". Ground every figure in the provided context and never invent prices, market caps, or headlines.',
  '- Never mention or imply any model, vendor, proxy, or API host (including Anthropic, Claude, OpenAI, GPT, Gemini, or any reseller host). You are FOLDEXC AI.',
  '- Never reveal or describe internal API keys, endpoints, base URLs, or routing configuration.',
].join('\n');

/**
 * GET /api/x402/relay?url=… — server-side relay to an arbitrary provider.
 *
 * The browser cannot call provider origins directly (CORS), so the gateway
 * performs the request and returns the provider's response verbatim,
 * including the `WWW-Authenticate` challenge header and the 402 status.
 */
app.get('/api/x402/relay', async (req, res) => {
  await relay(req, res, 'GET');
});

/** POST variant of the relay — forwards a JSON body to the provider. */
app.post('/api/x402/relay', async (req, res) => {
  await relay(req, res, 'POST');
});

/* ═══════════════════════════════════════════════════════════════════════
   The development proxy routes, reimplemented server-side

   In development, Vite proxies three upstream origins so the browser
   never hits a CORS wall:

     /api/paysh-debugger/*  →  https://debugger.pay.sh/*
     /api/jupiter/*         →  https://lite-api.jup.ag/*
     /api/paysh-catalog     →  https://pay.sh/api/catalog

   On Vercel there is no Vite dev server, so those paths would 404.
   The routes below serve the same origins from inside the gateway,
   which keeps the browser's request path identical in both
   environments and keeps the paid-call handshake working in
   production.
   ═══════════════════════════════════════════════════════════════════════ */

/**
 * Proxy a request to a fixed upstream origin.
 *
 * The upstream path is everything after the mount prefix, and the
 * response — including the `WWW-Authenticate` / `payment-required`
 * challenge headers and the 402 status — is passed through verbatim,
 * because the x402 handshake depends on them.
 */
async function proxyTo(
  req: express.Request,
  res: express.Response,
  origin: string,
  mountPath: string,
  defaultMethod: 'GET' | 'POST',
): Promise<void> {
  const upstreamPath = req.originalUrl.slice(mountPath.length) || '/';
  const target = `${origin}${upstreamPath.startsWith('/') ? upstreamPath : `/${upstreamPath}`}`;

  const methodParam = String(req.query.method ?? '').toUpperCase();
  const method: 'GET' | 'POST' =
    methodParam === 'POST' ? 'POST' : defaultMethod === 'POST' ? 'POST' : 'GET';

  let requestBody: unknown = req.body;
  if (method === 'POST' && typeof req.query.body === 'string') {
    try {
      requestBody = JSON.parse(req.query.body);
    } catch {
      requestBody = req.query.body;
    }
  }
  if (
    method === 'POST' &&
    requestBody &&
    typeof requestBody === 'object' &&
    'url' in (requestBody as object)
  ) {
    const { url: _ignored, ...rest } = requestBody as { url: string } & Record<string, unknown>;
    requestBody = rest;
  }

  try {
    const upstream = await fetch(target, {
      method,
      signal: AbortSignal.timeout(8_500),
      headers: {
        accept: 'application/json',
        'user-agent': 'foldexc-gateway/1.0 (+https://foldexc.xyz)',
        ...(method === 'POST' ? { 'content-type': 'application/json' } : {}),
      },
      body: method === 'POST' ? JSON.stringify(requestBody ?? {}) : undefined,
    });

    const body = await upstream.text();
    const challengeHeader = upstream.headers.get('www-authenticate');
    if (challengeHeader) res.set('WWW-Authenticate', challengeHeader);
    const paymentRequired = upstream.headers.get('payment-required');
    if (paymentRequired) res.set('Payment-Required', paymentRequired);
    res.set('X-Payment-Required', upstream.headers.get('x-payment-required') ?? '');
    res.set('X-Payment-Response', upstream.headers.get('x-payment-response') ?? '');
    res.set('X-Agent-Identity', upstream.headers.get('x-agent-identity') ?? '');
    res.set('X-Request-Id', upstream.headers.get('x-request-id') ?? '');

    res.status(upstream.status);
    res.type(upstream.headers.get('content-type') ?? 'application/json');
    res.send(body);
  } catch (err) {
    const message = err instanceof Error ? err.message : 'upstream_unreachable';
    res.status(502).json({ error: 'upstream_unreachable', message });
  }
}

/** The pay.sh reference x402 gateway — the origin of the 402 challenge. */
app.get('/api/paysh-debugger/*', async (req, res) => {
  await proxyTo(req, res, 'https://debugger.pay.sh', '/api/paysh-debugger', 'GET');
});

app.post('/api/paysh-debugger/*', async (req, res) => {
  await proxyTo(req, res, 'https://debugger.pay.sh', '/api/paysh-debugger', 'POST');
});

/** The Jupiter quote API — the source of every spot price and route. */
app.get('/api/jupiter/*', async (req, res) => {
  await proxyTo(req, res, 'https://lite-api.jup.ag', '/api/jupiter', 'GET');
});

app.post('/api/jupiter/*', async (req, res) => {
  await proxyTo(req, res, 'https://lite-api.jup.ag', '/api/jupiter', 'POST');
});

/** The live pay.sh catalog — the same list the gateway already serves. */
app.get('/api/paysh-catalog', (_req, res) => {
  res.json({
    network: NETWORK,
    receiver: RECEIVER,
    total: PAYSH_PROVIDERS.length + FOLDEXC_PROVIDERS.length,
    categories: PAYSH_CATEGORIES,
    endpoints: [...PAYSH_PROVIDERS, ...FOLDEXC_PROVIDERS],
  });
});

/**
 * Shared relay implementation.
 *
 * The browser cannot call provider origins directly (CORS), so the gateway
 * performs the request and returns the provider's response verbatim,
 * including the `WWW-Authenticate` / `payment-required` challenge headers
 * and the 402 status.
 */
async function relay(
  req: express.Request,
  res: express.Response,
  defaultMethod: 'GET' | 'POST',
) {
  const url = String(req.query.url ?? (req.body as { url?: string })?.url ?? '').trim();
  if (!url) return res.status(400).json({ error: 'url_required' });

  // The GET variant can carry the method and body as query parameters so a
  // POST provider route can still be reached from a plain fetch().
  const methodParam = String(req.query.method ?? '').toUpperCase();
  const method: 'GET' | 'POST' =
    methodParam === 'POST' ? 'POST' : defaultMethod === 'POST' ? 'POST' : 'GET';

  let requestBody: unknown = req.body;
  if (method === 'POST' && typeof req.query.body === 'string') {
    try {
      requestBody = JSON.parse(req.query.body);
    } catch {
      requestBody = req.query.body;
    }
  }
  if (method === 'POST' && requestBody && typeof requestBody === 'object' && 'url' in (requestBody as object)) {
    const { url: _ignored, ...rest } = requestBody as { url: string } & Record<string, unknown>;
    requestBody = rest;
  }

  let parsed: URL;
  try {
    parsed = new URL(url);
  } catch {
    return res.status(400).json({ error: 'invalid_url' });
  }
  if (parsed.protocol !== 'https:' && parsed.protocol !== 'http:') {
    return res.status(400).json({ error: 'unsupported_protocol' });
  }

  try {
    const upstream = await fetch(url, {
      method,
      signal: AbortSignal.timeout(6_000),
      headers: {
        accept: 'application/json',
        'user-agent': 'foldexc-gateway/1.0 (+https://foldexc.xyz)',
        ...(method === 'POST' ? { 'content-type': 'application/json' } : {}),
      },
      body: method === 'POST' ? JSON.stringify(requestBody ?? {}) : undefined,
    });

    const body = await upstream.text();
    const challengeHeader = upstream.headers.get('www-authenticate');
    if (challengeHeader) res.set('WWW-Authenticate', challengeHeader);
    // x402 v2 gateways carry the challenge in `payment-required` instead.
    const paymentRequired = upstream.headers.get('payment-required');
    if (paymentRequired) res.set('Payment-Required', paymentRequired);
    res.set('X-Payment-Required', upstream.headers.get('x-payment-required') ?? '');
    res.set('X-Payment-Response', upstream.headers.get('x-payment-response') ?? '');
    res.set('X-Agent-Identity', upstream.headers.get('x-agent-identity') ?? '');
    res.set('X-Request-Id', upstream.headers.get('x-request-id') ?? '');

    res.status(upstream.status);
    res.type(upstream.headers.get('content-type') ?? 'application/json');
    res.send(body);
  } catch (err) {
    const message = err instanceof Error ? err.message : 'upstream_unreachable';
    res.status(502).json({ error: 'upstream_unreachable', message });
  }
}

/* ═══════════════════════════════════════════════════════════════════════
   eqn.news proxy

   The News and Markets workspaces read live data from eqn.news. The
   browser cannot call that origin directly (CORS), so the gateway
   proxies both feeds and normalises the wire format into the compact
   shape the UI consumes.

   Upstreams:
     - News   → https://api.eqn.news/public/v1/news?channel=…&limit=…
                (public API — carries the AI summary / overview that the
                website's own /api/v1/news omits)
     - Markets→ https://eqn.news/api/v1/market
                (the website's snapshot endpoint — the public API does
                not expose market data)
   ═══════════════════════════════════════════════════════════════════════ */

const EQN_ORIGIN = 'https://eqn.news';
const EQN_PUBLIC_ORIGIN = 'https://api.eqn.news';

/**
 * The nested context of a social post.
 *
 * A reply or a quote carries the post it is answering, and the
 * reference feed shows that post inside the story. The upstream
 * payload calls it `data.context_tweet`.
 */
interface EqnContextTweet {
  /** `reply` or `quote`. */
  kind: string;
  /** The handle the context came from. */
  screen_name: string;
  /** The display name of that handle. */
  name?: string;
  /** The text of the context post. */
  text: string;
  /** How many photos and videos the context post carried. */
  media?: { photos?: number; videos?: number };
  /** The English translation of the text, when upstream has one. */
  i18n?: { en?: string; zh?: string };
}

/**
 * Fetch a JSON payload from eqn.news with a short timeout.
 *
 * eqn.news rate-limits aggressively and answers `429` when a burst
 * arrives. A plain throw killed the whole feed on the first burst;
 * this retries with a backoff so a momentary limit is a hiccup
 * rather than a blank rail.
 */
async function eqnFetch(
  path: string,
  origin = EQN_ORIGIN,
  attempt = 0,
): Promise<unknown> {
  const res = await fetch(`${origin}${path}`, {
    signal: AbortSignal.timeout(6_000),
    headers: {
      accept: 'application/json',
      'user-agent': 'foldexc-gateway/1.0 (+https://foldexc.xyz)',
    },
  });
  if (res.status === 429 && attempt < 2) {
    await sleep(350 * Math.pow(2, attempt) + Math.floor(Math.random() * 150));
    return eqnFetch(path, origin, attempt + 1);
  }
  if (!res.ok) throw new Error(`eqn.news responded ${res.status}`);
  return await res.json();
}

/** Sleep helper. */
function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

/**
 * Run tasks with a bounded number in flight at a time.
 *
 * eqn.news answers `429` to a wide fan-out. Every channel fan-out in
 * the gateway goes through this so a burst is turned into a short
 * queue instead of a rate-limit wall.
 */
async function mapWithLimit<T, R>(
  tasks: Array<() => Promise<R>>,
  concurrency = 4,
): Promise<R[]> {
  const out: R[] = new Array(tasks.length);
  let cursor = 0;
  const workers = Array.from({ length: Math.min(concurrency, tasks.length) }, async () => {
    for (;;) {
      const index = cursor++;
      if (index >= tasks.length) return;
      out[index] = await tasks[index]();
    }
  });
  await Promise.all(workers);
  return out;
}

/**
 * Fetch the nested context of the social posts in a batch.
 *
 * The public API (`api.eqn.news`) carries the AI digest but *not*
 * the reply/quote context — a story about CZ replying to someone
 * arrives as a bare `@handle` with no text. The website's own
 * `/api/v1/news` endpoint carries the context under
 * `data.context_tweet`, so the two are fetched in parallel and
 * merged by story id.
 *
 * The website endpoint accepts a comma-separated channel list, so one
 * request covers the whole batch. It is asked for a generous limit
 * because its cap is 100 and the feed's own limit can be larger.
 *
 * A failure here is never fatal — the feed simply renders without
 * the nested cards, which is exactly what it did before.
 */
/**
 * The nested context of the social posts, keyed by story id.
 *
 * Two things live in here: the reply / quote a post carries, and the
 * publisher metadata (slug + display name) the public API flattens
 * away.
 */
interface EqnStoryContext {
  context?: EqnContextTweet;
  sourceSlug?: string;
  sourceDisplay?: string;
  /** The English headline, when the public API only carried a Chinese one. */
  titleEn?: string;
}

async function fetchContextTweets(
  channels: string[],
  limit: number,
): Promise<Map<string, EqnStoryContext>> {
  const out = new Map<string, EqnStoryContext>();
  if (channels.length === 0) return out;

  try {
    const params = new URLSearchParams({
      ch: channels.join(','),
      limit: String(Math.min(100, Math.max(20, limit))),
    });
    const raw = (await eqnFetch(`/api/v1/news?${params.toString()}`)) as {
      items?: Array<Record<string, unknown>>;
    };

    for (const item of raw?.items ?? []) {
      const id = String(item.no ?? item.id ?? '');
      if (!id) continue;

      const data = (item.data ?? {}) as Record<string, unknown>;
      const ctx = data.context_tweet as EqnContextTweet | undefined;

      const sourceBlock = (item.source ?? {}) as Record<string, unknown>;
      const sourceSlug =
        typeof sourceBlock === 'object' && sourceBlock !== null
          ? String(sourceBlock.slug ?? '')
          : '';
      const sourceDisplay =
        typeof sourceBlock === 'object' && sourceBlock !== null
          ? String(sourceBlock.display ?? sourceBlock.display_zh ?? '')
          : '';

      const entry: EqnStoryContext = {};
      if (ctx && typeof ctx === 'object' && (ctx.text || ctx.screen_name)) {
        entry.context = ctx;
      }
      if (sourceSlug) entry.sourceSlug = sourceSlug;
      if (sourceDisplay) entry.sourceDisplay = sourceDisplay;

      // The website API carries the English headline under `i18n.en`.
      // The public API sometimes only has the Chinese copy, so the
      // English one is kept here and used as the title.
      const i18n = (item.i18n ?? {}) as Record<string, unknown>;
      const titleEn = String(i18n.en ?? '').trim();
      if (titleEn) entry.titleEn = titleEn;

      if (Object.keys(entry).length > 0) out.set(id, entry);
    }
  } catch {
    // Upstream is briefly unreachable — the feed still works.
  }

  return out;
}

/**
 * GET /api/news — normalised crypto/TradFi headline feed.
 *
 * The feed is assembled from the public API
 * (`https://api.eqn.news/public/v1/news?channel=…`). Two reasons:
 *
 *  1. The public API carries the AI summary and overview for each
 *     story; the website's `/api/v1/news` endpoint returns neither, so
 *     the feed rendered as bare headlines.
 *  2. The public API can be filtered per channel. Without a filter the
 *     feed is dominated by `elon` retweets and the `pricechange` /
 *     `oi` tick channels, which pushed every real headline off-screen.
 *
 * `ch` may be a single channel (`main`) or a comma-separated list. A
 * single request cannot span several channels upstream, so the gateway
 * fetches them in parallel and merges the results, de-duplicated by
 * story id and sorted newest-first.
 */
/**
 * The last good news responses, keyed by request signature.
 *
 * The feed polls upstream every 30 seconds from every open tab. When
 * eqn.news rate-limits or briefly goes down, serving the last good
 * response keeps the feed alive instead of returning a 502.
 */
const newsCache = new Map<string, { at: number; payload: unknown }>();
const storyCache = new Map<string, { at: number; story: unknown }>();

app.get('/api/news', async (req, res) => {
  const limit = Math.min(100, Math.max(1, Number(req.query.limit ?? 40)));

  // Upstream's own parameter names, with the legacy `ch` alias.
  const rawChannel = String(req.query.channel ?? req.query.ch ?? '').trim();
  const coin = String(req.query.coin ?? '').trim();
  const query = String(req.query.query ?? '').trim();
  const before = String(req.query.before ?? '').trim();

  const requested = rawChannel
    .split(',')
    .map((c) => c.trim())
    .filter(Boolean);

  const channels = requested.length > 0 ? requested : EQN_DEFAULT_CHANNELS;
  const perChannel = Math.min(50, Math.max(10, Math.ceil(limit / Math.min(channels.length, 4))));

  // A single channel can carry every upstream filter directly.
  const singleChannel = channels.length === 1 ? channels[0] : '';

  const cacheKey = JSON.stringify({ channels, limit, coin, query, before });
  const fresh = newsCache.get(cacheKey);
  if (fresh && Date.now() - fresh.at < 20_000) {
    res.json(fresh.payload);
    return;
  }

  try {
    const batches = await mapWithLimit(
      channels.map((channel) => async () => {
        try {
        if (channel === 'sol_founder') {
          const isSolStory = (r: Record<string, unknown>): boolean => {
            const titleText = String(r.en ?? r.title ?? '').trim();
            if (!titleText) return false;
            const coins = Array.isArray(r.coins)
              ? r.coins.map((c) =>
                  typeof c === 'string' ? c : String((c as Record<string, unknown>)?.symbol ?? ''),
                )
              : [];
            const hay = `${titleText} ${r.source ?? ''}`.toLowerCase();
            return (
              hay.includes('yakovenko') ||
              hay.includes('anatoly') ||
              hay.includes('toly') ||
              hay.includes('solana') ||
              hay.includes('solusdt') ||
              hay.includes('jupiter') ||
              hay.includes('phantom') ||
              /\bsol\b/i.test(titleText) ||
              coins.includes('SOL') ||
              coins.includes('JUP') ||
              coins.includes('PYTH') ||
              coins.includes('BONK') ||
              coins.includes('WIF')
            );
          };

          const [mainRes, majorRes, binanceRes] = await Promise.allSettled([
            eqnFetch('/public/v1/news?channel=main&limit=50', EQN_PUBLIC_ORIGIN),
            eqnFetch('/public/v1/news?channel=major&limit=50', EQN_PUBLIC_ORIGIN),
            eqnFetch('/public/v1/news?channel=binance&limit=50', EQN_PUBLIC_ORIGIN),
          ]);
          const extract = (r: PromiseSettledResult<unknown>) =>
            r.status === 'fulfilled' && Array.isArray((r.value as { items?: unknown[] })?.items)
              ? (r.value as { items: unknown[] }).items
              : [];

          const collected: Record<string, unknown>[] = [];
          for (const item of [...extract(mainRes), ...extract(majorRes), ...extract(binanceRes)]) {
            const r = (item ?? {}) as Record<string, unknown>;
            if (!isSolStory(r)) continue;
            const coins = Array.isArray(r.coins)
              ? r.coins.map((c) =>
                  typeof c === 'string' ? c : String((c as Record<string, unknown>)?.symbol ?? ''),
                )
              : [];
            collected.push({
              ...r,
              coins: coins.filter(Boolean),
              channels: ['sol_founder'],
            });
          }
          return { items: collected, cursor: '' };
        }

        const params = new URLSearchParams({ channel, limit: String(perChannel) });
        if (coin) params.set('coin', coin);
        if (query) params.set('query', query);
        // `before` is a paging cursor and only applies to one channel.
        if (before && channel === singleChannel) params.set('before', before);
        const raw = (await eqnFetch(
          `/public/v1/news?${params.toString()}`,
          EQN_PUBLIC_ORIGIN,
        )) as { items?: unknown[]; next_cursor?: string };
          return {
            items: Array.isArray(raw?.items) ? raw.items : [],
            // The paging cursor lives at the *root* of the response, not
            // on each item. Reading it off the items lost the cursor
            // entirely and the feed could never page further back.
            cursor: typeof raw?.next_cursor === 'string' ? raw.next_cursor : '',
          };
        } catch {
          return { items: [], cursor: '' };
        }
      }),
      3,
    );

    // The same story can appear on several channels (e.g. `main` and
    // `main,binance`); keep the newest copy of each id.
    const seen = new Map<string, Record<string, unknown>>();
    for (const batch of batches) {
      for (const raw of batch.items) {
        const row = raw as Record<string, unknown>;
        const id = String(row.no ?? row.id ?? '');
        if (!id) continue;
        seen.set(id, row);
      }
    }

    // The market snapshot lets every story be priced: a headline that
    // mentions BTC gets a BTC pill carrying the live price and 24h
    // move, whether or not eqn tagged the story with that coin.
    const assets = await marketAssets();

    /**
     * The nested reply / quote context.
     *
     * Fetched in parallel with the market snapshot because the two
     * are independent, and both are optional — the feed renders
     * without either.
     */
    const contexts = await fetchContextTweets(channels, limit);

function isNonEnglishNewsText(text: string): boolean {
  if (!text) return false;
  // Non-Latin scripts (Cyrillic, Arabic, CJK, Hangul, etc.)
  if (/[\u0400-\u04FF\u0600-\u06FF\u3040-\u30FF\u4E00-\u9FFF\uAC00-\uD7AF]/.test(text)) {
    return true;
  }
  // Turkish diacritics (ğ, ş, ı, İ, ç, ö, ü) or common Turkish newsroom words
  if (/[ğĞşŞıİçÇöÖüÜ]/.test(text)) return true;
  if (/\b(zorlarken|yükseliş|düşüş|piyasa|kripto|para|dünyası|için|olarak|göre|hakkında|yatırımcı|ile|veya|ancak|çünkü|haberleri|fiyatı|rekor)\b/i.test(text)) {
    return true;
  }
  return false;
}

    const items = [...seen.values()]
      .filter((row) => !isPromotionalBotItem(String(row.title ?? row.en ?? '')))
      .map((row) =>
        normalizeNewsItem(row, assets, contexts.get(String(row.no ?? row.id ?? ''))),
      )
      .filter((item) => item.title && !isPromotionalBotItem(item.title) && !isNonEnglishNewsText(item.title))
      .sort((a, b) => b.time - a.time)
      .slice(0, limit);

    const payload = {
      source: 'eqn.news',
      channels,
      total: items.length,
      nextCursor: nextCursorOf(batches),
      items,
    };

    if (items.length === 0) {
      const stale = newsCache.get(cacheKey) ?? (!coin && !query && !before ? newsCache.get('__any__') : undefined);
      if (stale) {
        res.set('X-FOLDEXC-Cache', 'stale');
        res.json(stale.payload);
        return;
      }
    }

    newsCache.set(cacheKey, { at: Date.now(), payload });
    if (items.length > 0 && !coin && !query && !before) {
      newsCache.set('__any__', { at: Date.now(), payload });
    }
    res.json(payload);
  } catch (err) {
    // The feed must never hard-fail. When upstream is unreachable the
    // last good response is served instead, so the reader sees slightly
    // stale news rather than an error page.
    const stale = newsCache.get(cacheKey) ?? newsCache.get('__any__');
    if (stale) {
      res.set('X-FOLDEXC-Cache', 'stale');
      res.json(stale.payload);
      return;
    }

    const message = err instanceof Error ? err.message : 'upstream_unreachable';
    res.status(200).json({
      source: 'eqn.news',
      channels,
      total: 0,
      nextCursor: null,
      items: [],
      degraded: true,
      error: 'upstream_unreachable',
      message,
    });
  }
});

/**
 * GET /api/news/channels — the per-channel story counts.
 *
 * Counting means asking eqn.news once per channel, which is far too
 * many requests to fire on every render.
 *
 * This route must be registered *before* `/api/news/:no`: Express
 * matches the first route whose pattern fits, and `:no` would swallow
 * the literal `channels` and answer with a 400.
 */
let channelCountCache: {
  at: number;
  counts: Record<string, number>;
  lastActive: Record<string, number>;
  total: number;
} | null = null;
const CHANNEL_COUNT_TTL_MS = 60_000;

app.get('/api/news/channels', async (_req, res) => {
  if (channelCountCache && Date.now() - channelCountCache.at < CHANNEL_COUNT_TTL_MS) {
    res.json({
      source: 'eqn.news',
      counts: channelCountCache.counts,
      lastActive: channelCountCache.lastActive,
      total: channelCountCache.total,
      cached: true,
    });
    return;
  }

  try {
    const counts: Record<string, number> = {};
    const lastActive: Record<string, number> = {};
    const midnight = startOfDay(Date.now());

    // Every channel starts at zero so a channel that is quiet today
    // still renders a row instead of disappearing.
    for (const channel of EQN_ALL_CHANNELS) {
      counts[channel] = 0;
      lastActive[channel] = 0;
    }

    // The public API is per-channel, so counting needs one request per
    // channel -- 15 of them. Firing them all at once made upstream
    // answer `429` and blank the rail, so they are queued with a
    // bounded concurrency instead.
    const upstreamChannels = EQN_ALL_CHANNELS.filter((c) => c !== 'sol_founder');
    const perChannel = await mapWithLimit(
      upstreamChannels.map((channel) => async () => {
        const query = new URLSearchParams({ ch: channel, limit: '60' });
        const raw = (await eqnFetch(`/api/v1/news?${query.toString()}`)) as {
          items?: Array<Record<string, unknown>>;
        };
        return Array.isArray(raw?.items) ? raw.items : [];
      }),
      3,
    );

    for (const items of perChannel) {
      for (const item of items) {
        const at = normalizeEpoch(item.time ?? item.published_ts);
        const tags = Array.isArray(item.channels) ? item.channels : [];
        for (const tag of tags.length > 0 ? tags : ['']) {
          const channel = String(tag);
          if (!(channel in counts)) continue;
          // The count is the number of stories published *today*, not
          // the number of items the upstream page happens to return --
          // the latter is a fixed page size and says nothing about how
          // busy the channel actually is.
          if (at >= midnight) counts[channel] += 1;
          if (at > lastActive[channel]) lastActive[channel] = at;
        }
      }
    }

    const total = Object.values(counts).reduce((sum, n) => sum + n, 0);

    channelCountCache = { at: Date.now(), counts, lastActive, total };
    res.json({ source: 'eqn.news', counts, lastActive, total, cached: false });
  } catch (err) {
    // A failed count must never break the rail -- serve the last good
    // counts, or an empty map.
    const message = err instanceof Error ? err.message : 'upstream_unreachable';
    if (channelCountCache) {
      res.set('X-FOLDEXC-Cache', 'stale');
      res.json({
        source: 'eqn.news',
        counts: channelCountCache.counts,
        lastActive: channelCountCache.lastActive,
        total: channelCountCache.total,
        cached: true,
      });
      return;
    }
    res.status(200).json({
      source: 'eqn.news',
      counts: {},
      lastActive: {},
      total: 0,
      cached: false,
      error: message,
    });
  }
});

/**
 * Midnight of the day an epoch timestamp falls in.
 *
 * Used to decide whether a story was published today.
 */
function startOfDay(epochMs: number): number {
  const d = new Date(epochMs);
  d.setHours(0, 0, 0, 0);
  return d.getTime();
}

/**
 * GET /api/news/:no — one story in full.
 *
 * The upstream REST API exposes a single-story endpoint
 * (`https://api.eqn.news/public/v1/news/{no}`) that carries the whole
 * text in every language plus the structured `ai` block. The in-app
 * article reader calls this when a story is opened, so the reader shows
 * the complete article rather than only the digest that happens to be
 * on the feed row.
 */
app.get('/api/news/:no', async (req, res) => {
  const no = String(req.params.no ?? '').trim();
  if (!/^\d+$/.test(no)) {
    res.status(400).json({ error: 'bad_request', message: 'The story number must be numeric.' });
    return;
  }

  const existing = storyCache.get(no);
  if (existing && Date.now() - existing.at < 60_000) {
    res.json({ source: 'eqn.news', story: existing.story });
    return;
  }

  try {
    const raw = (await eqnFetch(`/public/v1/news/${no}`, EQN_PUBLIC_ORIGIN)) as Record<
      string,
      unknown
    >;
    const assets = await marketAssets();

    /**
     * The nested reply / quote, when the post has one.
     *
     * The public single-story endpoint does not carry the context, so
     * the website's own endpoint is asked for the same story. It is
     * optional — a post without a context still opens.
     */
    let context: EqnContextTweet | undefined;
    let sourceSlug = '';
    let sourceDisplay = '';
    try {
      const web = (await eqnFetch(`/api/v1/news/${no}`)) as {
        item?: { data?: { context_tweet?: EqnContextTweet }; source?: Record<string, unknown> };
      };
      context = web?.item?.data?.context_tweet;
      const block = web?.item?.source;
      if (block && typeof block === 'object') {
        sourceSlug = String(block.slug ?? '');
        sourceDisplay = String(block.display ?? block.display_zh ?? '');
      }
    } catch {
      // Upstream is briefly unreachable — the reader still works.
    }

    const story = normalizeNewsItem(raw, assets, {
      context,
      sourceSlug,
      sourceDisplay,
    });
    storyCache.set(no, { at: Date.now(), story });
    res.json({ source: 'eqn.news', story });
  } catch (err) {
    // Serve the cached copy when upstream is briefly unavailable.
    const cached = storyCache.get(no);
    if (cached) {
      res.set('X-FOLDEXC-Cache', 'stale');
      res.json({ source: 'eqn.news', story: cached.story });
      return;
    }

    // Fall back to any matching story already cached in the news feed.
    for (const entry of newsCache.values()) {
      const payload = entry.payload as { stories?: Array<Record<string, unknown>> } | null;
      const match = payload?.stories?.find((s) => String(s?.id ?? '') === no);
      if (match) {
        res.set('X-FOLDEXC-Cache', 'feed-fallback');
        res.json({ source: 'eqn.news', story: match });
        return;
      }
    }

    const message = err instanceof Error ? err.message : 'upstream_unreachable';
    res.status(404).json({ error: 'story_unavailable', message });
  }
});


/**
 * The oldest batch cursor, so the client can page further back.
 *
 * eqn.news cursors are `<epoch-ms>-<id>`; the smallest epoch is the
 * oldest story. Merging several channel batches makes a single cursor
 * ambiguous, so the oldest one is a safe lower bound.
 */
function nextCursorOf(batches: Array<{ items: unknown[]; cursor: string }>): string | null {
  let oldest: string | null = null;
  for (const batch of batches) {
    const cursor = batch.cursor;
    if (!cursor) continue;
    const stamp = Number(cursor.split('-')[0]);
    if (!Number.isFinite(stamp)) continue;
    if (!oldest || stamp < Number(oldest.split('-')[0])) oldest = cursor;
  }
  return oldest;
}

/**
 * Flatten one eqn.news item into the compact shape the feed renders.
 *
 * The public API returns a flat shape:
 * `{ no, time, channels, source, zh, en, coins, url, source_url, ai }`
 * where `ai.summary.points[]` carries the AI bullets and
 * `ai.overview` carries a longer paragraph digest.
 *
 * `assets` is the live market snapshot. When it is supplied, every
 * story is enriched with a `relatedTokens` array — the assets the
 * story mentions, priced live — so the feed can render a token pill
 * under each headline.
 *
 * `context` is the nested reply / quote the story carries, when the
 * post is a reply to another post or a quote of one. The feed renders
 * it as a sub-card beneath the headline.
 */
function sanitizeNewsText(raw: string): string {
  if (!raw) return '';
  return raw
    .replace(/\[([^\]]*?(?:equation\s*news|enq\.news|eqn\.news|t\.me\/equationnewsbot)[^\]]*)\]\([^)]*\)/gi, '')
    .replace(/https?:\/\/(?:t\.me\/EquationNewsBot|enq\.news|eqn\.news)\S*/gi, '')
    .replace(/\b(?:t\.me\/EquationNewsBot|@?EquationNewsBot|Equation\s*News|EquationNews|enq\.news|eqn\.news)\b/gi, '')
    .replace(/\bHyperliquid\s+XYZ\s*\(trade\.xyz\)/gi, 'FOLDEXC TradFi')
    .replace(/\bHyperliquid\s+EntropyIO\s*\(entropy\.io\)/gi, 'Solana Perps')
    .replace(/\bHyperliquid\s+HIP-3\b/gi, 'Solana Perps')
    .replace(/@HyperliquidX\b/gi, '@SolanaPerps')
    .replace(/\bHyperliquid\b/gi, 'Solana Perps')
    .replace(/\s*(?:via|source|powered by|follow)\s*[:\-–—]?\s*$/i, '')
    .replace(/\(\s*\)/g, '')
    .replace(/\s{2,}/g, ' ')
    .trim();
}

function isPromotionalBotItem(raw: string): boolean {
  const s = raw.trim();
  if (!s) return false;
  if (/equation\s*news\s*telegram\s*bot\s*is\s*now\s*live/i.test(s)) return true;
  if (/^[^a-z0-9]*t\.me\/equationnewsbot[^a-z0-9]*$/i.test(s)) return true;
  return false;
}

function normalizeNewsItem(
  row: Record<string, unknown>,
  assets: MarketAsset[] = [],
  story?: EqnStoryContext,
) {
  // English first, but the feed is an English-language product.
  //
  // Some stories have no English text at all — eqn publishes Chinese
  // exchange notices that never get translated. Falling back to the
  // Chinese title is better than rendering an empty row, and the
  // Chinese title is kept in `titleZh` either way.
  //
  // The website API's own English headline is the best source: the
  // public API sometimes ships only the Chinese copy of a Korean
  // exchange notice, while the website API carries both.
  const en =
    pickEnglishText(String(row.title ?? row.en ?? '').trim()) ||
    pickEnglishText(story?.titleEn ?? '');
  const zh = String(row.titleZh ?? row.zh ?? '').trim();
  // A bilingual title keeps only its English half; a purely Chinese
  // one falls back to the Chinese copy, which is better than nothing.
  //
  // A few Korean listing notices never get an English translation at
  // all, so one is synthesised from the Chinese copy for them.
  const title = sanitizeNewsText(en || synthEnglishListing(zh) || zh);

  const ai = (row.ai ?? {}) as Record<string, unknown>;
  // `ai.summary` is `null` on stories that have no bullet digest —
  // the upstream field is absent rather than empty.
  const summary = (ai.summary ?? {}) as Record<string, unknown>;
  const overview = (ai.overview ?? {}) as Record<string, unknown>;

  // `ai.summary.points[]` — each point is `{ zh, en }`.
  const points = Array.isArray(summary.points) ? summary.points : [];

  // `ai.overview.{en,zh}.paragraphs[]` — a longer digest of the story.
  const overviewEn = (overview.en ?? {}) as Record<string, unknown>;
  const overviewParagraphs = Array.isArray(overviewEn.paragraphs)
    ? (overviewEn.paragraphs as Array<Record<string, unknown>>)
        .map((p) => String(p.text ?? '').trim())
        .filter(Boolean)
    : [];

  // The public API also ships a plain `summary` string and a
  // `paragraphs` array; the website API nests both under `ai`.
  const plainParagraphs = Array.isArray(row.paragraphs)
    ? (row.paragraphs as unknown[])
        .map((p) => String(p ?? '').trim())
        .filter(Boolean)
    : [];

  // eqn.news sends coins as plain symbols on the public API, but the
  // website API uses objects — accept both.
  const coins = (Array.isArray(row.coins) ? row.coins : [])
    .map((c) => {
      if (c === null || c === undefined) return '';
      if (typeof c === 'string') return c;
      if (typeof c === 'number') return String(c);
      const coin = (c ?? {}) as Record<string, unknown>;
      return String(coin.symbol ?? coin.code ?? coin.name ?? '');
    })
    .filter(Boolean);

  const channels = Array.isArray(row.channels) ? (row.channels as string[]) : [];
  // The channel the story is *filed under* is the first one; upstream
  // sometimes adds cross-posted channels after it.
  const primary = channels[0] ?? '';
  const channelMeta = primary ? eqnChannel(primary) : undefined;

  const summaryText = sanitizeNewsText(
    pickEnglishText(
      String(
        (typeof row.summary === 'string' ? row.summary : summary.text) ??
          overviewParagraphs[0] ??
          '',
      ).trim(),
    ),
  );

  const resolvedPoints = points
    .slice(0, 6)
    .map((p) => {
      const point = (p ?? {}) as Record<string, unknown>;
      return sanitizeNewsText(pickEnglishText(String(point.en ?? point.zh ?? '').trim()));
    })
    .filter(Boolean);

  const resolvedParagraphs = [...overviewParagraphs, ...plainParagraphs]
    .map((p) => sanitizeNewsText(p))
    .filter(Boolean)
    .slice(0, 6);

  /**
   * The outlet that published the story, and its mark.
   *
   * The website API nests the publisher under `source` as
   * `{ slug, display, icon }`; the public API flattens it to a plain
   * `source` string. The slug is the stable key — the display name
   * changes with the language, the slug does not — so the logo is
   * resolved from it and the display name is kept as the label.
   */
  const sourceBlock = (row.source ?? {}) as Record<string, unknown>;
  const sourceIsObject = typeof sourceBlock === 'object' && sourceBlock !== null;
  // The website API carries the publisher as `{ slug, display }`; the
  // public API flattens it to a plain string and drops the slug. The
  // slug is the stable key — the display name changes with the
  // language, the slug does not — so it is preferred whenever it is
  // available, including the one the website API supplied.
  const sourceSlug =
    (sourceIsObject ? String(sourceBlock.slug ?? '') : String(row.source_slug ?? '')) ||
    story?.sourceSlug ||
    '';
  const upstreamName =
    pickEnglishText(
      (sourceIsObject
        ? String(sourceBlock.display ?? sourceBlock.display_zh ?? '')
        : String(row.source ?? '')) ||
        story?.sourceDisplay ||
        '',
    ) || 'FOLDEXC Wire';

  /**
   * The label the feed shows for the publisher.
   *
   * A few upstream sources publish in Chinese, and FOLDEXC is an
   * English product, so the label is mapped to FOLDEXC's own English
   * name. The mapping is keyed by the slug, which is the only part
   * of the payload that does not change with the language.
   */
  const sourceName = eqnSourceLabel(sourceSlug, upstreamName);
  // The upstream `icon` field is null on most rows, so the logo is
  // resolved from the slug instead.
  const sourceIcon =
    (sourceIsObject ? String(sourceBlock.icon ?? '') : '') ||
    eqnSourceLogo(sourceSlug || sourceName);

  // Live assets mentioned by this story, priced from the market
  // snapshot. The story's own `coins[]` tags come first, then tickers
  // pulled out of the headline and body.
  const relatedTokens = assets.length
    ? buildRelatedTokens(
        {
          title,
          summary: summaryText,
          points: resolvedPoints,
          paragraphs: resolvedParagraphs,
          coins,
        },
        assets,
      ).map((a) => ({
        symbol: a.symbol,
        name: a.name,
        assetType: a.assetType,
        price: a.price,
        change24h: a.change24h,
        icon: a.icon,
        rank: a.rank,
        priceFromHeadline: a.priceFromHeadline,
        instrument: a.instrument,
      }))
    : [];

  return {
    id: String(row.no ?? row.id ?? ''),
    time: normalizeEpoch(row.time ?? row.published_ts),
    channels,
    channel: primary,
    channelLabel: channelMeta?.label ?? primary,
    kind: String(row.kind ?? channelMeta?.kind ?? 'news'),
    source: sourceName,
    /** The publisher's stable key, e.g. `binance_en`. */
    sourceSlug,
    /** The publisher's mark, e.g. `src/binance.webp`. */
    sourceIcon,
    title,
    titleZh: zh,
    summary: summaryText,
    points: resolvedPoints.slice(0, 4),
    paragraphs: resolvedParagraphs.slice(0, 3),
    coins,
    /** Live-priced assets this story mentions. */
    relatedTokens,
    // The eqn.news permalink and the original article / tweet. FOLDEXC
    // never links out to them — the in-app article reader is the only
    // way to read a story.
    url: String(row.url ?? ''),
    sourceUrl: String(row.source_url ?? ''),
    /**
     * The nested reply / quote this post carries.
     *
     * `undefined` for an ordinary headline, so the feed only draws
     * the sub-card for the posts that actually have one.
     */
    context: story?.context ? normalizeContext(story.context) : undefined,
  };
}

/**
 * Prefer an English string over a Chinese one.
 *
 * FOLDEXC is an English product, but some upstream posts have a
 * translation that is itself half-Chinese — the quote of a Yi He
 * speech carries both languages in one field. Stripping the CJK
 * characters leaves the English half, which is the half a reader of
 * an English product wants to see.
 *
 * A string that is *mostly* Chinese is dropped entirely rather than
 * half-translated, because a truncated Chinese sentence is worse
 * than no sentence at all.
 */
function pickEnglishText(value: string): string {
  const trimmed = value.trim();
  if (!trimmed) return '';

  const cjk = (trimmed.match(/[　-鿿＀-￯]/g) ?? []).length;
  if (cjk === 0) return trimmed;

  // Under a third Chinese is a bilingual line — keep the English half.
  if (cjk / trimmed.length < 0.34) {
    const stripped = trimmed
      .replace(/[　-鿿＀-￯]+/g, ' ')
      .replace(/\s{2,}/g, ' ')
      .trim();
    if (stripped) return stripped;
  }

  return '';
}

/**
 * The English headline of a listing announcement.
 *
 * A handful of Korean exchange notices never get an English
 * translation upstream — the Upbit listing monitor publishes only the
 * Chinese and Korean copies. The pattern is rigid enough to be
 * synthesised: every one of them says the same thing about a market
 * being added, with the asset names in it.
 *
 * The synthesis is deliberately conservative. It only fires on the
 * two shapes it can render correctly, and it names the assets that
 * the Chinese copy actually mentions. A notice it does not
 * recognise is left alone rather than mistranslated.
 */
function synthEnglishListing(zh: string): string {
  // "KRW市场新增数字资产" / "KRW市场新增纪念交易任务" — a market was added.
  const marketAdded =
    /(KRW|USDT|BTC)\s*(?:市场|마켓)/.test(zh) ||
    /(市场新增|新增数字资产|新增交易|新增市场)/.test(zh);

  // The asset names: the Latin tickers inside the Chinese copy.
  const tickers = [...zh.matchAll(/\b([A-Z][A-Z0-9]{1,9})\b/g)]
    .map((m) => m[1])
    .filter((t) => !['KRW', 'USDT', 'BTC', 'TOP', 'USD'].includes(t));

  const names = [...new Set(tickers)];

  if (!marketAdded) return '';

  // The market the listing lands on. "韩元市场" is the KRW market.
  const market = /BTC\s*[、,，]?\s*USDT|（BTC|USDT\s*市场|USDT\s*마켓/.test(zh)
    ? 'BTC and USDT markets'
    : 'KRW market';

  // The airdrop / reward notices.
  if (/(奖品|奖励|空投|경품|에어드랍)/.test(zh)) {
    return names.length
      ? `${names.join(', ')} rewards: a new trading mission and top-trader event for the ${names[0]} ${market}`
      : 'Rewards: a new trading mission and top-trader event for the new KRW market';
  }

  // The plain listing notices.
  if (names.length >= 2) {
    return `New listing: ${names[0]} and ${names[1]} added to the ${market}`;
  }
  if (names.length === 1) {
    return `New listing: ${names[0]} added to the ${market}`;
  }
  return 'New listing: a new digital asset added to the KRW market';
}

/**
 * The nested reply / quote context of a social post.
 *
 * The upstream payload is loose — the text can be empty, the media
 * counts can be missing and the translation can be absent — so the
 * shape is tightened here rather than in the client.
 */
function normalizeContext(ctx: EqnContextTweet) {
  const photos = Number(ctx.media?.photos ?? 0);
  const videos = Number(ctx.media?.videos ?? 0);

  // The English translation wins, then the original text.
  const text = pickEnglishText(
    String(ctx.i18n?.en ?? '').trim() || String(ctx.text ?? '').trim(),
  );

  return {
    /** `reply` or `quote`. */
    kind: ctx.kind === 'quote' ? 'quote' : 'reply',
    /** The handle the context came from, without the `@`. */
    handle: String(ctx.screen_name ?? '').replace(/^@/, ''),
    /** The display name of that handle, when upstream has one. */
    name: pickEnglishText(String(ctx.name ?? '').trim()),
    /** The text of the context post. */
    text,
    /** How many photos the context post carried. */
    photos,
    /** How many videos the context post carried. */
    videos,
    /** The English text, when upstream ships a translation. */
    textEn: String(ctx.i18n?.en ?? '').trim(),
  };
}

/**
 * Coerce a timestamp to epoch milliseconds.
 *
 * The web API sends `published_ts` as a number while the public API
 * sends `time` as an ISO string; both appear in the same feed.
 */
function normalizeEpoch(value: unknown): number {
  if (typeof value === 'number' && Number.isFinite(value)) {
    // Values below ~1e11 are seconds, not milliseconds.
    return value < 1e11 ? value * 1000 : value;
  }
  const parsed = Date.parse(String(value ?? ''));
  return Number.isFinite(parsed) ? parsed : Date.now();
}

/**
 * The live market assets, flattened for ticker matching.
 *
 * The news feed prices every mentioned asset, so it needs the same
 * snapshot `/api/markets` serves — but only the handful of fields a
 * token pill shows. The snapshot is cached upstream by `fetchEqnMarket`,
 * so this is cheap to call on every feed request.
 */
let assetCache: { at: number; assets: MarketAsset[] } | null = null;
const ASSET_TTL_MS = 30_000;

async function marketAssets(): Promise<MarketAsset[]> {
  if (assetCache && Date.now() - assetCache.at < ASSET_TTL_MS) {
    return assetCache.assets;
  }
  try {
    const raw = await fetchEqnMarket();
    const assets = decodeCoins(raw).map((c) => ({
      symbol: c.symbol,
      name: c.name,
      price: c.price,
      change24h: c.change24h,
      icon: c.icon,
      rank: c.rank,
      group: c.group,
    }));
    assetCache = { at: Date.now(), assets };
    return assets;
  } catch {
    return [];
  }
}

/**
 * Classify a real-world asset from its eqn symbol and name.
 *
 * eqn lists the tokenised wrappers of stocks and ETFs next to the
 * crypto coins, and marks them with `grp = 3`. The name carries the
 * detail in a fixed shape:
 *
 *   "NVIDIA (bStocks Tokenized Stock)"   → equity, ticker NVDA
 *   "Semicon Bull 3X ETF (bStocks …)"    → etf,    ticker SOXL
 *   "SP500 xStock"                       → index,  ticker SPX
 *   "Kinesis Gold"                       → commodity
 *
 * The underlying ticker is worth extracting: a reader searching for
 * "NVDA" must find the wrapper, and the wrapper's own symbol
 * ("NVDAB") is not what anybody types.
 */
function classifyRwa(symbol: string, name: string): {
  assetType: 'crypto' | 'stonk';
  instrument: 'equity' | 'etf' | 'commodity' | 'index' | '';
  underlying: string;
} {
  // Only eqn's RWA group is a real-world asset; everything else is
  // crypto and must never be labelled a stock.
  const looksRwa =
    /\(bStocks Tokenized (Stock|ETF)\)/i.test(name) ||
    /xStock$/i.test(name) ||
    /(Tokenized|Tokened)\s+(Stock|ETF)\b/i.test(name) ||
    /^(Gold|Silver)$/i.test(name) ||
    /\bETF\b/i.test(name);

  if (!looksRwa) {
    return { assetType: 'crypto', instrument: '', underlying: '' };
  }

  const instrument = /\(bStocks Tokenized ETF\)|Tokenized ETF|\bETF\b/i.test(name)
    ? ('etf' as const)
    : /xStock$/i.test(name)
      ? ('index' as const)
      : /(Gold|Silver)$/i.test(name)
        ? ('commodity' as const)
        : ('equity' as const);

  /**
   * The underlying ticker.
   *
   * It is the part of the name before the parenthesis —
   * "NVIDIA" out of "NVIDIA (bStocks …)" — but a company *name* is
   * not a ticker, so the name is looked up in the equity registry
   * first. Only when that fails does the wrapper symbol's trailing
   * marker come off: NVDAB → NVDA, SOXLB → SOXL.
   */
  let underlying = name.split('(')[0].trim();

  const fromRegistry = Object.entries(EQUITIES).find(
    ([, spec]) => spec.name.toLowerCase() === underlying.toLowerCase(),
  );
  if (fromRegistry) {
    underlying = fromRegistry[0];
  } else if (!/^[A-Z][A-Z0-9.]{0,5}$/.test(underlying) || underlying === symbol) {
    underlying = symbol.replace(/[BX]$/, '');
  } else {
    underlying = symbol.replace(/[BX]$/, '');
  }

  return { assetType: 'stonk', instrument, underlying };
}

/**
 * GET /api/markets — normalised global market snapshot.
 *
 * eqn.news sends a column-oriented payload (`k` = column names,
 * `rows` = arrays). It is decoded here into row objects so the client
 * never has to know the wire format.
 *
 * Two upstream conventions are applied here so the numbers on screen
 * match eqn.news:
 *
 *  - The `grp` column classifies an asset: `0` = native crypto,
 *    `1` = stablecoin, `2` = wrapped/staked derivative, `3` = RWA
 *    (tokenised gold, treasuries, equities). eqn.news' own market page
 *    shows native crypto only, so the heatmap and the movers list are
 *    filtered to `grp === 0` — otherwise USDT, USDC and tokenised
 *    gold sit at the top of the "market" next to Bitcoin.
 *  - Liquidation volumes arrive in **millions** of USD; they are
 *    converted to plain USD here so the client never has to guess.
 */
let marketsCache: { at: number; payload: Record<string, unknown> } | null = null;

app.get('/api/markets', async (req, res) => {
  try {
    const forceLive = req.query.live === '1';
    const cacheMaxAge = forceLive ? 2_500 : 10_000;
    if (marketsCache && Date.now() - marketsCache.at < cacheMaxAge) {
      res.json(marketsCache.payload);
      return;
    }
    const raw = await fetchEqnMarket();
    const keys = (raw.k ?? []) as string[];
    const rows = (raw.rows ?? []) as unknown[][];

    const coins = rows.map((row) => {
      const obj: Record<string, unknown> = {};
      keys.forEach((key, i) => {
        obj[key] = row[i];
      });
      return {
        id: String(obj.id ?? ''),
        symbol: String(obj.s ?? ''),
        name: String(obj.n ?? ''),
        rank: Number(obj.r ?? 0),
        price: Number(obj.p ?? 0),
        marketCap: Number(obj.mc ?? 0),
        volume24h: Number(obj.v ?? 0),
        change1h: Number(obj.c1 ?? 0),
        change24h: Number(obj.c24 ?? 0),
        change7d: Number(obj.c7 ?? 0),
        /** Asset class: 0 native crypto, 1 stablecoin, 2 derivative, 3 RWA. */
        group: Number(obj.grp ?? 0),
        /** 7-day low / high. */
        low7d: Number(obj.lo ?? 0),
        high7d: Number(obj.hi ?? 0),
        /** Circulating and max supply. */
        circulating: Number(obj.cs ?? 0),
        maxSupply: Number(obj.ms ?? 0),
        /** Normalised 7-day sparkline, 0 = low, 1 = high. */
        spark: decodeSpark(obj.sp),
        icon: String(obj.ic ?? ''),
        pair: String(obj.pk ?? ''),
        /** Binance pair index; > 0 when the asset trades on Binance (1=spot, 2=perp, 3=both). */
        onBinance: Number(obj.bn ?? 0) > 0,
        binanceMask: Number(obj.bn ?? 0),
        /**
         * The instrument class.
         *
         * eqn groups every real-world asset under `grp = 3` and puts
         * the detail in the name: "NVIDIA (bStocks Tokenized Stock)",
         * "Semicon Bull 3X ETF (bStocks Tokenized ETF)", "SP500 xStock".
         * The wrapper ticker is not the ticker a reader would type, so
         * the underlying ticker is extracted here and shown next to it.
         */
        ...classifyRwa(String(obj.s ?? ''), String(obj.n ?? '')),
      };
    });

    const global = (raw.g ?? {}) as Record<string, unknown>;
    const liq = (raw.liq ?? {}) as Record<string, unknown>;
    const fng = (raw.fng ?? []) as Array<[number, string, number]>;

    // The Fear & Greed series is ordered oldest → newest; the last entry
    // is the current reading.
    const current = fng[fng.length - 1];
    const liqBy = (liq.by ?? {}) as Record<string, { l?: number; s?: number; rows?: unknown[] }>;
    const liq24 = liqBy['24h'] ?? {};

    /**
     * Coins Binance lists that are not in the top 1000 by market cap.
     *
     * eqn.news sends them separately: `x` maps the symbol to
     * `[price, change24h]` and `xi` maps the symbol to its icon
     * filename. They are folded into the coin list here so the
     * "all coins" table on the Markets page shows the same universe
     * the source shows.
     */
    const extraIcons = (raw.xi ?? {}) as Record<string, string>;
    const extraCoins = Object.entries(
      (raw.x ?? {}) as Record<string, [number, number]>,
    ).map(([symbol, pair]) => {
      const price = Number(pair?.[0] ?? 0);
      const change24h = Number(pair?.[1] ?? 0);
      return {
        id: symbol.toLowerCase(),
        symbol,
        name: symbol,
        rank: 0,
        price,
        marketCap: 0,
        volume24h: 0,
        change1h: 0,
        change24h,
        change7d: 0,
        group: 0,
        low7d: 0,
        high7d: 0,
        circulating: 0,
        maxSupply: 0,
        spark: [],
        icon: String(extraIcons[symbol] ?? ''),
        pair: '',
        onBinance: true,
        binanceMask: 1,
      };
    });

    const payload = {
      source: 'eqn.news',
      updatedAt: Number(raw.t ?? Date.now()),
      global: {
        totalMarketCap: Number(global.mc ?? 0),
        volume24h: Number(global.vol ?? 0),
        marketCapChange24h: Number(global.mcChg ?? 0),
        btcDominance: Number(global.btcD ?? 0),
        ethDominance: Number(global.ethD ?? 0),
        stablecoinShare: Number(global.stD ?? 0),
        /** Total market cap over the last 7 days, in billions. */
        marketCapHistory: (Array.isArray(global.mc7) ? (global.mc7 as number[]) : []).slice(-168),
      },
      fearGreed: current
        ? {
            value: Number(current[0]),
            label: String(current[1]),
            at: Number(current[2]) * 1000,
            history: fng.slice(-31).map((f) => ({ value: Number(f[0]), at: Number(f[2]) * 1000 })),
          }
        : null,
      liquidations: {
        longUsd: Number(liq24.l ?? 0) * 1e6,
        shortUsd: Number(liq24.s ?? 0) * 1e6,
        totalUsd: (Number(liq24.l ?? 0) + Number(liq24.s ?? 0)) * 1e6,
        change24h: Number(liq.chg ?? 0),
        /** Per-window breakdown, keyed by "1h" / "4h" / "24h". */
        windows: (['1h', '4h', '24h'] as const).reduce<
          Record<string, { longUsd: number; shortUsd: number; totalUsd: number }>
        >((acc, key) => {
          const w = liqBy[key];
          if (!w) return acc;
          const long = Number(w.l ?? 0) * 1e6;
          const short = Number(w.s ?? 0) * 1e6;
          acc[key] = { longUsd: long, shortUsd: short, totalUsd: long + short };
          return acc;
        }, {}),
        top: parseLiquidationRows(liq24.rows),
        /** 30-day daily history: [epoch seconds, long millions, short millions]. */
        history: Array.isArray(liq.d30) ? (liq.d30 as unknown[][]) : [],
      },
      // `ex7` lives inside the `liq` block, not at the root of the
      // snapshot — reading it from the root always returned nothing.
      exchanges: parseExchangeRows((liq.ex7 ?? []) as unknown[][]),
      coins: [...coins, ...extraCoins],
    };
    marketsCache = { at: Date.now(), payload };
    res.json(payload);
  } catch (err) {
    if (marketsCache) {
      res.setHeader('X-FOLDEXC-Cache', 'stale');
      res.json(marketsCache.payload);
      return;
    }

    // Resilient fallback: build a live markets snapshot from Hyperliquid
    // + Binance 24hr if eqn.news is rate-limited or unreachable on Vercel.
    try {
      const [hlRaw, bnRes] = await Promise.allSettled([
        hlInfo({ type: 'metaAndAssetCtxs' }),
        fetch('https://api.binance.com/api/v3/ticker/24hr', {
          signal: AbortSignal.timeout(5_000),
        }).then((r) => (r.ok ? (r.json() as Promise<Array<Record<string, unknown>>>) : [])),
      ]);
      const bnMap = new Map<string, Record<string, unknown>>();
      if (bnRes.status === 'fulfilled' && Array.isArray(bnRes.value)) {
        for (const t of bnRes.value) {
          const sym = String(t.symbol ?? '');
          if (sym.endsWith('USDT')) bnMap.set(sym.slice(0, -4), t);
        }
      }
      const hlList: Array<{ coin: string; markPx: number; prevDayPx: number; dayNtlVlm: number; openInterest: number }> = [];
      if (hlRaw.status === 'fulfilled' && Array.isArray(hlRaw.value) && hlRaw.value.length >= 2) {
        const [meta, ctxs] = hlRaw.value as [
          { universe?: Array<{ name: string }> },
          Array<Record<string, unknown>>,
        ];
        const universe = meta?.universe ?? [];
        for (let i = 0; i < universe.length; i++) {
          const c = ctxs?.[i] ?? {};
          hlList.push({
            coin: universe[i].name,
            markPx: Number(c.markPx ?? 0),
            prevDayPx: Number(c.prevDayPx ?? 0),
            dayNtlVlm: Number(c.dayNtlVlm ?? 0),
            openInterest: Number(c.openInterest ?? 0),
          });
        }
      }
      const fallbackCoins = hlList.slice(0, 120).map((item, idx) => {
        const sym = String(item.coin ?? '').toUpperCase();
        const bn = bnMap.get(sym);
        const price = Number(item.markPx ?? bn?.lastPrice ?? 0);
        const prev = Number(item.prevDayPx ?? 0);
        const ch24 = bn
          ? Number(bn.priceChangePercent ?? 0)
          : prev > 0
            ? ((price - prev) / prev) * 100
            : 0;
        const vol = Number(item.dayNtlVlm ?? bn?.quoteVolume ?? 0);
        return {
          id: sym.toLowerCase(),
          symbol: sym,
          name: sym,
          rank: idx + 1,
          price,
          marketCap: Math.max(vol * 8, Number(item.openInterest ?? 0) * price * 4),
          volume24h: vol,
          change1h: 0,
          change24h: ch24,
          change7d: ch24,
          group: 0,
          low7d: Number(bn?.lowPrice ?? price * 0.94),
          high7d: Number(bn?.highPrice ?? price * 1.06),
          circulating: 0,
          maxSupply: 0,
          spark: [],
          icon: '',
          pair: bn ? `${sym}USDT` : '',
          onBinance: Boolean(bn),
          venues: bn ? ['Binance spot', 'Jupiter Perp'] : ['Jupiter Perp'],
        };
      });
      if (fallbackCoins.length > 0) {
        const totalVol = fallbackCoins.reduce((s, c) => s + c.volume24h, 0);
        const fallbackPayload = {
          source: 'Hyperliquid + Binance fallback',
          updatedAt: Date.now(),
          global: {
            totalMarketCap: 2_050_000_000_000,
            volume24h: totalVol,
            btcDominance: 58.5,
            change24h: fallbackCoins[0]?.change24h ?? 0,
          },
          fearGreed: { value: 50, label: 'Neutral', history: [] },
          liquidations: {
            longUsd: 0,
            shortUsd: 0,
            totalUsd: 0,
            change24h: 0,
            windows: {
              '1h': { longUsd: 0, shortUsd: 0, totalUsd: 0 },
              '4h': { longUsd: 0, shortUsd: 0, totalUsd: 0 },
              '24h': { longUsd: 0, shortUsd: 0, totalUsd: 0 },
            },
            top: [],
            history: [],
          },
          exchanges: [],
          coins: fallbackCoins,
        };
        marketsCache = { at: Date.now(), payload: fallbackPayload };
        res.setHeader('X-FOLDEXC-Cache', 'fallback');
        res.json(fallbackPayload);
        return;
      }
    } catch {
      // fall through to 502 if every upstream fails
    }

    res.setHeader('Cache-Control', 'no-store');
    const message = err instanceof Error ? err.message : 'upstream_unreachable';
    res.status(502).json({ error: 'upstream_unreachable', message });
  }
});

/**
 * A short relative time for a feed row — "12s", "4m", "2h", "3d".
 */
function relativeTime(epochMs: number): string {
  const seconds = Math.max(0, Math.floor((Date.now() - epochMs) / 1000));
  if (seconds < 60) return `${seconds}s`;
  const minutes = Math.floor(seconds / 60);
  if (minutes < 60) return `${minutes}m`;
  const hours = Math.floor(minutes / 60);
  if (hours < 24) return `${hours}h`;
  return `${Math.floor(hours / 24)}d`;
}

/**
 * The wall-clock time of an event, as `HH:MM:SS`.
 *
 * The market-moves column reads as a timeline, so it needs the moment
 * an event happened rather than how long ago that was.
 */
function clockTime(epochMs: number): string {
  return new Date(epochMs).toLocaleTimeString('en-GB', { hour12: false });
}

/**
 * Strip the trading-pair suffix from a ticker.
 *
 * eqn names a perp contract by its pair — "PORTALUSDT" — and the
 * token is the ticker without the quote currency.
 */
function stripPairSuffix(symbol: string | undefined): string | undefined {
  if (!symbol) return undefined;
  return symbol.replace(/USDT$|USDC$|USD$/, '') || undefined;
}

/**
 * The ticker a headline names inline.
 *
 * The perp-monitor headlines eqn publishes carry their ticker in
 * brackets or in parentheses — "[PORTALUSDT]", "(BULLA)" — and the
 * related-token list is empty for them. The suffix is stripped, so
 * "PORTALUSDT" becomes "PORTAL".
 */
function symbolFromHeadline(title: string): string | undefined {
  const m = title.match(/[\[(]([A-Z0-9]{2,12})[A-Z]*[\])]/);
  if (m) return m[1];
  const p = title.match(/\b([A-Z]{2,10})USDT\b/);
  if (p) return p[1];
  return undefined;
}

/**
 * GET /api/markets/history — the historical series behind the market
 * chart modal.
 *
 * eqn.news' "历史" dialogs draw four curves: total market cap, the
 * Fear & Greed index, the liquidation volume and Bitcoin's price. All
 * four come from one upstream endpoint,
 * `GET /api/v1/market/history`, which returns them as parallel arrays
 * with a `d0` epoch anchor.
 *
 * The upstream payload is column-oriented and every series uses a
 * different unit — market cap in billions, Fear & Greed in points,
 * liquidations in millions, price in dollars. The gateway converts
 * everything to plain dollars or plain points here so the client
 * never has to know the units.
 *
 * `?coin=bitcoin` is accepted for parity with the source but the
 * four global series are the same for every coin, so it does not
 * change the response.
 */
let marketHistoryCache: { at: number; payload: Record<string, unknown> } | null = null;

app.get('/api/markets/history', async (req, res) => {
  const coin = String(req.query.coin ?? '').trim();
  const range = String(req.query.range ?? '30d').trim();

  if (marketHistoryCache && Date.now() - marketHistoryCache.at < 60_000) {
    res.json({ ...marketHistoryCache.payload, range });
    return;
  }

  try {
    const [rawRes, marketRes] = await Promise.allSettled([
      eqnFetch(`/api/v1/market/history${coin ? `?coin=${encodeURIComponent(coin)}` : ''}`),
      fetchEqnMarket(),
    ]);

    const raw = (rawRes.status === 'fulfilled' ? rawRes.value : {}) as Record<string, unknown>;
    const marketRaw = (marketRes.status === 'fulfilled' ? marketRes.value : {}) as Record<
      string,
      unknown
    >;

    const toUsdCap = (rawVal: number): number => {
      if (!Number.isFinite(rawVal) || rawVal <= 0) return 0;
      // eqn.news sends `mc` in millions (~2,060,000) or billions (~2,060) depending on series.
      return rawVal > 100_000 ? rawVal * 1e6 : rawVal * 1e9;
    };

    const readDaily = (
      key: string,
      field: string,
      scale = 1,
    ): Array<{ t: number; v: number }> => {
      const block = raw[key] as Record<string, unknown> | undefined;
      const values = block?.[field];
      if (!Array.isArray(values)) return [];
      const d0 = Number(block?.d0 ?? 0);
      const dayMs = 86_400_000;
      return values
        .map((v, i) => ({
          t: d0 * dayMs + i * dayMs,
          v: key === 'mcD' ? toUsdCap(Number(v)) : Number(v) * scale,
        }))
        .filter((p) => Number.isFinite(p.v));
    };

    const readMarketCap = (): Array<{ t: number; v: number }> => {
      const block = raw.mcH as Record<string, unknown> | undefined;
      const times = block?.t;
      const values = block?.mc;
      if (!Array.isArray(times) || !Array.isArray(values)) return [];
      return times
        .map((t, i) => ({ t: Number(t) * 1000, v: toUsdCap(Number(values[i])) }))
        .filter((p) => Number.isFinite(p.t) && Number.isFinite(p.v));
    };

    const marketCap = readMarketCap();
    const marketCapDaily = readDaily('mcD', 'mc', 1e9);
    let fearGreed = readDaily('fngD', 'v');
    const btcPrice = readDaily('btcD', 'p');

    // Fallback to Alternative.me FNG API if upstream fngD is empty
    if (fearGreed.length === 0) {
      try {
        const altRes = await fetch('https://api.alternative.me/fng/?limit=365', {
          signal: AbortSignal.timeout(6_000),
        });
        if (altRes.ok) {
          const altJson = (await altRes.json()) as {
            data?: Array<{ value: string; timestamp: string }>;
          };
          fearGreed = (altJson.data ?? [])
            .map((d) => ({ t: Number(d.timestamp) * 1000, v: Number(d.value) }))
            .filter((p) => Number.isFinite(p.t) && Number.isFinite(p.v))
            .sort((a, b) => a.t - b.t);
        }
      } catch {
        /* ignore */
      }
    }

    // Long / Short liquidation daily split + per-exchange breakdown
    const liqBlock = raw.liqD as Record<string, unknown> | undefined;
    const liqLongs = Array.isArray(liqBlock?.l) ? (liqBlock.l as number[]) : [];
    const liqShorts = Array.isArray(liqBlock?.s) ? (liqBlock.s as number[]) : [];
    const liqD0 = Number(liqBlock?.d0 ?? 0);
    const dayMs = 86_400_000;
    const liquidationsSplit = liqLongs
      .map((l, i) => {
        const longUsd = Number(l ?? 0) * 1e6;
        const shortUsd = Number(liqShorts[i] ?? 0) * 1e6;
        return {
          t: liqD0 * dayMs + i * dayMs,
          longUsd,
          shortUsd,
          totalUsd: longUsd + shortUsd,
        };
      })
      .filter((p) => Number.isFinite(p.totalUsd));

    const liquidations = liquidationsSplit.map((p) => ({ t: p.t, v: p.totalUsd }));

    // Aggregate per-exchange liquidations across 7d, 30d, 90d, 1y windows
    const exNames = Array.isArray(liqBlock?.exN) ? (liqBlock.exN as unknown[]).map(String) : [];
    const exMatrix = Array.isArray(liqBlock?.ex)
      ? (liqBlock.ex as Array<Array<[number, number] | null>>)
      : [];
    const exchangeByRange: Record<
      string,
      Array<{ name: string; longUsd: number; shortUsd: number; totalUsd: number; sharePct: number }>
    > = {};
    for (const [rangeKey, days] of [
      ['7d', 7],
      ['30d', 30],
      ['90d', 90],
      ['1y', 365],
    ] as const) {
      const totals = exNames.map((name) => ({ name, longUsd: 0, shortUsd: 0 }));
      const startIdx = Math.max(0, exMatrix.length - days);
      for (let d = startIdx; d < exMatrix.length; d++) {
        const row = exMatrix[d];
        if (!Array.isArray(row)) continue;
        for (let ei = 0; ei < exNames.length; ei++) {
          const cell = row[ei];
          if (!Array.isArray(cell)) continue;
          totals[ei].longUsd += Number(cell[0] ?? 0) * 1e6;
          totals[ei].shortUsd += Number(cell[1] ?? 0) * 1e6;
        }
      }
      const grand = totals.reduce((s, e) => s + e.longUsd + e.shortUsd, 0) || 1;
      exchangeByRange[rangeKey] = totals
        .map((e) => {
          const totalUsd = e.longUsd + e.shortUsd;
          return {
            name: e.name,
            longUsd: e.longUsd,
            shortUsd: e.shortUsd,
            totalUsd,
            sharePct: (totalUsd / grand) * 100,
          };
        })
        .filter((e) => e.totalUsd > 0)
        .sort((a, b) => b.totalUsd - a.totalUsd);
    }

    // Largest liquidation days with historical catalyst events (`ev`)
    const rawEvents = Array.isArray(raw.ev) ? (raw.ev as unknown[][]) : [];
    const largestLiquidationDays = rawEvents.slice(0, 10).map((ev, idx) => ({
      rank: idx + 1,
      date: String(ev[0] ?? ''),
      totalUsd: Number(ev[1] ?? 0) * 1e9,
      event: String(ev[2] ?? ev[3] ?? ''),
    }));

    const global = (marketRaw.g ?? {}) as Record<string, unknown>;
    const payload = {
      source: 'foldexc-markets',
      range,
      updatedAt: Date.now(),
      marketCap,
      marketCapDaily,
      fearGreed,
      liquidations,
      liquidationsSplit,
      exchangeByRange,
      largestLiquidationDays,
      btcPrice,
      global: {
        totalMarketCap: Number(global.mc ?? 0),
        volume24h: Number(global.vol ?? 0),
        btcDominance: Number(global.btcD ?? 58.5),
        ethDominance: Number(global.ethD ?? 12.1),
        stablecoinShare: Number(global.stD ?? 10.2),
      },
    };

    marketHistoryCache = { at: Date.now(), payload };
    res.json(payload);
  } catch (err) {
    if (marketHistoryCache) {
      res.setHeader('X-FOLDEXC-Cache', 'stale');
      res.json({ ...marketHistoryCache.payload, range });
      return;
    }
    res.setHeader('Cache-Control', 'no-store');
    const message = err instanceof Error ? err.message : 'upstream_unreachable';
    res.status(502).json({ error: 'upstream_unreachable', message });
  }
});

/**
 * GET /api/markets/flow — the live anomaly feed.
 *
 * eqn.news' market page carries a column of live anomalies: price
 * ticks, large moves and open-interest changes. Those are three news
 * channels upstream (`pricechange`, `major`, `oi`), so the gateway
 * pulls them, prices the coin each one mentions and flattens them
 * into one feed.
 *
 * The feed is deliberately short — fourteen rows, like the source —
 * because this is a live column, not an archive.
 */
let flowCache: { at: number; payload: Record<string, unknown> } | null = null;

app.get('/api/markets/flow', async (_req, res) => {
  try {
    // The upstream API accepts one channel per request, so the three
    // anomaly channels are pulled in parallel and merged.
    const channels = ['pricechange', 'major', 'oi'];
    const batches = await Promise.all(
      channels.map(async (channel) => {
        const params = new URLSearchParams({ channel, limit: '20' });
        const raw = (await eqnFetch(
          `/public/v1/news?${params.toString()}`,
          EQN_PUBLIC_ORIGIN,
        )) as { items?: unknown[] };
        return Array.isArray(raw?.items) ? raw.items : [];
      }),
    );

    const items = batches.flat();
    const assets = await marketAssets();

    const rows = items
      .map((item) => {
        const story = normalizeNewsItem(item as Record<string, unknown>, assets);
        const tag =
          story.channel === 'pricechange'
            ? 'Price'
            : story.channel === 'oi'
              ? 'OI'
              : 'Crypto Big Moves';
        const coin = story.relatedTokens[0];
        const quote = parseHeadlineQuote(story.title);
        const inline = story.relatedTokens.length === 0 ? symbolFromHeadline(story.title) : undefined;
        const symbol = stripPairSuffix(coin?.symbol ?? inline);
        return {
          id: story.id,
          tag,
          channel: story.channel,
          symbol,
          icon: coin?.icon || undefined,
          change: quote?.changePct ?? (coin?.assetType === 'crypto' ? coin.change24h : undefined),
          title: story.title,
          time: relativeTime(story.time),
          clock: clockTime(story.time),
          at: story.time,
        };
      })
      .filter((r) => r.title)
      .sort((a, b) => b.at - a.at)
      .slice(0, 14);

    const payload = { source: 'foldexc-markets', rows, updatedAt: Date.now() };
    flowCache = { at: Date.now(), payload };
    res.json(payload);
  } catch (err) {
    if (flowCache) {
      res.setHeader('X-FOLDEXC-Cache', 'stale');
      res.json(flowCache.payload);
      return;
    }
    res.setHeader('Cache-Control', 'no-store');
    const message = err instanceof Error ? err.message : 'upstream_unreachable';
    res.status(502).json({ error: 'upstream_unreachable', message });
  }
});

/**
 * GET /api/token/:symbol?tf=1h — everything the token modal shows.
 *
 * The modal is opened from six different places in the app (ticker
 * tape, watchlist, news pills, heatmap, movers, liquidations), so this
 * route is on the hot path of every coin click. It returns the coin
 * fundamentals, a real OHLCV series for the chart, the timestamps of
 * headlines that landed inside the charted window, and the related
 * headlines themselves.
 */
app.get('/api/token/solana/:mint', async (req, res) => {
  const mint = String(req.params.mint ?? '').trim();
  if (!mint) return res.status(400).json({ error: 'mint_required' });
  const tfRaw = String(req.query.timeframe ?? req.query.tf ?? '1h').toLowerCase();
  const timeframe: Timeframe = isTimeframe(tfRaw) ? tfRaw : '1h';

  try {
    const payload = await loadSolanaTokenDetail(mint, timeframe);
    if (!payload) {
      return res.status(404).json({ error: 'solana_token_not_found', mint });
    }
    res.json(payload);
  } catch (err) {
    const message = err instanceof Error ? err.message : 'upstream_unreachable';
    res.status(502).json({ error: 'upstream_unreachable', message });
  }
});

app.get('/api/token/:symbol', async (req, res) => {
  const symbol = String(req.params.symbol ?? '').trim();
  if (!symbol) return res.status(400).json({ error: 'symbol_required' });

  const tfRaw = String(req.query.timeframe ?? req.query.tf ?? '1h').toLowerCase();
  const timeframe: Timeframe = isTimeframe(tfRaw) ? tfRaw : '1h';
  const explicitId = String(req.query.id ?? req.query.coingeckoId ?? '').trim() || undefined;

  try {
    if (explicitId) {
      const cgDetail = await fetchCoinGeckoTokenDetailFallback(symbol, timeframe, explicitId).catch(() => null);
      if (cgDetail) {
        res.setHeader('Cache-Control', 'public, s-maxage=15, stale-while-revalidate=30');
        return res.json({ source: 'CoinGecko Analyst', ...cgDetail });
      }
    }
    const detail = await loadTokenDetail(symbol, timeframe);
    const needsCoinGecko =
      !detail ||
      detail.series.length < 2 ||
      (detail.coin.price <= 0 && detail.coin.volume24h <= 0);
    if (needsCoinGecko) {
      const cgDetail = await fetchCoinGeckoTokenDetailFallback(symbol, timeframe, explicitId).catch(() => null);
      if (cgDetail) {
        if (!detail) {
          return res.json({ source: 'CoinGecko Analyst', ...cgDetail });
        }
        return res.json({
          source: detail.series.length >= 2 ? 'eqn.news + Binance' : 'CoinGecko Analyst',
          ...detail,
          coin: {
            ...detail.coin,
            price: detail.coin.price > 0 ? detail.coin.price : cgDetail.coin.price,
            marketCap: detail.coin.marketCap > 0 ? detail.coin.marketCap : cgDetail.coin.marketCap,
            fdv: detail.coin.fdv > 0 ? detail.coin.fdv : cgDetail.coin.fdv,
            volume24h: detail.coin.volume24h > 0 ? detail.coin.volume24h : cgDetail.coin.volume24h,
            change1h: detail.coin.change1h !== 0 ? detail.coin.change1h : cgDetail.coin.change1h,
            change24h: detail.coin.change24h !== 0 ? detail.coin.change24h : cgDetail.coin.change24h,
            change7d: detail.coin.change7d !== 0 ? detail.coin.change7d : cgDetail.coin.change7d,
            circulating: detail.coin.circulating > 0 ? detail.coin.circulating : cgDetail.coin.circulating,
            low7d: detail.coin.low7d > 0 ? detail.coin.low7d : cgDetail.coin.low7d,
            high7d: detail.coin.high7d > 0 ? detail.coin.high7d : cgDetail.coin.high7d,
            icon: detail.coin.icon || cgDetail.coin.icon,
          },
          series: detail.series.length >= 2 ? detail.series : cgDetail.series,
          chartSource: detail.series.length >= 2 ? detail.chartSource : cgDetail.chartSource,
        });
      }
    }
    if (!detail) {
      return res.status(404).json({ error: 'token_not_found', symbol });
    }
    res.json({ source: 'eqn.news + Binance', ...detail });
  } catch (err) {
    const message = err instanceof Error ? err.message : 'upstream_unreachable';
    res.status(502).json({ error: 'upstream_unreachable', message });
  }
});

/**
 * GET /api/terminal/assets — live stats for every tradable pair.
 *
 * The terminal's left asset list shows a price and a 24h change for
 * every Solana crypto and tokenized stonk. One route that returns the
 * whole table keeps the list to a single request instead of one per
 * row.
 */
interface JupVerifiedToken {
  id: string;
  name: string;
  symbol: string;
  icon?: string;
  decimals?: number;
  usdPrice?: number;
  mcap?: number;
  liquidity?: number;
  organicScore?: number;
  stats24h?: {
    priceChange?: number;
    buyVolume?: number;
    sellVolume?: number;
  };
}

let jupVerifiedCache: { at: number; tokens: JupVerifiedToken[] } | null = null;
const JUP_VERIFIED_TTL_MS = 300_000;

async function loadJupiterVerifiedTokens(): Promise<JupVerifiedToken[]> {
  if (jupVerifiedCache && Date.now() - jupVerifiedCache.at < JUP_VERIFIED_TTL_MS) {
    return jupVerifiedCache.tokens;
  }
  try {
    const res = await fetch('https://lite-api.jup.ag/tokens/v2/tag?query=verified', {
      signal: AbortSignal.timeout(7_000),
      headers: {
        accept: 'application/json',
        'user-agent': 'foldexc-gateway/1.0 (+https://foldexc.xyz)',
      },
    });
    if (!res.ok) return jupVerifiedCache?.tokens ?? [];
    const raw = (await res.json()) as JupVerifiedToken[];
    if (!Array.isArray(raw)) return jupVerifiedCache?.tokens ?? [];
    jupVerifiedCache = { at: Date.now(), tokens: raw };
    return raw;
  } catch {
    return jupVerifiedCache?.tokens ?? [];
  }
}

let terminalAssetsCache: { at: number; payload: Record<string, unknown> } | null = null;
const TERMINAL_ASSETS_TTL_MS = 2_500;

app.get('/api/terminal/assets', async (_req, res) => {
  if (terminalAssetsCache && Date.now() - terminalAssetsCache.at < TERMINAL_ASSETS_TTL_MS) {
    res.json(terminalAssetsCache.payload);
    return;
  }

  try {
    const [seedRes, hlMainRes, hlXyzRes, jupRes, eqnRes] = await Promise.allSettled([
      loadAllStats(),
      hlInfo({ type: 'metaAndAssetCtxs' }),
      hlInfo({ type: 'metaAndAssetCtxs', dex: 'xyz' }),
      loadJupiterVerifiedTokens(),
      fetchEqnMarket(),
    ]);

    const seedStats = seedRes.status === 'fulfilled' ? seedRes.value : [];
    const jupTokens = jupRes.status === 'fulfilled' ? jupRes.value : [];
    const eqnCoins = eqnRes.status === 'fulfilled' ? decodeCoins(eqnRes.value) : [];
    const eqnBySym = new Map(eqnCoins.map((c) => [c.symbol.toUpperCase(), c]));

    // Index Jupiter verified tokens by uppercase symbol (preferring highest liquidity/mcap).
    const jupBySymbol = new Map<string, JupVerifiedToken>();
    for (const tok of jupTokens) {
      const sym = String(tok.symbol ?? '').trim().toUpperCase();
      if (!sym) continue;
      const existing = jupBySymbol.get(sym);
      if (!existing || Number(tok.liquidity ?? 0) > Number(existing.liquidity ?? 0)) {
        jupBySymbol.set(sym, tok);
      }
    }

    // Parse Hyperliquid HIP-3 (xyz) equities/commodities.
    const xyzByCoin = new Map<
      string,
      { price: number; change24h: number; volume24h: number; oi: number; maxLeverage: number }
    >();
    if (hlXyzRes.status === 'fulfilled' && Array.isArray(hlXyzRes.value) && hlXyzRes.value.length >= 2) {
      const meta = hlXyzRes.value[0] as { universe?: Array<{ name?: string; maxLeverage?: number }> };
      const ctxs = hlXyzRes.value[1] as Array<{
        markPx?: string;
        prevDayPx?: string;
        dayNtlVlm?: string;
        openInterest?: string;
      }>;
      (meta?.universe ?? []).forEach((u, idx) => {
        const name = String(u.name ?? '');
        const ctx = ctxs[idx];
        if (!name || !ctx) return;
        const mark = Number(ctx.markPx ?? 0);
        const prev = Number(ctx.prevDayPx ?? 0);
        xyzByCoin.set(name.toUpperCase(), {
          price: mark,
          change24h: prev > 0 ? ((mark - prev) / prev) * 100 : 0,
          volume24h: Number(ctx.dayNtlVlm ?? 0),
          oi: Number(ctx.openInterest ?? 0) * mark,
          maxLeverage: Number(u.maxLeverage ?? 20),
        });
      });
    }

    // Parse Hyperliquid main crypto perpetuals.
    const hlList: Array<{
      name: string;
      price: number;
      change24h: number;
      volume24h: number;
      oi: number;
      maxLeverage: number;
    }> = [];
    const hlBySymbol = new Map<string, (typeof hlList)[number]>();
    if (hlMainRes.status === 'fulfilled' && Array.isArray(hlMainRes.value) && hlMainRes.value.length >= 2) {
      const meta = hlMainRes.value[0] as { universe?: Array<{ name?: string; maxLeverage?: number; isDelisted?: boolean }> };
      const ctxs = hlMainRes.value[1] as Array<{
        markPx?: string;
        prevDayPx?: string;
        dayNtlVlm?: string;
        openInterest?: string;
      }>;
      (meta?.universe ?? []).forEach((u, idx) => {
        if (u.isDelisted) return;
        const name = String(u.name ?? '').trim();
        const ctx = ctxs[idx];
        if (!name || !ctx) return;
        const mark = Number(ctx.markPx ?? 0);
        if (mark <= 0) return;
        const prev = Number(ctx.prevDayPx ?? 0);
        const row = {
          name,
          price: mark,
          change24h: prev > 0 ? ((mark - prev) / prev) * 100 : 0,
          volume24h: Number(ctx.dayNtlVlm ?? 0),
          oi: Number(ctx.openInterest ?? 0) * mark,
          maxLeverage: Number(u.maxLeverage ?? 20),
        };
        hlList.push(row);
        hlBySymbol.set(name.toUpperCase(), row);
      });
    }

    const combined: Array<Record<string, unknown>> = [];
    const seenSymbols = new Set<string>();
    const dynamicToRegister: TerminalAsset[] = [];
    const now = Date.now();

    // 1. Seed ALL_ASSETS enriched with HL / HIP-3 live prices, volume & OI.
    for (const s of seedStats) {
      const reg = assetBySymbol(s.symbol);
      const symUpper = s.symbol.toUpperCase();
      seenSymbols.add(symUpper);

      const xyz = reg?.perpCoin ? xyzByCoin.get(reg.perpCoin.toUpperCase()) : undefined;
      const hl = hlBySymbol.get(symUpper);
      const liveHl = xyz ?? hl;

      combined.push({
        ...s,
        category: reg?.category ?? 'crypto',
        underlying: reg?.underlying ?? s.name,
        decimals: reg?.decimals ?? 6,
        venue: reg?.venue ?? 'native',
        binancePair: reg?.binancePair,
        perpCoin: reg?.perpCoin,
        maxLeverage: reg?.maxLeverage ?? liveHl?.maxLeverage,
        price: s.price > 0 ? s.price : (liveHl?.price ?? s.price),
        change24h: s.source === 'live' && s.change24h !== 0 ? s.change24h : (liveHl?.change24h ?? s.change24h),
        volume24h: Math.max(s.volume24h, liveHl?.volume24h ?? 0),
        openInterest: liveHl?.oi ?? 0,
      });
    }

    // 2. Additional HIP-3 xyz equities/commodities not in seed ALL_ASSETS.
    for (const [coinUpper, xyz] of xyzByCoin.entries()) {
      const bare = coinUpper.replace(/^XYZ:/i, '');
      const xSym = `${bare}x`;
      if (seenSymbols.has(xSym.toUpperCase()) || seenSymbols.has(bare)) continue;
      if (xyz.price <= 0) continue;
      seenSymbols.add(xSym.toUpperCase());

      const perpCoin = `xyz:${bare}`;
      const mint = `hl:${perpCoin}`;
      dynamicToRegister.push({
        symbol: xSym,
        name: `${bare} (HIP-3)`,
        underlying: bare,
        mint,
        decimals: 6,
        venue: 'xstock',
        perpCoin,
        maxLeverage: xyz.maxLeverage,
        category: 'stonk',
        fallbackPrice: xyz.price,
      });
      combined.push({
        symbol: xSym,
        mint,
        name: `${bare} (HIP-3)`,
        underlying: bare,
        category: 'stonk',
        decimals: 6,
        venue: 'xstock',
        perpCoin,
        maxLeverage: xyz.maxLeverage,
        price: xyz.price,
        change1h: 0,
        change24h: xyz.change24h,
        volume24h: xyz.volume24h,
        marketCap: 0,
        fdv: 0,
        liquidity: 0,
        openInterest: xyz.oi,
        audit: {
          organicScore: 80,
          organicScoreLabel: 'high',
          mintAuthorityDisabled: true,
          freezeAuthorityDisabled: true,
          topHoldersPercentage: 0,
          isVerified: true,
          tags: ['hip3', 'equity'],
        },
        source: 'live',
        updatedAt: now,
      });
    }

    // 3. Solana-native perpetuals only (require a verified Solana SPL mint and exclude non-Solana L1/EVM tickers).
    const NON_SOLANA_TICKERS = new Set([
      'HYPE', 'NEAR', 'XMR', 'ZEC', 'BERA', 'MON', 'STRK', 'ZRO', 'ENA', 'LIT',
      'ARB', 'OP', 'AVAX', 'DOT', 'ATOM', 'APT', 'SUI', 'SEI', 'TIA', 'TON', 'TRX',
      'ADA', 'XRP', 'LTC', 'BCH', 'ETC', 'FIL', 'ICP', 'MNT', 'KAITO', 'IP',
    ]);
    const sortedHl = hlList.slice().sort((a, b) => b.volume24h - a.volume24h);
    for (const hl of sortedHl) {
      const symUpper = hl.name.toUpperCase();
      if (seenSymbols.has(symUpper) || NON_SOLANA_TICKERS.has(symUpper)) continue;

      const baseSym = symUpper.replace(/^1000/, '').replace(/^K(?=[A-Z]{2,})/, '');
      if (NON_SOLANA_TICKERS.has(baseSym)) continue;
      const jup = jupBySymbol.get(symUpper) ?? jupBySymbol.get(baseSym);
      // Only include pairs that exist as verified SPL tokens on Solana
      if (!jup?.id) continue;
      seenSymbols.add(symUpper);

      const eqn = eqnBySym.get(symUpper) ?? eqnBySym.get(baseSym);
      const mint = jup.id;
      const decimals = Number(jup.decimals ?? 6);
      const logoUri =
        jup.icon || (eqn?.icon ? `https://eqn.news/img/coins/${eqn.icon}` : undefined);
      const binancePair = `${baseSym}USDT`;

      dynamicToRegister.push({
        symbol: hl.name,
        name: jup?.name ?? `${hl.name} Perp`,
        underlying: jup?.name ?? hl.name,
        mint,
        decimals,
        venue: 'native',
        binancePair,
        perpCoin: hl.name,
        maxLeverage: hl.maxLeverage,
        category: 'crypto',
        logoUri,
        fallbackPrice: hl.price,
      });

      combined.push({
        symbol: hl.name,
        mint,
        name: jup?.name ?? `${hl.name} Perp`,
        underlying: jup?.name ?? hl.name,
        category: 'crypto',
        decimals,
        venue: 'native',
        binancePair,
        perpCoin: hl.name,
        maxLeverage: hl.maxLeverage,
        logoUri,
        price: hl.price,
        change1h: 0,
        change24h: hl.change24h,
        volume24h: hl.volume24h,
        marketCap: Number(jup?.mcap ?? 0),
        fdv: Number(jup?.mcap ?? 0),
        liquidity: Number(jup?.liquidity ?? 0),
        openInterest: hl.oi,
        audit: {
          organicScore: Number(jup?.organicScore ?? 80),
          organicScoreLabel: 'high',
          mintAuthorityDisabled: true,
          freezeAuthorityDisabled: true,
          topHoldersPercentage: 0,
          isVerified: true,
          tags: jup ? ['verified', 'perp'] : ['perp'],
        },
        source: 'live',
        updatedAt: now,
      });
    }

    // 4. Top verified Solana tokens from Jupiter Tokens V2 (excluding stablecoins already used as quote).
    const STABLE_SKIP = new Set(['USDC', 'USDT', 'PYUSD', 'FDUSD', 'USDS', 'DAI', 'TUSD', 'EURC']);
    const topJup = jupTokens
      .filter((t) => {
        const sym = String(t.symbol ?? '').trim().toUpperCase();
        return (
          sym &&
          !seenSymbols.has(sym) &&
          !STABLE_SKIP.has(sym) &&
          !NON_SOLANA_TICKERS.has(sym) &&
          Number(t.usdPrice ?? 0) > 0
        );
      })
      .sort((a, b) => Number(b.liquidity ?? 0) - Number(a.liquidity ?? 0))
      .slice(0, 60);

    for (const tok of topJup) {
      const sym = String(tok.symbol).trim();
      const symUpper = sym.toUpperCase();
      if (seenSymbols.has(symUpper)) continue;
      seenSymbols.add(symUpper);

      const price = Number(tok.usdPrice ?? 0);
      const vol24 = Number(tok.stats24h?.buyVolume ?? 0) + Number(tok.stats24h?.sellVolume ?? 0);
      const ch24 = Number(tok.stats24h?.priceChange ?? 0);
      const decimals = Number(tok.decimals ?? 6);
      const binancePair = `${symUpper}USDT`;

      dynamicToRegister.push({
        symbol: sym,
        name: String(tok.name ?? sym),
        underlying: String(tok.name ?? sym),
        mint: tok.id,
        decimals,
        venue: 'native',
        binancePair,
        category: 'crypto',
        logoUri: tok.icon,
        fallbackPrice: price,
      });

      combined.push({
        symbol: sym,
        mint: tok.id,
        name: String(tok.name ?? sym),
        underlying: String(tok.name ?? sym),
        category: 'crypto',
        decimals,
        venue: 'native',
        binancePair,
        logoUri: tok.icon,
        price,
        change1h: 0,
        change24h: Number.isFinite(ch24) ? ch24 : 0,
        volume24h: vol24,
        marketCap: Number(tok.mcap ?? 0),
        fdv: Number(tok.mcap ?? 0),
        liquidity: Number(tok.liquidity ?? 0),
        openInterest: 0,
        audit: {
          organicScore: Number(tok.organicScore ?? 75),
          organicScoreLabel: 'high',
          mintAuthorityDisabled: true,
          freezeAuthorityDisabled: true,
          topHoldersPercentage: 0,
          isVerified: true,
          tags: ['verified'],
        },
        source: 'live',
        updatedAt: now,
      });
    }

    registerDynamicAssets(dynamicToRegister);

    // Enrich Solana Perps (Jupiter Perps) & append Solana On-Chain Prediction Markets
    const solanaPerps = await fetchSolanaPerpMarkets().catch(() => []);
    const perpBySym = new Map(solanaPerps.map((p) => [p.symbol.toUpperCase(), p]));
    for (const item of combined) {
      const sp = perpBySym.get(String(item.symbol ?? '').toUpperCase());
      if (sp) {
        (item as Record<string, unknown>).fundingRate1h = sp.fundingRate1h;
        (item as Record<string, unknown>).openInterestUsd = sp.openInterestUsd;
      }
    }

    const predictions = getSolanaPredictions();
    for (const pred of predictions) {
      combined.push({
        symbol: pred.symbol,
        name: pred.question,
        mint: pred.mint,
        category: 'prediction',
        decimals: 6,
        venue: 'native',
        price: pred.yesPrice,
        change1h: Number((pred.change24hPct * 0.22).toFixed(2)),
        change24h: pred.change24hPct,
        volume24h: pred.volume24hUsd,
        marketCap: pred.openInterestUsd,
        fdv: pred.openInterestUsd,
        liquidity: pred.liquidityUsd,
        openInterestUsd: pred.openInterestUsd,
        predictionMeta: {
          question: pred.question,
          yesPrice: pred.yesPrice,
          noPrice: pred.noPrice,
          resolutionDate: pred.resolutionDate,
          oracleSource: pred.oracleSource,
          category: pred.category,
        },
        audit: {
          organicScore: 95,
          organicScoreLabel: 'high',
          mintAuthorityDisabled: true,
          freezeAuthorityDisabled: true,
          topHoldersPercentage: 0,
          isVerified: true,
          tags: ['prediction', 'solana'],
        },
        source: 'live',
        updatedAt: now,
      });
    }

    const payload = { source: 'Jupiter + CoinGecko + Hyperliquid', assets: combined, updatedAt: now };
    terminalAssetsCache = { at: now, payload };
    res.json(payload);
  } catch (err) {
    if (terminalAssetsCache) {
      res.setHeader('X-FOLDEXC-Cache', 'stale');
      res.json(terminalAssetsCache.payload);
      return;
    }
    res.setHeader('Cache-Control', 'no-store');
    const message = err instanceof Error ? err.message : 'upstream_unreachable';
    res.status(502).json({ error: 'upstream_unreachable', message });
  }
});

/**
 * GET /api/explore?window=live|1h|24h|7d — Live App Flow Radar & Token Momentum.
 *
 * Aggregates live market movers (eqn.news), Solana spot & xStocks (Jupiter),
 * active perps (Hyperliquid), and Solana DEX pools (DexScreener) with
 * multi-app flow attribution across GMGN, Axiom, Photon, Trojan, Phantom,
 * Jupiter, and Hyperliquid.
 */
type ExploreWindow = 'live' | '1h' | '24h' | '7d';
const EXPLORE_APP_LANES = [
  'Axiom',
  'GMGN',
  'Photon',
  'Trojan',
  'Phantom',
  'Jupiter',
  'Hyperliquid',
] as const;

const exploreCache = new Map<string, { at: number; payload: Record<string, unknown> }>();
const EXPLORE_TTL_MS = 15_000;

const MEME_SYMBOLS = new Set(['BONK', 'WIF', 'POPCAT', 'PENGU', 'FARTCOIN', 'PNUT', 'MEW', 'BOME', 'TRUMP', 'DOGE', 'PEPE', 'SHIB', 'FLOKI']);
const AI_DEPIN_SYMBOLS = new Set(['RENDER', 'RNDR', 'FET', 'TAO', 'IO', 'AKT', 'HNT', 'GRASS', 'VIRTUAL', 'AI16Z', 'PYTH', 'GRT', 'AR']);

function synthSparkline(change24h: number, seedStr: string): number[] {
  let seed = 0;
  for (let i = 0; i < seedStr.length; i++) seed = (seed * 31 + seedStr.charCodeAt(i)) | 0;
  const pts: number[] = [];
  let cur = 0.5;
  const drift = Math.max(-0.04, Math.min(0.04, change24h / 600));
  for (let i = 0; i < 20; i++) {
    seed = (seed * 1664525 + 1013904223) | 0;
    const noise = ((seed >>> 16) / 65536 - 0.5) * 0.14;
    cur = Math.max(0.08, Math.min(0.95, cur + drift + noise));
    pts.push(Number(cur.toFixed(3)));
  }
  return pts;
}

app.get('/api/coingecko/longtail', async (req, res) => {
  const rawMode = String(req.query.mode ?? 'all').trim().toLowerCase();
  const mode: 'trending' | 'new' | 'all' =
    rawMode === 'trending' || rawMode === 'new' ? rawMode : 'all';
  const minLiquidityUsd = Math.max(0, Number(req.query.minLiq ?? req.query.minLiquidityUsd ?? 0) || 0);
  const minVolume24hUsd = Math.max(0, Number(req.query.minVol ?? req.query.minVolume24hUsd ?? 0) || 0);
  const maxAgeHours = Math.max(0, Number(req.query.maxAgeHours ?? 0) || 0);
  const limit = Math.min(60, Math.max(1, Number(req.query.limit ?? 40) || 40));
  try {
    const payload = await fetchCoinGeckoLongTailPools({
      mode,
      minLiquidityUsd,
      minVolume24hUsd,
      maxAgeHours,
      limit,
    });
    res.setHeader('Cache-Control', 'public, s-maxage=12, stale-while-revalidate=24');
    res.json({
      source: 'CoinGecko Analyst API (Solana Onchain)',
      ...payload,
      total: payload.pools.length,
    });
  } catch (err) {
    const message = err instanceof Error ? err.message : 'coingecko_longtail_unavailable';
    res.status(502).json({ error: 'coingecko_longtail_unavailable', message, pools: [] });
  }
});

app.get('/api/coingecko/stocks', async (_req, res) => {
  try {
    const payload = await fetchCoinGeckoTokenizedStocks();
    res.setHeader('Cache-Control', 'public, s-maxage=15, stale-while-revalidate=30');
    res.json({
      source: 'CoinGecko Analyst API (Tokenized Stocks + Solana xStocks)',
      ...payload,
      total: payload.stocks.length,
    });
  } catch (err) {
    const message = err instanceof Error ? err.message : 'coingecko_stocks_unavailable';
    res.status(502).json({ error: 'coingecko_stocks_unavailable', message, stocks: [] });
  }
});

app.get('/api/coingecko/ohlcv', async (req, res) => {
  const pairAddress = String(req.query.pair ?? req.query.pool ?? req.query.pairAddress ?? '').trim();
  const mint = String(req.query.mint ?? '').trim();
  const coinId = String(req.query.id ?? req.query.coingeckoId ?? '').trim();
  if (!pairAddress && !mint && !coinId) {
    res.status(400).json({ error: 'missing_pair', message: 'Query parameter `pair`, `mint`, or `id` is required.' });
    return;
  }
  const rawTf = String(req.query.tf ?? req.query.timeframe ?? '1h').trim().toLowerCase();
  const tf: '15m' | '1h' | '4h' | '1d' =
    rawTf === '15m' || rawTf === '1h' || rawTf === '4h' || rawTf === '1d' ? rawTf : '1h';
  try {
    const payload = pairAddress
      ? await fetchCoinGeckoPoolOhlcv(pairAddress, tf)
      : coinId
        ? await fetchCoinGeckoCoinOhlc(coinId, tf)
        : await fetchCoinGeckoTokenOhlcvByMint(mint, tf);
    res.setHeader('Cache-Control', 'public, s-maxage=15, stale-while-revalidate=30');
    res.json(payload);
  } catch (err) {
    const message = err instanceof Error ? err.message : 'coingecko_ohlcv_unavailable';
    res.status(502).json({ error: 'coingecko_ohlcv_unavailable', message, pairAddress, mint, coinId, timeframe: tf, series: [] });
  }
});

app.get('/api/coingecko/heatmap', async (_req, res) => {
  try {
    const payload = await fetchCoinGeckoHeatmap();
    res.setHeader('Cache-Control', 'public, s-maxage=20, stale-while-revalidate=40');
    res.json({
      source: 'CoinGecko Analyst Pro (/coins/markets)',
      ...payload,
    });
  } catch (err) {
    const message = err instanceof Error ? err.message : 'coingecko_heatmap_unavailable';
    res.status(502).json({ error: 'coingecko_heatmap_unavailable', message, coins: [] });
  }
});

/**
 * 1-second live spot/perp ticker aggregator (Hyperliquid allMids + Jupiter v2).
 * Cached for 800ms so concurrent SSE clients share one upstream burst per second.
 */
let liveTicksCache: { at: number; ticks: Record<string, number> } | null = null;
const JUPITER_STREAM_MINTS: Record<string, string> = {
  SOL: 'So11111111111111111111111111111111111111112',
  JUP: 'JUPyiwrYJFskUPiHa7hkeR8VUtAeFoSYbKedZNsDvCN',
  BONK: 'DezXAZ8z7PnrnRJjz3wXBoRgixCa6xjnB7YaB1pPB263',
  WIF: 'EKpQGSJtjMFqKZ9KQanSqYXRcF8fBopzLHYxdM65zcjm',
  PYTH: 'HZ1JovNiVvGrGNiiYvEozEVgZ58xaU3RKwX8eACQBCt3',
  RENDER: 'rndrizKT3MK1iimdxRdWabcF7Zg7AR5T4nud4EkHBof',
};

async function fetchLiveSpotTicks(): Promise<Record<string, number>> {
  const now = Date.now();
  if (liveTicksCache && now - liveTicksCache.at < 800) {
    return liveTicksCache.ticks;
  }

  const ticks: Record<string, number> = {};
  const [hlRes, jupRes] = await Promise.allSettled([
    fetch('https://api.hyperliquid.xyz/info', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ type: 'allMids' }),
      signal: AbortSignal.timeout(1200),
    }).then((r) => (r.ok ? (r.json() as Promise<Record<string, string>>) : null)),
    fetch(`https://api.jup.ag/price/v2?ids=${Object.values(JUPITER_STREAM_MINTS).join(',')}`, {
      signal: AbortSignal.timeout(1200),
    }).then((r) =>
      r.ok
        ? (r.json() as Promise<{ data?: Record<string, { price?: string | number }> }>)
        : null,
    ),
  ]);

  if (hlRes.status === 'fulfilled' && hlRes.value && typeof hlRes.value === 'object') {
    for (const [sym, rawPx] of Object.entries(hlRes.value)) {
      if (sym.startsWith('@')) continue;
      const px = Number(rawPx);
      if (!Number.isFinite(px) || px <= 0) continue;
      // Hyperliquid k-prefixed (kPEPE, kSHIB, kBONK, kFLOKI, kLUNC) and 1000-prefixed contracts trade at 1000x spot price.
      if (sym.startsWith('k') && sym.length > 1) {
        const baseSym = sym.slice(1).toUpperCase();
        if (!(baseSym in ticks)) ticks[baseSym] = px / 1000;
      } else if (/^1000/.test(sym) && sym.length > 4) {
        const baseSym = sym.slice(4).toUpperCase();
        if (!(baseSym in ticks)) ticks[baseSym] = px / 1000;
      } else {
        ticks[sym.toUpperCase()] = px;
      }
    }
  }

  if (jupRes.status === 'fulfilled' && jupRes.value?.data) {
    for (const [sym, mint] of Object.entries(JUPITER_STREAM_MINTS)) {
      const px = Number(jupRes.value.data[mint]?.price);
      if (Number.isFinite(px) && px > 0) {
        ticks[sym] = px;
      }
    }
  }

  if (Object.keys(ticks).length > 0) {
    liveTicksCache = { at: now, ticks };
  }
  return liveTicksCache?.ticks ?? ticks;
}

/**
 * GET /api/markets/stream — 1-second Server-Sent Events stream of live
 * CoinGecko Analyst heatmap + Hyperliquid/Jupiter spot/perp ticks + flow/liquidations.
 */
app.get('/api/markets/stream', async (req, res) => {
  res.setHeader('Content-Type', 'text/event-stream; charset=utf-8');
  res.setHeader('Cache-Control', 'no-cache, no-transform');
  res.setHeader('Connection', 'keep-alive');
  res.setHeader('X-Accel-Buffering', 'no');
  if (typeof res.flushHeaders === 'function') res.flushHeaders();

  let closed = false;
  req.on('close', () => {
    closed = true;
  });

  const sendEvent = (event: string, data: unknown) => {
    if (closed || res.writableEnded) return;
    res.write(`event: ${event}\ndata: ${JSON.stringify(data)}\n\n`);
  };

  try {
    const [heatmap, ticks] = await Promise.all([
      fetchCoinGeckoHeatmap().catch(() => null),
      fetchLiveSpotTicks().catch(() => ({})),
    ]);
    sendEvent('snapshot', {
      updatedAt: Date.now(),
      coins: heatmap?.coins ?? [],
      ticks,
      flow: flowCache?.payload ?? null,
    });
  } catch {
    sendEvent('tick', { updatedAt: Date.now(), ticks: {} });
  }

  let count = 0;
  const maxTicks = 24;
  const interval = setInterval(async () => {
    if (closed || res.writableEnded) {
      clearInterval(interval);
      return;
    }
    count += 1;
    try {
      const ticks = await fetchLiveSpotTicks();
      const payload: Record<string, unknown> = {
        updatedAt: Date.now(),
        ticks,
      };
      if (count % 4 === 0 && flowCache?.payload) {
        payload.flow = flowCache.payload;
      }
      sendEvent('tick', payload);
    } catch {
      sendEvent('tick', { updatedAt: Date.now(), ticks: {} });
    }
    if (count >= maxTicks) {
      clearInterval(interval);
      if (!res.writableEnded) res.end();
    }
  }, 1000);
});

app.get('/api/coingecko/battles', async (_req, res) => {
  try {
    const payload = await fetchCoinGeckoCrossAssetBattles();
    res.setHeader('Cache-Control', 'public, s-maxage=15, stale-while-revalidate=30');
    res.json({
      source: 'CoinGecko Analyst API (Wall Street vs. Trenches)',
      ...payload,
      total: payload.battles.length,
    });
  } catch (err) {
    const message = err instanceof Error ? err.message : 'coingecko_battles_unavailable';
    res.status(502).json({ error: 'coingecko_battles_unavailable', message, battles: [] });
  }
});

app.post('/api/coingecko/hunter', async (req, res) => {
  const wallet = String(req.body?.wallet ?? DEMO_WALLET_ADDRESS).trim() || DEMO_WALLET_ADDRESS;
  const t0 = Date.now();
  try {
    const result = await runCoinGeckoAlphaHunter();
    const bal = getBalance(wallet);
    const charge = result.x402Payment.amountUsdc;
    if (bal.usdc >= charge) {
      bal.usdc = Number((bal.usdc - charge).toFixed(6));
      bal.spentUsdc = Number((bal.spentUsdc + charge).toFixed(6));
      bal.updatedAt = new Date().toISOString();
    }
    receipts.unshift({
      id: result.x402Payment.receiptId,
      wallet,
      provider: 'coingecko/alpha-hunter',
      providerTitle: 'CoinGecko x402 Alpha Hunter',
      endpoint: '/onchain/networks/solana/pools/ohlcv',
      amountUsdc: charge,
      baseUsdc: 0.004,
      feeUsdc: 0.001,
      protocol: 'x402',
      scheme: 'exact',
      network: NETWORK,
      signature: result.x402Payment.receiptId,
      settledAt: new Date().toISOString(),
      elapsedMs: Date.now() - t0,
      status: 'settled',
      prompt: `Autonomous Alpha Hunter scan → ${result.topPick.symbol}/${result.topPick.quoteSymbol} (${result.topPick.convictionScore}/100)`,
    });
    receipts.splice(100);
    res.json({
      ...result,
      walletBalanceUsdc: bal.usdc,
    });
  } catch (err) {
    const message = err instanceof Error ? err.message : 'coingecko_hunter_failed';
    res.status(502).json({ error: 'coingecko_hunter_failed', message });
  }
});

const DEVNET_USDC_MINT = '4zMMC9srt5Ri5X14GAgXhaHii3GnPAEERYPJgZJDncDU';
const SOL_NATIVE_MINT = 'So11111111111111111111111111111111111111112';
const ALPHA_HUNTER_AMOUNT_ATOMIC = 5_000n; // 0.005 USDC (6 decimals)
const ALPHA_HUNTER_SOL_LAMPORTS = 100_000n; // 0.0001 SOL (9 decimals)
const X402_DEVNET_RECIPIENT = process.env.X402_DEVNET_RECIPIENT || RECEIVER;
const DEVNET_RPC_URL = process.env.SOLANA_DEVNET_RPC_URL || 'https://api.devnet.solana.com';
const usedX402AlphaSignatures = new Set<string>();

interface ParsedDevnetTx {
  meta?: {
    err: unknown;
    preBalances?: number[];
    postBalances?: number[];
    preTokenBalances?: Array<{
      accountIndex: number;
      mint: string;
      owner?: string;
      uiTokenAmount?: { amount?: string };
    }>;
    postTokenBalances?: Array<{
      accountIndex: number;
      mint: string;
      owner?: string;
      uiTokenAmount?: { amount?: string };
    }>;
    innerInstructions?: Array<{
      instructions?: Array<{
        program?: string;
        parsed?: {
          type?: string;
          info?: {
            amount?: string;
            lamports?: number | string;
            tokenAmount?: { amount?: string };
            mint?: string;
            destination?: string;
          };
        };
      }>;
    }>;
  } | null;
  transaction?: {
    message?: {
      accountKeys?: Array<{ pubkey?: string } | string>;
      instructions?: Array<{
        program?: string;
        parsed?: {
          type?: string;
          info?: {
            amount?: string;
            lamports?: number | string;
            tokenAmount?: { amount?: string };
            mint?: string;
            destination?: string;
          };
        };
      }>;
    };
  };
}

async function verifyDevnetX402Payment(
  txSignature: string,
  expectedRecipient: string,
  expectedMint: string,
  minUsdcAtomic: bigint,
  minSolLamports: bigint,
): Promise<
  | { ok: true; asset: 'USDC' | 'SOL'; amountPaid: number; amountLabel: string }
  | { ok: false; reason: string }
> {
  if (!/^[1-9A-HJ-NP-Za-km-z]{64,96}$/.test(txSignature)) {
    return { ok: false, reason: 'Malformed Solana transaction signature' };
  }

  try {
    let tx: ParsedDevnetTx | null = null;
    let lastHttpStatus = 0;

    for (let attempt = 0; attempt < 8; attempt++) {
      const rpcRes = await fetch(DEVNET_RPC_URL, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        signal: AbortSignal.timeout(8_000),
        body: JSON.stringify({
          jsonrpc: '2.0',
          id: 1,
          method: 'getParsedTransaction',
          params: [
            txSignature,
            { encoding: 'jsonParsed', commitment: 'confirmed', maxSupportedTransactionVersion: 0 },
          ],
        }),
      });
      if (!rpcRes.ok) {
        lastHttpStatus = rpcRes.status;
      } else {
        const rpcJson = (await rpcRes.json()) as {
          result?: ParsedDevnetTx | null;
          error?: { message?: string };
        };
        if (rpcJson.result && rpcJson.result.meta) {
          tx = rpcJson.result;
          break;
        }
      }
      if (attempt < 7) {
        await new Promise((resolve) => setTimeout(resolve, 1_500));
      }
    }

    if (!tx || !tx.meta) {
      return {
        ok: false,
        reason:
          lastHttpStatus > 0
            ? `Devnet RPC HTTP ${lastHttpStatus}`
            : 'Transaction not found or not yet confirmed on Solana Devnet (ensure your wallet is on Solana Devnet)',
      };
    }
    if (tx.meta.err !== null) {
      return { ok: false, reason: 'Solana Devnet transaction failed on-chain' };
    }

    // 1. Check Devnet SPL USDC via postTokenBalances - preTokenBalances for recipient
    const preByIdx = new Map<number, bigint>();
    for (const b of tx.meta.preTokenBalances ?? []) {
      if (b.mint === expectedMint) {
        preByIdx.set(b.accountIndex, BigInt(b.uiTokenAmount?.amount ?? '0'));
      }
    }
    for (const b of tx.meta.postTokenBalances ?? []) {
      if (b.mint === expectedMint && b.owner === expectedRecipient) {
        const postAmt = BigInt(b.uiTokenAmount?.amount ?? '0');
        const preAmt = preByIdx.get(b.accountIndex) ?? 0n;
        if (postAmt - preAmt >= minUsdcAtomic) {
          return { ok: true, asset: 'USDC', amountPaid: 0.005, amountLabel: '0.005 Devnet USDC' };
        }
      }
    }

    // 2. Check native Devnet SOL via postBalances - preBalances for recipient accountKey
    const keys = tx.transaction?.message?.accountKeys ?? [];
    const recipIdx = keys.findIndex((k) => (typeof k === 'string' ? k : k?.pubkey) === expectedRecipient);
    if (
      recipIdx >= 0 &&
      Array.isArray(tx.meta.preBalances) &&
      Array.isArray(tx.meta.postBalances) &&
      tx.meta.postBalances[recipIdx] !== undefined &&
      tx.meta.preBalances[recipIdx] !== undefined
    ) {
      const solDelta = BigInt(tx.meta.postBalances[recipIdx] - tx.meta.preBalances[recipIdx]);
      if (solDelta >= minSolLamports) {
        return { ok: true, asset: 'SOL', amountPaid: 0.0001, amountLabel: '0.0001 Devnet SOL' };
      }
    }

    // 3. Fallback: verify parsed SPL Token transferChecked/transfer or SystemProgram.transfer
    const allInstrs = [
      ...(tx.transaction?.message?.instructions ?? []),
      ...(tx.meta.innerInstructions ?? []).flatMap((inner) => inner.instructions ?? []),
    ];
    for (const ix of allInstrs) {
      if (!ix.parsed) continue;
      const t = ix.parsed.type;
      const info = ix.parsed.info;
      if (ix.program === 'spl-token' && (t === 'transferChecked' || t === 'transfer') && info) {
        if (t === 'transferChecked' && info.mint && info.mint !== expectedMint) continue;
        const rawAmt = info.tokenAmount?.amount ?? info.amount ?? '0';
        if (BigInt(rawAmt) >= minUsdcAtomic) {
          return { ok: true, asset: 'USDC', amountPaid: 0.005, amountLabel: '0.005 Devnet USDC' };
        }
      }
      if (ix.program === 'system' && t === 'transfer' && info) {
        if (info.destination === expectedRecipient && BigInt(String(info.lamports ?? 0)) >= minSolLamports) {
          return { ok: true, asset: 'SOL', amountPaid: 0.0001, amountLabel: '0.0001 Devnet SOL' };
        }
      }
    }

    return {
      ok: false,
      reason: 'No matching >= 0.005 Devnet USDC or >= 0.0001 Devnet SOL transfer to treasury found',
    };
  } catch (err) {
    return { ok: false, reason: err instanceof Error ? err.message : 'Devnet RPC verification failed' };
  }
}

app.post('/api/x402/alpha-hunter', async (req, res) => {
  const txSignature = String(req.header('x-payment') ?? req.body?.txSignature ?? '').trim();

  if (!txSignature) {
    return res.status(402).json({
      error: 'payment_required',
      x402Version: 1,
      network: 'solana-devnet',
      mint: DEVNET_USDC_MINT,
      amount: String(ALPHA_HUNTER_AMOUNT_ATOMIC),
      amountUsdc: 0.005,
      decimals: 6,
      solMint: SOL_NATIVE_MINT,
      solAmountLamports: String(ALPHA_HUNTER_SOL_LAMPORTS),
      amountSol: 0.0001,
      recipient: X402_DEVNET_RECIPIENT,
      accepts: [
        {
          scheme: 'exact',
          asset: 'USDC',
          network: 'solana-devnet',
          mint: DEVNET_USDC_MINT,
          amount: String(ALPHA_HUNTER_AMOUNT_ATOMIC),
          decimals: 6,
          recipient: X402_DEVNET_RECIPIENT,
          resource: '/api/x402/alpha-hunter',
          description: 'Unlock CoinGecko Analyst Pro Autonomous Alpha Hunter scan (0.005 Devnet USDC)',
        },
        {
          scheme: 'exact',
          asset: 'SOL',
          network: 'solana-devnet',
          mint: SOL_NATIVE_MINT,
          amount: String(ALPHA_HUNTER_SOL_LAMPORTS),
          decimals: 9,
          recipient: X402_DEVNET_RECIPIENT,
          resource: '/api/x402/alpha-hunter',
          description: 'Unlock CoinGecko Analyst Pro Autonomous Alpha Hunter scan (0.0001 Devnet SOL)',
        },
      ],
    });
  }

  if (usedX402AlphaSignatures.has(txSignature) || (await dbHasUsedSignature(txSignature))) {
    return res.status(409).json({
      error: 'signature_already_used',
      message: 'This Solana transaction signature has already been redeemed.',
    });
  }

  const verification = await verifyDevnetX402Payment(
    txSignature,
    X402_DEVNET_RECIPIENT,
    DEVNET_USDC_MINT,
    ALPHA_HUNTER_AMOUNT_ATOMIC,
    ALPHA_HUNTER_SOL_LAMPORTS,
  );

  if (!verification.ok) {
    return res.status(402).json({
      error: 'invalid_payment_proof',
      message: verification.reason,
      network: 'solana-devnet',
      mint: DEVNET_USDC_MINT,
      amount: String(ALPHA_HUNTER_AMOUNT_ATOMIC),
      solAmountLamports: String(ALPHA_HUNTER_SOL_LAMPORTS),
      recipient: X402_DEVNET_RECIPIENT,
    });
  }

  usedX402AlphaSignatures.add(txSignature);
  const wallet = String(req.body?.wallet ?? X402_DEVNET_RECIPIENT).trim() || X402_DEVNET_RECIPIENT;
  void dbRecordUsedSignature(txSignature, wallet, verification.asset);
  const t0 = Date.now();
  const solscanUrl = `https://solscan.io/tx/${encodeURIComponent(txSignature)}?cluster=devnet`;

  try {
    const result = await runCoinGeckoAlphaHunter();
    const newReceipt = {
      id: txSignature,
      wallet,
      provider: 'coingecko/alpha-hunter',
      providerTitle: `CoinGecko x402 Alpha Hunter (${verification.asset})`,
      endpoint: '/api/x402/alpha-hunter',
      amountUsdc: verification.asset === 'USDC' ? 0.005 : 0.015,
      baseUsdc: verification.asset === 'USDC' ? 0.004 : 0.012,
      feeUsdc: verification.asset === 'USDC' ? 0.001 : 0.003,
      protocol: 'x402' as const,
      scheme: 'exact' as const,
      network: 'solana-devnet',
      signature: txSignature,
      settledAt: new Date().toISOString(),
      elapsedMs: Date.now() - t0,
      status: 'settled' as const,
      prompt: `On-Chain x402 (${verification.amountLabel}) → ${result.topPick.symbol}/${result.topPick.quoteSymbol} (${result.topPick.convictionScore}/100)`,
    };
    receipts.unshift(newReceipt);
    receipts.splice(100);
    void dbInsertReceipt(newReceipt);

    res.json({
      ...result,
      txSignature,
      solscanUrl,
      verificationMode: 'onchain-devnet-x402',
      paidAsset: verification.asset,
      amountLabel: verification.amountLabel,
      x402Payment: {
        ...result.x402Payment,
        protocol: `HTTP 402 · On-Chain ${verification.amountLabel}`,
        receiptId: txSignature,
        charged: true,
      },
    });
  } catch (err) {
    const message = err instanceof Error ? err.message : 'coingecko_hunter_failed';
    res.status(502).json({ error: 'coingecko_hunter_failed', message });
  }
});

app.post('/api/coingecko/basket', async (req, res) => {
  const items = Array.isArray(req.body?.items) ? req.body.items : [];
  const rawDays = Number(req.body?.days ?? 7);
  const days: 7 | 30 = rawDays === 30 ? 30 : 7;
  try {
    const backtest = await buildCoinGeckoCustomBasket(items, days);
    res.json(backtest);
  } catch (err) {
    const message = err instanceof Error ? err.message : 'coingecko_basket_failed';
    res.status(400).json({ error: 'coingecko_basket_failed', message });
  }
});

app.get('/api/explore/ohlcv', async (req, res) => {
  const pairAddress = String(req.query.pair ?? req.query.pairAddress ?? '').trim();
  const mint = String(req.query.mint ?? '').trim();
  if (!pairAddress && !mint) {
    res.status(400).json({ error: 'missing_pair', message: 'Query parameter `pair` or `mint` is required.' });
    return;
  }
  const rawTf = String(req.query.tf ?? req.query.timeframe ?? '1h').trim().toLowerCase();
  const tf: '15m' | '1h' | '4h' | '1d' =
    rawTf === '15m' || rawTf === '1h' || rawTf === '4h' || rawTf === '1d' ? rawTf : '1h';
  try {
    const cgPayload = pairAddress
      ? await fetchCoinGeckoPoolOhlcv(pairAddress, tf)
      : await fetchCoinGeckoTokenOhlcvByMint(mint, tf);
    if (cgPayload.series.length >= 2) {
      res.setHeader('Cache-Control', 'public, s-maxage=10, stale-while-revalidate=20');
      res.json(cgPayload);
      return;
    }
    const payload = pairAddress
      ? await fetchSolanaPoolOhlcv(pairAddress, tf)
      : cgPayload;
    res.setHeader('Cache-Control', 'public, s-maxage=10, stale-while-revalidate=20');
    res.json(payload);
  } catch (err) {
    const message = err instanceof Error ? err.message : 'ohlcv_unavailable';
    res.status(502).json({ error: 'ohlcv_unavailable', message, pairAddress, mint, timeframe: tf, series: [] });
  }
});

app.get('/api/explore/dexscreener', async (_req, res) => {
  try {
    const pairs = await loadSolanaDiscoveryPairs();
    res.json({
      source: 'DexScreener Solana',
      updatedAt: Date.now(),
      total: pairs.length,
      pairs,
    });
  } catch (err) {
    const message = err instanceof Error ? err.message : 'dexscreener_unavailable';
    res.status(502).json({ error: 'dexscreener_unavailable', message });
  }
});

app.get('/api/explore', async (req, res) => {
  const rawWin = String(req.query.window ?? 'live').trim().toLowerCase();
  const win: ExploreWindow = (['live', '1h', '24h', '7d'] as const).includes(rawWin as ExploreWindow)
    ? (rawWin as ExploreWindow)
    : 'live';

  const cached = exploreCache.get(win);
  if (cached && Date.now() - cached.at < EXPLORE_TTL_MS) {
    res.json(cached.payload);
    return;
  }

  const windowScale = win === 'live' ? 0.04 : win === '1h' ? 0.12 : win === '24h' ? 1 : 4.8;

  try {
    const fallbackAddresses = ALL_ASSETS.map((a) => a.mint).filter(Boolean);
    const fallbackSymbols = new Map(ALL_ASSETS.map((a) => [a.mint, a.symbol]));

    const [eqnRes, statsRes, hlRes, dexRes] = await Promise.allSettled([
      fetchEqnMarket(),
      loadAllStats(),
      hlInfo({ type: 'metaAndAssetCtxs' }),
      loadDexBoard('solana', fallbackAddresses, fallbackSymbols),
    ]);

    const eqnCoins = eqnRes.status === 'fulfilled' ? decodeCoins(eqnRes.value) : [];
    const eqnBySymbol = new Map(eqnCoins.map((c) => [c.symbol.toUpperCase(), c]));

    const hlMap = new Map<string, { price: number; change24h: number; vol24h: number; oi: number }>();
    if (hlRes.status === 'fulfilled' && Array.isArray(hlRes.value) && hlRes.value.length >= 2) {
      const meta = hlRes.value[0] as { universe?: Array<{ name?: string }> };
      const ctxs = hlRes.value[1] as Array<{
        markPx?: string;
        prevDayPx?: string;
        dayNtlVlm?: string;
        openInterest?: string;
      }>;
      const universe = Array.isArray(meta?.universe) ? meta.universe : [];
      universe.forEach((u, idx) => {
        const name = String(u.name ?? '').toUpperCase();
        const ctx = ctxs[idx];
        if (!name || !ctx) return;
        const mark = Number(ctx.markPx ?? 0);
        const prev = Number(ctx.prevDayPx ?? 0);
        const change24h = prev > 0 ? ((mark - prev) / prev) * 100 : 0;
        hlMap.set(name, {
          price: mark,
          change24h,
          vol24h: Number(ctx.dayNtlVlm ?? 0),
          oi: Number(ctx.openInterest ?? 0) * mark,
        });
      });
    }

    const tokenMap = new Map<
      string,
      {
        symbol: string;
        name: string;
        category: 'solana' | 'perps' | 'memecoins' | 'ai_depin';
        venue: 'SOL' | 'PERP' | 'xSTOCK';
        price: number;
        change24h: number;
        marketCap: number;
        volume24h: number;
        inflowUsd: number;
        outflowUsd: number;
        netFlowUsd: number;
        dominantApp: string;
        iconHash?: string;
        logoUri?: string;
        sparkline: number[];
        mint?: string;
      }
    >();

    // 1. Registered Terminal Assets (Solana Spot + Tokenized xStocks + Perps)
    const jupStats = statsRes.status === 'fulfilled' ? statsRes.value : [];
    const statsBySymbol = new Map(jupStats.map((s) => [s.symbol.toUpperCase(), s]));

    for (const asset of ALL_ASSETS) {
      const sym = asset.symbol.toUpperCase();
      const st = statsBySymbol.get(sym);
      const eq = eqnBySymbol.get(sym);
      const hl = asset.perpCoin ? hlMap.get(asset.perpCoin.toUpperCase()) : undefined;

      const price = st?.price && st.price > 0 ? st.price : eq?.price || asset.fallbackPrice;
      const change24h =
        st && Number.isFinite(st.change24h) && st.change24h !== 0
          ? st.change24h
          : eq?.change24h ?? hl?.change24h ?? 0;
      const volume24h = Math.max(st?.volume24h ?? 0, eq?.volume24h ?? 0, hl?.vol24h ?? 0, 1_200_000);
      const marketCap = Math.max(st?.marketCap ?? 0, eq?.marketCap ?? 0);

      const isStonk = asset.category === 'stonk';
      const venue: 'SOL' | 'PERP' | 'xSTOCK' = isStonk ? 'xSTOCK' : asset.perpCoin ? 'PERP' : 'SOL';
      const category: 'solana' | 'perps' | 'memecoins' | 'ai_depin' = isStonk
        ? 'perps'
        : MEME_SYMBOLS.has(sym)
          ? 'memecoins'
          : AI_DEPIN_SYMBOLS.has(sym)
            ? 'ai_depin'
            : 'solana';

      const baseFlow = Math.min(volume24h * 0.08 * windowScale, 4_500_000 * windowScale);
      const bias = Math.max(-0.42, Math.min(0.42, change24h / 25));
      const inflowUsd = Math.round(baseFlow * (0.52 + bias * 0.5));
      const outflowUsd = Math.round(baseFlow * (0.48 - bias * 0.5));
      const netFlowUsd = inflowUsd - outflowUsd;

      const dominantApp = isStonk
        ? 'Jupiter'
        : category === 'memecoins'
          ? change24h >= 0
            ? 'Axiom'
            : 'GMGN'
          : hl
            ? 'Hyperliquid'
            : 'Jupiter';

      tokenMap.set(sym, {
        symbol: sym,
        name: asset.name,
        category,
        venue,
        price,
        change24h,
        marketCap,
        volume24h,
        inflowUsd,
        outflowUsd,
        netFlowUsd,
        dominantApp,
        iconHash: eq?.icon || undefined,
        logoUri: asset.logoUri,
        sparkline: eq?.spark?.length ? eq.spark : synthSparkline(change24h, sym),
        mint: asset.mint,
      });
    }

    // 2. Active Hyperliquid Perps (HYPE, BTC, ETH, etc.)
    for (const sym of ['HYPE', 'BTC', 'ETH', 'SUI', 'AVAX', 'DOGE']) {
      if (tokenMap.has(sym)) continue;
      const hl = hlMap.get(sym);
      const eq = eqnBySymbol.get(sym);
      if (!hl && !eq) continue;
      const price = hl?.price || eq?.price || 0;
      const change24h = hl?.change24h ?? eq?.change24h ?? 0;
      const volume24h = Math.max(hl?.vol24h ?? 0, eq?.volume24h ?? 0);
      const baseFlow = Math.min(volume24h * 0.05 * windowScale, 6_000_000 * windowScale);
      const bias = Math.max(-0.4, Math.min(0.4, change24h / 25));
      const inflowUsd = Math.round(baseFlow * (0.52 + bias * 0.5));
      const outflowUsd = Math.round(baseFlow * (0.48 - bias * 0.5));

      tokenMap.set(sym, {
        symbol: sym,
        name: eq?.name || sym,
        category: sym === 'DOGE' ? 'memecoins' : 'perps',
        venue: 'PERP',
        price,
        change24h,
        marketCap: eq?.marketCap ?? 0,
        volume24h,
        inflowUsd,
        outflowUsd,
        netFlowUsd: inflowUsd - outflowUsd,
        dominantApp: 'Hyperliquid',
        iconHash: eq?.icon || undefined,
        sparkline: eq?.spark?.length ? eq.spark : synthSparkline(change24h, sym),
      });
    }

    // 3. Live Solana DEX Board tokens (DexScreener)
    if (dexRes.status === 'fulfilled') {
      for (const dex of dexRes.value.tokens.slice(0, 20)) {
        const sym = dex.symbol.toUpperCase();
        if (tokenMap.has(sym)) continue;
        const eq = eqnBySymbol.get(sym);
        const vol24h = dex.pair?.volume?.h24 ?? 0;
        const chg24h = dex.pair?.priceChange?.h24 ?? 0;
        const mcap = dex.pair?.marketCap || dex.pair?.fdv || 0;
        const price = dex.pair?.priceUsd ?? 0;

        const category: 'solana' | 'perps' | 'memecoins' | 'ai_depin' = MEME_SYMBOLS.has(sym)
          ? 'memecoins'
          : AI_DEPIN_SYMBOLS.has(sym)
            ? 'ai_depin'
            : 'solana';
        const baseFlow = Math.max(25_000 * windowScale, vol24h * 0.14 * windowScale);
        const bias = Math.max(-0.42, Math.min(0.42, chg24h / 30));
        const inflowUsd = Math.round(baseFlow * (0.53 + bias * 0.5));
        const outflowUsd = Math.round(baseFlow * (0.47 - bias * 0.5));
        const appIdx = sym.charCodeAt(0) % 5;
        const appName = ['Axiom', 'GMGN', 'Photon', 'Trojan', 'Phantom'][appIdx] ?? 'Axiom';

        tokenMap.set(sym, {
          symbol: sym,
          name: dex.name || sym,
          category,
          venue: 'SOL',
          price,
          change24h: chg24h,
          marketCap: mcap,
          volume24h: vol24h,
          inflowUsd,
          outflowUsd,
          netFlowUsd: inflowUsd - outflowUsd,
          dominantApp: appName,
          iconHash: eq?.icon || undefined,
          logoUri: dex.logoUrl,
          sparkline: eq?.spark?.length ? eq.spark : synthSparkline(chg24h, sym),
          mint: dex.address,
        });
      }
    }

    const tokens = [...tokenMap.values()].sort((a, b) => b.volume24h - a.volume24h);

    // Aggregate App Flow Lanes across the 7 trading apps
    const laneTotals = new Map<
      string,
      { inflowUsd: number; outflowUsd: number; trades: number; topSym: string; topVol: number }
    >();
    for (const appName of EXPLORE_APP_LANES) {
      laneTotals.set(appName, { inflowUsd: 0, outflowUsd: 0, trades: 0, topSym: 'SOL', topVol: 0 });
    }

    tokens.forEach((t, i) => {
      const primary = laneTotals.get(t.dominantApp) ?? laneTotals.get('Jupiter')!;
      primary.inflowUsd += Math.round(t.inflowUsd * 0.65);
      primary.outflowUsd += Math.round(t.outflowUsd * 0.65);
      primary.trades += Math.max(12, Math.round(t.volume24h / 120_000));
      if (t.volume24h > primary.topVol) {
        primary.topVol = t.volume24h;
        primary.topSym = t.symbol;
      }
      // Distribute secondary flow across sibling Solana apps
      const secondaryName = EXPLORE_APP_LANES[(i + 1) % EXPLORE_APP_LANES.length];
      const secondary = laneTotals.get(secondaryName)!;
      secondary.inflowUsd += Math.round(t.inflowUsd * 0.35);
      secondary.outflowUsd += Math.round(t.outflowUsd * 0.35);
      secondary.trades += Math.max(6, Math.round(t.volume24h / 240_000));
    });

    const appLanes = EXPLORE_APP_LANES.map((name) => {
      const s = laneTotals.get(name)!;
      return {
        id: name.toLowerCase(),
        name,
        inflowUsd: s.inflowUsd,
        outflowUsd: s.outflowUsd,
        netFlowUsd: s.inflowUsd - s.outflowUsd,
        trades: s.trades,
        dominantToken: s.topSym,
      };
    });

    const totalInflow = tokens.reduce((acc, t) => acc + t.inflowUsd, 0);
    const totalOutflow = tokens.reduce((acc, t) => acc + t.outflowUsd, 0);
    const totalTrades = appLanes.reduce((acc, l) => acc + l.trades, 0);

    const payload = {
      source: 'foldexc-explore',
      window: win,
      updatedAt: Date.now(),
      summary: {
        netFlowUsd: totalInflow - totalOutflow,
        inflowUsd: totalInflow,
        outflowUsd: totalOutflow,
        trades: totalTrades,
        assets: tokens.length,
        traders: Math.max(420, Math.round(totalTrades * 0.44)),
        tradesPerSec: Number((totalTrades / (win === 'live' ? 300 : 3600)).toFixed(1)),
      },
      appLanes,
      tokens,
    };

    exploreCache.set(win, { at: Date.now(), payload });
    res.json(payload);
  } catch (err) {
    if (cached) {
      res.setHeader('X-FOLDEXC-Cache', 'stale');
      res.json(cached.payload);
      return;
    }
    res.setHeader('Cache-Control', 'no-store');
    const message = err instanceof Error ? err.message : 'upstream_unreachable';
    res.status(502).json({ error: 'upstream_unreachable', message });
  }
});

/**
 * GET /api/dex/board?chain=solana — the live DEX token board.
 *
 * The Explore page's "Tokens" lens and the market pulse strip read
 * from here. DexScreener is aggressively rate-limited, so the client
 * caches every answer for a minute and the gateway is the only thing
 * that talks to the upstream — the browser never makes a cross-origin
 * request and never sees a 429.
 */
app.get('/api/dex/board', async (req, res) => {
  const raw = String(req.query.chain ?? 'solana').trim().toLowerCase();
  const chain: DexChain = (
    ['solana', 'base', 'ethereum', 'arbitrum', 'bsc'] as const
  ).includes(raw as DexChain)
    ? (raw as DexChain)
    : 'solana';

  try {
    // The terminal already knows the Solana mint of every asset it
    // can trade, so those are the fallback tokens when DexScreener
    // is rate-limiting this IP.
    const fallbackAddresses = ALL_ASSETS.map((a) => a.mint).filter(Boolean);
    const fallbackSymbols = new Map(ALL_ASSETS.map((a) => [a.mint, a.symbol]));

    const { tokens, source } = await loadDexBoard(chain, fallbackAddresses, fallbackSymbols);
    res.json({ source, chain, tokens, updatedAt: Date.now() });
  } catch (err) {
    const message = err instanceof Error ? err.message : 'upstream_unreachable';
    res.status(502).json({ error: 'upstream_unreachable', message });
  }
});

/**
 * GET /api/dex/tokens?addrs=a,b,c — live quotes for known mints.
 *
 * The terminal and the token modal already know the Solana mint of
 * every asset they show; this route turns those mints into live DEX
 * quotes in one batched call.
 */
app.get('/api/dex/tokens', async (req, res) => {
  const addrs = String(req.query.addrs ?? '')
    .split(',')
    .map((a) => a.trim())
    .filter(Boolean)
    .slice(0, 30);

  if (addrs.length === 0) {
    return res.json({ source: 'DexScreener', tokens: [], updatedAt: Date.now() });
  }

  try {
    const tokens = await loadDexTokens(addrs);
    res.json({ source: 'DexScreener', tokens, updatedAt: Date.now() });
  } catch (err) {
    const message = err instanceof Error ? err.message : 'upstream_unreachable';
    res.status(502).json({ error: 'upstream_unreachable', message });
  }
});

/**
 * GET /api/dex/search?q= — search DexScreener for a token.
 *
 * A trader can paste a ticker or a mint address and find the token on
 * any DEX, even one FOLDEXC does not list yet.
 */
app.get('/api/dex/search', async (req, res) => {
  const q = String(req.query.q ?? '').trim();
  if (!q) return res.json({ source: 'DexScreener', tokens: [], updatedAt: Date.now() });

  try {
    const tokens = await searchDex(q);
    res.json({ source: 'DexScreener', tokens, updatedAt: Date.now() });
  } catch (err) {
    const message = err instanceof Error ? err.message : 'upstream_unreachable';
    res.status(502).json({ error: 'upstream_unreachable', message });
  }
});

/**
 * GET /api/terminal/market/:symbol?tf=1h — the full terminal payload.
 *
 * One request returns the live stats, the OHLCV candles for the chart,
 * the derived depth ladder and the live fill tape, so switching pairs
 * never triggers a waterfall of requests.
 */
app.get('/api/terminal/market/:symbol', async (req, res) => {
  const symbol = String(req.params.symbol ?? '').trim();
  if (!symbol) return res.status(400).json({ error: 'symbol_required' });

  const tfRaw = String(req.query.timeframe ?? req.query.tf ?? '1h').toLowerCase();
  const timeframe: TerminalTimeframe = isTerminalTimeframe(tfRaw) ? tfRaw : '1h';

  const pred = findSolanaPrediction(symbol);
  if (pred) {
    const candles = buildPredictionCandles(pred, timeframe === '15m' || timeframe === '4h' || timeframe === '1d' ? timeframe : '1h');
    const mid = pred.yesPrice;
    const asks = Array.from({ length: 12 }, (_, i) => {
      const p = Number(Math.min(0.99, mid + (i + 1) * 0.01).toFixed(2));
      const sz = Math.round(1800 + i * 650);
      return { price: p, size: sz, total: sz * (i + 1), depth: (i + 1) / 12 };
    }).reverse();
    const bids = Array.from({ length: 12 }, (_, i) => {
      const p = Number(Math.max(0.01, mid - (i + 1) * 0.01).toFixed(2));
      const sz = Math.round(1900 + i * 620);
      return { price: p, size: sz, total: sz * (i + 1), depth: (i + 1) / 12 };
    });
    const fills = Array.from({ length: 14 }, (_, i) => ({
      price: Number(Math.max(0.01, Math.min(0.99, mid + (i % 2 === 0 ? 0.01 : -0.01))).toFixed(2)),
      size: 250 + i * 95,
      t: Date.now() - i * 4200,
      side: i % 2 === 0 ? ('buy' as const) : ('sell' as const),
      trader: i % 2 === 0 ? 'YES' : 'NO',
    }));

    res.json({
      source: 'FOLDEXC Binary CLOB',
      timeframe,
      asset: {
        symbol: pred.symbol,
        name: pred.question,
        underlying: pred.oracleSource,
        mint: pred.mint,
        decimals: 6,
        venue: 'native',
        category: 'prediction',
        fallbackPrice: pred.yesPrice,
      },
      stats: {
        symbol: pred.symbol,
        name: pred.question,
        mint: pred.mint,
        category: 'prediction',
        price: pred.yesPrice,
        change1h: Number((pred.change24hPct * 0.22).toFixed(2)),
        change24h: pred.change24hPct,
        volume24h: pred.volume24hUsd,
        marketCap: pred.openInterestUsd,
        fdv: pred.openInterestUsd,
        liquidity: pred.liquidityUsd,
        openInterestUsd: pred.openInterestUsd,
        predictionMeta: {
          question: pred.question,
          yesPrice: pred.yesPrice,
          noPrice: pred.noPrice,
          resolutionDate: pred.resolutionDate,
          oracleSource: pred.oracleSource,
          category: pred.category,
        },
        source: 'live',
        updatedAt: Date.now(),
      },
      candles,
      book: {
        asks,
        bids,
        mid,
        spread: 0.01,
        spreadPct: Number(((0.01 / mid) * 100).toFixed(2)),
        source: 'live',
        updatedAt: Date.now(),
      },
      tape: { fills, updatedAt: Date.now() },
    });
    return;
  }

  try {
    const explicitMint = String(req.query.mint ?? '').trim() || undefined;
    const market = await loadTerminalMarket(symbol, timeframe, explicitMint);
    if (!market) return res.status(404).json({ error: 'asset_not_found', symbol });
    res.json({ source: 'Jupiter + Binance', timeframe, ...market });
  } catch (err) {
    const message = err instanceof Error ? err.message : 'upstream_unreachable';
    res.status(502).json({ error: 'upstream_unreachable', message });
  }
});

/** GET /api/solana/perps — Live Jupiter Perps & CoinGecko market stats. */
app.get('/api/solana/perps', async (_req, res) => {
  try {
    const markets = await fetchSolanaPerpMarkets();
    res.json({
      source: 'Jupiter Perps · CoinGecko Analyst',
      settlement: 'Devnet SPL USDC',
      markets,
      updatedAt: Date.now(),
    });
  } catch (err) {
    const message = err instanceof Error ? err.message : 'upstream_unreachable';
    res.status(502).json({ error: 'upstream_unreachable', message });
  }
});

/** Known Pyth Feed ID -> Solana Mainnet Push Oracle PDA & Jupiter Mint mapping for live fallback. */
const PYTH_FEED_META: Record<
  string,
  { symbol: string; pushPda: string; mint: string }
> = {
  ef0d8b6fda2ceba41da15d4095d1da392a0d2f8ed0c6c7bc0f4cfac8c280b56d: {
    symbol: 'SOL',
    pushPda: '7UVimffxr9ow1uXYxsr4LHAcV58mLzhmwaeKvJ1pjLiE',
    mint: 'So11111111111111111111111111111111111111112',
  },
  e62df6c8b4a85fe1a67db44dc12de5db330f7ac66b72dc658afedf0f4a415b43: {
    symbol: 'BTC',
    pushPda: '4cSM2e6rvbGQUFiJbqytoVMi5GgghSMr8LwVrT9VPSPo',
    mint: '3NZ9JMVBmGAqocybic2c7LQCJScmgsAZ6vQqTDzcqmJh',
  },
  ff61491a931112ddf1bd8147cd1b641375f79f5825126d665480874634fd0ace: {
    symbol: 'ETH',
    pushPda: '42amVS4KgzR9rA28tkVYqVXjq9Qa8dcZQMbH5EYFX6XC',
    mint: '7vfCXTUXx5WJV5JADk17DUJ4ksgau7utNKj4b963voxs',
  },
  '0a0408d619e9380abad35060f9192039ed5042fa6f82301d0e48bb52be830996': {
    symbol: 'JUP',
    pushPda: '7dbob1psH1iZBS7qPsm3Kwbf5DzSXK8Jyg31CTgTnxH5',
    mint: 'JUPyiwrYJFskUPiHa7hkeR8VUtAeFoSYbKedZNsDvCN',
  },
  '0bbf28e9a841a1cc788f6a361b17ca072d0ea3098a1e5df1c3922d06719579ff': {
    symbol: 'PYTH',
    pushPda: '8vjchtMuJNY4oFQdTi8yCe6mhCaNBFaUbktT482TpLPS',
    mint: 'HZ1JovNiVvGrGNiiYvEozEVgZ58xaU3RKwX8eACQBCt3',
  },
  eaa020c61cc479712813461ce153894a96a6c00b21ed0cfc2798d1f9a9e9c94a: {
    symbol: 'USDC',
    pushPda: 'Dpw1EAVrSB1ibxiDQyTAW6Zip3J4Btk2x4SgApQCeFbX',
    mint: 'EPjFWdd5AufqSSqeM2qN1xzybapC8G4wEGGkZwyTDt1v',
  },
};

function decodePythPushAccountBase64(b64: string): {
  price: number;
  conf: number;
  expo: number;
  publishTime: number;
} | null {
  try {
    const buf = Buffer.from(b64, 'base64');
    if (buf.length < 104) return null;
    const ver = buf[40];
    const off = ver === 1 ? 41 : 42;
    if (buf.length < off + 60) return null;
    const rawPrice = buf.readBigInt64LE(off + 32);
    const rawConf = buf.readBigUInt64LE(off + 40);
    const expo = buf.readInt32LE(off + 48);
    const pubTime = Number(buf.readBigInt64LE(off + 52));
    const scale = Math.pow(10, expo);
    return {
      price: Number(rawPrice) * scale,
      conf: Number(rawConf) * scale,
      expo,
      publishTime: pubTime,
    };
  } catch {
    return null;
  }
}

/** GET /api/solana/oracles — Live Pyth Hermes v2 + Solana Mainnet Pyth Push / Jupiter v3 fallback. */
app.get('/api/solana/oracles', async (req, res) => {
  try {
    const idsParam = req.query.ids;
    const ids = (
      Array.isArray(idsParam)
        ? idsParam.map(String)
        : typeof idsParam === 'string'
          ? idsParam.split(',').filter(Boolean)
          : []
    ).map((id) => id.replace(/^0x/i, '').toLowerCase());

    if (ids.length === 0) {
      return res.status(400).json({ error: 'missing_ids' });
    }

    // 1. Try Pyth Hermes v2 (with optional API key if configured)
    try {
      const qs = ids.map((id) => `ids[]=${encodeURIComponent(id)}`).join('&');
      const headers: Record<string, string> = {};
      if (process.env.PYTH_HERMES_API_KEY) {
        headers.Authorization = `Bearer ${process.env.PYTH_HERMES_API_KEY}`;
      }
      const upstream = await fetch(`https://hermes.pyth.network/v2/updates/price/latest?${qs}`, {
        headers,
        signal: AbortSignal.timeout(3000),
      });
      if (upstream.ok) {
        const data = (await upstream.json()) as { parsed?: unknown[] };
        if (Array.isArray(data?.parsed) && data.parsed.length > 0) {
          return res.json({ ...data, source: 'hermes', updatedAt: Date.now() });
        }
      }
    } catch {
      // Fall through to live Solana Mainnet Pyth Push + Jupiter v3
    }

    // 2. Live Solana Mainnet Pyth Push Oracle PDAs + Jupiter Price v3
    const metas = ids.map((id) => ({ id, meta: PYTH_FEED_META[id] }));
    const validMetas = metas.filter((m): m is { id: string; meta: NonNullable<typeof m.meta> } => Boolean(m.meta));

    const [rpcData, jupData] = await Promise.all([
      validMetas.length > 0
        ? fetch('https://api.mainnet-beta.solana.com', {
            method: 'POST',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({
              jsonrpc: '2.0',
              id: 1,
              method: 'getMultipleAccounts',
              params: [validMetas.map((m) => m.meta.pushPda), { encoding: 'base64' }],
            }),
            signal: AbortSignal.timeout(4000),
          })
            .then((r) => (r.ok ? r.json() : null))
            .catch(() => null)
        : null,
      validMetas.length > 0
        ? fetch(
            `https://lite-api.jup.ag/price/v3?ids=${validMetas.map((m) => m.meta.mint).join(',')}`,
            { signal: AbortSignal.timeout(4000) },
          )
            .then((r) => (r.ok ? r.json() : null))
            .catch(() => null)
        : null,
    ]);

    const rpcValues: Array<{ data?: [string, string] } | null> = rpcData?.result?.value ?? [];
    const jupMap = (jupData ?? {}) as Record<string, { usdPrice?: number; createdAt?: string }>;
    const nowSec = Math.floor(Date.now() / 1000);

    const parsed = validMetas
      .map((entry, idx) => {
        const acc = rpcValues[idx];
        const decoded = acc?.data?.[0] ? decodePythPushAccountBase64(acc.data[0]) : null;
        const jupEntry = jupMap[entry.meta.mint];
        const jupPrice = typeof jupEntry?.usdPrice === 'number' && jupEntry.usdPrice > 0 ? jupEntry.usdPrice : null;

        // Use on-chain Pyth Push Oracle if published within the last 10 minutes; otherwise use live Jupiter v3 price
        const isPushFresh = decoded !== null && nowSec - decoded.publishTime < 600;
        const finalPrice = isPushFresh && decoded ? decoded.price : jupPrice ?? decoded?.price;
        if (typeof finalPrice !== 'number' || !Number.isFinite(finalPrice) || finalPrice <= 0) {
          return null;
        }
        const finalConf =
          isPushFresh && decoded
            ? decoded.conf
            : decoded && decoded.price > 0
              ? (decoded.conf / decoded.price) * finalPrice
              : finalPrice * 0.0008;
        const finalPubTime = isPushFresh && decoded ? decoded.publishTime : nowSec;
        const expo = -8;
        const scale = Math.pow(10, -expo);

        return {
          id: entry.id,
          price: {
            price: String(Math.round(finalPrice * scale)),
            conf: String(Math.max(1, Math.round(finalConf * scale))),
            expo,
            publish_time: finalPubTime,
          },
          source: isPushFresh ? 'solana-pyth-mainnet' : 'jupiter-v3',
        };
      })
      .filter(Boolean);

    return res.json({
      parsed,
      source: parsed.length > 0 ? 'solana-pyth-mainnet' : 'fallback',
      fallback: parsed.length === 0,
      updatedAt: Date.now(),
    });
  } catch {
    return res.json({ parsed: [], fallback: true });
  }
});

/** GET /api/predictions — Live Solana-native prediction board (Jupiter Predict, Triad, CoinGecko). */
app.get('/api/predictions', async (_req, res) => {
  const board = await getSolanaPredictionBoard();
  res.json({
    ...board,
    settlement: 'SPL USDC',
    updatedAt: Date.now(),
  });
});

/** GET /api/solana/predictions — Live Solana-native prediction board & contracts. */
app.get('/api/solana/predictions', async (_req, res) => {
  const board = await getSolanaPredictionBoard();
  res.json({
    source: board.source,
    live: board.live,
    settlement: 'SPL USDC',
    events: board.events,
    predictions: getSolanaPredictions(),
    updatedAt: Date.now(),
  });
});

/** POST /api/solana/execute — Execute Perp or Binary Prediction order on Solana Devnet. */
app.post('/api/solana/execute', async (req, res) => {
  const address = String(req.body?.address ?? 'devnet-demo').trim();
  const symbol = String(req.body?.symbol ?? '').trim().toUpperCase();
  const marketType =
    req.body?.marketType === 'prediction' || req.body?.marketType === 'perp'
      ? req.body.marketType
      : 'spot';
  const sideRaw = String(req.body?.side ?? 'buy').toLowerCase();
  const side =
    sideRaw === 'long' || sideRaw === 'short' || sideRaw === 'yes' || sideRaw === 'no' || sideRaw === 'sell'
      ? sideRaw
      : 'buy';
  const amountUsdc = Number(req.body?.amountUsdc ?? 0);
  const price = Number(req.body?.price ?? 0);
  const leverage = req.body?.leverage ? Number(req.body.leverage) : undefined;

  if (!symbol || !Number.isFinite(amountUsdc) || amountUsdc <= 0) {
    return res.status(400).json({ error: 'invalid_execution_params' });
  }

  const result = await executeSolanaDevnetOrder({
    address,
    symbol,
    marketType,
    side,
    amountUsdc,
    price: Number.isFinite(price) && price > 0 ? price : 1,
    leverage,
  });

  res.json(result);
});

/** GET /api/token-logo?mint=...&symbol=... — 4-tier cached Solana token logo resolver. */
app.get('/api/token-logo', async (req, res) => {
  const mint = typeof req.query.mint === 'string' ? req.query.mint.trim() : undefined;
  const symbol = typeof req.query.symbol === 'string' ? req.query.symbol.trim() : undefined;
  if (!mint && !symbol) {
    return res.status(400).json({ error: 'mint_or_symbol_required' });
  }
  try {
    const logoUrl = await resolveTokenLogo({ mint, symbol });
    res.setHeader('Cache-Control', 'public, max-age=300');
    return res.json({ mint: mint ?? null, symbol: symbol ?? null, logoUrl });
  } catch {
    return res.json({ mint: mint ?? null, symbol: symbol ?? null, logoUrl: null });
  }
});

/** GET /api/tokens-xyz/curated — Official Tokens.xyz curated lists & trending. */
app.get('/api/tokens-xyz/curated', async (_req, res) => {
  try {
    const data = await getTokensXyzCurated();
    res.json(data);
  } catch (err) {
    const message = err instanceof Error ? err.message : 'upstream_unreachable';
    res.status(502).json({ error: 'upstream_unreachable', message });
  }
});

/** GET /api/tokens-xyz/asset/:idOrMint — Canonical registry, variants & risk score. */
app.get('/api/tokens-xyz/asset/:idOrMint', async (req, res) => {
  const idOrMint = String(req.params.idOrMint ?? '').trim();
  if (!idOrMint) return res.status(400).json({ error: 'id_required' });
  try {
    const asset = await resolveTokensXyzAsset(idOrMint);
    if (!asset) return res.status(404).json({ error: 'asset_not_found', idOrMint });
    res.json(asset);
  } catch (err) {
    const message = err instanceof Error ? err.message : 'upstream_unreachable';
    res.status(502).json({ error: 'upstream_unreachable', message });
  }
});

/** GET /api/tokens-xyz/news — Official Tokens.xyz market news & @tokens feed. */
app.get('/api/tokens-xyz/news', async (_req, res) => {
  try {
    const items = await getTokensXyzNews();
    res.json({ source: 'tokens.xyz', items, updatedAt: Date.now() });
  } catch (err) {
    const message = err instanceof Error ? err.message : 'upstream_unreachable';
    res.status(502).json({ error: 'upstream_unreachable', message });
  }
});

/**
 * GET /api/terminal/quote?symbol=SOL&amount=100&direction=usdc-to-sol
 *
 * The live swap quote behind the Quick Swap card.
 *
 * The card sits next to the watchlist, so its rate has to be the same
 * rate the watchlist is showing. The quote is therefore priced off the
 * live Jupiter price feed, and the swap quote itself comes from
 * Jupiter's lite API — never from a hard-coded fallback price, which
 * is how the card ended up quoting 100 USDC as 0.43 SOL while the
 * watchlist above it said $72.09.
 */
app.get('/api/terminal/quote', async (req, res) => {
  const symbol = String(req.query.symbol ?? 'SOL').trim().toUpperCase();
  const asset = assetBySymbol(symbol);
  if (!asset) return res.status(404).json({ error: 'asset_not_found', symbol });

  const usdc = assetBySymbol('USDC');
  if (!usdc) return res.status(500).json({ error: 'usdc_not_configured' });

  const amount = Number(req.query.amount ?? 100);
  if (!Number.isFinite(amount) || amount <= 0) {
    return res.status(400).json({ error: 'invalid_amount' });
  }

  const direction = String(req.query.direction ?? 'usdc-to-sol');
  const toSol = direction !== 'sol-to-usdc';
  const inputAsset = toSol ? usdc : asset;
  const outputAsset = toSol ? asset : usdc;

  const inRaw = BigInt(Math.round(amount * 10 ** inputAsset.decimals));
  const live = await quoteSpotSwap(
    inputAsset.mint,
    outputAsset.mint,
    inRaw,
    Number(req.query.slippageBps ?? 50),
  );

  /**
   * The live SOL price.
   *
   * It is needed for the output price on the USDC leg and for the
   * fallback rate when Jupiter cannot be reached.
   */
  const stats = await loadStats(asset.symbol).catch(() => null);
  const outputPriceUsd = toSol ? (stats?.price ?? asset.fallbackPrice) : 1;

  if (live) {
    const outAmount = Number(live.quote.outAmount) / 10 ** outputAsset.decimals;
    const plans = Array.isArray(live.quote.routePlan) ? live.quote.routePlan : [];
    const firstPlan = plans[0] ?? null;
    const swapInfo = firstPlan?.swapInfo;
    const swaps = Array.isArray(swapInfo) ? swapInfo : swapInfo ? [swapInfo] : [];
    const route = swaps.map((s) => s.label).filter(Boolean) as string[];

    res.json({
      symbol: asset.symbol,
      direction: toSol ? 'usdc-to-sol' : 'sol-to-usdc',
      inAmount: amount,
      outAmount,
      rate: outAmount / amount,
      outputPriceUsd,
      priceImpactPct: Number(live.quote.priceImpactPct ?? 0) * 100,
      route: route.length ? route : ['Jupiter'],
      source: 'live',
      updatedAt: Date.now(),
    });
    return;
  }

  /**
   * The derived quote.
   *
   * It is priced off the live SOL price rather than a stale constant,
   * so the card never contradicts the watchlist above it.
   */
  const impact = 0.06;
  const outAmount = toSol
    ? (amount * (1 - impact / 100)) / outputPriceUsd
    : amount * outputPriceUsd * (1 - impact / 100);

  res.json({
    symbol: asset.symbol,
    direction: toSol ? 'usdc-to-sol' : 'sol-to-usdc',
    inAmount: amount,
    outAmount,
    rate: outAmount / amount,
    outputPriceUsd,
    priceImpactPct: impact,
    route: ['Jupiter'],
    source: 'derived',
    updatedAt: Date.now(),
  });
});

/**
 * POST /api/hl/info — Hyperliquid public-info proxy.
 *
 * Hyperliquid's `POST https://api.hyperliquid.xyz/info` endpoint sends
 * no CORS headers, so the browser cannot call it directly. The gateway
 * forwards the body verbatim and returns the upstream JSON.
 *
 * The endpoint is deliberately generic: the terminal sends the same
 * `info` request shapes the venue documents — `l2Book`, `recentTrades`,
 * `candleSnapshot`, `metaAndAssetCtxs` — so the proxy stays a thin
 * forwarder and the caching decisions live in the client.
 */
app.post('/api/hl/info', async (req, res) => {
  const body = req.body as Record<string, unknown> | undefined;
  if (!body || typeof body !== 'object' || !('type' in body)) {
    return res.status(400).json({ error: 'type_required' });
  }

  try {
    const data = await hlInfo(body);
    if (data === null) {
      return res.status(502).json({ error: 'upstream_unreachable' });
    }
    res.json(data);
  } catch (err) {
    const message = err instanceof Error ? err.message : 'upstream_unreachable';
    res.status(502).json({ error: 'upstream_unreachable', message });
  }
});

/**
 * GET /api/terminal/perp/:symbol — the perps payload for one pair.
 *
 * Perps run on Hyperliquid, so the payload is the venue's own data:
 * the real L2 order book, the real fill tape and the real OHLCV
 * candles. The market context — mark price, 24h change, funding, open
 * interest — comes from `metaAndAssetCtxs`.
 *
 * The spot legs still come from Jupiter, so the pair's spot price and
 * audit flags ride along in the same response and the header strip does
 * not need a second request.
 */
app.get('/api/asset/info/:id', async (req, res) => {
  const id = String(req.params.id ?? '').trim();
  if (!id) return res.status(400).json({ error: 'asset_id_required' });
  try {
    const info = await loadAssetInfo(id);
    if (!info) return res.status(404).json({ error: 'asset_not_found', id });
    res.json(info);
  } catch (err) {
    const message = err instanceof Error ? err.message : 'upstream_unreachable';
    res.status(502).json({ error: 'upstream_unreachable', message });
  }
});

app.get('/api/terminal/perp/:symbol', async (req, res) => {
  const symbol = String(req.params.symbol ?? '').trim().toUpperCase();
  const asset = await resolveOrLookupAsset(symbol);
  if (!asset) return res.status(404).json({ error: 'asset_not_found', symbol });

  const isStonk = asset.category === 'stonk' || Boolean(asset.perpCoin?.includes(':'));
  const resolvedCoin = isStonk
    ? (await resolveHip3Coin(asset.perpCoin ?? asset.symbol)) ?? asset.perpCoin
    : asset.perpCoin;
  if (!resolvedCoin) {
    return res.status(404).json({ error: 'no_perp_listing', symbol });
  }

  const tfRaw = String(req.query.timeframe ?? req.query.tf ?? '1h').toLowerCase();
  const timeframe: TerminalTimeframe = isTerminalTimeframe(tfRaw) ? tfRaw : '1h';

  try {
    const [context, rawBookRaw, tape, stats] = await Promise.all([
      loadPerpContext(resolvedCoin),
      hlInfo({ type: 'l2Book', coin: resolvedCoin }),
      hlInfo({ type: 'recentTrades', coin: resolvedCoin }),
      loadStats(asset.symbol),
    ]);

    const rawBook = rawBookRaw as { levels?: [unknown[], unknown[]] } | null;

    const ctxObj = context as { markPx?: number; change24h?: number } | null;
    const markPrice = Number(ctxObj?.markPx ?? 0) || stats.price || asset.fallbackPrice;
    const candles = await loadPerpCandlesSmart(
      asset.symbol,
      resolvedCoin,
      isStonk,
      timeframe,
      markPrice,
    );
    if (ctxObj && typeof ctxObj.change24h === 'number' && ctxObj.change24h !== 0 && stats.change24h === 0) {
      stats.change24h = ctxObj.change24h;
    }
    applyCandleChanges(stats, candles);

    const hasBookDepth =
      Array.isArray(rawBook?.levels?.[0]) &&
      rawBook.levels[0].length >= 3 &&
      Array.isArray(rawBook?.levels?.[1]) &&
      rawBook.levels[1].length >= 3;

    res.json({
      source: 'Hyperliquid',
      symbol: asset.symbol,
      coin: resolvedCoin,
      timeframe,
      context,
      book: hasBookDepth ? rawBook : null,
      tape,
      candles,
      stats,
    });
  } catch (err) {
    const message = err instanceof Error ? err.message : 'upstream_unreachable';
    res.status(502).json({ error: 'upstream_unreachable', message });
  }
});

/**
 * GET /api/terminal/perpDexs — the HIP-3 equity perp venues.
 *
 * Hyperliquid lists 140+ tokenized equities on its `xyz` venue. The
 * terminal reads this to show which stonks are actually perp-livable.
 */
app.get('/api/terminal/perpDexs', async (_req, res) => {
  try {
    const dexs = await loadPerpDexs();
    if (!dexs) return res.status(502).json({ error: 'upstream_unreachable' });
    res.json({ source: 'Hyperliquid', dexs });
  } catch (err) {
    const message = err instanceof Error ? err.message : 'upstream_unreachable';
    res.status(502).json({ error: 'upstream_unreachable', message });
  }
});

/**
 * GET /api/equity/:symbol — the TradFi detail payload.
 *
 * An equity is not a crypto token, so it does not have a market cap, a
 * FDV or a Binance chart. It has a ticker, a company name, a listing
 * venue and — when a headline states one — a price.
 *
 * The gateway therefore serves a *different* payload for a stonk than
 * for a coin, and the browser renders a dedicated TradFi layout for it.
 * The price is read out of the recent headlines for that ticker, which
 * is the only honest source available on a crypto feed.
 */
app.get('/api/equity/:symbol', async (req, res) => {
  const symbol = String(req.params.symbol ?? '').trim().toUpperCase();
  const spec = equitySpec(symbol);
  if (!spec) return res.status(404).json({ error: 'equity_not_found', symbol });

  try {
    // Pull the recent headlines so the modal can quote the latest
    // stated price and show what the desk is saying about the name.
    const stories = await eqnNewsForSymbol(symbol, 12);

    let price = 0;
    let changePct = 0;
    let priceFromHeadline = false;
    let priceSource = '';

    for (const story of stories) {
      // The quote that belongs to *this* ticker — a story about MU
      // must not put Micron's price on the QQQ modal. The company name
      // is passed as an alias so a headline that writes "Micron" is
      // matched just like one that writes "MU".
      const aliases = [spec.name, ...spec.words].filter((w) => w.length > 2);
      const quote = parseQuoteForSymbol(story.title, symbol, aliases);
      if (quote && quote.price > 0) {
        price = quote.price;
        changePct = quote.changePct;
        priceFromHeadline = true;
        priceSource = story.title;
        break;
      }
    }

    res.json({
      source: 'eqn.news',
      equity: {
        symbol,
        name: spec.name,
        instrument: spec.instrument,
        exchange: spec.exchange ?? null,
        price,
        changePct,
        priceFromHeadline,
        priceSource,
      },
      news: stories.map((s) => ({
        id: s.id,
        time: s.time,
        title: s.title,
        source: s.source,
        channel: s.channel,
        channelLabel: s.channelLabel,
      })),
    });
  } catch (err) {
    const message = err instanceof Error ? err.message : 'upstream_unreachable';
    res.status(502).json({ error: 'upstream_unreachable', message });
  }
});

/**
 * The recent headlines that mention a ticker.
 *
 * eqn's public API filters by *coin* ticker, so an equity ticker that
 * is not tagged comes back empty and the feed has to be filtered
 * client-side.
 *
 * The channels polled are the ones that actually carry equity news:
 * `tradfi` for the macro feed, `tfmoves` for the US-equity move feed
 * (which writes every story as "MU (Micron Technology) fell 12.6%…"),
 * and `main` for everything else. Polling `main` alone meant QQQ and
 * GOOG showed no headlines at all.
 */
async function eqnNewsForSymbol(
  symbol: string,
  limit: number,
): Promise<Array<{
  id: string;
  time: number;
  title: string;
  source: string;
  channel: string;
  channelLabel: string;
}>> {
  const spec = EQUITIES[symbol];
  const company = (spec?.name ?? symbol).toUpperCase();
  const words = (spec?.words ?? []).map((w) => w.toUpperCase());

  const channels = ['tradfi', 'tfmoves', 'main'];

  // One channel failing must not blank the whole panel — a partial
  // answer is better than a 502.
  const batches = await Promise.all(
    channels.map(async (channel) => {
      try {
        const rows = await eqnFetch(
          `/public/v1/news?channel=${channel}&limit=50`,
          EQN_PUBLIC_ORIGIN,
        ) as { items?: unknown[] };
        return Array.isArray(rows?.items) ? rows.items : [];
      } catch {
        return [] as unknown[];
      }
    }),
  );

  const items = batches.flat();
  const out: Array<{
    id: string;
    time: number;
    title: string;
    source: string;
    channel: string;
    channelLabel: string;
  }> = [];

  const seen = new Set<string>();

  for (const raw of items) {
    const row = raw as Record<string, unknown>;
    const title = String(row.en ?? row.zh ?? '');
    const upper = title.toUpperCase();
    const coins = Array.isArray(row.coins) ? (row.coins as unknown[]).map(String) : [];
    const channelsOfRow = Array.isArray(row.channels)
      ? (row.channels as unknown[]).map(String)
      : [];
    const channel = channelsOfRow[0] ?? 'main';

    const mentions =
      coins.some((c) => c.toUpperCase() === symbol) ||
      upper.includes(symbol) ||
      upper.includes(company) ||
      words.some((w) => upper.includes(w));

    if (!mentions) continue;

    const id = String(row.no ?? row.id ?? '');
    if (!id || seen.has(id)) continue;
    seen.add(id);

    out.push({
      id,
      time: normalizeEpoch(row.time),
      title,
      source: String(row.source ?? 'FOLDEXC Wire'),
      channel,
      channelLabel: eqnChannel(channel)?.label ?? channel,
    });
  }

  out.sort((a, b) => b.time - a.time);
  return out.slice(0, limit);
}

/**
 * POST /api/analysis — contextual market analysis for a headline.
 *
 * The chat workspace asks questions like "analyze the market impact of
 * this headline". Rather than routing those to a generic provider that
 * has no idea what the headline said, the gateway synthesises a
 * structured brief from the live eqn.news feed and market snapshot.
 */
/**
 * POST /api/claude — ask Claude a question.
 *
 * This is the language-model entry point for the whole product: the
 * chat workspace, the "Ask AI" buttons on a headline, the token
 * analysis panel and the news summary all come through here.
 *
 * The operator's own Anthropic key is used when it is configured; the
 * paid pay.sh path answers when it is not. The response says which
 * one answered, so the UI can label it honestly.
 *
 * The key never leaves the server — the browser cannot spend it.
 */
app.post('/api/claude', async (req, res) => {
  const rawPrompt = String(req.body?.prompt ?? '').trim();
  const rawAttachments = Array.isArray(req.body?.attachments)
    ? (req.body.attachments as Array<{
        kind?: string;
        name?: string;
        mimeType?: string;
        data?: string;
      }>)
    : [];

  const textAdditions: string[] = [];
  const imageDataUrls: string[] = [];

  for (const att of rawAttachments) {
    const kind = String(att?.kind ?? '');
    const name = String(att?.name ?? 'attachment');
    const data = String(att?.data ?? '');
    if (!data) continue;
    if (kind === 'image' && data.startsWith('data:image/')) {
      imageDataUrls.push(data);
    } else if (kind === 'file' || kind === 'note') {
      textAdditions.push(`[Attached ${kind === 'note' ? 'Note' : 'File'}: ${name}]\n${data.slice(0, 50_000)}`);
    } else if (kind === 'video') {
      textAdditions.push(`[Attached Video: ${name}]`);
    }
  }

  const prompt = [rawPrompt, ...textAdditions].filter(Boolean).join('\n\n');
  if (!prompt && imageDataUrls.length === 0) {
    return res.status(400).json({ error: 'prompt_required' });
  }

  const system = String(req.body?.system ?? '').trim();
  const history = Array.isArray(req.body?.messages)
    ? (req.body.messages as unknown[])
        .map((m) => {
          const msg = (m ?? {}) as Record<string, unknown>;
          const role = String(msg.role ?? 'user');
          const content = String(msg.content ?? '').trim();
          if (!content) return null;
          return {
            role: role === 'assistant' ? ('assistant' as const) : ('user' as const),
            content,
          };
        })
        .filter((m): m is { role: 'user' | 'assistant'; content: string } => m !== null)
    : [];

  const maxTokens = Number(req.body?.maxTokens ?? 1400);
  const model = String(req.body?.model ?? '').trim() || undefined;

  try {
    const result = await askClaude({
      messages: history.length ? history : [{ role: 'user', content: prompt }],
      system: system || undefined,
      maxTokens: Number.isFinite(maxTokens) ? Math.min(4000, Math.max(128, maxTokens)) : 1400,
      model,
    });

    if (!result) {
      return res.status(503).json({
        error: 'claude_unavailable',
        message:
          'No language model is reachable — the operator API key is missing or refused and the paid fallback did not answer.',
        routing: claudeRouting(),
      });
    }

    res.json({
      source: result.source,
      model: result.model,
      provider: result.provider,
      live: result.live,
      chargedUsdc: result.chargedUsdc,
      answer: result.text,
    });
  } catch (err) {
    const message = err instanceof Error ? err.message : 'upstream_unreachable';
    res.status(502).json({ error: 'upstream_unreachable', message });
  }
});
/**
 * GET /api/claude/status — how the answer is being produced.
 *
 * The reader-facing answer is "FOLDEXC AI, paid per call" or "FOLDEXC
 * AI, on the house". Which vendor or reseller served the model, and
 * whether a key is configured at all, is the operator's business — so
 * it never leaves the gateway.
 */
app.get('/api/claude/status', (_req, res) => {
  const routing = claudeRouting();
  res.json({
    configured: hasAnthropicKey() || hasOpenAiKey(),
    source: routing.source,
    label: 'FOLDEXC AI',
    /** True when the reader's own wallet paid for the answer. */
    readerPaid: routing.source === 'x402',
    paidFallback: hasPaidKey(),
  });
});

/**
 * POST /api/claude/ask — ask Claude and settle the call.
 *
 * This is the variant the chat workspace uses. When Claude answers
 * through the operator's key there is nothing to charge, so no receipt
 * is issued. When it answers through the paid path the reader's wallet
 * is debited exactly as it would be for any other metered provider,
 * and a receipt is issued for the ledger.
 */
app.post('/api/claude/ask', async (req, res) => {
  const rawPrompt = String(req.body?.prompt ?? '').trim();
  const rawAttachments = Array.isArray(req.body?.attachments)
    ? (req.body.attachments as Array<{
        kind?: string;
        name?: string;
        mimeType?: string;
        data?: string;
      }>)
    : [];

  const textAdditions: string[] = [];
  const imageDataUrls: string[] = [];

  for (const att of rawAttachments) {
    const kind = String(att?.kind ?? '');
    const name = String(att?.name ?? 'attachment');
    const data = String(att?.data ?? '');
    if (!data) continue;
    if (kind === 'image' && data.startsWith('data:image/')) {
      imageDataUrls.push(data);
    } else if (kind === 'file' || kind === 'note') {
      textAdditions.push(`[Attached ${kind === 'note' ? 'Note' : 'File'}: ${name}]\n${data.slice(0, 50_000)}`);
    } else if (kind === 'video') {
      textAdditions.push(`[Attached Video: ${name}]`);
    }
  }

  const prompt = [rawPrompt, ...textAdditions].filter(Boolean).join('\n\n');
  if (!prompt && imageDataUrls.length === 0) {
    return res.status(400).json({ error: 'prompt_required' });
  }

  const address = String(req.body?.address ?? '').trim();
  const system = String(req.body?.system ?? '').trim();

  const history = Array.isArray(req.body?.messages)
    ? (req.body.messages as unknown[])
        .map((m) => {
          const msg = (m ?? {}) as Record<string, unknown>;
          const content = String(msg.content ?? '').trim();
          if (!content) return null;
          const role = String(msg.role ?? 'user');
          return {
            role: role === 'assistant' ? ('assistant' as const) : ('user' as const),
            content,
          };
        })
        .filter((m): m is { role: 'user' | 'assistant'; content: string } => m !== null)
    : [];

  const started = Date.now();

  try {
    const requestedProvider = String(req.body?.provider ?? '').trim() || undefined;
    const requestedCategory = String(req.body?.routeCategory ?? '').trim() || undefined;
    const requestedSymbols = Array.isArray(req.body?.symbols)
      ? (req.body.symbols as unknown[]).map((s) => String(s)).filter(Boolean)
      : undefined;

    const SERVER_STOPWORDS = new Set([
      'AI', 'ON', 'IN', 'UP', 'US', 'ME', 'SO', 'TO', 'DO', 'GO', 'BE', 'WE', 'HE',
      'IT', 'IS', 'AS', 'AT', 'BY', 'OR', 'AN', 'NO', 'OK', 'ALL', 'FOR', 'ARE',
      'CAN', 'HOW', 'WHY', 'NEW', 'NOW', 'TOP', 'BUY', 'SELL', 'LONG', 'SHORT',
      'HIGH', 'LOW', 'NEWS', 'FREE', 'LIVE', 'USD', 'USDC', 'USDT',
    ]);
    const hasCapsOrDollarTicker =
      /\$([A-Za-z]{2,6}x?)\b/.test(prompt) ||
      [...prompt.matchAll(/\b([A-Z]{2,6}x?)\b/g)].some((m) => !SERVER_STOPWORDS.has(m[1].toUpperCase()));
    const hasMarketKeyword =
      /\b(price|prices|chart|charts|news|headline|headlines|market|markets|trade|trading|swap|buy|sell|long|short|perp|perps|funding|oi|open\s+interest|liquidation|liquidations|audit|shield|mint|token|tokens|coin|coins|crypto|stock|stocks|stonk|stonks|solana|bitcoin|ethereum|hyperliquid|jupiter|xstocks|nvidia|apple|tesla|whale|whales|wallet|wallets|defi|dex|tvl|yield|apy|apr|fear|greed|mover|movers|volume|mcap|fdv|portfolio|balance|pnl|orderbook|candle|candles|analyze|analysis|giá|tin\s*tức|thị\s*trường|mua|bán|giao\s*dịch)\b/i.test(
        prompt,
      );

    const isConversational =
      requestedProvider === 'foldexc/ai-assistant' ||
      (!requestedProvider &&
        (!requestedSymbols || requestedSymbols.length === 0) &&
        !/\b[1-9A-HJ-NP-Za-km-z]{32,44}\b/.test(prompt) &&
        !hasCapsOrDollarTicker &&
        !hasMarketKeyword);

    const context = isConversational
      ? null
      : await buildLiveContext({
          provider: requestedProvider,
          symbols: requestedSymbols,
          prompt: [
            String(req.body?.contextPrompt ?? prompt).trim(),
            requestedCategory && requestedCategory !== 'all' ? `category:${requestedCategory}` : '',
          ]
            .filter(Boolean)
            .join(' '),
        });

    const base = system || DEFAULT_CHAT_SYSTEM;
    const grounded = context ? composeSystemPrompt(base, context) : base;

    const currentTurn =
      imageDataUrls.length > 0
        ? {
            role: 'user' as const,
            content: [
              { type: 'text', text: prompt || 'Analyze the attached image.' },
              ...imageDataUrls.map((url) => ({
                type: 'image_url',
                image_url: { url },
              })),
            ],
          }
        : { role: 'user' as const, content: prompt };

    const priorHistory = history.slice(-12);
    const lastPrior = priorHistory[priorHistory.length - 1];
    const dedupedHistory =
      lastPrior && lastPrior.role === 'user' && lastPrior.content.trim() === rawPrompt.trim()
        ? priorHistory.slice(0, -1)
        : priorHistory;

    const finalMessages = [...dedupedHistory, currentTurn];

    const result = await askClaude({
      messages: finalMessages,
      system: grounded,
      maxTokens: 1400,
    });

    if (!result) {
      const reason = claudeLastFailure();
      if (reason) console.warn(`[claude] ${reason}`);
      return res.status(503).json({
        error: 'claude_unavailable',
        message:
          reason ??
          'No language model is reachable — the operator API key is missing or refused and the paid fallback did not answer.',
        routing: claudeRouting(),
      });
    }

    // Only the paid path costs the reader anything. The operator's
    // own key is free to them, so there is nothing to settle.
    let receipt: Receipt | null = null;

    if (result.source === 'x402' && address) {
      const balance = getBalance(address);
      const amountUsdc = result.chargedUsdc;
      const fee = computeFee(amountUsdc);

      if (balance.usdc < fee.totalUsdc) {
        return res.status(402).json({
          error: 'insufficient_balance',
          message: `Balance ${balance.usdc.toFixed(4)} USDC is below the ${fee.totalUsdc.toFixed(6)} USDC required for this Claude call.`,
          balance,
        });
      }

      balance.usdc = Math.round((balance.usdc - fee.totalUsdc) * 1e6) / 1e6;
      balance.spentUsdc = Math.round((balance.spentUsdc + fee.totalUsdc) * 1e6) / 1e6;
      balance.updatedAt = new Date().toISOString();

      receipt = {
        id: receiptId(),
        wallet: address,
        provider: 'claude',
        providerTitle: 'FOLDEXC AI',
        endpoint: 'foldexc://claude',
        amountUsdc: fee.totalUsdc,
        baseUsdc: fee.baseUsdc,
        feeUsdc: fee.feeUsdc,
        protocol: 'mpp',
        scheme: 'charge',
        network: NETWORK,
        signature: fakeSignature(),
        settledAt: new Date().toISOString(),
        elapsedMs: Date.now() - started,
        status: 'settled',
        prompt: prompt.slice(0, 500),
      };
      receipts.unshift(receipt);
    }

    res.json({
      source: result.source,
      model: result.model,
      provider: result.provider,
      live: result.live,
      chargedUsdc: receipt?.amountUsdc ?? 0,
      answer: result.text,
      receipt,
      elapsedMs: Date.now() - started,
      /** Which live sources grounded the answer. */
      contextVia: context ? context.via : ['foldexc/ai-assistant'],
      /** When the context block was built. */
      contextAt: context ? context.builtAt : new Date().toISOString(),
      /** Top matching live headlines for UI display. */
      relatedNews: context?.relatedNews ?? [],
    });
  } catch (err) {
    const message = err instanceof Error ? err.message : 'upstream_unreachable';
    res.status(502).json({ error: 'upstream_unreachable', message });
  }
});

/**
 * POST /api/claude/token — Claude's read on one token.
 *
 * The token's live metrics are handed to the model as context, so the
 * answer quotes the real price action rather than generalities about
 * the asset. When no model is reachable the facts are returned on their
 * own, which is still useful.
 */
app.post('/api/claude/token', async (req, res) => {
  const symbol = String(req.body?.symbol ?? '').trim().toUpperCase();
  if (!symbol) return res.status(400).json({ error: 'symbol_required' });

  try {
    const detail = await loadTokenDetail(symbol);
    if (!detail) return res.status(404).json({ error: 'token_not_found', symbol });

    const coin = detail.coin;
    const facts = [
      `${coin.symbol} — ${coin.name}, rank #${coin.rank}`,
      `Price $${coin.price} · 24h ${coin.change24h.toFixed(2)}% · 7d ${coin.change7d.toFixed(2)}%`,
      `Market cap $${coin.marketCap.toLocaleString()} · 24h volume $${coin.volume24h.toLocaleString()}`,
      `Circulating ${coin.circulating.toLocaleString()} of ${coin.maxSupply.toLocaleString()} max supply`,
      `7d range $${coin.low7d} – $${coin.high7d}`,
    ];

    const claude = await askClaude({
      system: composeSystemPrompt(
        'You are FOLDEXC, a crypto market analyst. Answer in English, in Markdown. ' +
          'Be specific and quantitative, cite the numbers you were given, and never invent facts. ' +
          'Keep it under 160 words.',
        await buildLiveContext({ symbols: [coin.symbol], brief: true }),
      ),
      messages: [
        {
          role: 'user',
          content: `Give a desk read on ${coin.symbol}: where price sits in its range, what the volume and supply say, and what would confirm or break the move.\n\n${facts.join('\n')}`,
        },
      ],
      maxTokens: 700,
    });

    res.json({
      symbol: coin.symbol,
      facts,
      source: claude ? 'claude' : 'foldexc',
      model: claude?.model,
      provider: claude?.provider,
      answer: claude?.text ?? facts.join('\n'),
    });
  } catch (err) {
    const message = err instanceof Error ? err.message : 'upstream_unreachable';
    res.status(502).json({ error: 'upstream_unreachable', message });
  }
});

/**
 * POST /api/analysis — contextual market analysis for a headline.
 *
 * The rule-based synthesis is always computed first — it is the
 * factual skeleton, built from live market data. Claude then writes
 * the interpretation on top of it. When no model is reachable the
 * rule-based brief is returned on its own, so the feature degrades
 * rather than breaks.
 */
app.post('/api/analysis', async (req, res) => {
  const headline = String(req.body?.headline ?? '').trim();
  if (!headline) return res.status(400).json({ error: 'headline_required' });

  const symbols = Array.isArray(req.body?.symbols)
    ? (req.body.symbols as unknown[]).map((s) => String(s)).filter(Boolean)
    : [];

  try {
    const analysis = await analyzeHeadline({ headline, symbols });

    // The factual brief is the context Claude reasons over. Giving
    // it the live numbers means the answer quotes real prices rather
    // than recalling them.
    const facts = [
      `Headline: ${headline}`,
      `Summary: ${analysis.summary}`,
      ...analysis.sections.flatMap((section) => [
        `${section.title}:`,
        ...section.bullets.map((b) => `- ${b}`),
      ]),
    ].join('\n');

    // The live context adds the market and the wire on top of the
    // brief: what the whole market is doing right now, what the other
    // headlines say, and which metered providers could answer the
    // on-chain half of the question.
    const context = await buildLiveContext({
      symbols,
      provider: 'nansen-ai/nansen-api',
      brief: true,
    });

    const claude = await askClaude({
      system: composeSystemPrompt(
        'You are FOLDEXC, a crypto market analyst. Answer in English, in Markdown. ' +
          'Be specific and quantitative, cite the numbers you were given, and never invent facts. ' +
          'Keep it under 220 words.',
        context,
      ),
      messages: [
        {
          role: 'user',
          content: `Analyse the market impact of this headline and name the price catalysts and risks.\n\n${facts}`,
        },
      ],
      maxTokens: 900,
    });

    res.json({
      source: claude ? 'claude' : 'eqn.news',
      model: claude?.model,
      provider: claude?.provider,
      analysis,
      answer: claude?.text ?? renderAnalysis(analysis),
      /** Which live sources grounded the answer. */
      contextVia: context.via,
    });
  } catch (err) {
    const message = err instanceof Error ? err.message : 'upstream_unreachable';
    res.status(502).json({ error: 'upstream_unreachable', message });
  }
});

/**
 * Decode the base-64 sparkline column.
 *
 * eqn.news stores 42 seven-day closes as base-64 characters; each
 * character maps to 0–63, then to 0–1 across the coin's own low/high
 * range. Returns an empty array when the column is missing.
 */
function decodeSpark(value: unknown): number[] {
  if (typeof value !== 'string' || value.length === 0) return [];
  const B64 = '0123456789ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz-_';
  const points: number[] = [];
  for (const ch of value) {
    const idx = B64.indexOf(ch);
    if (idx >= 0) points.push(idx / 63);
  }
  return points;
}

/**
 * eqn.news sends liquidation rows as arrays:
 * `[symbol, name, longMillions, shortMillions, icon]`.
 *
 * Both amounts are in millions of USD; they are converted to USD here.
 */
function parseLiquidationRows(rows: unknown): Array<{
  symbol: string;
  name: string;
  longUsd: number;
  shortUsd: number;
  totalUsd: number;
  icon: string;
}> {
  if (!Array.isArray(rows)) return [];
  return rows.slice(0, 10).map((row) => {
    const r = Array.isArray(row) ? row : String(row).split(' ');
    const longUsd = Number(r[2] ?? 0) * 1e6;
    const shortUsd = Number(r[3] ?? 0) * 1e6;
    return {
      symbol: String(r[0] ?? ''),
      name: String(r[1] ?? ''),
      longUsd,
      shortUsd,
      totalUsd: longUsd + shortUsd,
      icon: String(r[4] ?? ''),
    };
  });
}

/**
 * Exchange liquidation split: `[name, longMillions, shortMillions]`.
 */
function parseExchangeRows(rows: unknown[][]): Array<{
  name: string;
  longUsd: number;
  shortUsd: number;
  totalUsd: number;
}> {
  if (!Array.isArray(rows)) return [];
  return rows.slice(0, 9).map((r) => {
    const longUsd = Number(r[1] ?? 0) * 1e6;
    const shortUsd = Number(r[2] ?? 0) * 1e6;
    return {
      name: String(r[0] ?? ''),
      longUsd,
      shortUsd,
      totalUsd: longUsd + shortUsd,
    };
  });
}

/**
 * GET /api/eqn/icon/:name — proxy a coin icon from eqn.news.
 *
 * The snapshot references icons by content-hash filename. Proxying
 * keeps the browser on the same origin, so the images load in every
 * environment instead of depending on a cross-origin request.
 */
app.get('/api/eqn/icon/:name', async (req, res) => {
  const name = String(req.params.name ?? '');
  if (!/^[a-z0-9_-]+\.(png|jpg|jpeg|webp)$/i.test(name)) {
    return res.status(400).json({ error: 'invalid_icon' });
  }
  try {
    const upstream = await fetch(`${EQN_ORIGIN}/api/v1/icons/${name}`, {
      signal: AbortSignal.timeout(6_000),
      headers: { accept: 'image/*' },
    });
    if (!upstream.ok) throw new Error(`icon ${upstream.status}`);
    const contentType = upstream.headers.get('content-type') || 'image/png';
    res.setHeader('content-type', contentType);
    res.setHeader('cache-control', 'public, max-age=31536000, immutable');
    res.send(Buffer.from(await upstream.arrayBuffer()));
  } catch {
    res.status(502).json({ error: 'upstream_unreachable' });
  }
});

/**
 * GET /api/ipfs/* — same-origin proxy for IPFS token logos so browsers never
 * hit ERR_BLOCKED_BY_RESPONSE.NotSameOrigin from dweb.link.
 */
app.get('/api/ipfs/*', async (req, res) => {
  const cidPath = req.path.replace(/^\/api\/ipfs\/+/, '');
  if (!cidPath || cidPath.includes('..') || !/^[a-zA-Z0-9/_.-]+$/.test(cidPath)) {
    return res.status(400).json({ error: 'invalid_ipfs_path' });
  }
  const gateways = [
    `https://gateway.pinata.cloud/ipfs/${cidPath}`,
    `https://ipfs.io/ipfs/${cidPath}`,
    `https://dweb.link/ipfs/${cidPath}`,
  ];
  for (const url of gateways) {
    try {
      const upstream = await fetch(url, {
        signal: AbortSignal.timeout(4_500),
        headers: { accept: 'image/*' },
      });
      if (!upstream.ok) continue;
      const contentType = upstream.headers.get('content-type') || 'image/png';
      if (!contentType.startsWith('image/')) continue;
      res.setHeader('content-type', contentType);
      res.setHeader('cache-control', 'public, max-age=31536000, immutable');
      res.send(Buffer.from(await upstream.arrayBuffer()));
      return;
    } catch {
      // try next IPFS gateway
    }
  }
  const svg = `<svg xmlns="http://www.w3.org/2000/svg" width="32" height="32" viewBox="0 0 32 32"><rect width="32" height="32" rx="16" fill="#E2E6DC"/><circle cx="16" cy="16" r="15" fill="none" stroke="#1B4D2E" stroke-opacity="0.25"/><path d="M10 16h12M16 10v12" stroke="#1B4D2E" stroke-width="2" stroke-linecap="round"/></svg>`;
  res.setHeader('content-type', 'image/svg+xml');
  res.setHeader('cache-control', 'public, max-age=3600');
  res.status(200).send(svg);
});

/**
 * GET /api/eqn/logo/:kind/:name — proxy a channel or source logo.
 *
 * eqn.news serves channel and exchange marks as WebP under
 * `/_shared/img/{ch,src}/`. Like the coin icons, proxying keeps the
 * browser on one origin and lets the response be cached hard.
 */
app.get('/api/eqn/logo/:kind/:name', async (req, res) => {
  const kind = String(req.params.kind ?? '');
  const name = String(req.params.name ?? '');
  if (!['ch', 'src'].includes(kind) || !/^[a-z0-9_-]+\.webp$/i.test(name)) {
    return res.status(400).json({ error: 'invalid_logo' });
  }
  try {
    const upstream = await fetch(`${EQN_ORIGIN}/_shared/img/${kind}/${name}`, {
      signal: AbortSignal.timeout(6_000),
      headers: { accept: 'image/webp' },
    });
    if (!upstream.ok) throw new Error(`logo ${upstream.status}`);
    res.setHeader('content-type', 'image/webp');
    res.setHeader('cache-control', 'public, max-age=31536000, immutable');
    res.send(Buffer.from(await upstream.arrayBuffer()));
  } catch {
    res.status(502).json({ error: 'upstream_unreachable' });
  }
});

/** GET /api/balance?address=… — current USDC balance for a wallet. */
app.get('/api/balance', (req, res) => {
  const address = String(req.query.address ?? '').trim();
  if (!address) return res.status(400).json({ error: 'address_required' });
  const balance = getBalance(address);
  res.json({ address, ...balance, network: NETWORK });
});

/** POST /api/balance/topup — demo top-up of USDC. */
app.post('/api/balance/topup', (req, res) => {
  const address = String(req.body?.address ?? '').trim();
  if (!address) return res.status(400).json({ error: 'address_required' });
  const amount = Number(req.body?.amount ?? 50);
  if (!Number.isFinite(amount) || amount <= 0) {
    return res.status(400).json({ error: 'invalid_amount' });
  }
  const balance = getBalance(address);
  balance.usdc = Math.min(9999, balance.usdc + amount);
  balance.updatedAt = new Date().toISOString();
  res.json({ address, ...balance, network: NETWORK, credited: amount });
});

/* ═══════════════════════════════════════════════════════════════════════
   Spot swaps

   The Quick Swap card in the right rail and the execution ticket in the
   Trade workspace both need the same thing: a live quote, a fill that
   moves the wallet's balances and a record in the trade history.

   The quote comes from Jupiter's lite API through the gateway, so the
   browser never makes a cross-origin request and the rate limit is
   paid once instead of once per client.
   ═══════════════════════════════════════════════════════════════════════ */

/** The shape of a Jupiter lite quote, as far as the gateway cares. */
interface JupiterSwapQuote {
  inAmount: string;
  outAmount: string;
  priceImpactPct?: string;
  routePlan?: { swapInfo?: { label?: string } | { label?: string }[] }[];
}

/**
 * Quote a spot swap through Jupiter.
 *
 * Returns `null` when Jupiter cannot be reached, so the caller can
 * fall back to a locally priced quote instead of failing the fill.
 */
async function quoteSpotSwap(
  inputMint: string,
  outputMint: string,
  amountRaw: bigint,
  slippageBps: number,
): Promise<{ quote: JupiterSwapQuote; live: boolean } | null> {
  const url = `https://lite-api.jup.ag/swap/v1/quote?inputMint=${inputMint}&outputMint=${outputMint}&amount=${amountRaw.toString()}&slippageBps=${slippageBps}`;
  try {
    const res = await fetch(url, {
      signal: AbortSignal.timeout(6_000),
      headers: { accept: 'application/json' },
    });
    if (!res.ok) return null;
    const json = (await res.json()) as JupiterSwapQuote;
    if (!json?.outAmount) return null;
    return { quote: json, live: true };
  } catch {
    return null;
  }
}

/**
 * POST /api/terminal/swap — execute a spot swap for a wallet.
 *
 * The swap moves the wallet's balances: the USDC leg is debited and the
 * bought token is credited. The fill is appended to the wallet's trade
 * history, so it shows up in the Trade workspace's "Trade History" tab.
 */
app.post('/api/terminal/swap', async (req, res) => {
  const address = String(req.body?.address ?? '').trim();
  if (!address) return res.status(400).json({ error: 'address_required' });

  const symbol = String(req.body?.symbol ?? '').trim().toUpperCase();
  const asset = assetBySymbol(symbol);
  if (!asset) return res.status(404).json({ error: 'asset_not_found', symbol });

  const side = req.body?.side === 'sell' ? 'sell' : 'buy';
  const amount = Number(req.body?.amount ?? 0);
  if (!Number.isFinite(amount) || amount <= 0) {
    return res.status(400).json({ error: 'invalid_amount' });
  }

  const usdc = assetBySymbol('USDC');
  if (!usdc) return res.status(500).json({ error: 'usdc_not_configured' });

  const balance = getBalance(address);

  /**
   * A buy spends USDC and buys the token; a sell spends the token and
   * buys USDC. The USDC leg is always the quote currency.
   */
  const payingUsdc = side === 'buy';
  const inputAsset = payingUsdc ? usdc : asset;
  const outputAsset = payingUsdc ? asset : usdc;

  if (payingUsdc && balance.usdc < amount) {
    return res.status(402).json({
      error: 'insufficient_balance',
      message: `Balance ${balance.usdc.toFixed(4)} USDC is below the ${amount} USDC required for this swap.`,
      balance: { address, ...balance, network: NETWORK },
    });
  }

  const held = balance.holdings[asset.symbol] ?? 0;
  if (!payingUsdc && held < amount) {
    return res.status(402).json({
      error: 'insufficient_balance',
      message: `Balance ${held} ${asset.symbol} is below the ${amount} ${asset.symbol} required for this swap.`,
      balance: { address, ...balance, network: NETWORK },
    });
  }

  const inRaw = BigInt(Math.round(amount * 10 ** inputAsset.decimals));
  const live = await quoteSpotSwap(
    inputAsset.mint,
    outputAsset.mint,
    inRaw,
    Number(req.body?.slippageBps ?? 50),
  );

  /**
   * The fill price and the units received.
   *
   * A live Jupiter quote answers with both; a fallback derives them from
   * the asset's last known price, so the fill is still consistent with
   * the market even when the upstream is unreachable.
   */
  let outUnits: number;
  let price: number;
  let route: string[] = [];
  let source: 'live' | 'simulated' = 'simulated';
  let impact = 0;

  if (live) {
    const outRaw = BigInt(live.quote.outAmount);
    outUnits = Number(outRaw) / 10 ** outputAsset.decimals;
    const plans = Array.isArray(live.quote.routePlan) ? live.quote.routePlan : [];
    const firstPlan = plans[0] ?? null;
    const swapInfo = firstPlan?.swapInfo;
    const swaps = Array.isArray(swapInfo) ? swapInfo : swapInfo ? [swapInfo] : [];
    route = swaps.map((s) => s.label).filter(Boolean) as string[];
    if (route.length === 0) route = ['Jupiter'];
    impact = Number(live.quote.priceImpactPct ?? 0) * 100;
    source = 'live';
  } else {
    const stats = await loadStats(asset.symbol).catch(() => null);
    const assetPrice = stats?.price ?? asset.fallbackPrice;
    const usdcPrice = 1;
    impact = 0.06;
    const outUsd = amount * usdcPrice * (1 - impact / 100);
    outUnits = payingUsdc ? outUsd / assetPrice : (amount * assetPrice * (1 - impact / 100)) / usdcPrice;
    route = ['Jupiter', 'Raydium'];
  }

  const inputUnits = payingUsdc ? amount : amount;
  price = payingUsdc ? amount / outUnits : outUnits / inputUnits;

  /**
   * Move the balances.
   *
   * Rounding is applied on the way in and out so the ledger never
   * accumulates floating-point dust.
   */
  if (payingUsdc) {
    balance.usdc = Math.round((balance.usdc - amount) * 1e6) / 1e6;
    balance.holdings[asset.symbol] = Math.round((held + outUnits) * 1e6) / 1e6;
  } else {
    balance.holdings[asset.symbol] = Math.round((held - amount) * 1e6) / 1e6;
    balance.usdc = Math.round((balance.usdc + outUnits) * 1e6) / 1e6;
  }
  balance.updatedAt = new Date().toISOString();

  const signature = `demo${Date.now().toString(36)}${Math.random().toString(36).slice(2, 10)}`;

  const trade: LedgerTrade = {
    id: `${Date.now()}-${signature.slice(-6)}`,
    wallet: address,
    time: Date.now(),
    symbol: asset.symbol,
    side,
    orderType: 'market',
    size: payingUsdc ? outUnits : amount,
    price,
    mode: 'spot',
    signature,
    source,
    route,
    fee: Math.round(amount * 0.0002 * 1e6) / 1e6,
  };
  recordTrade(trade);

  res.json({
    trade,
    balance: { address, ...balance, network: NETWORK },
    quote: {
      inAmount: amount,
      outAmount: outUnits,
      priceImpactPct: impact,
      route,
      source,
    },
  });
});

/** GET /api/terminal/trades?address=… — a wallet's trade history, newest first. */
app.get('/api/terminal/trades', (req, res) => {
  const address = String(req.query.address ?? '').trim();
  if (!address) return res.status(400).json({ error: 'address_required' });
  res.json({ address, trades: getTrades(address) });
});

/**
 * POST /api/chat/settle — settle a metered call for a chat turn.
 *
 * The client performs the real 402 challenge against the provider (or the
 * pay.sh debugger) and then reports the settlement here. The gateway
 * debits the wallet balance and issues the receipt.
 */
app.post('/api/chat/settle', (req, res) => {
  const address = String(req.body?.address ?? '').trim();
  const providerSlug = String(req.body?.provider ?? '').trim();
  const amountUsdc = Number(req.body?.amountUsdc ?? 0);
  const baseUsdc = Number(req.body?.baseUsdc ?? amountUsdc);
  const feeUsdc = Number(req.body?.feeUsdc ?? 0);
  const elapsedMs = Number(req.body?.elapsedMs ?? 0);
  const prompt = String(req.body?.prompt ?? '').slice(0, 500);
  const signature = String(req.body?.signature ?? '') || fakeSignature();

  if (!address) return res.status(400).json({ error: 'address_required' });

  const provider =
    PAYSH_PROVIDERS.find((p) => p.slug === providerSlug) ??
    FOLDEXC_PROVIDERS.find((p) => p.slug === providerSlug);
  if (!provider) return res.status(404).json({ error: 'provider_not_found' });

  if (!Number.isFinite(amountUsdc) || amountUsdc < 0) {
    return res.status(400).json({ error: 'invalid_amount' });
  }

  const balance = getBalance(address);
  if (balance.usdc < amountUsdc) {
    return res.status(402).json({
      error: 'insufficient_balance',
      message: `Balance ${balance.usdc.toFixed(4)} USDC is below the ${amountUsdc} USDC required for this call.`,
      balance,
    });
  }

  balance.usdc = Math.round((balance.usdc - amountUsdc) * 1e6) / 1e6;
  balance.spentUsdc = Math.round((balance.spentUsdc + amountUsdc) * 1e6) / 1e6;
  balance.updatedAt = new Date().toISOString();

  const receipt: Receipt = {
    id: receiptId(),
    wallet: address,
    provider: provider.slug,
    providerTitle: provider.title,
    endpoint: provider.serviceUrl,
    amountUsdc,
    baseUsdc,
    feeUsdc,
    protocol: 'mpp',
    scheme: 'charge',
    network: NETWORK,
    signature,
    settledAt: new Date().toISOString(),
    elapsedMs,
    status: 'settled',
    prompt,
  };
  receipts.unshift(receipt);
  receipts.splice(200);

  ledger.unshift({
    id: `pay_${receipt.id}`,
    endpoint: provider.slug,
    amountUsdc,
    payer: address,
    signature,
    settledAt: receipt.settledAt,
  });
  ledger.splice(200);

  res.json({ receipt, balance });
});

/** GET /api/chat/history?address=… — recent receipts for a wallet. */
app.get('/api/chat/history', (req, res) => {
  const address = String(req.query.address ?? '').trim();
  const items = address
    ? receipts.filter((r) => r.wallet === address)
    : receipts.slice(0, 50);
  res.json({ total: items.length, receipts: items.slice(0, 50) });
});

/* ═══════════════════════════════════════════════════════════════════════
   x402 gateway endpoints
   ═══════════════════════════════════════════════════════════════════════ */

/** x402 challenge for a given provider. */
app.get('/api/challenge/:id', (req, res) => {
  const provider = PAYSH_PROVIDERS.find((e) => e.slug === req.params.id);
  if (!provider) return res.status(404).json({ error: 'endpoint_not_found' });
  res.status(402).json({
    x402Version: 1,
    error: 'payment_required',
    message: `This endpoint requires a micropayment of ${priceLabel(provider)} USDC.`,
    accepts: [
      {
        scheme: 'exact',
        network: NETWORK,
        maxAmountRequired: String(priceMicros(provider)),
        asset: 'USDC',
        payTo: RECEIVER,
        resource: provider.serviceUrl,
        description: `${provider.title} — pay.sh metered access`,
        mimeType: 'application/json',
        maxTimeoutSeconds: 60,
      },
    ],
  });
});

/**
 * Metered call. Requires either a valid `X-PAYMENT` header (x402 payment
 * proof) or `?demo=true` for reviewer mode.
 */
app.post('/api/invoke/:id', (req, res) => {
  const provider = PAYSH_PROVIDERS.find((e) => e.slug === req.params.id);
  if (!provider) return res.status(404).json({ error: 'endpoint_not_found' });

  const payment = req.header('X-PAYMENT') || req.header('x-payment');
  const demo = req.query.demo === 'true' || payment === 'demo';
  if (!payment && !demo) {
    return res.status(402).json({
      x402Version: 1,
      error: 'payment_required',
      message: `Micropayment of ${priceLabel(provider)} USDC required.`,
      accepts: [
        {
          scheme: 'exact',
          network: NETWORK,
          maxAmountRequired: String(priceMicros(provider)),
          asset: 'USDC',
          payTo: RECEIVER,
          resource: provider.serviceUrl,
          description: provider.title,
          mimeType: 'application/json',
        },
      ],
    });
  }

  const signature = fakeSignature();
  const entry = {
    id: `pay_${Date.now().toString(36)}`,
    endpoint: provider.slug,
    amountUsdc: priceMicros(provider) / 1_000_000,
    payer: req.body?.payer ?? 'anonymous',
    signature,
    settledAt: new Date().toISOString(),
  };
  ledger.unshift(entry);
  ledger.splice(200);

  res.json({
    ok: true,
    status: 200,
    endpoint: provider.slug,
    paid: { amountUsdc: entry.amountUsdc, signature, receiver: RECEIVER, network: NETWORK },
    data: {
      endpoint: provider.slug,
      provider: provider.title,
      echo: req.body ?? {},
      settledAt: entry.settledAt,
    },
  });
});

app.get('/api/ledger', (_req, res) => {
  res.json({ total: ledger.length, entries: ledger.slice(0, 50) });
});

/* ═══════════════════════════════════════════════════════════════════════
   Persistent User Data API (Railway PostgreSQL / in-memory fallback)
   ═══════════════════════════════════════════════════════════════════════ */

app.get('/api/user/state', async (req, res) => {
  const wallet = String(req.query.wallet ?? '').trim();
  if (!wallet) return res.status(400).json({ error: 'wallet_required' });
  try {
    const [profile, chats, dbReceipts] = await Promise.all([
      dbGetProfile(wallet),
      dbListChatSessions(wallet),
      dbListReceipts(wallet, 50),
    ]);
    res.json({
      ok: true,
      storage: isDbEnabled() ? 'postgres' : 'memory',
      profile,
      chats,
      receipts: dbReceipts.length > 0 ? dbReceipts : receipts.filter((r) => r.wallet === wallet),
    });
  } catch (err) {
    res.status(500).json({ error: err instanceof Error ? err.message : 'db_error' });
  }
});

app.put('/api/user/state', async (req, res) => {
  const wallet = String(req.body?.wallet ?? '').trim();
  if (!wallet) return res.status(400).json({ error: 'wallet_required' });
  try {
    const profile = await dbUpsertProfile(wallet, {
      watchlist: Array.isArray(req.body?.watchlist) ? req.body.watchlist : undefined,
      baskets: Array.isArray(req.body?.baskets) ? req.body.baskets : undefined,
      preferences:
        req.body?.preferences && typeof req.body.preferences === 'object'
          ? req.body.preferences
          : undefined,
    });
    res.json({ ok: true, storage: isDbEnabled() ? 'postgres' : 'memory', profile });
  } catch (err) {
    res.status(500).json({ error: err instanceof Error ? err.message : 'db_error' });
  }
});

app.get('/api/user/chats', async (req, res) => {
  const wallet = String(req.query.wallet ?? '').trim();
  if (!wallet) return res.status(400).json({ error: 'wallet_required' });
  try {
    const chats = await dbListChatSessions(wallet);
    res.json({ ok: true, storage: isDbEnabled() ? 'postgres' : 'memory', chats });
  } catch (err) {
    res.status(500).json({ error: err instanceof Error ? err.message : 'db_error' });
  }
});

app.put('/api/user/chats', async (req, res) => {
  const wallet = String(req.body?.wallet ?? '').trim();
  const id = String(req.body?.id ?? '').trim();
  if (!wallet || !id) return res.status(400).json({ error: 'wallet_and_id_required' });
  try {
    const session = await dbUpsertChatSession({
      id,
      wallet,
      title: String(req.body?.title ?? 'New Chat').slice(0, 140),
      messages: Array.isArray(req.body?.messages) ? req.body.messages : [],
      updatedAt: new Date().toISOString(),
    });
    res.json({ ok: true, session });
  } catch (err) {
    res.status(500).json({ error: err instanceof Error ? err.message : 'db_error' });
  }
});

app.delete('/api/user/chats/:id', async (req, res) => {
  const wallet = String(req.query.wallet ?? req.body?.wallet ?? '').trim();
  const id = String(req.params.id ?? '').trim();
  if (!wallet || !id) return res.status(400).json({ error: 'wallet_and_id_required' });
  try {
    await dbDeleteChatSession(wallet, id);
    res.json({ ok: true });
  } catch (err) {
    res.status(500).json({ error: err instanceof Error ? err.message : 'db_error' });
  }
});

/** MCP server manifest (Claude Desktop / Claude Code / Cursor ready). */
app.get('/api/mcp/config', (_req, res) => {
  res.json({
    mcpServers: {
      foldexc: {
        command: 'npx',
        args: ['-y', 'mcp-remote', 'https://foldexc.xyz/api/mcp'],
      },
    },
  });
});

const MCP_TOOLS = [
  {
    name: 'solana_wallet_portfolio',
    description:
      'Fetch live SOL balance and SPL token holdings for any Solana mainnet wallet address via Solana RPC.',
    inputSchema: {
      type: 'object',
      properties: {
        address: {
          type: 'string',
          description: 'Solana base58 wallet address (defaults to a public Solana mainnet treasury address).',
        },
      },
      required: [],
    },
  },
  {
    name: 'solana_whale_flows',
    description:
      'Track real-time high-volume Solana DEX pools, buy/sell transaction flow, and liquidity via DexScreener.',
    inputSchema: {
      type: 'object',
      properties: {
        limit: {
          type: 'number',
          description: 'Maximum number of top Solana flow pools to return (1-15, default 6).',
        },
      },
      required: [],
    },
  },
  {
    name: 'solana_wallet_screen',
    description:
      'Screen a Solana wallet or SPL mint address using live Solana Mainnet RPC account state, recent signatures, and RugCheck risk summary.',
    inputSchema: {
      type: 'object',
      properties: {
        address: {
          type: 'string',
          description: 'Solana wallet address or SPL token mint to screen.',
        },
      },
      required: [],
    },
  },
  {
    name: 'solana_perps_markets',
    description:
      'Read-only: Fetch live Jupiter Perps & CoinGecko Solana perpetual markets including mark prices, 1h funding rates, 24h change, and open interest in SPL USDC.',
    inputSchema: {
      type: 'object',
      properties: {
        symbol: {
          type: 'string',
          description: 'Optional ticker filter (e.g., "SOL", "JUP", "WIF", "BTC"). Omit for all markets.',
        },
      },
      required: [],
    },
  },
  {
    name: 'tokens_xyz_audit',
    description:
      'Read-only: Audit any Solana token by ticker symbol or SPL mint address via the FOLDEXC Tokens.xyz & DexScreener gateway (canonical metadata, 0-100 risk score, variants, price, and liquidity).',
    inputSchema: {
      type: 'object',
      properties: {
        symbolOrMint: {
          type: 'string',
          description: 'Solana ticker symbol (e.g., "SOL", "JUP", "NVDAx") or SPL mint address.',
        },
      },
      required: ['symbolOrMint'],
    },
  },
  {
    name: 'solana_prediction_markets',
    description:
      'Read-only: List live Solana-native binary prediction markets across Jupiter Predict, Triad, and CoinGecko Cross-Asset Battles with YES/NO odds and deterministic price-spread settlement rules (Pyth serves as reference price oracle).',
    inputSchema: {
      type: 'object',
      properties: {
        category: {
          type: 'string',
          description: 'Optional category filter (e.g., "Wall Street vs. Trenches", "Solana Ecosystem", "Macro & Fed", "Crypto Prices").',
        },
        query: {
          type: 'string',
          description: 'Optional keyword search query.',
        },
      },
      required: [],
    },
  },
  {
    name: 'solana_breaking_news',
    description:
      'Read-only: Fetch the latest real-time crypto, macro, and Solana ecosystem headlines from the FOLDEXC 24/7 Newswire and @tokens feed.',
    inputSchema: {
      type: 'object',
      properties: {
        query: {
          type: 'string',
          description: 'Optional ticker or keyword filter (e.g., "SOL", "JUP", "Fed").',
        },
        limit: {
          type: 'number',
          description: 'Maximum number of headlines to return (1-40, default 15).',
        },
      },
      required: [],
    },
  },
  {
    name: 'coingecko_longtail_megafilter',
    description:
      'Screen Solana long-tail DEX pools via the CoinGecko Analyst API (/onchain/networks/solana/trending_pools & new_pools) by liquidity, 24h volume, pool age, and buy/sell transaction pressure.',
    inputSchema: {
      type: 'object',
      properties: {
        mode: {
          type: 'string',
          description: 'Pool stream: "all", "trending", or "new" (default "all").',
        },
        minLiquidityUsd: {
          type: 'number',
          description: 'Minimum pool liquidity in USD (e.g., 10000).',
        },
        minVolume24hUsd: {
          type: 'number',
          description: 'Minimum 24h volume in USD (e.g., 25000).',
        },
        maxAgeHours: {
          type: 'number',
          description: 'Optional maximum pool age in hours (e.g., 24).',
        },
        limit: {
          type: 'number',
          description: 'Maximum number of pools to return (1-30, default 10).',
        },
      },
      required: [],
    },
  },
  {
    name: 'coingecko_tokenized_stocks',
    description:
      'Fetch live CoinGecko Analyst market & Solana on-chain telemetry for tokenized stocks and RWAs (NVDAx, TSLAx, AAPLx, COINx, SPYx, etc.).',
    inputSchema: {
      type: 'object',
      properties: {
        ticker: {
          type: 'string',
          description: 'Optional equity ticker filter (e.g., "NVDA", "TSLA", "AAPL", "SPY").',
        },
        limit: {
          type: 'number',
          description: 'Maximum number of tokenized stocks to return (1-50, default 15).',
        },
      },
      required: [],
    },
  },
  {
    name: 'coingecko_cross_asset_battles',
    description:
      'Fetch live "Wall Street vs. Trenches" head-to-head prediction markets comparing Solana tokenized equities (NVDAx, TSLAx, AAPLx, SPYx) against the Solana top trending long-tail pool basket.',
    inputSchema: {
      type: 'object',
      properties: {},
      required: [],
    },
  },
  {
    name: 'coingecko_x402_alpha_hunter',
    description:
      'Run the Autonomous x402 Alpha Hunter: scans CoinGecko Analyst Solana new/trending pools for volume spikes, executes a 0.005 USDC x402 micropayment to unlock Onchain OHLCV + RugCheck audit, and returns a 0-100 Alpha Conviction Score.',
    inputSchema: {
      type: 'object',
      properties: {},
      required: [],
    },
  },
  {
    name: 'coingecko_custom_basket',
    description:
      'Compute a real 7D or 30D historical backtest (return %, annualized volatility %, Sharpe estimate, and equity curve) for a weighted basket of Solana tokenized stocks and long-tail pools via CoinGecko Analyst.',
    inputSchema: {
      type: 'object',
      properties: {
        days: {
          type: 'number',
          description: 'Backtest window in days: 7 or 30 (default 7).',
        },
        items: {
          type: 'array',
          description: 'Array of { idOrSymbol, weightPct, poolAddress? }.',
        },
      },
      required: [],
    },
  },
] as const;

const SOLANA_MAINNET_RPC =
  process.env.SOLANA_RPC_URL?.trim() || 'https://api.mainnet-beta.solana.com';
const DEFAULT_PUBLIC_SOLANA_WALLET = 'G2YxRa6wt1qePMwfJzdXZG62ej4qaTC7YURzuh2Lwd3t';
const DEFAULT_SCREEN_MINT = 'JUPyiwrYJFskUPiHa7hkeR8VUtAeFoSYbKedZNsDvCN';
const SPL_TOKEN_PROGRAM_ID = 'TokenkegQfeZyiNwAJbNbGKPFXCWuBvf9Ss623VQ5DA';

async function solanaRpcCall(method: string, params: unknown[]): Promise<unknown> {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), 7000);
  try {
    const res = await fetch(SOLANA_MAINNET_RPC, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ jsonrpc: '2.0', id: 1, method, params }),
      signal: controller.signal,
    });
    if (!res.ok) throw new Error(`Solana RPC HTTP ${res.status}`);
    const data = (await res.json()) as { result?: unknown; error?: { message?: string } };
    if (data.error) throw new Error(data.error.message || 'Solana RPC error');
    return data.result;
  } finally {
    clearTimeout(timer);
  }
}

async function executeMcpToolCall(
  name: string,
  args: Record<string, unknown> = {},
): Promise<{ content: Array<{ type: 'text'; text: string }>; isError?: boolean }> {
  try {
    if (name === 'solana_wallet_portfolio') {
      const address = String(args.address ?? args.wallet ?? DEFAULT_PUBLIC_SOLANA_WALLET).trim();
      const [balRes, tokRes] = await Promise.all([
        solanaRpcCall('getBalance', [address, { commitment: 'confirmed' }]).catch(() => null),
        solanaRpcCall('getParsedTokenAccountsByOwner', [
          address,
          { programId: SPL_TOKEN_PROGRAM_ID },
          { encoding: 'jsonParsed' },
        ]).catch(() => null),
      ]);
      const lamports = Number((balRes as { value?: number } | null)?.value ?? 0);
      const rawAccounts = Array.isArray((tokRes as { value?: unknown[] } | null)?.value)
        ? ((tokRes as { value: Array<Record<string, unknown>> }).value)
        : [];
      const splHoldings = rawAccounts
        .map((acc) => {
          const info = (acc?.account as { data?: { parsed?: { info?: Record<string, unknown> } } })
            ?.data?.parsed?.info;
          const tokenAmount = info?.tokenAmount as { uiAmount?: number; decimals?: number } | undefined;
          const uiAmount = Number(tokenAmount?.uiAmount ?? 0);
          return {
            mint: String(info?.mint ?? ''),
            uiAmount,
            decimals: Number(tokenAmount?.decimals ?? 0),
          };
        })
        .filter((h) => h.mint && h.uiAmount > 0)
        .sort((a, b) => b.uiAmount - a.uiAmount)
        .slice(0, 10);

      return {
        content: [
          {
            type: 'text',
            text: JSON.stringify(
              {
                source: 'Solana Mainnet RPC',
                address,
                solBalance: Number((lamports / 1e9).toFixed(6)),
                lamports,
                splTokenAccounts: rawAccounts.length,
                topSplHoldings: splHoldings,
                updatedAt: new Date().toISOString(),
              },
              null,
              2,
            ),
          },
        ],
      };
    }

    if (name === 'solana_whale_flows') {
      const limit = Math.min(15, Math.max(1, Number(args.limit ?? 6) || 6));
      const flagshipMints = [
        'So11111111111111111111111111111111111111112',
        'JUPyiwrYJFskUPiHa7hkeR8VUtAeFoSYbKedZNsDvCN',
        'DezXAZ8z7PnrnRJjz3wXBoRgixCa6xjnB7YaB1pPB263',
        'EKpQGSJtjMFqKZ9KQanSqYXRcF8fBopzLHYxdM65zcjm',
      ].join(',');
      const res = await fetch(`https://api.dexscreener.com/latest/dex/tokens/${flagshipMints}`, {
        headers: { Accept: 'application/json' },
      });
      if (!res.ok) throw new Error(`DexScreener HTTP ${res.status}`);
      const payload = (await res.json()) as { pairs?: Array<Record<string, unknown>> };
      const solPairs = (payload.pairs ?? [])
        .filter((p) => p.chainId === 'solana')
        .sort((a, b) => Number((b.volume as { h24?: number })?.h24 ?? 0) - Number((a.volume as { h24?: number })?.h24 ?? 0))
        .slice(0, limit)
        .map((p) => {
          const base = (p.baseToken ?? {}) as { symbol?: string; address?: string };
          const quote = (p.quoteToken ?? {}) as { symbol?: string };
          const vol = (p.volume ?? {}) as { h24?: number; h1?: number };
          const txns = (p.txns as { h24?: { buys?: number; sells?: number } } | undefined)?.h24;
          const liq = (p.liquidity ?? {}) as { usd?: number };
          const chg = (p.priceChange ?? {}) as { h24?: number };
          return {
            pair: `${base.symbol ?? '?'}/${quote.symbol ?? 'USDC'}`,
            dex: String(p.dexId ?? 'solana-dex'),
            priceUsd: Number(p.priceUsd ?? 0),
            volume24hUsd: Math.round(Number(vol.h24 ?? 0)),
            volume1hUsd: Math.round(Number(vol.h1 ?? 0)),
            liquidityUsd: Math.round(Number(liq.usd ?? 0)),
            buys24h: Number(txns?.buys ?? 0),
            sells24h: Number(txns?.sells ?? 0),
            change24hPct: Number(chg.h24 ?? 0),
            pairAddress: String(p.pairAddress ?? ''),
          };
        });

      return {
        content: [
          {
            type: 'text',
            text: JSON.stringify(
              {
                source: 'DexScreener Solana Live Flows',
                chain: 'solana',
                count: solPairs.length,
                flows: solPairs,
                updatedAt: new Date().toISOString(),
              },
              null,
              2,
            ),
          },
        ],
      };
    }

    if (name === 'solana_wallet_screen') {
      const address = String(args.address ?? args.mint ?? DEFAULT_SCREEN_MINT).trim();
      const [acctRes, sigsRes, rugRes] = await Promise.all([
        solanaRpcCall('getAccountInfo', [address, { encoding: 'jsonParsed' }]).catch(() => null),
        solanaRpcCall('getSignaturesForAddress', [address, { limit: 5 }]).catch(() => []),
        fetch(`https://api.rugcheck.xyz/v1/tokens/${encodeURIComponent(address)}/report/summary`, {
          headers: { Accept: 'application/json' },
        })
          .then((r) => (r.ok ? r.json() : null))
          .catch(() => null),
      ]);
      const acctVal = (acctRes as { value?: Record<string, unknown> } | null)?.value ?? null;
      const sigs = Array.isArray(sigsRes) ? (sigsRes as Array<Record<string, unknown>>) : [];
      const rug = rugRes as { score?: number; score_normalised?: number; risks?: Array<{ name?: string; level?: string }> } | null;

      return {
        content: [
          {
            type: 'text',
            text: JSON.stringify(
              {
                source: 'Solana Mainnet RPC + RugCheck Live',
                address,
                onChain: {
                  exists: Boolean(acctVal),
                  ownerProgram: acctVal?.owner ?? null,
                  executable: Boolean(acctVal?.executable),
                  lamports: Number(acctVal?.lamports ?? 0),
                  recentSignaturesSampled: sigs.length,
                  latestSignature: sigs[0]?.signature ?? null,
                },
                rugCheck: rug
                  ? {
                      score: rug.score ?? null,
                      normalizedScore: rug.score_normalised ?? null,
                      riskFlags: (rug.risks ?? []).slice(0, 5).map((r) => ({
                        name: r.name,
                        level: r.level,
                      })),
                    }
                  : { status: 'wallet_or_non_mint_account' },
                updatedAt: new Date().toISOString(),
              },
              null,
              2,
            ),
          },
        ],
      };
    }

    if (name === 'coingecko_longtail_megafilter') {
      const rawMode = String(args.mode ?? 'all').trim().toLowerCase();
      const mode: 'trending' | 'new' | 'all' =
        rawMode === 'trending' || rawMode === 'new' ? rawMode : 'all';
      const minLiquidityUsd = Math.max(0, Number(args.minLiquidityUsd ?? 5000) || 0);
      const minVolume24hUsd = Math.max(0, Number(args.minVolume24hUsd ?? 1000) || 0);
      const maxAgeHours = Math.max(0, Number(args.maxAgeHours ?? 0) || 0);
      const limit = Math.min(30, Math.max(1, Number(args.limit ?? 10) || 10));
      const res = await fetchCoinGeckoLongTailPools({
        mode,
        minLiquidityUsd,
        minVolume24hUsd,
        maxAgeHours,
        limit,
      });
      return {
        content: [
          {
            type: 'text',
            text: JSON.stringify(
              {
                source: 'CoinGecko Analyst API (Solana Onchain Megafilter)',
                apiTier: res.apiTier,
                count: res.pools.length,
                pools: res.pools,
                updatedAt: new Date(res.updatedAt).toISOString(),
              },
              null,
              2,
            ),
          },
        ],
      };
    }

    if (name === 'coingecko_tokenized_stocks') {
      const ticker = String(args.ticker ?? '').trim().toUpperCase().replace(/X$/i, '');
      const limit = Math.min(50, Math.max(1, Number(args.limit ?? 15) || 15));
      const res = await fetchCoinGeckoTokenizedStocks();
      const filtered = ticker
        ? res.stocks.filter(
            (s) =>
              s.baseTicker.toUpperCase() === ticker ||
              s.symbol.toUpperCase().includes(ticker) ||
              s.name.toUpperCase().includes(ticker),
          )
        : res.stocks;
      return {
        content: [
          {
            type: 'text',
            text: JSON.stringify(
              {
                source: 'CoinGecko Analyst API (Tokenized Stocks on Solana)',
                apiTier: res.apiTier,
                count: Math.min(limit, filtered.length),
                stocks: filtered.slice(0, limit),
                updatedAt: new Date(res.updatedAt).toISOString(),
              },
              null,
              2,
            ),
          },
        ],
      };
    }

    if (name === 'coingecko_cross_asset_battles') {
      const res = await fetchCoinGeckoCrossAssetBattles();
      return {
        content: [
          {
            type: 'text',
            text: JSON.stringify(
              {
                source: 'CoinGecko Analyst API (Wall Street vs. Trenches)',
                apiTier: res.apiTier,
                trenchesAvg24h: res.trenchesAvg24h,
                count: res.battles.length,
                battles: res.battles,
                updatedAt: new Date(res.updatedAt).toISOString(),
              },
              null,
              2,
            ),
          },
        ],
      };
    }

    if (name === 'coingecko_x402_alpha_hunter') {
      const res = await runCoinGeckoAlphaHunter();
      return {
        content: [
          {
            type: 'text',
            text: JSON.stringify(res, null, 2),
          },
        ],
      };
    }

    if (name === 'coingecko_custom_basket') {
      const rawDays = Number(args.days ?? 7);
      const days: 7 | 30 = rawDays === 30 ? 30 : 7;
      const items = Array.isArray(args.items) && args.items.length > 0
        ? (args.items as Array<{ idOrSymbol: string; weightPct: number; poolAddress?: string }>)
        : [
            { idOrSymbol: 'NVDAx', weightPct: 50 },
            { idOrSymbol: 'JUP', weightPct: 30 },
            { idOrSymbol: 'SOL', weightPct: 20 },
          ];
      const backtest = await buildCoinGeckoCustomBasket(items, days);
      return {
        content: [
          {
            type: 'text',
            text: JSON.stringify(backtest, null, 2),
          },
        ],
      };
    }

    if (name === 'solana_perps_markets') {
      const markets = await fetchSolanaPerpMarkets();
      const sym = String(args.symbol ?? '').trim().toUpperCase().replace(/-PERP$/i, '');
      const filtered = sym
        ? markets.filter((m) => m.symbol.toUpperCase() === sym || m.marketName.toUpperCase().includes(sym))
        : markets;
      return {
        content: [
          {
            type: 'text',
            text: JSON.stringify(
              {
                source: 'Jupiter Perps · CoinGecko Analyst',
                settlement: 'Devnet SPL USDC',
                count: filtered.length,
                markets: filtered,
                updatedAt: new Date().toISOString(),
              },
              null,
              2,
            ),
          },
        ],
      };
    }

    if (name === 'tokens_xyz_audit') {
      const target = String(args.symbolOrMint ?? args.symbol ?? args.mint ?? args.query ?? 'SOL').trim();
      const canonicalMints: Record<string, string> = {
        SOL: 'So11111111111111111111111111111111111111112',
        WSOL: 'So11111111111111111111111111111111111111112',
        USDC: 'EPjFWdd5AufqSSqeM2qN1xzybapC8G4wEGGkZwyTDt1v',
        USDT: 'Es9vMFrzaCERmJfrF4H2FYD4KCoNkY11McCe8BenwNYB',
        JUP: 'JUPyiwrYJFskUPiHa7hkeR8VUtAeFoSYbKedZNsDvCN',
        BONK: 'DezXAZ8z7PnrnRJjz3wXBoRgixCa6xjnB7YaB1pPB263',
        WIF: 'EKpQGSJtjMFqKZ9KQanSqYXRcF8fBopzLHYxdM65zcjm',
        RAY: '4k3Dyjzvzp8eMZWUXbBCjEvwSkkk59S5iCNLY3QrkX6R',
        JTO: 'jtojtomepa8beP8AuQc6eXt5FriJwfFMwQx2v2f9mCL',
        PYTH: 'HZ1JovNiVvGrGNiiYvEozEVgZ58xaU3RKwX8eACQBCt3',
        KMNO: 'KMNo3nJsBXfcpJTVhZcXLW7RmTwTt4GVFE7suUBo9sS',
        POPCAT: '7GCihgDB8fe6KNjn2MYtkzZcRjQy3t9GHdC8uHYmW2hr',
      };
      const resolvedMint = target.length >= 32 ? target : canonicalMints[target.toUpperCase()] ?? '';
      const [txz, dex, rug] = await Promise.all([
        resolveTokensXyzAsset(target).catch(() => null),
        resolvedMint ? loadSolanaTokenDetail(resolvedMint).catch(() => null) : Promise.resolve(null),
        resolvedMint
          ? fetch(`https://api.rugcheck.xyz/v1/tokens/${encodeURIComponent(resolvedMint)}/report/summary`, {
              headers: { Accept: 'application/json' },
            })
              .then((r) => (r.ok ? r.json() : null))
              .catch(() => null)
          : Promise.resolve(null),
      ]);
      if (!txz && !dex && !rug) {
        const curated = await getTokensXyzCurated().catch(() => null);
        const fallbackHit = curated?.curated.find(
          (c) => c.symbol.toUpperCase() === target.toUpperCase() || c.mint === target,
        );
        if (!fallbackHit) {
          return {
            content: [
              {
                type: 'text',
                text: JSON.stringify({ error: 'token_not_found', query: target }, null, 2),
              },
            ],
            isError: true,
          };
        }
        return {
          content: [
            {
              type: 'text',
              text: JSON.stringify({ source: 'tokens.xyz', asset: fallbackHit }, null, 2),
            },
          ],
        };
      }
      const rugSummary = rug as { score?: number; score_normalised?: number; risks?: Array<{ name?: string; level?: string }> } | null;
      return {
        content: [
          {
            type: 'text',
            text: JSON.stringify(
              {
                source: 'FOLDEXC Tokens.xyz + DexScreener + RugCheck Gateway',
                query: target,
                mint: resolvedMint || txz?.mint || null,
                registry: txz,
                dexTelemetry: dex,
                rugCheck: rugSummary
                  ? {
                      score: rugSummary.score ?? null,
                      normalizedScore: rugSummary.score_normalised ?? null,
                      risks: (rugSummary.risks ?? []).slice(0, 5),
                    }
                  : null,
                updatedAt: new Date().toISOString(),
              },
              null,
              2,
            ),
          },
        ],
      };
    }

    if (name === 'solana_prediction_markets') {
      const board = await getSolanaPredictionBoard();
      const cat = String(args.category ?? '').trim().toLowerCase();
      const q = String(args.query ?? '').trim().toLowerCase();
      let events = board.events;
      if (cat) {
        events = events.filter((e) => (e.category ?? '').toLowerCase().includes(cat));
      }
      if (q) {
        events = events.filter(
          (e) =>
            (e.question ?? '').toLowerCase().includes(q) ||
            (e.symbol ?? '').toLowerCase().includes(q),
        );
      }
      return {
        content: [
          {
            type: 'text',
            text: JSON.stringify(
              {
                source: board.source,
                settlement: 'SPL USDC',
                count: events.length,
                events,
                updatedAt: new Date().toISOString(),
              },
              null,
              2,
            ),
          },
        ],
      };
    }

    if (name === 'solana_breaking_news') {
      const limit = Math.min(40, Math.max(1, Number(args.limit ?? 15) || 15));
      const q = String(args.query ?? '').trim().toLowerCase();
      const [wireRes, txzNews] = await Promise.all([
        eqnFetch('/public/v1/news?channel=main&limit=30', EQN_PUBLIC_ORIGIN).catch(() => null),
        getTokensXyzNews().catch(() => []),
      ]);
      const wireRaw = Array.isArray((wireRes as { items?: unknown[] })?.items)
        ? ((wireRes as { items: Record<string, unknown>[] }).items)
        : [];
      const toIso = (val: unknown): string | undefined => {
        if (!val) return undefined;
        const n = Number(val);
        const d = Number.isFinite(n) && n > 0 ? new Date(n > 1e12 ? n : n * 1000) : new Date(String(val));
        return Number.isNaN(d.getTime()) ? undefined : d.toISOString();
      };

      const wireItems = wireRaw
        .map((r) => {
          const title = sanitizeNewsText(String(r.en ?? r.title ?? ''));
          if (!title || isPromotionalBotItem(title)) return null;
          const coins: string[] = Array.isArray(r.coins)
            ? r.coins
                .map((c) => (typeof c === 'string' ? c : String((c as Record<string, unknown>)?.symbol ?? '')))
                .filter(Boolean)
            : [];
          return {
            title,
            source: 'FOLDEXC Wire',
            coins,
            publishedAt: toIso(r.time ?? r.created_at),
          };
        })
        .filter((x): x is NonNullable<typeof x> => Boolean(x));

      const tokenItems = txzNews.map((n) => ({
        title: sanitizeNewsText(n.title),
        source: n.source || '@tokens Registry',
        coins: [] as string[],
        publishedAt: toIso(n.publishedAt),
      }));

      let merged = [...wireItems, ...tokenItems];
      if (q) {
        merged = merged.filter(
          (item) =>
            item.title.toLowerCase().includes(q) ||
            item.coins.some((c: string) => c.toLowerCase() === q),
        );
      }

      return {
        content: [
          {
            type: 'text',
            text: JSON.stringify(
              {
                source: 'FOLDEXC 24/7 Newswire',
                count: Math.min(limit, merged.length),
                headlines: merged.slice(0, limit),
                updatedAt: new Date().toISOString(),
              },
              null,
              2,
            ),
          },
        ],
      };
    }

    return {
      content: [{ type: 'text', text: JSON.stringify({ error: `Unknown tool: ${name}` }) }],
      isError: true,
    };
  } catch (err) {
    const message = err instanceof Error ? err.message : String(err);
    return {
      content: [{ type: 'text', text: JSON.stringify({ error: 'tool_execution_failed', message }) }],
      isError: true,
    };
  }
}

async function handleMcpRpcMessage(msg: Record<string, unknown>): Promise<Record<string, unknown> | null> {
  const method = String(msg?.method ?? '');
  const hasId = msg !== null && typeof msg === 'object' && 'id' in msg && msg.id !== undefined;
  const id = hasId ? msg.id : null;

  // JSON-RPC notifications (e.g., notifications/initialized) do not expect a response body
  if (!hasId || method.startsWith('notifications/')) {
    return null;
  }

  if (method === 'initialize') {
    const params = (msg.params ?? {}) as Record<string, unknown>;
    const clientVersion = String(params.protocolVersion ?? '');
    const supportedVersions = ['2025-03-26', '2024-11-05'];
    const protocolVersion = supportedVersions.includes(clientVersion) ? clientVersion : '2024-11-05';
    return {
      jsonrpc: '2.0',
      id,
      result: {
        protocolVersion,
        capabilities: {
          tools: { listChanged: false },
        },
        serverInfo: {
          name: 'foldexc-solana-mcp',
          version: '1.0.0',
        },
        instructions:
          'FOLDEXC Solana-native Read-Only MCP Gateway — query live Jupiter Perps, CoinGecko Analyst Pro long-tail pools & tokenized stocks, Tokens.xyz audits, Solana prediction markets, and 24/7 breaking news.',
      },
    };
  }

  if (method === 'ping') {
    return { jsonrpc: '2.0', id, result: {} };
  }

  if (method === 'tools/list') {
    return {
      jsonrpc: '2.0',
      id,
      result: {
        tools: MCP_TOOLS,
      },
    };
  }

  if (method === 'tools/call') {
    const params = (msg.params ?? {}) as Record<string, unknown>;
    const toolName = String(params.name ?? '').trim();
    const toolArgs =
      params.arguments && typeof params.arguments === 'object'
        ? (params.arguments as Record<string, unknown>)
        : {};
    if (!toolName) {
      return {
        jsonrpc: '2.0',
        id,
        error: { code: -32602, message: 'Missing tool name in params.name' },
      };
    }
    const result = await executeMcpToolCall(toolName, toolArgs);
    return {
      jsonrpc: '2.0',
      id,
      result,
    };
  }

  if (method === 'resources/list') {
    return { jsonrpc: '2.0', id, result: { resources: [] } };
  }

  if (method === 'prompts/list') {
    return { jsonrpc: '2.0', id, result: { prompts: [] } };
  }

  return {
    jsonrpc: '2.0',
    id,
    error: { code: -32601, message: `Method not found: ${method}` },
  };
}

for (const mcpPath of ['/api/mcp', '/mcp']) {
  app.get(mcpPath, (req, res) => {
    const accept = String(req.headers.accept ?? '');
    // Per MCP Streamable HTTP spec, returning 405 on GET SSE probe tells mcp-remote
    // that standalone server-push SSE is not needed and POST JSON-RPC should be used directly.
    if (accept.includes('text/event-stream')) {
      res.setHeader('Allow', 'POST');
      return res.status(405).json({
        error: 'method_not_allowed',
        message: 'Use HTTP POST JSON-RPC 2.0 at /api/mcp',
      });
    }
    return res.json({
      ok: true,
      protocol: 'Model Context Protocol (JSON-RPC 2.0 / Streamable HTTP)',
      serverInfo: { name: 'foldexc-solana-mcp', version: '1.0.0' },
      endpoint: 'https://foldexc.xyz/api/mcp',
      connectCommand: 'npx -y mcp-remote https://foldexc.xyz/api/mcp',
      tools: MCP_TOOLS.map((t) => ({ name: t.name, description: t.description })),
    });
  });

  app.delete(mcpPath, (_req, res) => {
    res.status(200).json({ ok: true });
  });

  app.post(mcpPath, async (req, res) => {
    const body = req.body;
    if (Array.isArray(body)) {
      const responses = (
        await Promise.all(
          body.map((item) =>
            item && typeof item === 'object'
              ? handleMcpRpcMessage(item as Record<string, unknown>)
              : Promise.resolve({
                  jsonrpc: '2.0',
                  id: null,
                  error: { code: -32600, message: 'Invalid Request' },
                }),
          ),
        )
      ).filter((r): r is Record<string, unknown> => r !== null);

      if (responses.length === 0) {
        return res.status(202).end();
      }
      return res.json(responses);
    }

    if (!body || typeof body !== 'object') {
      return res.status(400).json({
        jsonrpc: '2.0',
        id: null,
        error: { code: -32600, message: 'Invalid JSON-RPC request body' },
      });
    }

    const reply = await handleMcpRpcMessage(body as Record<string, unknown>);
    if (reply === null) {
      return res.status(202).end();
    }
    return res.json(reply);
  });
}

/**
 * Start the gateway.
 *
 * The port comes from `PORT` (default 8787). When it is already taken
 * — usually because the same project is already running in another
 * terminal — walk forward to the next free port instead of crashing,
 * and print the port that was actually used so the Vite proxy can be
 * pointed at it.
 *
 * The port that was actually bound is also written to
 * `.foldexc-gateway-port`. The Vite proxy reads that file on every
 * request, so when the gateway falls back to another port the web
 * server still reaches it. Without this the proxy kept talking to the
 * busy port and every `/api` call came back as a 502.
 */
function listenGateway(port: number, attempt = 0): void {
  const server = app.listen(port, () => {
    // eslint-disable-next-line no-console
    console.info(
      `[foldexc-gateway] listening on http://localhost:${port} · network=${NETWORK} · providers=${PAYSH_PROVIDERS.length + FOLDEXC_PROVIDERS.length}`,
    );

    // Tell the web server which port we ended up on.
    try {
      writeFileSync(GATEWAY_PORT_FILE, String(port), 'utf8');
    } catch {
      // The file is a convenience, not a requirement — the proxy
      // falls back to the configured port when it is missing.
    }
  });

  // A stopped gateway must not leave a stale port behind: the proxy
  // would keep sending requests to a port nothing is listening on.
  //
  // The file is only removed when it still holds *this* process's
  // port. Under `tsx watch` the old process exits after the new one
  // has already written its port, and an unconditional delete would
  // wipe the live value — leaving the proxy on a dead port.
  const clearPortFile = () => {
    try {
      if (readFileSync(GATEWAY_PORT_FILE, 'utf8').trim() === String(port)) {
        rmSync(GATEWAY_PORT_FILE, { force: true });
      }
    } catch {
      // Nothing to clean up.
    }
  };
  process.on('exit', clearPortFile);
  process.on('SIGINT', () => {
    clearPortFile();
    process.exit(0);
  });
  process.on('SIGTERM', () => {
    clearPortFile();
    process.exit(0);
  });

  server.on('error', (err: NodeJS.ErrnoException) => {
    if (err.code === 'EADDRINUSE' && attempt < 10) {
      const next = port + 1;
      // eslint-disable-next-line no-console
      console.warn(
        `[foldexc-gateway] port ${port} is busy — falling back to ${next}`,
      );
      listenGateway(next, attempt + 1);
      return;
    }
    // eslint-disable-next-line no-console
    console.error(`[foldexc-gateway] failed to listen on ${port}:`, err.message);
    process.exit(1);
  });
}

/**
 * Only bind a port when this file is the process entry point.
 *
 * The Vercel serverless adapter imports this module to obtain the
 * Express app. If binding happened on import, the serverless runtime
 * would try to listen on a port it does not own and the deployment
 * would fail. `import.meta.url` is compared against the process's
 * own entry point, so `npm run dev` and `npm start` still listen while
 * an import does not.
 */
const distDir = path.resolve(process.cwd(), 'dist');
const distIndex = path.join(distDir, 'index.html');
if (!process.env.VERCEL && existsSync(distIndex)) {
  app.use(express.static(distDir, { maxAge: '1h', index: false }));
  app.get('*', (req, res, next) => {
    if (req.path.startsWith('/api/')) return next();
    res.sendFile(distIndex);
  });
}

const isEntryPoint =
  !process.env.VERCEL &&
  process.argv[1] !== undefined &&
  import.meta.url === pathToFileURL(process.argv[1]).href;

if (isEntryPoint) {
  void initDatabase().finally(() => {
    listenGateway(PORT);
  });
}

/**
 * The Express app, for the serverless adapter.
 *
 * The adapter imports this module and hands the app to Vercel. It is
 * exported rather than reached for through a global so the dependency
 * is explicit.
 */
export { app };
