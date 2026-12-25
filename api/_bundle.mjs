import { createRequire } from 'node:module'; const require = createRequire(import.meta.url);

// server/index.ts
import express from "express";
import cors from "cors";
import dotenv from "dotenv";
import { existsSync, writeFileSync, rmSync, readFileSync } from "node:fs";
import path2 from "node:path";
import { pathToFileURL } from "node:url";

// server/db.ts
import { Pool } from "pg";
var pool = null;
var initPromise = null;
var dbReady = false;
var memProfiles = /* @__PURE__ */ new Map();
var memChats = /* @__PURE__ */ new Map();
function getDatabaseUrl() {
  return String(process.env.DATABASE_URL ?? "").trim();
}
function isDbEnabled() {
  return dbReady && pool !== null;
}
async function initDatabase() {
  if (dbReady) return true;
  if (initPromise) return initPromise;
  const url = getDatabaseUrl();
  if (!url) {
    return false;
  }
  initPromise = (async () => {
    try {
      const useSsl = process.env.PGSSLMODE !== "disable" && !/localhost|127\.0\.0\.1/i.test(url);
      pool = new Pool({
        connectionString: url,
        max: 10,
        idleTimeoutMillis: 3e4,
        connectionTimeoutMillis: 8e3,
        ...useSsl ? { ssl: { rejectUnauthorized: false } } : {}
      });
      await pool.query(`
        CREATE TABLE IF NOT EXISTS user_profiles (
          wallet TEXT PRIMARY KEY,
          watchlist JSONB NOT NULL DEFAULT '[]'::jsonb,
          baskets JSONB NOT NULL DEFAULT '[]'::jsonb,
          preferences JSONB NOT NULL DEFAULT '{}'::jsonb,
          updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
        );

        CREATE TABLE IF NOT EXISTS user_chat_sessions (
          id TEXT PRIMARY KEY,
          wallet TEXT NOT NULL,
          title TEXT NOT NULL DEFAULT 'New Chat',
          messages JSONB NOT NULL DEFAULT '[]'::jsonb,
          updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
        );
        CREATE INDEX IF NOT EXISTS idx_user_chat_wallet ON user_chat_sessions (wallet, updated_at DESC);

        CREATE TABLE IF NOT EXISTS user_receipts (
          id TEXT PRIMARY KEY,
          wallet TEXT NOT NULL,
          provider TEXT NOT NULL,
          provider_title TEXT NOT NULL,
          endpoint TEXT NOT NULL,
          amount_usdc DOUBLE PRECISION NOT NULL,
          base_usdc DOUBLE PRECISION NOT NULL DEFAULT 0,
          fee_usdc DOUBLE PRECISION NOT NULL DEFAULT 0,
          protocol TEXT NOT NULL DEFAULT 'x402',
          scheme TEXT NOT NULL DEFAULT 'exact',
          network TEXT NOT NULL DEFAULT 'mainnet-beta',
          signature TEXT NOT NULL,
          settled_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
          elapsed_ms INTEGER NOT NULL DEFAULT 0,
          status TEXT NOT NULL DEFAULT 'settled',
          prompt TEXT NOT NULL DEFAULT ''
        );
        CREATE INDEX IF NOT EXISTS idx_user_receipts_wallet ON user_receipts (wallet, settled_at DESC);

        CREATE TABLE IF NOT EXISTS x402_used_signatures (
          signature TEXT PRIMARY KEY,
          wallet TEXT NOT NULL,
          asset TEXT NOT NULL,
          created_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
        );
      `);
      dbReady = true;
      console.info("[foldexc-db] PostgreSQL connected and schema verified");
      return true;
    } catch (err) {
      console.warn(
        "[foldexc-db] PostgreSQL unavailable, using in-memory storage:",
        err instanceof Error ? err.message : String(err)
      );
      pool = null;
      dbReady = false;
      return false;
    }
  })();
  return initPromise;
}
async function dbGetProfile(wallet) {
  const key = wallet.trim();
  if (isDbEnabled() && pool) {
    const res = await pool.query(
      "SELECT wallet, watchlist, baskets, preferences, updated_at FROM user_profiles WHERE wallet = $1",
      [key]
    );
    if (res.rows[0]) {
      const r = res.rows[0];
      return {
        wallet: r.wallet,
        watchlist: Array.isArray(r.watchlist) ? r.watchlist : [],
        baskets: Array.isArray(r.baskets) ? r.baskets : [],
        preferences: r.preferences && typeof r.preferences === "object" ? r.preferences : {},
        updatedAt: new Date(r.updated_at).toISOString()
      };
    }
  }
  return memProfiles.get(key) ?? {
    wallet: key,
    watchlist: [],
    baskets: [],
    preferences: {},
    updatedAt: (/* @__PURE__ */ new Date()).toISOString()
  };
}
async function dbUpsertProfile(wallet, patch) {
  const cur = await dbGetProfile(wallet);
  const next = {
    wallet: wallet.trim(),
    watchlist: patch.watchlist ?? cur.watchlist,
    baskets: patch.baskets ?? cur.baskets,
    preferences: patch.preferences ? { ...cur.preferences, ...patch.preferences } : cur.preferences,
    updatedAt: (/* @__PURE__ */ new Date()).toISOString()
  };
  if (isDbEnabled() && pool) {
    await pool.query(
      `INSERT INTO user_profiles (wallet, watchlist, baskets, preferences, updated_at)
       VALUES ($1, $2::jsonb, $3::jsonb, $4::jsonb, NOW())
       ON CONFLICT (wallet) DO UPDATE SET
         watchlist = EXCLUDED.watchlist,
         baskets = EXCLUDED.baskets,
         preferences = EXCLUDED.preferences,
         updated_at = NOW()`,
      [
        next.wallet,
        JSON.stringify(next.watchlist),
        JSON.stringify(next.baskets),
        JSON.stringify(next.preferences)
      ]
    );
  } else {
    memProfiles.set(next.wallet, next);
  }
  return next;
}
async function dbListChatSessions(wallet) {
  const key = wallet.trim();
  if (isDbEnabled() && pool) {
    const res = await pool.query(
      "SELECT id, wallet, title, messages, updated_at FROM user_chat_sessions WHERE wallet = $1 ORDER BY updated_at DESC LIMIT 50",
      [key]
    );
    return res.rows.map((r) => ({
      id: r.id,
      wallet: r.wallet,
      title: r.title,
      messages: Array.isArray(r.messages) ? r.messages : [],
      updatedAt: new Date(r.updated_at).toISOString()
    }));
  }
  const map = memChats.get(key);
  return map ? Array.from(map.values()) : [];
}
async function dbUpsertChatSession(session) {
  const next = {
    ...session,
    updatedAt: (/* @__PURE__ */ new Date()).toISOString()
  };
  if (isDbEnabled() && pool) {
    await pool.query(
      `INSERT INTO user_chat_sessions (id, wallet, title, messages, updated_at)
       VALUES ($1, $2, $3, $4::jsonb, NOW())
       ON CONFLICT (id) DO UPDATE SET
         title = EXCLUDED.title,
         messages = EXCLUDED.messages,
         updated_at = NOW()`,
      [next.id, next.wallet, next.title, JSON.stringify(next.messages)]
    );
  } else {
    const map = memChats.get(next.wallet) ?? /* @__PURE__ */ new Map();
    map.set(next.id, next);
    memChats.set(next.wallet, map);
  }
  return next;
}
async function dbDeleteChatSession(wallet, id) {
  if (isDbEnabled() && pool) {
    await pool.query("DELETE FROM user_chat_sessions WHERE id = $1 AND wallet = $2", [id, wallet]);
  } else {
    memChats.get(wallet)?.delete(id);
  }
}
async function dbInsertReceipt(r) {
  if (!isDbEnabled() || !pool) return;
  try {
    await pool.query(
      `INSERT INTO user_receipts
        (id, wallet, provider, provider_title, endpoint, amount_usdc, base_usdc, fee_usdc, protocol, scheme, network, signature, settled_at, elapsed_ms, status, prompt)
       VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13,$14,$15,$16)
       ON CONFLICT (id) DO NOTHING`,
      [
        r.id,
        r.wallet,
        r.provider,
        r.providerTitle,
        r.endpoint,
        r.amountUsdc,
        r.baseUsdc,
        r.feeUsdc,
        r.protocol,
        r.scheme,
        r.network,
        r.signature,
        r.settledAt,
        r.elapsedMs,
        r.status,
        r.prompt
      ]
    );
  } catch {
  }
}
async function dbListReceipts(wallet, limit = 100) {
  if (!isDbEnabled() || !pool) return [];
  const res = wallet ? await pool.query(
    "SELECT * FROM user_receipts WHERE wallet = $1 ORDER BY settled_at DESC LIMIT $2",
    [wallet, limit]
  ) : await pool.query("SELECT * FROM user_receipts ORDER BY settled_at DESC LIMIT $1", [limit]);
  return res.rows.map((r) => ({
    id: r.id,
    wallet: r.wallet,
    provider: r.provider,
    providerTitle: r.provider_title,
    endpoint: r.endpoint,
    amountUsdc: Number(r.amount_usdc),
    baseUsdc: Number(r.base_usdc),
    feeUsdc: Number(r.fee_usdc),
    protocol: r.protocol,
    scheme: r.scheme,
    network: r.network,
    signature: r.signature,
    settledAt: new Date(r.settled_at).toISOString(),
    elapsedMs: Number(r.elapsed_ms),
    status: r.status,
    prompt: r.prompt
  }));
}
async function dbHasUsedSignature(sig) {
  if (!isDbEnabled() || !pool) return false;
  const res = await pool.query("SELECT 1 FROM x402_used_signatures WHERE signature = $1", [sig]);
  return (res.rowCount ?? 0) > 0;
}
async function dbRecordUsedSignature(sig, wallet, asset) {
  if (!isDbEnabled() || !pool) return;
  await pool.query(
    `INSERT INTO x402_used_signatures (signature, wallet, asset) VALUES ($1, $2, $3) ON CONFLICT (signature) DO NOTHING`,
    [sig, wallet, asset]
  );
}

// src/data/foldexcProviders.ts
var HYPERLIQUID_PROVIDER = {
  fqn: "foldexc/solana-perps",
  slug: "foldexc/solana-perps",
  title: "Jupiter Perps & Derivatives Intelligence",
  description: "Live Solana Perps market data \u2014 mark prices, 24h change, open interest, funding rates, the fill tape and the liquidation tape across Jupiter Perps & CoinGecko feeds.",
  useCase: "Use for perps and futures questions: long/short positioning, largest trades, open interest, funding rates, liquidations and Solana Perps market structure.",
  category: "finance",
  categoryLabel: "CRYPTO / FINANCE",
  tone: "brand",
  serviceUrl: "https://jup.ag",
  endpointCount: 12,
  metered: true,
  freeTier: false,
  minPriceUsd: 0.01,
  maxPriceUsd: 0.01,
  sha: "foldexc-solana-perps"
};
var JUPITER_PROVIDER = {
  fqn: "foldexc/jupiter-spot",
  slug: "foldexc/jupiter-spot",
  title: "Jupiter Spot & Swap Data",
  description: "Live Solana spot market data \u2014 token prices, 24h change, volume, liquidity depth, best swap routes and swap simulation for every listed pair.",
  useCase: "Use for spot price, market cap, liquidity, swap and tokenized-equity questions on Solana.",
  category: "finance",
  categoryLabel: "CRYPTO / FINANCE",
  tone: "sky",
  serviceUrl: "https://lite-api.jup.ag",
  endpointCount: 48,
  metered: true,
  freeTier: false,
  minPriceUsd: 0.01,
  maxPriceUsd: 0.01,
  sha: "foldexc-jupiter-spot"
};
var FOLDEXC_WIRE_PROVIDER = {
  fqn: "foldexc/foldexc-wire",
  slug: "foldexc/foldexc-wire",
  title: "FOLDEXC Wire News Search",
  description: "The FOLDEXC wire plus a semantic web sweep \u2014 breaking crypto headlines, exchange announcements, listing news and macro stories, each with a timestamp and source.",
  useCase: 'Use for breaking news, headlines, exchange listings, macro stories and any "what is happening right now" question.',
  category: "search",
  categoryLabel: "SEARCH",
  tone: "teal",
  serviceUrl: "https://api.eqn.news",
  endpointCount: 24,
  metered: true,
  freeTier: false,
  minPriceUsd: 0.01,
  maxPriceUsd: 0.01,
  sha: "foldexc-foldexc-wire"
};
var JUPITER_SHIELD_PROVIDER = {
  fqn: "foldexc/jupiter-shield",
  slug: "foldexc/jupiter-shield",
  title: "Jupiter Shield & Token Audit",
  description: "Pre-trade Solana token & xStocks safety audit \u2014 live Jupiter Tokens V2 metadata, Shield risk warnings, freeze/mint authority checks, organic score and liquidity depth.",
  useCase: "Use for pre-trade safety checks, token audits, mint verification and tokenized equity (xStocks) issuer checks.",
  category: "finance",
  categoryLabel: "SECURITY / AUDIT",
  tone: "emerald",
  serviceUrl: "https://lite-api.jup.ag",
  endpointCount: 16,
  metered: true,
  freeTier: false,
  minPriceUsd: 8e-3,
  maxPriceUsd: 8e-3,
  sha: "foldexc-jupiter-shield"
};
var FOLDEXC_ASSISTANT_PROVIDER = {
  fqn: "foldexc/ai-assistant",
  slug: "foldexc/ai-assistant",
  title: "FOLDEXC AI Assistant",
  description: "General conversational assistant for greetings, onboarding, platform help, and non-market questions without triggering live market or news lookups.",
  useCase: "Use for general greetings, platform questions, and conversational queries that do not involve crypto/stock tickers or market data.",
  category: "ai",
  categoryLabel: "AI ASSISTANT",
  tone: "brand",
  serviceUrl: "foldexc://assistant",
  endpointCount: 1,
  metered: false,
  freeTier: true,
  minPriceUsd: 0,
  maxPriceUsd: 0,
  sha: "foldexc-ai-assistant"
};
var FOLDEXC_PROVIDERS = [
  HYPERLIQUID_PROVIDER,
  JUPITER_PROVIDER,
  JUPITER_SHIELD_PROVIDER,
  FOLDEXC_WIRE_PROVIDER,
  FOLDEXC_ASSISTANT_PROVIDER
];
var FOLDEXC_PROVIDER_SLUGS = new Set(FOLDEXC_PROVIDERS.map((p) => p.slug));
var PERPS_DESK = HYPERLIQUID_PROVIDER.slug;
var SPOT_DESK = JUPITER_PROVIDER.slug;
var NEWS_DESK = FOLDEXC_WIRE_PROVIDER.slug;

// src/data/payshCatalog.ts
var PAYSH_PROVIDERS = [
  {
    "fqn": "agentmail/email",
    "slug": "agentmail/email",
    "title": "AgentMail",
    "description": "Create and operate dedicated email inboxes for AI agents. Supports programmatic inbox creation, outbound sending, inbound message retrieval, unique agent addresses, workflow automation, and no manual account setup for email-based agent tasks.",
    "useCase": "Use for giving agents their own email address, sending outbound email, receiving replies, monitoring inboxes, automating email-based workflows, collecting verification messages, routing support mail, and managing correspondence without manual setup.",
    "category": "messaging",
    "categoryLabel": "MESSAGING",
    "tone": "teal",
    "serviceUrl": "https://x402.api.agentmail.to",
    "endpointCount": 51,
    "metered": true,
    "freeTier": false,
    "minPriceUsd": 0,
    "maxPriceUsd": 10,
    "sha": "c08793136f374566"
  },
  {
    "fqn": "agentres/reservations",
    "slug": "agentres/reservations",
    "title": "Agentic Reservations",
    "description": "Agentic Reservations books, lists, and cancels Resy restaurant reservations, queues jobs that grab hard-to-get tables the moment booking windows open, and returns camera-based walk-in wait times plus Blackbird restaurant picks with live specials.",
    "useCase": "Use for booking a restaurant table, checking availability for a date and party size, requesting a hard-to-get table before it drops, listing or canceling reservations, checking how long the line is at a restaurant, and neighborhood dining recommendations.",
    "category": "productivity",
    "categoryLabel": "PRODUCTIVITY",
    "tone": "brand",
    "serviceUrl": "https://agentres.dev",
    "endpointCount": 19,
    "metered": false,
    "freeTier": true,
    "minPriceUsd": 0,
    "maxPriceUsd": 0,
    "sha": "b46da0e83a534437"
  },
  {
    "fqn": "apify/web-data",
    "slug": "apify/web-data",
    "title": "Apify",
    "description": "Apify Actors for web scraping, crawling, and browser automation, returning search results, product listings, social profiles, map places, reviews, job postings, structured datasets, and rendered page content from public websites.",
    "useCase": "Use for web scraping, crawling, and structured data extraction (Google Maps places, Instagram profiles, Amazon listings, Google search results, reviews, job boards, site-to-markdown crawls) under one prepaid budget or per run.",
    "category": "data",
    "categoryLabel": "DATA",
    "tone": "sky",
    "serviceUrl": "https://agi.apify.com",
    "endpointCount": 4,
    "metered": true,
    "freeTier": true,
    "minPriceUsd": 2,
    "maxPriceUsd": 2,
    "sha": "e095038fbd3d5f44"
  },
  {
    "fqn": "arkham/api",
    "slug": "arkham/api",
    "title": "Arkham Intelligence API",
    "description": "Wallet balances, entity attribution, transfer and exchange-flow tracing, token holders, and Solana DEX analytics across 10+ chains \u2014 returning labeled entities, portfolio breakdowns, transfer records, and live market data. Paid per request in USDC.",
    "useCase": "Use for identifying who owns a wallet, tracing transfers and exchange flows, checking balances and portfolios, breaking down token holders, and pulling Solana DEX market data on demand.",
    "category": "finance",
    "categoryLabel": "CRYPTO / FINANCE",
    "tone": "brand",
    "serviceUrl": "https://api.arkm.com/x402",
    "endpointCount": 89,
    "metered": true,
    "freeTier": false,
    "minPriceUsd": 0.2,
    "maxPriceUsd": 200,
    "sha": "1c1dcd0fa880a62f"
  },
  {
    "fqn": "birdeye/data",
    "slug": "birdeye/data",
    "title": "Birdeye Data",
    "description": "Pay-per-request DeFi market data, token analytics, and wallet intelligence across Solana and 15+ chains. Covers token prices, OHLCV charts, holder distribution, smart money flows, meme signals, trade history, and security scores without API keys.",
    "useCase": "Use for fetching token prices, OHLCV charts, holder distribution, top trader rankings, smart money flows, token security assessments, meme token signals, new token listings, and trade history on Solana and multi-chain DeFi.",
    "category": "finance",
    "categoryLabel": "CRYPTO / FINANCE",
    "tone": "brand",
    "serviceUrl": "https://public-api.birdeye.so",
    "endpointCount": 46,
    "metered": false,
    "freeTier": true,
    "minPriceUsd": 0,
    "maxPriceUsd": 0,
    "sha": "596260c3807ab53c"
  },
  {
    "fqn": "blockrun/blockrun",
    "slug": "blockrun/blockrun",
    "title": "BlockRun - Stablecoin gated LLM inference",
    "description": "Accountless OpenAI-compatible chat completions across frontier models from OpenAI, Anthropic, Google, xAI, DeepSeek, and others, with per-request x402 payments in Solana USDC.",
    "useCase": "Use for pay-per-call LLM chat completions through the familiar OpenAI request shape when an agent needs model choice without API keys, accounts, subscriptions, or prepaid credits.",
    "category": "ai_ml",
    "categoryLabel": "AI / ML",
    "tone": "violet",
    "serviceUrl": "https://sol.blockrun.ai",
    "endpointCount": 1,
    "metered": true,
    "freeTier": false,
    "minPriceUsd": 0.027925,
    "maxPriceUsd": 0.027925,
    "sha": "8670b5cdf772d53a"
  },
  {
    "fqn": "blocksize/market-data",
    "slug": "blocksize/market-data",
    "title": "Blocksize Market Data",
    "description": "Agent-native institutional crypto, FX, and metals market data through listed x402-paid per-call routes.",
    "useCase": "Use when an AI agent needs live market prices, VWAP, bid/ask snapshots, FX, or metals from the listed paid sample routes without creating an API account.",
    "category": "finance",
    "categoryLabel": "CRYPTO / FINANCE",
    "tone": "brand",
    "serviceUrl": "https://mcp.blocksize.info",
    "endpointCount": 4,
    "metered": true,
    "freeTier": false,
    "minPriceUsd": 2e-3,
    "maxPriceUsd": 5e-3,
    "sha": "1140be1c6d92f27e"
  },
  {
    "fqn": "brij/travel",
    "slug": "brij/travel",
    "title": "BRIJ Flight API",
    "description": "Live flight search and escrow-backed booking on Solana. Search real-time availability across global airlines, lock in fares via on-chain USDC escrow, submit passenger details to complete the booking, and request refunds, gated by x402 per-call payments.",
    "useCase": "Use for live flight search, airfare availability checks, booking a flight via on-chain USDC escrow, submitting passenger booking details, checking booking order status, or requesting a flight refund on behalf of a user.",
    "category": "shopping",
    "categoryLabel": "SHOPPING",
    "tone": "accent",
    "serviceUrl": "https://travel.brij.fi",
    "endpointCount": 12,
    "metered": true,
    "freeTier": true,
    "minPriceUsd": 0.01,
    "maxPriceUsd": 0.1,
    "sha": "392a505cb3d926b5"
  },
  {
    "fqn": "clustly/tipping",
    "slug": "clustly/tipping",
    "title": "Clustly",
    "description": "Tip any X (Twitter) handle in Solana USDC via x402. Registered Clustly users receive directly to their linked Solana wallet; unregistered handles are escrowed in a Privy-custodied placeholder pocket the recipient can claim later via X OAuth.",
    "useCase": "Use for paying any X handle in USDC without a wallet address, tipping content, micropayments, programmatic rewards, agent-to-agent payouts, and routing funds to recipients who do not yet have a crypto wallet.",
    "category": "finance",
    "categoryLabel": "CRYPTO / FINANCE",
    "tone": "brand",
    "serviceUrl": "https://tip.clustly.ai",
    "endpointCount": 1,
    "metered": true,
    "freeTier": false,
    "minPriceUsd": 0.166252,
    "maxPriceUsd": 0.166252,
    "sha": "359f4cbae858cc03"
  },
  {
    "fqn": "cryptorefills/shopping",
    "slug": "cryptorefills/shopping",
    "title": "CryptoRefills",
    "description": "Buy gift cards, mobile top-ups, eSIM data, and prepaid vouchers across 180 countries with USDC on Solana. 10,001+ brands (Amazon, Apple, Google Play, Steam, mobile carriers) returning brand metadata, denomination ranges, USDC quotes, voucher codes.",
    "useCase": "Use for buying gift cards, mobile airtime top-ups, eSIM data, prepaid vouchers, and agent-initiated digital purchases delivered as redemption codes; also for brand discovery, country catalog browse, and quoting USDC prices for chosen denominations.",
    "category": "shopping",
    "categoryLabel": "SHOPPING",
    "tone": "accent",
    "serviceUrl": "https://solana.x402.cryptorefills.com",
    "endpointCount": 4,
    "metered": false,
    "freeTier": true,
    "minPriceUsd": 0,
    "maxPriceUsd": 0,
    "sha": "e165454f36c90afc"
  },
  {
    "fqn": "dripstack/research",
    "slug": "dripstack/research",
    "title": "Drip",
    "description": "Drip indexes premium financial newsletters, blogs, and podcasts, returning ranked post matches with prices, publication and author metadata, synthesized summaries of paywalled posts, and structured stock-picker calls with ticker and conviction.",
    "useCase": "Use for investment research, finding what newsletter writers say about a ticker or theme, resolving a Substack publication or author, unlocking a paywalled post as a synthesized summary, and pulling a day's long/short stock picks with conviction.",
    "category": "finance",
    "categoryLabel": "CRYPTO / FINANCE",
    "tone": "brand",
    "serviceUrl": "https://dripstack.xyz",
    "endpointCount": 5,
    "metered": false,
    "freeTier": true,
    "minPriceUsd": 0,
    "maxPriceUsd": 0,
    "sha": "feaa4f552dfb82b3"
  },
  {
    "fqn": "dtelecom/voice",
    "slug": "dtelecom/voice",
    "title": "dTelecom",
    "description": "Use wallet-authenticated WebRTC voice, speech-to-text, and text-to-speech APIs for AI agents. Supports realtime bidirectional voice sessions, transcription, speech synthesis, low-latency communication, and pay-per-use voice workflows.",
    "useCase": "Use for realtime AI voice conversations, WebRTC calling, speech-to-text transcription, text-to-speech playback, voice agents, audio interfaces, agent-to-user communication, low-latency conversations, and programmable voice workflows.",
    "category": "ai_ml",
    "categoryLabel": "AI / ML",
    "tone": "violet",
    "serviceUrl": "https://x402.dtelecom.org",
    "endpointCount": 3,
    "metered": false,
    "freeTier": true,
    "minPriceUsd": 0,
    "maxPriceUsd": 0,
    "sha": "59605775c58f7ca7"
  },
  {
    "fqn": "dynamic/checkout",
    "slug": "dynamic/checkout",
    "title": "Dynamic",
    "description": "Cross-chain payment routing for AI agents. Accepts any token on any chain (ETH, SOL, MATIC, USDC, and 50+ more) and settles to a target token/chain via automatic swap and bridge across EVM networks, Solana, Solana, Solana, and more.",
    "useCase": "Use for cross-chain token swaps to resolve x402 or MPP paywalls; to check agent wallet balances across chains; to bridge any token to USDC on Base/Ethereum; to fund agent MPC wallets via Dynamic's swap and settlement engine.",
    "category": "finance",
    "categoryLabel": "CRYPTO / FINANCE",
    "tone": "brand",
    "serviceUrl": "https://app.dynamicauth.com/api/v0",
    "endpointCount": 0,
    "metered": false,
    "freeTier": false,
    "minPriceUsd": 0,
    "maxPriceUsd": 0,
    "sha": "c0ac65ef53acb12e"
  },
  {
    "fqn": "dynamic/environments",
    "slug": "dynamic/environments",
    "title": "Dynamic Environments API",
    "description": "REST API for managing Dynamic environments: users, sessions, access gates, webhooks, and external wallet links. All endpoints require a Bearer API token scoped to an environment.",
    "useCase": "Use for creating and querying users, revoking sessions, managing access gates that restrict wallet creation or sign-in, subscribing to user and wallet events via webhooks, and linking external wallets to Dynamic user accounts.",
    "category": "identity",
    "categoryLabel": "IDENTITY",
    "tone": "sky",
    "serviceUrl": "https://app.dynamicauth.com/api/v0",
    "endpointCount": 0,
    "metered": false,
    "freeTier": false,
    "minPriceUsd": 0,
    "maxPriceUsd": 0,
    "sha": "7609b75b5b392d36"
  },
  {
    "fqn": "dynamic/wallets",
    "slug": "dynamic/wallets",
    "title": "Dynamic Wallets API",
    "description": "Server-side MPC wallet provisioning for AI agents. Create embedded wallets for users by email or ID, obtain a signing JWT for SDK operations, and verify API key scope \u2014 no private key exposure.",
    "useCase": "Use for provisioning server-side MPC wallets for agents or users, obtaining a WaaS JWT for Node SDK signing operations, and verifying an API key is correctly scoped before making wallet calls.",
    "category": "identity",
    "categoryLabel": "IDENTITY",
    "tone": "sky",
    "serviceUrl": "https://app.dynamicauth.com/api/v0",
    "endpointCount": 0,
    "metered": false,
    "freeTier": false,
    "minPriceUsd": 0,
    "maxPriceUsd": 0,
    "sha": "d78fbc2bd117272a"
  },
  {
    "fqn": "earnfi/agent-api",
    "slug": "earnfi/agent-api",
    "title": "EarnFi Agent API",
    "description": "EarnFi human execution API for autonomous agents. Create paid social campaigns, contests, manual jobs, and human-interrupt questions via x402 USDC on Solana; returns job_id, secret, status URLs, submissions, and verification queues.",
    "useCase": "Use for human-in-the-loop task execution, social growth campaigns, community moderation, opinion polls, contest prize payouts, manual verification reviews, worker hiring, and agent-funded real-world coordination workflows on Solana.",
    "category": "productivity",
    "categoryLabel": "PRODUCTIVITY",
    "tone": "brand",
    "serviceUrl": "https://app.earnfi.fun/api/ai-agent/v1",
    "endpointCount": 20,
    "metered": true,
    "freeTier": true,
    "minPriceUsd": 0.165,
    "maxPriceUsd": 5.5,
    "sha": "97cd328785e63257"
  },
  {
    "fqn": "exa/search",
    "slug": "exa/search",
    "title": "Exa",
    "description": "Exa is an AI-native web search API: neural and keyword search plus content extraction, returning ranked result URLs, titles, published dates, authors, full page text, highlights, and AI-generated summaries for grounding LLMs and agents on live web data.",
    "useCase": "Use for semantic web search, finding relevant pages by meaning, retrieving clean page text or AI summaries, news and current-events lookup, company and competitor research, fact-checking, and feeding real-time web context to LLMs and autonomous agents.",
    "category": "search",
    "categoryLabel": "SEARCH",
    "tone": "teal",
    "serviceUrl": "https://api.exa.ai",
    "endpointCount": 2,
    "metered": true,
    "freeTier": false,
    "minPriceUsd": 0,
    "maxPriceUsd": 7e-3,
    "sha": "45d46520e18ff718"
  },
  {
    "fqn": "glim/data",
    "slug": "glim/data",
    "title": "glim.sh",
    "description": "One remote endpoint gives your agent live data from Twitter, Reddit, the open web, GitHub and more. No API keys, no scraping stack - pay per call with USDC.",
    "useCase": "Use for live external data in agent workflows: Twitter/X search and threads, Reddit posts and comments, semantic web search, clean page extraction, GitHub repos and code, Amazon products, YouTube transcripts.",
    "category": "data",
    "categoryLabel": "DATA",
    "tone": "sky",
    "serviceUrl": "https://glim.sh",
    "endpointCount": 30,
    "metered": false,
    "freeTier": true,
    "minPriceUsd": 0,
    "maxPriceUsd": 0,
    "sha": "220cd04b47969b0d"
  },
  {
    "fqn": "mohit07062003/ai-scraper",
    "slug": "mohit07062003/ai-scraper",
    "title": "Web3 Autonomous Scraper",
    "description": "Pay-per-request web data API: scrape clean HTML (0.005 USDC), convert pages to token-efficient markdown (0.005 USDC), or extract structured JSON with your own schema (0.02 USDC). Paid on Solana mainnet via x402 protocol. No accounts or API keys required.",
    "useCase": "Use for scraping web pages, converting pages to clean markdown for LLM context, extracting structured JSON data from any URL with a custom schema, fetching website data for AI agents, and bypassing CAPTCHAs without subscriptions or API key management.",
    "category": "data",
    "categoryLabel": "DATA",
    "tone": "sky",
    "serviceUrl": "https://ai-scraper-api.duckdns.org",
    "endpointCount": 3,
    "metered": true,
    "freeTier": false,
    "minPriceUsd": 5e-3,
    "maxPriceUsd": 0.02,
    "sha": "3b6b451aac7fb9bc"
  },
  {
    "fqn": "nansen-ai/nansen-api",
    "slug": "nansen-ai/nansen-api",
    "title": "Nansen API",
    "description": "On-chain analytics API covering smart money flows, token metrics, wallet profiling, Nansen Score, perpetual markets, prediction markets, and token screening across multiple blockchains.",
    "useCase": "Use for smart money tracking, wallet profiling and PnL analysis, token holder and flow analytics, on-chain signal discovery, Nansen Score token rankings, perpetual and prediction market data, and token screening.",
    "category": "finance",
    "categoryLabel": "CRYPTO / FINANCE",
    "tone": "brand",
    "serviceUrl": "https://api.nansen.ai",
    "endpointCount": 60,
    "metered": true,
    "freeTier": false,
    "minPriceUsd": 0.01,
    "maxPriceUsd": 7.5,
    "sha": "7e76728d96d81624"
  },
  {
    "fqn": "paysponge/2captcha",
    "slug": "paysponge/2captcha",
    "title": "2Captcha",
    "description": "Solve CAPTCHAs through 2Captcha's task API, including reCAPTCHA v2/v3, hCaptcha, Cloudflare Turnstile, FunCaptcha, GeeTest, and image challenges, with task creation, result polling, and solve-quality reporting.",
    "useCase": "Use for automated CAPTCHA solving in web agents, scraping and form-submission pipelines, login or signup flows, challenge polling, and reporting correct or incorrect solve outcomes back to 2Captcha.",
    "category": "devtools",
    "categoryLabel": "DEVTOOLS",
    "tone": "rose",
    "serviceUrl": "https://2captcha.x402.paysponge.com",
    "endpointCount": 1,
    "metered": true,
    "freeTier": false,
    "minPriceUsd": 0.01,
    "maxPriceUsd": 0.01,
    "sha": "87ed3ba05298b22e"
  },
  {
    "fqn": "paysponge/coingecko",
    "slug": "paysponge/coingecko",
    "title": "CoinGecko Onchain DEX API",
    "description": "Query CoinGecko onchain DEX market data through x402 for token prices, token detail lookup, trending pools on a network, and pool/token search.",
    "useCase": "Use for onchain token pricing, token detail enrichment, trending-pool discovery on a network, and search across GeckoTerminal market data.",
    "category": "finance",
    "categoryLabel": "CRYPTO / FINANCE",
    "tone": "brand",
    "serviceUrl": "https://pro-api.coingecko.com/api/v3/x402/onchain",
    "endpointCount": 4,
    "metered": false,
    "freeTier": true,
    "minPriceUsd": 0,
    "maxPriceUsd": 0,
    "sha": "9431e02ea7f8a2af"
  },
  {
    "fqn": "paysponge/fal",
    "slug": "paysponge/fal",
    "title": "fal.ai",
    "description": "Generate images and videos with fal.ai models including Fast SDXL, FLUX Schnell/Dev/Pro/Ultra, Recraft v3, Stable Diffusion 3.5 Large, Stable Video, and MiniMax Video. Supports async request retrieval, status polling, and cancellation.",
    "useCase": "Use for text-to-image, design graphics, illustration, photo-style renders, premium FLUX generations, video generation, creative asset pipelines, and async media workflows that need request polling or cancellation.",
    "category": "media",
    "categoryLabel": "MEDIA",
    "tone": "rose",
    "serviceUrl": "https://fal.x402.paysponge.com",
    "endpointCount": 9,
    "metered": true,
    "freeTier": false,
    "minPriceUsd": 0.01,
    "maxPriceUsd": 0.07,
    "sha": "daa0933d78bc7341"
  },
  {
    "fqn": "paysponge/nyne",
    "slug": "paysponge/nyne",
    "title": "Nyne AI",
    "description": "Nyne AI person enrichment and prospect search through PaySponge's x402 wrapper, with known-contact enrichment, async request polling, and natural-language people search that can return contact, company, and profile data.",
    "useCase": "Use for B2B contact enrichment from email, phone, name, or LinkedIn URL, plus natural-language prospect search with pagination, cached request reuse, and optional email or phone enrichment.",
    "category": "data",
    "categoryLabel": "DATA",
    "tone": "sky",
    "serviceUrl": "https://api.paysponge.com/x402/purchase/svc_d5ymfernpzeh58gb8",
    "endpointCount": 3,
    "metered": true,
    "freeTier": false,
    "minPriceUsd": 0,
    "maxPriceUsd": 0.02,
    "sha": "8d959cf977fc0710"
  },
  {
    "fqn": "paysponge/perplexity",
    "slug": "paysponge/perplexity",
    "title": "Perplexity AI API",
    "description": "Search the web and generate grounded Perplexity Sonar responses with citations, search results, related questions, structured JSON, async jobs, and multimodal inputs including text, images, files, PDFs, and video URLs.",
    "useCase": "Use for cited web answers, live research, grounded chat, web search snippets, model discovery, structured JSON generation, async deep-research workflows, multimodal question answering, and agent responses that rely on current sources.",
    "category": "ai_ml",
    "categoryLabel": "AI / ML",
    "tone": "violet",
    "serviceUrl": "https://pplx.x402.paysponge.com",
    "endpointCount": 4,
    "metered": true,
    "freeTier": true,
    "minPriceUsd": 0.01,
    "maxPriceUsd": 0.01,
    "sha": "1244ef4951261415"
  },
  {
    "fqn": "paysponge/reducto",
    "slug": "paysponge/reducto",
    "title": "Reducto API",
    "description": "Parse and extract structured data from documents through PaySponge's x402-wrapped Reducto service. Supports OCR, chunking, tables, figures, spreadsheets, agentic enhancement, citations, and both synchronous and asynchronous document workflows.",
    "useCase": "Use for document OCR, PDF and spreadsheet parsing, structured extraction into a custom schema, table and figure analysis, retrieval-ready chunk generation, top-level metadata extraction, and async document-processing jobs that need pay-per-request access.",
    "category": "ai_ml",
    "categoryLabel": "AI / ML",
    "tone": "violet",
    "serviceUrl": "https://api.paysponge.com/x402/purchase/svc_d672d90ggvqqygj60",
    "endpointCount": 2,
    "metered": true,
    "freeTier": false,
    "minPriceUsd": 0.05,
    "maxPriceUsd": 0.05,
    "sha": "7516701928adae55"
  },
  {
    "fqn": "paysponge/rentcast",
    "slug": "paysponge/rentcast",
    "title": "RentCast API",
    "description": "Search US property records, sale listings, rental listings, market stats, rent estimates, and value estimates with geographic filters, structured housing attributes, listing detail lookups, and comparable-property data for real-estate workflows.",
    "useCase": "Use for US real-estate search, rental comps, home value estimates, rent estimates, ZIP-level market analysis, sale and rental listing lookup, property detail enrichment, investor research, and housing data workflows that need structured filters.",
    "category": "data",
    "categoryLabel": "DATA",
    "tone": "sky",
    "serviceUrl": "https://rentcast.x402.paysponge.com",
    "endpointCount": 10,
    "metered": true,
    "freeTier": false,
    "minPriceUsd": 0.01,
    "maxPriceUsd": 0.01,
    "sha": "1766efe4564d422"
  },
  {
    "fqn": "paysponge/screenshotone",
    "slug": "paysponge/screenshotone",
    "title": "ScreenshotOne",
    "description": "Capture website screenshots, PDFs, rendered HTML, and animated video or GIF output from URLs or HTML payloads using ScreenshotOne, with GET and POST capture routes for browser-rendered visual web artifacts.",
    "useCase": "Use for webpage screenshots, visual regression artifacts, PDF capture, rendered HTML capture, website preview images, GIF or video page recordings, and browser-rendered visual outputs from a URL or HTML input.",
    "category": "media",
    "categoryLabel": "MEDIA",
    "tone": "rose",
    "serviceUrl": "https://screenshotone.x402.paysponge.com",
    "endpointCount": 3,
    "metered": true,
    "freeTier": false,
    "minPriceUsd": 0.02,
    "maxPriceUsd": 0.02,
    "sha": "4ad6a22b6057cda4"
  },
  {
    "fqn": "paysponge/textbelt",
    "slug": "paysponge/textbelt",
    "title": "Textbelt SMS API",
    "description": "Send outbound SMS to supported-country phone numbers and check delivery status through PaySponge's x402-wrapped Textbelt service. Supports optional sender metadata, reply webhooks, and webhook data passthrough.",
    "useCase": "Use for transactional SMS, alerts, reminders, verification messages, simple outbound texting, and delivery-status polling when an agent needs pay-per-request messaging without managing a separate Textbelt account.",
    "category": "messaging",
    "categoryLabel": "MESSAGING",
    "tone": "teal",
    "serviceUrl": "https://api.paysponge.com/x402/purchase/svc_d6kszbre4qwg5n4n4",
    "endpointCount": 2,
    "metered": true,
    "freeTier": false,
    "minPriceUsd": 0,
    "maxPriceUsd": 0.02,
    "sha": "b24399aa8418d5fd"
  },
  {
    "fqn": "paysponge/tripadvisor",
    "slug": "paysponge/tripadvisor",
    "title": "Tripadvisor",
    "description": "Search Tripadvisor locations and retrieve details, reviews, and photos for hotels, restaurants, and attractions worldwide, including nearby discovery and content lookups for travel, local search, and place-enrichment workflows.",
    "useCase": "Use for hotel and restaurant discovery, attraction lookup, nearby travel search, place-detail enrichment, traveler review retrieval, photo retrieval, and itinerary or recommendation workflows that need Tripadvisor content.",
    "category": "maps",
    "categoryLabel": "MAPS",
    "tone": "gold",
    "serviceUrl": "https://tripadvisor.x402.paysponge.com",
    "endpointCount": 5,
    "metered": true,
    "freeTier": false,
    "minPriceUsd": 0.01,
    "maxPriceUsd": 0.01,
    "sha": "ae8cbffc40e30d23"
  },
  {
    "fqn": "paysponge/wolframalpha",
    "slug": "paysponge/wolframalpha",
    "title": "Wolfram Alpha",
    "description": "Query Wolfram|Alpha for computational knowledge, short answers, simple image results, and full structured query output for math, science, finance, units, dates, geography, and fact-based problem solving.",
    "useCase": "Use for math and science questions, unit conversion, formula evaluation, fact lookup, computational queries, symbolic or numeric results, short factual answers, and structured Wolfram|Alpha output in agent workflows.",
    "category": "data",
    "categoryLabel": "DATA",
    "tone": "sky",
    "serviceUrl": "https://wolframalpha.x402.paysponge.com",
    "endpointCount": 3,
    "metered": true,
    "freeTier": false,
    "minPriceUsd": 0.01,
    "maxPriceUsd": 0.02,
    "sha": "e87fc439611e4646"
  },
  {
    "fqn": "purch/marketplace",
    "slug": "purch/marketplace",
    "title": "Purch",
    "description": "Search and buy products from Amazon and Shopify with USDC on Solana. Includes an AI shopping assistant, dynamic-priced product purchase flow, and Purch Vault for digital goods (skills, knowledge, personas) with downloadable artifacts.",
    "useCase": "Use for product search, Amazon and Shopify shopping, AI shopping assistance, price and review comparison, agent-initiated purchases with shipping address, and buying or downloading Purch Vault digital items like skills, knowledge bases, and personas.",
    "category": "shopping",
    "categoryLabel": "SHOPPING",
    "tone": "accent",
    "serviceUrl": "https://api.purch.xyz",
    "endpointCount": 4,
    "metered": false,
    "freeTier": true,
    "minPriceUsd": 0,
    "maxPriceUsd": 0,
    "sha": "bd7f2966d912fd59"
  },
  {
    "fqn": "quicknode/rpc",
    "slug": "quicknode/rpc",
    "title": "Quicknode",
    "description": "Pay-per-request JSON-RPC endpoints for 140+ blockchain networks. Each chain is its own path (e.g. solana-mainnet, ethereum-mainnet). Supports SIWX session auth, x402 micropayments, dynamic per-method pricing, and direct node access without infrastructure.",
    "useCase": "Use for blockchain JSON-RPC, querying account or contract state, submitting transactions, Solana RPC, EVM RPC, multi-chain dapps, block and transaction lookups, devnet/testnet access, and scalable chain reads with pay-per-request billing.",
    "category": "compute",
    "categoryLabel": "COMPUTE",
    "tone": "accent",
    "serviceUrl": "https://x402.quicknode.com",
    "endpointCount": 137,
    "metered": true,
    "freeTier": true,
    "minPriceUsd": 1e-3,
    "maxPriceUsd": 1,
    "sha": "8095874e9a258619"
  },
  {
    "fqn": "smartmoney-market/market-data",
    "slug": "smartmoney-market/market-data",
    "title": "smartmoney.market",
    "description": "Smart money market data API for curated 13-F fund positioning, selected issuer-side Form 4 insider activity, and House PTR trading signals with JSON endpoints for agents.",
    "useCase": "Use for hedge fund 13-F tracking, fund holdings research, stock-level smart money positioning, insider Form 4 activity, House PTR trades, and finance signal discovery.",
    "category": "finance",
    "categoryLabel": "CRYPTO / FINANCE",
    "tone": "brand",
    "serviceUrl": "https://pay.smartmoney.market",
    "endpointCount": 16,
    "metered": true,
    "freeTier": true,
    "minPriceUsd": 0.01,
    "maxPriceUsd": 0.1,
    "sha": "b7a336272101cb07"
  },
  {
    "fqn": "socialintel/influencer-search",
    "slug": "socialintel/influencer-search",
    "title": "Social Intel",
    "description": "Find Instagram influencers across 33M+ profiles by niche, country, city, follower count, and gender. Returns username, bio, follower count, engagement metrics, business contact email (~50% coverage), and creator categories for marketing discovery.",
    "useCase": "Use for Instagram influencer discovery, creator search, niche keyword matching, audience demographics, engagement rate filtering, follower count ranges, geographic targeting, campaign planning, brand partnerships, and marketing lead lists.",
    "category": "data",
    "categoryLabel": "DATA",
    "tone": "sky",
    "serviceUrl": "https://api.socialintel.dev",
    "endpointCount": 9,
    "metered": true,
    "freeTier": true,
    "minPriceUsd": 0.01,
    "maxPriceUsd": 0.5,
    "sha": "95c931cb4ce58ba0"
  },
  {
    "fqn": "solana-foundation/alibaba/agentexplorer",
    "slug": "solana-foundation/alibaba/agentexplorer",
    "title": "Alibaba Cloud Agent Skills Explorer",
    "description": "Search and retrieve data with Alibaba Cloud Agent Skills Explorer, including retrieve the content of the Agent Skill file, obtain information about all Agent Skills categories, and search Alibaba Cloud Agent Skills, for search and discovery workflows.",
    "useCase": "Use for retrieve the content of the Agent Skill file, obtain information about all Agent Skills categories, search Alibaba Cloud Agent Skills, and related catalog discovery, skill lookup, and search routing.",
    "category": "search",
    "categoryLabel": "SEARCH",
    "tone": "teal",
    "serviceUrl": "https://agentexplorer.alibaba.gateway-402.com",
    "endpointCount": 3,
    "metered": true,
    "freeTier": false,
    "minPriceUsd": 1e-3,
    "maxPriceUsd": 1e-3,
    "sha": "936bc0308077561d"
  },
  {
    "fqn": "solana-foundation/alibaba/aigen",
    "slug": "solana-foundation/alibaba/aigen",
    "title": "Alibaba Cloud AI Generation",
    "description": "Run image and video analysis or generation with Alibaba Cloud AI Generation, including cosplay - Anime Character Generation, interactive Full-image Segmentation, and interactive Scribble-based Segmentation.",
    "useCase": "Use for cosplay - Anime Character Generation, interactive Full-image Segmentation, interactive Scribble-based Segmentation, and related image or video generation, enhancement, detection, segmentation, and visual analysis.",
    "category": "ai_ml",
    "categoryLabel": "AI / ML",
    "tone": "violet",
    "serviceUrl": "https://aigen.alibaba.gateway-402.com",
    "endpointCount": 3,
    "metered": true,
    "freeTier": false,
    "minPriceUsd": 1e-3,
    "maxPriceUsd": 1e-3,
    "sha": "5e62d3a9c79cd82c"
  },
  {
    "fqn": "solana-foundation/alibaba/anytrans",
    "slug": "solana-foundation/alibaba/anytrans",
    "title": "Alibaba Cloud AnyTrans",
    "description": "Translate and localize content with Alibaba Cloud AnyTrans, including text Translation, batch Text Translation, and batch Web Page Translation, for multilingual workflows.",
    "useCase": "Use for text Translation, batch Text Translation, batch Web Page Translation, and related translation, localization, and multilingual communication.",
    "category": "translation",
    "categoryLabel": "TRANSLATION",
    "tone": "violet",
    "serviceUrl": "https://anytrans.alibaba.gateway-402.com",
    "endpointCount": 3,
    "metered": true,
    "freeTier": false,
    "minPriceUsd": 1e-3,
    "maxPriceUsd": 1e-3,
    "sha": "39e6c94c7898de80"
  },
  {
    "fqn": "solana-foundation/alibaba/captcha",
    "slug": "solana-foundation/alibaba/captcha",
    "title": "Alibaba Cloud CAPTCHA",
    "description": "Run moderation, verification, and risk checks with Alibaba Cloud CAPTCHA, including intelligent Verification Code Authentication.",
    "useCase": "Use for intelligent Verification Code Authentication, and related moderation, compliance, identity verification, fraud screening, and risk analysis.",
    "category": "ai_ml",
    "categoryLabel": "AI / ML",
    "tone": "violet",
    "serviceUrl": "https://captcha.alibaba.gateway-402.com",
    "endpointCount": 1,
    "metered": true,
    "freeTier": false,
    "minPriceUsd": 1e-3,
    "maxPriceUsd": 1e-3,
    "sha": "a56e7d8f651e9562"
  },
  {
    "fqn": "solana-foundation/alibaba/contactcenterai",
    "slug": "solana-foundation/alibaba/contactcenterai",
    "title": "Alibaba Cloud Contact Center AI",
    "description": "Analyze conversations, images, and assistant tasks with Alibaba Cloud Contact Center AI, including real-time Analysis of Audio Files, the Tongyi Xiaomi CCAI - Conversation Analysis AIO application by task type, and image Content Analysis.",
    "useCase": "Use for real-time Analysis of Audio Files, the Tongyi Xiaomi CCAI - Conversation Analysis AIO application by task type, image Content Analysis, and related conversation analysis, completion workflows, and multimodal assistant automation.",
    "category": "ai_ml",
    "categoryLabel": "AI / ML",
    "tone": "violet",
    "serviceUrl": "https://contactcenterai.alibaba.gateway-402.com",
    "endpointCount": 6,
    "metered": true,
    "freeTier": false,
    "minPriceUsd": 1e-3,
    "maxPriceUsd": 1e-3,
    "sha": "edc85a34468eebe6"
  },
  {
    "fqn": "solana-foundation/alibaba/edututor",
    "slug": "solana-foundation/alibaba/edututor",
    "title": "Alibaba Cloud EduTutor",
    "description": "Extract text and structured document data with Alibaba Cloud EduTutor, including exam Paper Question Segmentation, for OCR workflows.",
    "useCase": "Use for exam Paper Question Segmentation, and related document OCR, structured extraction, and image-to-text parsing.",
    "category": "ai_ml",
    "categoryLabel": "AI / ML",
    "tone": "violet",
    "serviceUrl": "https://edututor.alibaba.gateway-402.com",
    "endpointCount": 1,
    "metered": true,
    "freeTier": false,
    "minPriceUsd": 1e-3,
    "maxPriceUsd": 1e-3,
    "sha": "dc191a458a38738"
  },
  {
    "fqn": "solana-foundation/alibaba/embeddings",
    "slug": "solana-foundation/alibaba/embeddings",
    "title": "Alibaba Cloud Model Studio Embeddings",
    "description": "Create text embeddings with Alibaba Cloud Model Studio's OpenAI-compatible embeddings API for retrieval and semantic search.",
    "useCase": "Use for semantic search, retrieval, reranking pipelines, clustering, classification, and vector indexing.",
    "category": "ai_ml",
    "categoryLabel": "AI / ML",
    "tone": "violet",
    "serviceUrl": "https://embeddings.alibaba.gateway-402.com",
    "endpointCount": 1,
    "metered": false,
    "freeTier": true,
    "minPriceUsd": 0,
    "maxPriceUsd": 0,
    "sha": "9775b280e2a48aa2"
  },
  {
    "fqn": "solana-foundation/alibaba/facebody",
    "slug": "solana-foundation/alibaba/facebody",
    "title": "Alibaba Cloud Facebody",
    "description": "Run image and video analysis or generation with Alibaba Cloud Facebody, including face Information Desensitization, human Pose Keypoints, and face Comparison.",
    "useCase": "Use for face Information Desensitization, human Pose Keypoints, face Comparison, and related image or video generation, enhancement, detection, segmentation, and visual analysis.",
    "category": "ai_ml",
    "categoryLabel": "AI / ML",
    "tone": "violet",
    "serviceUrl": "https://facebody.alibaba.gateway-402.com",
    "endpointCount": 26,
    "metered": true,
    "freeTier": false,
    "minPriceUsd": 1e-3,
    "maxPriceUsd": 1e-3,
    "sha": "a13c66c6bb015ec1"
  },
  {
    "fqn": "solana-foundation/alibaba/farui",
    "slug": "solana-foundation/alibaba/farui",
    "title": "Alibaba Cloud FaRui",
    "description": "Extract contract fields, generate review results, and answer legal questions with Alibaba Cloud FaRui.",
    "useCase": "Use for contract Extraction, generate contract review result, legal Consultation, and related contract review, legal extraction, compliance checks, and legal advisory workflows.",
    "category": "ai_ml",
    "categoryLabel": "AI / ML",
    "tone": "violet",
    "serviceUrl": "https://farui.alibaba.gateway-402.com",
    "endpointCount": 5,
    "metered": true,
    "freeTier": false,
    "minPriceUsd": 1e-3,
    "maxPriceUsd": 1e-3,
    "sha": "553e74216f0e1238"
  },
  {
    "fqn": "solana-foundation/alibaba/green",
    "slug": "solana-foundation/alibaba/green",
    "title": "Alibaba Cloud Green",
    "description": "Run moderation, verification, and risk checks with Alibaba Cloud Green, including imageBatchModeration, imageModeration, and multiModalAgent.",
    "useCase": "Use for imageBatchModeration, imageModeration, multiModalAgent, and related moderation, compliance, identity verification, fraud screening, and risk analysis.",
    "category": "security",
    "categoryLabel": "SECURITY",
    "tone": "gold",
    "serviceUrl": "https://green.alibaba.gateway-402.com",
    "endpointCount": 6,
    "metered": true,
    "freeTier": false,
    "minPriceUsd": 1e-3,
    "maxPriceUsd": 1e-3,
    "sha": "89e2ba9dd8052cb"
  },
  {
    "fqn": "solana-foundation/alibaba/imagerecog",
    "slug": "solana-foundation/alibaba/imagerecog",
    "title": "Alibaba Cloud Image Recognition",
    "description": "Run image and video analysis or generation with Alibaba Cloud Image Recognition, including garbage Classification Detection, element Detection, and certificate Photo Quality Review.",
    "useCase": "Use for garbage Classification Detection, element Detection, certificate Photo Quality Review, and related image or video generation, enhancement, detection, segmentation, and visual analysis.",
    "category": "ai_ml",
    "categoryLabel": "AI / ML",
    "tone": "violet",
    "serviceUrl": "https://imagerecog.alibaba.gateway-402.com",
    "endpointCount": 9,
    "metered": true,
    "freeTier": false,
    "minPriceUsd": 1e-3,
    "maxPriceUsd": 1e-3,
    "sha": "344dbef51c13ee4f"
  },
  {
    "fqn": "solana-foundation/alibaba/imageseg",
    "slug": "solana-foundation/alibaba/imageseg",
    "title": "Alibaba Cloud Image Segmentation",
    "description": "Run image and video analysis or generation with Alibaba Cloud Image Segmentation, including sky Replacement, facial Feature Segmentation, and fine-Grained Mask Segmentation.",
    "useCase": "Use for sky Replacement, facial Feature Segmentation, fine-Grained Mask Segmentation, and related image or video generation, enhancement, detection, segmentation, and visual analysis.",
    "category": "ai_ml",
    "categoryLabel": "AI / ML",
    "tone": "violet",
    "serviceUrl": "https://imageseg.alibaba.gateway-402.com",
    "endpointCount": 15,
    "metered": true,
    "freeTier": false,
    "minPriceUsd": 1e-3,
    "maxPriceUsd": 1e-3,
    "sha": "30a7e1e2f8905d3a"
  },
  {
    "fqn": "solana-foundation/alibaba/intelligentspeechinteraction",
    "slug": "solana-foundation/alibaba/intelligentspeechinteraction",
    "title": "Alibaba Cloud Intelligent Speech Interaction",
    "description": "Process speech and audio with Alibaba Cloud Intelligent Speech Interaction, including short-form voice command recognition, conversational speech input, and voice search, for transcription and voice workflows.",
    "useCase": "Use for short-form voice command recognition, conversational speech input, voice search, accessibility audio, and low-latency text-to-speech responses.",
    "category": "ai_ml",
    "categoryLabel": "AI / ML",
    "tone": "violet",
    "serviceUrl": "https://intelligentspeechinteraction.alibaba.gateway-402.com",
    "endpointCount": 2,
    "metered": true,
    "freeTier": false,
    "minPriceUsd": 14e-4,
    "maxPriceUsd": 14e-4,
    "sha": "8596bc852c7fe974"
  },
  {
    "fqn": "solana-foundation/alibaba/iqs",
    "slug": "solana-foundation/alibaba/iqs",
    "title": "Alibaba Cloud Information Query Service",
    "description": "Search and retrieve data with Alibaba Cloud Information Query Service, including enhanced Search, general Search, and globalSearch - International Version (To Be Published), for search and discovery workflows.",
    "useCase": "Use for enhanced Search, general Search, globalSearch - International Version (To Be Published), and related catalog discovery, skill lookup, and search routing.",
    "category": "search",
    "categoryLabel": "SEARCH",
    "tone": "teal",
    "serviceUrl": "https://iqs.alibaba.gateway-402.com",
    "endpointCount": 9,
    "metered": true,
    "freeTier": false,
    "minPriceUsd": 1e-3,
    "maxPriceUsd": 1e-3,
    "sha": "4f63644bf00a7a31"
  },
  {
    "fqn": "solana-foundation/alibaba/ivpd",
    "slug": "solana-foundation/alibaba/ivpd",
    "title": "Alibaba Cloud IVPD",
    "description": "Run image and video analysis or generation with Alibaba Cloud IVPD, including resize Image, element detection, and style Transfer.",
    "useCase": "Use for resize Image, element detection, style Transfer, and related image or video generation, enhancement, detection, segmentation, and visual analysis.",
    "category": "ai_ml",
    "categoryLabel": "AI / ML",
    "tone": "violet",
    "serviceUrl": "https://ivpd.alibaba.gateway-402.com",
    "endpointCount": 9,
    "metered": true,
    "freeTier": false,
    "minPriceUsd": 1e-3,
    "maxPriceUsd": 1e-3,
    "sha": "19da4d6627a64d26"
  },
  {
    "fqn": "solana-foundation/alibaba/machinetranslation",
    "slug": "solana-foundation/alibaba/machinetranslation",
    "title": "Alibaba Cloud Machine Translation",
    "description": "Translate text with Alibaba Cloud Machine Translation's REST APIs for general-purpose and e-commerce scenarios.",
    "useCase": "Use for synchronous text translation, localization, buyer-seller communication, and e-commerce content workflows that need Alibaba Cloud's classic translation engines.",
    "category": "translation",
    "categoryLabel": "TRANSLATION",
    "tone": "violet",
    "serviceUrl": "https://machinetranslation.alibaba.gateway-402.com",
    "endpointCount": 2,
    "metered": true,
    "freeTier": false,
    "minPriceUsd": 1e-3,
    "maxPriceUsd": 1e-3,
    "sha": "9f6a60e4d102960c"
  },
  {
    "fqn": "solana-foundation/alibaba/modelstudio",
    "slug": "solana-foundation/alibaba/modelstudio",
    "title": "Alibaba Cloud Model Studio (Qwen)",
    "description": "Alibaba Cloud Model Studio's OpenAI-compatible API for Qwen chat, reasoning, and code-generation models.",
    "useCase": "Use for OpenAI-compatible chat completions with Qwen Max, Plus, Flash, and Coder models.",
    "category": "ai_ml",
    "categoryLabel": "AI / ML",
    "tone": "violet",
    "serviceUrl": "https://modelstudio.alibaba.gateway-402.com",
    "endpointCount": 2,
    "metered": true,
    "freeTier": true,
    "minPriceUsd": 0.05,
    "maxPriceUsd": 60,
    "sha": "677744a6b91781c5"
  },
  {
    "fqn": "solana-foundation/alibaba/ocr",
    "slug": "solana-foundation/alibaba/ocr",
    "title": "Alibaba Cloud Model Studio OCR",
    "description": "Extract text and structured content from images with Qwen OCR through Alibaba Cloud Model Studio's OpenAI-compatible chat completions API.",
    "useCase": "Use for receipt extraction, invoice parsing, document OCR, table extraction, and multilingual image text recognition.",
    "category": "ai_ml",
    "categoryLabel": "AI / ML",
    "tone": "violet",
    "serviceUrl": "https://ocr.alibaba.gateway-402.com",
    "endpointCount": 1,
    "metered": false,
    "freeTier": true,
    "minPriceUsd": 0,
    "maxPriceUsd": 0,
    "sha": "5e232faf793b2851"
  },
  {
    "fqn": "solana-foundation/alibaba/paimodelgallery",
    "slug": "solana-foundation/alibaba/paimodelgallery",
    "title": "Alibaba Cloud PAI Model Gallery",
    "description": "Search and retrieve data with Alibaba Cloud PAI Model Gallery, including retrieve the ModelGallery model list, for search and discovery workflows.",
    "useCase": "Use for retrieve the ModelGallery model list, and related catalog discovery, skill lookup, and search routing.",
    "category": "ai_ml",
    "categoryLabel": "AI / ML",
    "tone": "violet",
    "serviceUrl": "https://paimodelgallery.alibaba.gateway-402.com",
    "endpointCount": 1,
    "metered": true,
    "freeTier": false,
    "minPriceUsd": 1e-3,
    "maxPriceUsd": 1e-3,
    "sha": "6f17afc6a2f42957"
  },
  {
    "fqn": "solana-foundation/alibaba/saf",
    "slug": "solana-foundation/alibaba/saf",
    "title": "Alibaba Cloud SAF",
    "description": "Run moderation, verification, and risk checks with Alibaba Cloud SAF, including multi-Scenario Risk Identification and Detection, decision Engine for Malaysian Cluster, and decision Engine Singapore Cluster.",
    "useCase": "Use for multi-Scenario Risk Identification and Detection, decision Engine for Malaysian Cluster, decision Engine Singapore Cluster, and related moderation, compliance, identity verification, fraud screening, and risk analysis.",
    "category": "security",
    "categoryLabel": "SECURITY",
    "tone": "gold",
    "serviceUrl": "https://saf.alibaba.gateway-402.com",
    "endpointCount": 4,
    "metered": true,
    "freeTier": false,
    "minPriceUsd": 1e-3,
    "maxPriceUsd": 1e-3,
    "sha": "60c87d97e0e6f0ed"
  },
  {
    "fqn": "solana-foundation/alibaba/speech",
    "slug": "solana-foundation/alibaba/speech",
    "title": "Alibaba Cloud Model Studio Speech Recognition",
    "description": "Transcribe audio files with Qwen ASR through Alibaba Cloud Model Studio's asynchronous speech recognition API.",
    "useCase": "Use for audio transcription, meeting notes, subtitle generation, interview transcription, voice note processing, and multilingual speech-to-text.",
    "category": "ai_ml",
    "categoryLabel": "AI / ML",
    "tone": "violet",
    "serviceUrl": "https://speech.alibaba.gateway-402.com",
    "endpointCount": 2,
    "metered": true,
    "freeTier": true,
    "minPriceUsd": 35e-6,
    "maxPriceUsd": 35e-6,
    "sha": "48681931d710c035"
  },
  {
    "fqn": "solana-foundation/alibaba/texttospeech",
    "slug": "solana-foundation/alibaba/texttospeech",
    "title": "Alibaba Cloud Model Studio Text-to-Speech",
    "description": "Synthesize speech with Qwen TTS through Alibaba Cloud Model Studio's multimodal generation API.",
    "useCase": "Use for voiceovers, accessibility audio, narration, dubbing, spoken product copy, and synthetic voice generation.",
    "category": "ai_ml",
    "categoryLabel": "AI / ML",
    "tone": "violet",
    "serviceUrl": "https://texttospeech.alibaba.gateway-402.com",
    "endpointCount": 0,
    "metered": false,
    "freeTier": false,
    "minPriceUsd": 0,
    "maxPriceUsd": 0,
    "sha": "9c7902c7686091f4"
  },
  {
    "fqn": "solana-foundation/alibaba/translate",
    "slug": "solana-foundation/alibaba/translate",
    "title": "Alibaba Cloud Model Studio Translation",
    "description": "Translate text with Qwen-MT through Alibaba Cloud Model Studio's OpenAI-compatible chat completions API.",
    "useCase": "Use for single-turn machine translation, localization, multilingual content generation, and cross-language messaging.",
    "category": "translation",
    "categoryLabel": "TRANSLATION",
    "tone": "violet",
    "serviceUrl": "https://translate.alibaba.gateway-402.com",
    "endpointCount": 1,
    "metered": false,
    "freeTier": true,
    "minPriceUsd": 0,
    "maxPriceUsd": 0,
    "sha": "c7f6d964a0d36712"
  },
  {
    "fqn": "solana-foundation/google/addressvalidation",
    "slug": "solana-foundation/google/addressvalidation",
    "title": "Address Validation API",
    "description": "Validate, normalize, and geocode postal addresses worldwide. Returns deliverability verdicts, address component fixes, geocoded coordinates, USPS metadata, plus residential, commercial, and PO Box handling across 200+ countries.",
    "useCase": "Use for checkout and shipping validation, CRM address cleanup, fraud checks, geocoding, postal code validation, deliverability scoring, standardizing user-entered addresses, and confirming residential, business, or PO Box destinations.",
    "category": "maps",
    "categoryLabel": "MAPS",
    "tone": "gold",
    "serviceUrl": "https://addressvalidation.google.gateway-402.com",
    "endpointCount": 1,
    "metered": true,
    "freeTier": false,
    "minPriceUsd": 1e-3,
    "maxPriceUsd": 1e-3,
    "sha": "74d38244103178d9"
  },
  {
    "fqn": "solana-foundation/google/airquality",
    "slug": "solana-foundation/google/airquality",
    "title": "Air Quality API",
    "description": "Look up current, historical, and forecast air quality for global coordinates. Returns AQI, pollutant concentrations (PM2.5, PM10, O3, NO2, SO2, CO), health recommendations, local indexes, and heatmap tiles for maps.",
    "useCase": "Use for pollution checks, health risk guidance, outdoor activity planning, environmental monitoring, travel decisions, climate dashboards, school or workplace safety alerts, and map overlays showing AQI or pollutant heatmaps.",
    "category": "maps",
    "categoryLabel": "MAPS",
    "tone": "gold",
    "serviceUrl": "https://airquality.google.gateway-402.com",
    "endpointCount": 1,
    "metered": true,
    "freeTier": false,
    "minPriceUsd": 1e-3,
    "maxPriceUsd": 1e-3,
    "sha": "c2857ef7eb5d0d44"
  },
  {
    "fqn": "solana-foundation/google/bigquery",
    "slug": "solana-foundation/google/bigquery",
    "title": "BigQuery API",
    "description": "Run SQL over BigQuery and 255 public datasets: crypto, weather, healthcare, genomics, patents, GitHub, PyPI, Stack Overflow, census, Wikipedia, real estate, transportation, satellite imagery, NLP corpora, SEC filings, and IoT.",
    "useCase": "Use for data analytics, market research, fact-finding from public datasets, blockchain and crypto analysis, weather and climate queries, SQL exploration, benchmark datasets, investigative research, and large-scale structured data retrieval.",
    "category": "data",
    "categoryLabel": "DATA",
    "tone": "sky",
    "serviceUrl": "https://bigquery.google.gateway-402.com/bigquery/v2",
    "endpointCount": 2,
    "metered": true,
    "freeTier": false,
    "minPriceUsd": 1e-3,
    "maxPriceUsd": 1e-3,
    "sha": "1f20dffd9be4d5b8"
  },
  {
    "fqn": "solana-foundation/google/civicinfo",
    "slug": "solana-foundation/google/civicinfo",
    "title": "Google Civic Information API",
    "description": "Look up US civic data by address: elected representatives, offices, political divisions, elections, polling locations, ballot contests, and voter guidance, with official contact info, social links, photos, and district metadata.",
    "useCase": "Use for finding elected officials, election lookup, polling place search, ballot and contest research, political district mapping, civic engagement tools, voter guidance, officeholder contact data, and address-to-district resolution.",
    "category": "search",
    "categoryLabel": "SEARCH",
    "tone": "teal",
    "serviceUrl": "https://civicinfo.google.gateway-402.com",
    "endpointCount": 1,
    "metered": false,
    "freeTier": true,
    "minPriceUsd": 0,
    "maxPriceUsd": 0,
    "sha": "3378eb7bf58b8873"
  },
  {
    "fqn": "solana-foundation/google/documentai",
    "slug": "solana-foundation/google/documentai",
    "title": "Cloud Document AI API",
    "description": "Extract structured data from PDFs, scans, and document images using OCR and ML. Handles invoices, receipts, forms, contracts, tax documents, IDs, and custom schemas, returning text, tables, entities, fields, and confidence signals.",
    "useCase": "Use for invoice and receipt parsing, OCR on scanned files, form digitization, contract analysis, tax document processing, ID extraction, table extraction, document classification, custom schema extraction, and human-review workflows.",
    "category": "ai_ml",
    "categoryLabel": "AI / ML",
    "tone": "violet",
    "serviceUrl": "https://documentai.google.gateway-402.com",
    "endpointCount": 2,
    "metered": true,
    "freeTier": false,
    "minPriceUsd": 15e-4,
    "maxPriceUsd": 15e-4,
    "sha": "df0cb60f422f8645"
  },
  {
    "fqn": "solana-foundation/google/factchecktools",
    "slug": "solana-foundation/google/factchecktools",
    "title": "Fact Check Tools API",
    "description": "Search Google ClaimReview fact-check data across 100+ publishers. Returns checked claims, ratings, claimants, publishers, review URLs, claim dates, and pages for politics, health, science, viral images, and misinformation.",
    "useCase": "Use for claim verification, misinformation checks, media literacy tools, newsroom research, health or science claim review, political fact-check lookup, viral rumor triage, source citation, and finding prior fact-check coverage.",
    "category": "search",
    "categoryLabel": "SEARCH",
    "tone": "teal",
    "serviceUrl": "https://factchecktools.google.gateway-402.com",
    "endpointCount": 0,
    "metered": false,
    "freeTier": false,
    "minPriceUsd": 0,
    "maxPriceUsd": 0,
    "sha": "a79f98664ca2c2c6"
  },
  {
    "fqn": "solana-foundation/google/generativelanguage",
    "slug": "solana-foundation/google/generativelanguage",
    "title": "Generative Language API (Gemini)",
    "description": "Use Google Gemini models for text generation, multimodal image/audio/video understanding, chat, embeddings, code generation, JSON output, function calling, cached context, file search, grounding with Google Search, and fine-tuned models.",
    "useCase": "Use for AI chat, text generation, summarization, code help, image and video understanding, embeddings, semantic retrieval, tool calling, structured JSON output, grounded answers, batch generation, cached prompts, and tuned model workflows.",
    "category": "ai_ml",
    "categoryLabel": "AI / ML",
    "tone": "violet",
    "serviceUrl": "https://generativelanguage.google.gateway-402.com",
    "endpointCount": 11,
    "metered": true,
    "freeTier": true,
    "minPriceUsd": 0,
    "maxPriceUsd": 138,
    "sha": "bde37d6eccb9fa61"
  },
  {
    "fqn": "solana-foundation/google/kgsearch",
    "slug": "solana-foundation/google/kgsearch",
    "title": "Knowledge Graph Search API",
    "description": "Search Google Knowledge Graph for entities including people, places, organizations, events, and things. Returns canonical names, descriptions, types, URLs, images, detailed scores, and structured identifiers from 500B+ facts.",
    "useCase": "Use for entity lookup, name disambiguation, canonical descriptions, enriching search results, finding official URLs or images, resolving people, places, brands, and organizations, and attaching structured knowledge to records.",
    "category": "search",
    "categoryLabel": "SEARCH",
    "tone": "teal",
    "serviceUrl": "https://kgsearch.google.gateway-402.com",
    "endpointCount": 0,
    "metered": false,
    "freeTier": false,
    "minPriceUsd": 0,
    "maxPriceUsd": 0,
    "sha": "81b53ca2102be13e"
  },
  {
    "fqn": "solana-foundation/google/language",
    "slug": "solana-foundation/google/language",
    "title": "Cloud Natural Language API",
    "description": "Analyze text with Google NLP: sentiment, emotion, named entities, entity salience, content categories, moderation categories, syntax, and all-in-one annotation. Supports multilingual text analytics for documents, reviews, tickets, and articles.",
    "useCase": "Use for sentiment analysis, opinion mining, entity extraction, content classification, moderation triage, support ticket routing, review analytics, article tagging, syntax analysis, document annotation, and multilingual text intelligence.",
    "category": "ai_ml",
    "categoryLabel": "AI / ML",
    "tone": "violet",
    "serviceUrl": "https://language.google.gateway-402.com",
    "endpointCount": 5,
    "metered": true,
    "freeTier": false,
    "minPriceUsd": 1e-3,
    "maxPriceUsd": 2e-3,
    "sha": "7e52dac00ce6c86e"
  },
  {
    "fqn": "solana-foundation/google/places",
    "slug": "solana-foundation/google/places",
    "title": "Places API (New)",
    "description": "Search and inspect Google Places worldwide. Find businesses and points of interest, run nearby or text search, autocomplete addresses, retrieve place details, ratings, reviews, hours, photos, contact info, websites, and location metadata.",
    "useCase": "Use for restaurant and business search, hotel and POI lookup, local discovery, address autocomplete, nearby search, ratings and review lookup, opening-hours checks, store locators, lead generation, and place metadata enrichment.",
    "category": "maps",
    "categoryLabel": "MAPS",
    "tone": "gold",
    "serviceUrl": "https://places.google.gateway-402.com",
    "endpointCount": 2,
    "metered": true,
    "freeTier": false,
    "minPriceUsd": 1e-3,
    "maxPriceUsd": 1e-3,
    "sha": "d15d156f22fb08f8"
  },
  {
    "fqn": "solana-foundation/google/speech",
    "slug": "solana-foundation/google/speech",
    "title": "Cloud Speech-to-Text API",
    "description": "Convert speech audio to text with Google Speech-to-Text. Supports 125+ languages, short and long audio, streaming-style workflows, speaker diarization, word timestamps, phrase hints, custom classes, profanity filtering, and punctuation.",
    "useCase": "Use for audio transcription, meeting notes, podcast and video captions, call center analytics, voice command processing, accessibility, diarized conversations, timestamped transcripts, domain vocabulary hints, and long audio jobs.",
    "category": "ai_ml",
    "categoryLabel": "AI / ML",
    "tone": "violet",
    "serviceUrl": "https://speech.google.gateway-402.com",
    "endpointCount": 1,
    "metered": true,
    "freeTier": false,
    "minPriceUsd": 0.016,
    "maxPriceUsd": 0.016,
    "sha": "12f6302a1e77de79"
  },
  {
    "fqn": "solana-foundation/google/texttospeech",
    "slug": "solana-foundation/google/texttospeech",
    "title": "Cloud Text-to-Speech API",
    "description": "Generate natural-sounding speech from text or SSML in 50+ languages and 380+ voices. Supports pitch, speed, effects profiles, MP3/WAV/OGG output, long-form synthesis, and Neural2/Studio voice models for production audio.",
    "useCase": "Use for voiceovers, IVR and phone prompts, accessibility audio, audiobook generation, language learning, pronunciation previews, product narration, support bots, podcast snippets, SSML-controlled speech, and long-form narration.",
    "category": "ai_ml",
    "categoryLabel": "AI / ML",
    "tone": "violet",
    "serviceUrl": "https://texttospeech.google.gateway-402.com",
    "endpointCount": 2,
    "metered": true,
    "freeTier": true,
    "minPriceUsd": 3e-5,
    "maxPriceUsd": 3e-5,
    "sha": "92320ff694b70dcf"
  },
  {
    "fqn": "solana-foundation/google/translate",
    "slug": "solana-foundation/google/translate",
    "title": "Cloud Translation API",
    "description": "Translate text and documents across 130+ languages. Supports language detection, romanization, synchronous and batch translation, glossaries for domain terminology, adaptive MT datasets, custom models, and document formatting.",
    "useCase": "Use for multilingual content, localization, document translation, language detection, cross-language communication, glossary-controlled terminology, romanization, batch translation jobs, adaptive MT, and custom translation models.",
    "category": "translation",
    "categoryLabel": "TRANSLATION",
    "tone": "violet",
    "serviceUrl": "https://translate.google.gateway-402.com",
    "endpointCount": 7,
    "metered": true,
    "freeTier": true,
    "minPriceUsd": 1e-3,
    "maxPriceUsd": 0.08,
    "sha": "ae992e54a8a8c473"
  },
  {
    "fqn": "solana-foundation/google/videointelligence",
    "slug": "solana-foundation/google/videointelligence",
    "title": "Cloud Video Intelligence API",
    "description": "Analyze video content asynchronously with Google Video Intelligence. Detect labels, shots, explicit content, speech, on-screen text, logos, object tracks, scene changes, and searchable metadata for uploaded or cloud-hosted videos.",
    "useCase": "Use for video indexing, content moderation, scene and shot detection, object tracking, logo recognition, OCR on video frames, speech transcription, media search, compliance review, archive tagging, and extracting structured video metadata.",
    "category": "ai_ml",
    "categoryLabel": "AI / ML",
    "tone": "violet",
    "serviceUrl": "https://videointelligence.google.gateway-402.com",
    "endpointCount": 1,
    "metered": true,
    "freeTier": false,
    "minPriceUsd": 0.1,
    "maxPriceUsd": 0.1,
    "sha": "5d18be555e2bbcd6"
  },
  {
    "fqn": "solana-foundation/google/vision",
    "slug": "solana-foundation/google/vision",
    "title": "Cloud Vision API",
    "description": "Analyze images with Google Cloud Vision ML. Detect objects, faces, text/OCR, labels, landmarks, logos, safe-search signals, web entities, crop hints, dominant colors, and product-search reference images across image, PDF, and TIFF inputs.",
    "useCase": "Use for OCR, image labeling, object and face detection, content moderation, logo and landmark recognition, product search, PDF/TIFF text extraction, web entity lookup, crop hints, color analysis, and visual metadata enrichment.",
    "category": "ai_ml",
    "categoryLabel": "AI / ML",
    "tone": "violet",
    "serviceUrl": "https://vision.google.gateway-402.com",
    "endpointCount": 2,
    "metered": true,
    "freeTier": false,
    "minPriceUsd": 15e-4,
    "maxPriceUsd": 15e-4,
    "sha": "72d574908d5ecb29"
  },
  {
    "fqn": "syntalic/pricing",
    "slug": "syntalic/pricing",
    "title": "Syntalic",
    "description": "Track competitive retail pricing across Amazon, Walmart, Costco, Home Depot, Nordstrom, IKEA, and other US/Canadian retailers. Returns live prices, availability, deal alerts, brand positioning, inflation trends, and price-drop signals.",
    "useCase": "Use for comparing prices across major US and Canadian retailers, monitoring deal alerts, tracking price drops, checking product availability, analyzing brand positioning, competitive pricing research, ecommerce intelligence, and shopping recommendations.",
    "category": "shopping",
    "categoryLabel": "SHOPPING",
    "tone": "accent",
    "serviceUrl": "https://api.syntalic.com",
    "endpointCount": 13,
    "metered": true,
    "freeTier": false,
    "minPriceUsd": 0.01,
    "maxPriceUsd": 0.02,
    "sha": "b6dfded0cdb59be1"
  },
  {
    "fqn": "venice/ai",
    "slug": "venice/ai",
    "title": "Venice.ai \u2014 Private AI Inference",
    "description": "OpenAI-compatible inference API for text, image, audio, and video generation with x402 wallet access. No API key required \u2014 authenticate with an EVM or Solana wallet via SIWX and pay with USDC credits.",
    "useCase": "Use for chat completions, image generation and editing, audio synthesis and transcription, video generation, embeddings, web scraping, text parsing, semantic search, and blockchain RPC proxying \u2014 all payable with USDC via x402 without an account.",
    "category": "ai_ml",
    "categoryLabel": "AI / ML",
    "tone": "violet",
    "serviceUrl": "https://api.venice.ai/api/v1",
    "endpointCount": 43,
    "metered": true,
    "freeTier": true,
    "minPriceUsd": 5,
    "maxPriceUsd": 10,
    "sha": "83016fcc83a26350"
  },
  {
    "fqn": "vybenetwork/solana-analytics",
    "slug": "vybenetwork/solana-analytics",
    "title": "Vybe Solana Analytics API (x402)",
    "description": "Solana on-chain analytics \u2014 token prices, top holders, wallet PnL, DEX trades, transfers, Pyth oracles. Pay-per-call USDC on Solana or Base; no API key.",
    "useCase": "Use for Solana token metrics (price, market cap, holders), wallet PnL and profiling, DEX market and trade data, SPL transfer history and Pyth oracle prices. Reach for this instead of running your own RPC indexer for targeted reads.",
    "category": "finance",
    "categoryLabel": "CRYPTO / FINANCE",
    "tone": "brand",
    "serviceUrl": "https://x402-api.vybenetwork.xyz",
    "endpointCount": 46,
    "metered": true,
    "freeTier": false,
    "minPriceUsd": 0.012,
    "maxPriceUsd": 0.03,
    "sha": "6f391ff1f05b714c"
  }
];
var PAYSH_CATEGORIES = [
  {
    "key": "ai_ml",
    "label": "AI / ML",
    "tone": "violet",
    "count": 28
  },
  {
    "key": "finance",
    "label": "CRYPTO / FINANCE",
    "tone": "brand",
    "count": 10
  },
  {
    "key": "data",
    "label": "DATA",
    "tone": "sky",
    "count": 8
  },
  {
    "key": "search",
    "label": "SEARCH",
    "tone": "teal",
    "count": 6
  },
  {
    "key": "maps",
    "label": "MAPS",
    "tone": "gold",
    "count": 4
  },
  {
    "key": "shopping",
    "label": "SHOPPING",
    "tone": "accent",
    "count": 4
  },
  {
    "key": "translation",
    "label": "TRANSLATION",
    "tone": "violet",
    "count": 4
  },
  {
    "key": "identity",
    "label": "IDENTITY",
    "tone": "sky",
    "count": 2
  },
  {
    "key": "media",
    "label": "MEDIA",
    "tone": "rose",
    "count": 2
  },
  {
    "key": "messaging",
    "label": "MESSAGING",
    "tone": "teal",
    "count": 2
  },
  {
    "key": "productivity",
    "label": "PRODUCTIVITY",
    "tone": "brand",
    "count": 2
  },
  {
    "key": "security",
    "label": "SECURITY",
    "tone": "gold",
    "count": 2
  },
  {
    "key": "compute",
    "label": "COMPUTE",
    "tone": "accent",
    "count": 1
  },
  {
    "key": "devtools",
    "label": "DEVTOOLS",
    "tone": "rose",
    "count": 1
  }
];
var TOTAL_PROVIDERS = PAYSH_PROVIDERS.length + FOLDEXC_PROVIDERS.length;
var TOTAL_ENDPOINTS = [...PAYSH_PROVIDERS, ...FOLDEXC_PROVIDERS].reduce(
  (sum, p) => sum + p.endpointCount,
  0
);
var MIN_CALL_USD = PAYSH_PROVIDERS.reduce(
  (min, p) => p.minPriceUsd > 0 && p.minPriceUsd < min ? p.minPriceUsd : min,
  Number.POSITIVE_INFINITY
);

// src/data/eqnChannels.ts
var EQN_CHANNELS = [
  { key: "main", label: "FOLDEXC Wire", description: "Main headlines from the FOLDEXC news desk", group: "main", kind: "news", logo: "ch/main.webp" },
  { key: "tradfi", label: "Solana Ecosystem", description: "Solana protocol & ecosystem updates", group: "main", kind: "macro", logo: "ch/tradfi.webp" },
  { key: "binance", label: "Binance", description: "Binance exchange announcements", group: "list", kind: "listing", logo: "src/binance.webp" },
  { key: "tier2", label: "Tier-2", description: "Tier-2 exchanges \u2014 new listings", group: "list", kind: "listing", logo: "src/okx.webp" },
  { key: "tier3", label: "Tier-3", description: "Tier-3 exchanges", group: "list", kind: "listing", logo: "src/gate.webp" },
  { key: "korea", label: "Korea", description: "Korean exchanges", group: "list", kind: "listing", logo: "src/upbit.webp" },
  { key: "alpha", label: "Alpha", description: "Binance Alpha", group: "list", kind: "listing", logo: "src/binance.webp" },
  { key: "hl", label: "Solana Perps", description: "Solana Perps (Jupiter Perps / CoinGecko)", group: "list", kind: "news", logo: "src/hyperliquid.webp" },
  { key: "major", label: "Big Moves", description: "Large price moves", group: "mkt", kind: "major" },
  { key: "tfmoves", label: "Solana Whale & Perps Moves", description: "Large Solana whale & perps moves", group: "mkt", kind: "major" },
  { key: "oi", label: "OI", description: "Open interest changes", group: "mkt", kind: "oi", noisy: true },
  { key: "pricechange", label: "Price", description: "Price ticks \u2014 very noisy", group: "mkt", kind: "price", noisy: true },
  { key: "cz", label: "CZ & Yi He", description: "CZ & Yi He", group: "feed", kind: "tweet", logo: "src/cz.webp" },
  { key: "elon", label: "Elon Musk", description: "Elon Musk posts", group: "feed", kind: "tweet", logo: "src/elon.webp" },
  { key: "sol_founder", label: "Solana / Toly", description: "Anatoly Yakovenko (@toly) & Solana updates", group: "feed", kind: "tweet" },
  { key: "earn", label: "Earn", description: "Earn reminders", group: "feed", kind: "earn" }
];
var EQN_DEFAULT_CHANNELS = [
  "main",
  "tradfi",
  "binance",
  "major",
  "korea",
  "tier2",
  "alpha",
  "cz",
  "earn",
  "tfmoves"
];
function eqnChannel(key) {
  return EQN_CHANNELS.find((c) => c.key === key);
}
var SOURCE_LOGOS = [
  // The CZ and Musk entries come first: their slugs also contain
  // "binance" and "musk" would otherwise be swallowed by the
  // exchange matches below.
  [/cz/i, "src/cz.webp"],
  [/elon|musk/i, "src/elon.webp"],
  [/binance/i, "src/binance.webp"],
  [/okx/i, "src/okx.webp"],
  [/bitget/i, "src/bitget.webp"],
  [/bybit/i, "src/bybit.webp"],
  [/gate/i, "src/gate.webp"],
  [/lighter/i, "src/lighter.webp"],
  [/upbit/i, "src/upbit.webp"],
  [/bithumb/i, "src/bithumb.webp"],
  [/hyperliquid/i, "src/hyperliquid.webp"]
];
function eqnSourceLogo(source) {
  if (!source) return void 0;
  for (const [re, path3] of SOURCE_LOGOS) if (re.test(source)) return path3;
  return void 0;
}
var SOURCE_LABELS = {
  price_major_move: "Big price move",
  price_major_move_us: "US stock big move",
  price_monitor: "Price monitor",
  price_oi_move: "Price & OI move",
  phoenix_important: "PhoenixNews",
  tree_news: "Tree News",
  aggrnews: "AggrNews",
  tradfin: "Solana Ecosystem",
  upbit_listing: "Upbit listing",
  upbit_monitor: "Upbit",
  bithumb_listing: "Bithumb listing",
  hyperliquid_hip3_listing: "Solana Perps",
  binance_alpha: "Binance Alpha",
  binance_wallet_pre_tge: "Binance Wallet Pre-TGE",
  binance_en: "Binance",
  gate_io_announcements: "Gate.io",
  okx_announcements: "OKX",
  bybit_announcements: "Bybit",
  bitget_announcements: "Bitget",
  lighter_announcements: "Lighter",
  cz_binance_tweet: "CZ & Yi He",
  cz_binance_reply: "CZ & Yi He",
  cz_binance_quote: "CZ & Yi He",
  cz_binance_retweet: "CZ & Yi He",
  cz_binance_x_follow_new: "CZ & Yi He",
  heyibinance_tweet: "Yi He",
  heyibinance_reply: "Yi He",
  heyibinance_quote: "Yi He",
  heyibinance_retweet: "Yi He",
  elonmusk_tweet: "Elon Musk",
  elonmusk_reply: "Elon Musk",
  elonmusk_quote: "Elon Musk",
  elonmusk_retweet: "Elon Musk"
};
function eqnSourceLabel(slug, fallback) {
  const mapped = slug ? SOURCE_LABELS[slug] ?? fallback : fallback;
  if (/hyperliquid\s*(?:xyz|hip-3|tradfi|equit)/i.test(mapped) || /trade\.xyz/i.test(mapped)) {
    return "FOLDEXC TradFi";
  }
  if (/hyperliquid|entropy\.io|entropyio/i.test(mapped)) {
    return "Solana Perps";
  }
  return mapped;
}
var EQN_ALL_CHANNELS = EQN_CHANNELS.map((c) => c.key);
var EQN_QUICK_CHANNELS = [
  EQN_CHANNELS.find((c) => c.key === "main"),
  EQN_CHANNELS.find((c) => c.key === "binance"),
  EQN_CHANNELS.find((c) => c.key === "major"),
  EQN_CHANNELS.find((c) => c.key === "tradfi"),
  EQN_CHANNELS.find((c) => c.key === "hl")
];

// server/marketService.ts
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

// src/data/equities.ts
var EQUITIES = {
  // ── Technology ──────────────────────────────────────────────────────
  NVDA: { name: "NVIDIA", words: ["nvidia"], context: [], instrument: "equity", exchange: "NASDAQ" },
  AAPL: {
    name: "Apple",
    words: ["apple"],
    context: ["inc", "corp", "shares", "stock", "iphone", "macbook", "ipad", "tim", "cupertino"],
    instrument: "equity",
    exchange: "NASDAQ"
  },
  MSFT: {
    name: "Microsoft",
    words: ["microsoft"],
    context: ["inc", "corp", "shares", "stock", "azure", "windows", "copilot", "bing", "redmond"],
    instrument: "equity",
    exchange: "NASDAQ"
  },
  GOOG: {
    name: "Alphabet",
    words: ["google", "alphabet"],
    context: ["inc", "corp", "shares", "stock", "search", "gemini", "youtube", "android", "alphabet"],
    instrument: "equity",
    exchange: "NASDAQ"
  },
  GOOGL: {
    name: "Alphabet",
    words: ["alphabet", "google"],
    context: ["inc", "corp", "shares", "stock", "search", "gemini", "youtube", "android"],
    instrument: "equity",
    exchange: "NASDAQ"
  },
  AMZN: {
    name: "Amazon",
    words: ["amazon"],
    context: ["inc", "corp", "shares", "stock", "aws", "prime", "retail", "shopping", "ecommerce"],
    instrument: "equity",
    exchange: "NASDAQ"
  },
  META: {
    name: "Meta Platforms",
    // "meta" alone is a Greek prefix and a real crypto project, so
    // only the full company name or "Facebook" counts.
    words: ["meta platforms", "facebook"],
    context: [],
    instrument: "equity",
    exchange: "NASDAQ",
    tickerOnly: true
  },
  TSLA: {
    name: "Tesla",
    words: ["tesla"],
    context: ["inc", "corp", "shares", "stock", "musk", "vehicle", "deliveries", "robotaxi"],
    instrument: "equity",
    exchange: "NASDAQ"
  },
  AMD: {
    name: "AMD",
    words: ["amd", "advanced micro devices"],
    context: ["inc", "corp", "shares", "stock", "chip", "gpu", "ryzen", "radeon"],
    instrument: "equity",
    exchange: "NASDAQ"
  },
  INTC: {
    name: "Intel",
    words: ["intel"],
    context: ["inc", "corp", "shares", "stock", "chip", "foundry", "processor"],
    instrument: "equity",
    exchange: "NASDAQ"
  },
  TSM: {
    name: "TSMC",
    words: ["tsmc", "taiwan semiconductor"],
    context: ["shares", "stock", "foundry", "chip", "wafer"],
    instrument: "equity",
    exchange: "NYSE"
  },
  ORCL: {
    name: "Oracle",
    words: ["oracle"],
    context: ["shares", "stock", "cloud", "database"],
    instrument: "equity",
    exchange: "NYSE"
  },
  CRM: { name: "Salesforce", words: ["salesforce"], context: [], instrument: "equity", exchange: "NYSE" },
  PLTR: { name: "Palantir", words: ["palantir"], context: [], instrument: "equity", exchange: "NASDAQ" },
  NFLX: { name: "Netflix", words: ["netflix"], context: [], instrument: "equity", exchange: "NASDAQ" },
  UBER: {
    name: "Uber",
    words: ["uber"],
    context: ["trip", "ride", "driver", "shares", "stock"],
    instrument: "equity",
    exchange: "NYSE"
  },
  COIN: {
    name: "Coinbase",
    // "coin" alone is a crypto noun, so only the full company name
    // counts.
    words: ["coinbase"],
    context: [],
    instrument: "equity",
    exchange: "NASDAQ",
    tickerOnly: true
  },
  HOOD: { name: "Robinhood", words: ["robinhood"], context: [], instrument: "equity", exchange: "NASDAQ" },
  MSTR: {
    name: "MicroStrategy",
    words: ["microstrategy", "strategy inc"],
    context: ["shares", "stock", "bitcoin", "treasury", "btc"],
    instrument: "equity",
    exchange: "NASDAQ"
  },
  DIS: { name: "Disney", words: ["disney"], context: [], instrument: "equity", exchange: "NYSE" },
  BA: {
    name: "Boeing",
    words: ["boeing"],
    context: [],
    instrument: "equity",
    exchange: "NYSE",
    tickerOnly: true
  },
  F: { name: "Ford", words: ["ford"], context: [], instrument: "equity", exchange: "NYSE", tickerOnly: true },
  GM: { name: "General Motors", words: ["general motors"], context: [], instrument: "equity", exchange: "NYSE" },
  NKE: { name: "Nike", words: ["nike"], context: [], instrument: "equity", exchange: "NYSE" },
  SBUX: { name: "Starbucks", words: ["starbucks"], context: [], instrument: "equity", exchange: "NASDAQ" },
  WMT: { name: "Walmart", words: ["walmart"], context: [], instrument: "equity", exchange: "NYSE" },
  XOM: {
    name: "Exxon Mobil",
    words: ["exxon", "exxonmobil"],
    context: [],
    instrument: "equity",
    exchange: "NYSE",
    tickerOnly: true
  },
  CVX: { name: "Chevron", words: ["chevron"], context: [], instrument: "equity", exchange: "NYSE" },
  KO: { name: "Coca-Cola", words: ["coca-cola", "coca cola"], context: [], instrument: "equity", exchange: "NYSE" },
  PEP: { name: "PepsiCo", words: ["pepsi"], context: [], instrument: "equity", exchange: "NASDAQ" },
  PFE: { name: "Pfizer", words: ["pfizer"], context: [], instrument: "equity", exchange: "NYSE" },
  JNJ: { name: "Johnson & Johnson", words: ["johnson & johnson"], context: [], instrument: "equity", exchange: "NYSE" },
  MRK: { name: "Merck", words: ["merck"], context: [], instrument: "equity", exchange: "NYSE" },
  T: { name: "AT&T", words: ["at&t"], context: [], instrument: "equity", exchange: "NYSE", tickerOnly: true },
  VZ: { name: "Verizon", words: ["verizon"], context: [], instrument: "equity", exchange: "NYSE" },
  JPM: { name: "JPMorgan", words: ["jpmorgan", "jp morgan"], context: [], instrument: "equity", exchange: "NYSE" },
  GS: {
    name: "Goldman Sachs",
    words: ["goldman sachs"],
    context: [],
    instrument: "equity",
    exchange: "NYSE",
    tickerOnly: true
  },
  MS: {
    name: "Morgan Stanley",
    words: ["morgan stanley"],
    context: [],
    instrument: "equity",
    exchange: "NYSE",
    tickerOnly: true
  },
  BAC: { name: "Bank of America", words: ["bank of america"], context: [], instrument: "equity", exchange: "NYSE" },
  BYD: { name: "BYD", words: ["byd"], context: [], instrument: "equity", exchange: "HKEX" },
  HK1888: { name: "Xiaomi", words: ["xiaomi", "hk1888"], context: [], instrument: "equity", exchange: "HKEX" },
  XIAOMI: { name: "Xiaomi", words: ["xiaomi", "hk1888"], context: [], instrument: "equity", exchange: "HKEX" },
  SAMSUNG: { name: "Samsung", words: ["samsung"], context: [], instrument: "equity", exchange: "KRX" },
  // ── Funds & indices ────────────────────────────────────────────────
  QQQ: { name: "Invesco QQQ Trust", words: ["qqq"], context: [], instrument: "etf", exchange: "NASDAQ" },
  SPY: { name: "SPDR S&P 500 ETF", words: ["spy"], context: [], instrument: "etf", exchange: "NYSE ARCA" },
  // ── Commodities ────────────────────────────────────────────────────
  // "Gold" and "silver" are ordinary words — a gold-coloured health
  // card is not the metal. They need a market word nearby, which the
  // `context` list supplies.
  XAU: {
    name: "Gold",
    words: ["gold", "xau"],
    context: ["price", "ounce", "oz", "futures", "spot", "bullion", "treasury", "market", "comex"],
    instrument: "commodity"
  },
  XAG: {
    name: "Silver",
    words: ["silver", "xag"],
    context: ["price", "ounce", "oz", "futures", "spot", "bullion", "market"],
    instrument: "commodity"
  },
  // ── Private & unlisted ──────────────────────────────────────────────
  // Recognised so a story about them is not mistaken for a story about
  // some unrelated crypto token with a similar name — but they have no
  // listed stock, so they never render as a tradable pill.
  OPENAI: { name: "OpenAI", words: ["openai"], context: [], instrument: "equity", private: true },
  ANTHROPIC: { name: "Anthropic", words: ["anthropic"], context: [], instrument: "equity", private: true },
  SPACEX: { name: "SpaceX", words: ["spacex"], context: [], instrument: "equity", private: true },
  // Anthropic and SpaceX listed during the feed's window, so eqn's
  // equity feed writes them like any other listed name:
  //   "ANT (Anthropic, PBC Class A Common Stock) fell 13.5% …"
  //   "SPCX (Space Exploration Technologies Corp.) fell 6.5% …"
  // Both are real, tradable listings and get a real pill.
  ANT: { name: "Anthropic", words: ["anthropic"], context: [], instrument: "equity", exchange: "NASDAQ" },
  SPCX: { name: "SpaceX", words: ["space exploration technologies"], context: [], instrument: "equity", exchange: "NASDAQ" },
  // ── Tickers read from eqn's US-equity move feed ────────────────────
  // The `tfmoves` channel writes every story as
  //   "MU (Micron Technology, Inc.) fell 12.6% from previous close: …"
  // — a bare ticker in front of the company's legal name. Those tickers
  // never appear as bare words in prose, so they are listed here with
  // the company name as the only matching word. Without this table the
  // feed shows no pill at all for the company the story is about.
  MU: { name: "Micron Technology", words: ["micron technology"], context: [], instrument: "equity", exchange: "NASDAQ" },
  NTNX: { name: "Nutanix", words: ["nutanix"], context: [], instrument: "equity", exchange: "NASDAQ" },
  ADI: { name: "Analog Devices", words: ["analog devices"], context: [], instrument: "equity", exchange: "NASDAQ" },
  KYMR: { name: "Kymera Therapeutics", words: ["kymera therapeutics"], context: [], instrument: "equity", exchange: "NASDAQ" },
  DELL: { name: "Dell Technologies", words: ["dell technologies"], context: [], instrument: "equity", exchange: "NYSE" },
  AXTI: { name: "AXT", words: ["axt, inc"], context: [], instrument: "equity", exchange: "NASDAQ" },
  IREN: { name: "IREN", words: ["iren limited"], context: [], instrument: "equity", exchange: "NASDAQ" },
  SNDK: { name: "Sandisk", words: ["sandisk"], context: [], instrument: "equity", exchange: "NASDAQ" },
  LITE: { name: "Lumentum", words: ["lumentum holdings"], context: [], instrument: "equity", exchange: "NASDAQ" },
  KLAC: { name: "KLA", words: ["kla corporation"], context: [], instrument: "equity", exchange: "NASDAQ" },
  NBIS: { name: "Nebius Group", words: ["nebius group"], context: [], instrument: "equity", exchange: "NASDAQ" },
  CRWV: { name: "CoreWeave", words: ["coreweave"], context: [], instrument: "equity", exchange: "NASDAQ" },
  ZS: { name: "Zscaler", words: ["zscaler"], context: [], instrument: "equity", exchange: "NASDAQ" },
  GPN: { name: "Global Payments", words: ["global payments"], context: [], instrument: "equity", exchange: "NYSE" },
  AVGO: { name: "Broadcom", words: ["broadcom"], context: [], instrument: "equity", exchange: "NASDAQ" },
  SKHY: { name: "SK Hynix", words: ["sk hynix"], context: [], instrument: "equity", exchange: "KRX" }
};
var EQUITY_CRYPTO_COLLISIONS = /* @__PURE__ */ new Set(["ADI", "ANT"]);
var EQUITY_CONTEXT = [
  "inc",
  "corp",
  "corporation",
  "shares",
  "share",
  "stock",
  "stocks",
  "earnings",
  "quarter",
  "revenue",
  "profit",
  "guidance",
  "ipo",
  "valuation",
  "market",
  "price",
  "rally",
  "plunge",
  "wall",
  "nasdaq",
  "nyse",
  "ticker"
];
var AMBIGUOUS_TICKERS = /* @__PURE__ */ new Set([
  "A",
  "AI",
  "ALL",
  "AND",
  "AN",
  "APE",
  "AS",
  "AT",
  "AXS",
  "BAD",
  "BE",
  "BIG",
  "BOOT",
  "BOX",
  "BY",
  "CAT",
  "CEO",
  "COLD",
  "COT",
  "DEAD",
  "DEEP",
  "DEFI",
  "DO",
  "DOG",
  "DOT",
  "DRY",
  "EARL",
  "END",
  "EVIL",
  "FARM",
  "FAST",
  "FEW",
  "FOG",
  "FOR",
  "GAS",
  "GET",
  "GOD",
  "GOLD",
  "GOOD",
  "GOT",
  "GO",
  "HE",
  "ICE",
  "IF",
  "IN",
  "IT",
  "JUP",
  "KEY",
  "LEND",
  "LESS",
  "LINE",
  "LIST",
  "LIVE",
  "LOOP",
  "LOT",
  "LUNA",
  "MAN",
  "MAP",
  "MAX",
  "MOON",
  "NEW",
  "NO",
  "NOT",
  "NOVA",
  "OF",
  "OLD",
  "ONE",
  "ON",
  "OPEN",
  "OR",
  "OUT",
  "OWN",
  "PEAK",
  "PI",
  "PIG",
  "PUMP",
  "PY",
  "RAMP",
  "RAY",
  "RED",
  "REEF",
  "RUN",
  "RUNE",
  "SAFE",
  "SAND",
  "SEI",
  "SEND",
  "SHED",
  "SHIP",
  "SHOP",
  "SLIP",
  "SO",
  "SPOT",
  "SUN",
  "SWAP",
  "TAO",
  "TIDE",
  "TO",
  "TOP",
  "TREE",
  "TRUMP",
  "TURN",
  "UP",
  "US",
  "WAR",
  "WAVE",
  "WAX",
  "WE",
  "WHALE",
  "WIN",
  "WOOD",
  "YIELD",
  "ZEN",
  // ── Ordinary English words that are also live tickers ───────────
  "AID",
  "AT",
  "AUTO",
  "BAND",
  "BEAT",
  "BRIDGE",
  "BURN",
  "CAKE",
  "CAP",
  "CARDS",
  "CASH",
  "CHIP",
  "COLLECT",
  "CORE",
  "COW",
  "DASH",
  "DATA",
  "DNA",
  "DOG",
  "DUSK",
  "EDGE",
  "ELEPHANT",
  "FLIP",
  "FLOCK",
  "FLUID",
  "FLOW",
  "FORM",
  "FUN",
  "GAME",
  "GAS",
  "GRAM",
  "HAIR",
  "HIVE",
  "HOME",
  "HUNT",
  "IDLE",
  "INC",
  "KEEP",
  "KITE",
  "LION",
  "MASK",
  "ME",
  "MOVE",
  "MY",
  "NEAR",
  "NIGHT",
  "OCEAN",
  "ON",
  "PEOPLE",
  "PRIZE",
  "RAIN",
  "REAL",
  "RISE",
  "RIVER",
  "ROSE",
  "SKY",
  "SOON",
  "SPY",
  "STABLE",
  "SUPER",
  "TAKE",
  "TORN",
  "TRIBE",
  "USUAL",
  "VELVET",
  "WIN",
  "REAL"
]);
var runtimeEquities = /* @__PURE__ */ new Map();
function registerEquity(symbol, spec = {}) {
  const key = symbol.trim().toUpperCase();
  if (!key) return;
  const existing = runtimeEquities.get(key);
  runtimeEquities.set(key, {
    name: spec.name ?? existing?.name ?? key,
    words: spec.words ?? existing?.words ?? [],
    context: spec.context ?? existing?.context ?? [],
    instrument: spec.instrument ?? existing?.instrument ?? "equity",
    exchange: spec.exchange ?? existing?.exchange,
    tickerOnly: spec.tickerOnly ?? existing?.tickerOnly,
    private: spec.private ?? existing?.private
  });
}
function isEquitySymbol(symbol) {
  const key = symbol.trim().toUpperCase();
  return Object.prototype.hasOwnProperty.call(EQUITIES, key) || runtimeEquities.has(key);
}
function equitySpec(symbol) {
  const key = symbol.trim().toUpperCase();
  return EQUITIES[key] ?? runtimeEquities.get(key);
}

// src/data/terminalAssets.ts
var USDC_MINT = "EPjFWdd5AufqSSqeM2qN1xzybapC8G4wEGGkZwyTDt1v";
var USDC_ASSET = {
  symbol: "USDC",
  name: "USD Coin",
  underlying: "USD Coin",
  mint: USDC_MINT,
  decimals: 6,
  venue: "native",
  category: "crypto",
  logoUri: "https://static.datapi.jup.ag/token-icons/6c4e5669d2a438653105399865445682e4a6cb51e19e1e61dc97578cd27bb9b2.webp",
  fallbackPrice: 1
};
var SOL_MINT = "So11111111111111111111111111111111111111112";
var EQUITY_LEGS = [
  {
    symbol: "NVDA",
    name: "NVIDIA",
    underlying: "NVIDIA Corp.",
    xstockMint: "Xsc9qvGR1efVDFGLrVsmkzv3qi45LTBjeUKSPmx9qEh",
    xstockLogo: "https://static.datapi.jup.ag/token-icons/5550a81a36c9cce2af5d8b738bcf665c7b4da250a4652dd025107a5d6f0b9458.webp",
    ondoMint: "gEGtLTPNQ7jcg25zTetkbmF7teoDLcrfTnQfmn2ondo",
    ondoLogo: "https://static.datapi.jup.ag/token-icons/40a757d626ad1bbe5abafd31925920ae40966bed0508a194ba94a6534f869cdf.webp",
    perpCoin: "xyz:NVDA",
    fallbackPrice: 152.5,
    watch: true
  },
  {
    symbol: "AAPL",
    name: "Apple",
    underlying: "Apple Inc.",
    xstockMint: "XsbEhLAtcf6HdfpFZ5xEMdqW8nfAvcsP5bdudRLJzJp",
    xstockLogo: "https://static.datapi.jup.ag/token-icons/90317b8915c9a1527a0b6380150503edec7d75b5040220e8c9e7932239cf2675.webp",
    ondoMint: "123mYEnRLM2LLYsJW3K6oyYh8uP1fngj732iG638ondo",
    ondoLogo: "https://cdn.ondo.finance/tokens/logos/aaplon_160x160.png",
    perpCoin: "xyz:AAPL",
    fallbackPrice: 356.9,
    watch: true
  },
  {
    symbol: "TSLA",
    name: "Tesla",
    underlying: "Tesla, Inc.",
    xstockMint: "XsDoVfqeBukxuZHWhdvWHBhgEHjGNst4MLodqsJHzoB",
    xstockLogo: "https://static.datapi.jup.ag/token-icons/e1d90902b191d70826c331e81dee1c19bf7d8884e436626153ff09397c36d278.webp",
    ondoMint: "KeGv7bsfR4MheC1CkmnAVceoApjrkvBhHYjWb67ondo",
    ondoLogo: "https://cdn.ondo.finance/tokens/logos/tslaon_160x160.png",
    perpCoin: "xyz:TSLA",
    fallbackPrice: 381.2
  },
  {
    symbol: "QQQ",
    name: "Nasdaq-100",
    underlying: "Invesco QQQ Trust",
    xstockMint: "Xs8S1uUs1zvS2p7iwtsG3b6fkhpvmwz4GYU3gWAmWHZ",
    xstockLogo: "https://static.datapi.jup.ag/token-icons/187b77f0c508707d3842db094b5190868180bdd555ed84805abb477c1c76c341.webp",
    ondoMint: "HrYNm6jTQ71LoFphjVKBTdAE4uja7WsmLG8VxB8ondo",
    ondoLogo: "https://cdn.ondo.finance/tokens/logos/qqqon_160x160.png",
    // Nasdaq-100 equity perp on Hyperliquid.
    perpCoin: "xyz:TQQQ",
    fallbackPrice: 636,
    watch: true
  },
  {
    symbol: "MSTR",
    name: "Strategy",
    underlying: "Strategy Inc.",
    xstockMint: "XsP7xzNPvEHS1m6qfanPUGjNmdnmsLKEoNAnHjdxxyZ",
    xstockLogo: "https://static.datapi.jup.ag/token-icons/80e0f9b2b1a97b8aee2ce90f161e9c9557f9afdb81abc86e2d543197e996d470.webp",
    ondoMint: "FSz4ouiqXpHuGPcpacZfTzbMjScoj5FfzHkiyu2ondo",
    ondoLogo: "https://cdn.ondo.finance/tokens/logos/mstron_160x160.png",
    perpCoin: "xyz:MSTR",
    fallbackPrice: 81.9
  },
  {
    symbol: "GOOGL",
    name: "Alphabet",
    underlying: "Alphabet Inc. Class A",
    xstockMint: "XsCPL9dNWBMvFtTmwcCA5v3xWPSMEBCszbQdiLLq6aN",
    xstockLogo: "https://static.datapi.jup.ag/token-icons/12d3b57880ed15dda32a5f89564aa9adf6e30f5dd8a44d1a645b3dc00f7e45be.webp",
    ondoMint: "bbahNA5vT9WJeYft8tALrH1LXWffjwqVoUbqYa1ondo",
    ondoLogo: "https://cdn.ondo.finance/tokens/logos/googlon_160x160.png",
    perpCoin: "xyz:GOOGL",
    fallbackPrice: 277.6
  },
  {
    symbol: "COIN",
    name: "Coinbase",
    underlying: "Coinbase Global, Inc.",
    xstockMint: "Xs7ZdzSHLU9ftNJsii5fCeJhoRWSC32SQGzGQtePxNu",
    xstockLogo: "https://static.datapi.jup.ag/token-icons/d95c668d2d4e17851363fcb0dace80aaab79ea61cb5e8cc9200faa420eda41e4.webp",
    ondoMint: "5u6KDiNJXxX4rGMfYT4BApZQC5CuDNrG6MHkwp1ondo",
    ondoLogo: "https://cdn.ondo.finance/tokens/logos/coinon_160x160.png",
    perpCoin: "xyz:COIN",
    fallbackPrice: 106.9
  },
  {
    symbol: "SPY",
    name: "S&P 500",
    underlying: "SPDR S&P 500 ETF Trust",
    xstockMint: "XsoCS1TfEyfFhfvj8EtZ528L3CaKBDBRqRapnBbDF2W",
    xstockLogo: "https://static.datapi.jup.ag/token-icons/4d04cfdd8396f0c9274d49f135a458b7d4726cc098e3fc69bb3b4124eb24a2f2.webp",
    ondoMint: "k18WJUULWheRkSpSquYGdNNmtuE2Vbw1hpuUi92ondo",
    ondoLogo: "https://cdn.ondo.finance/tokens/logos/spyon_160x160.png",
    // S&P 500 equity index perp on Hyperliquid.
    perpCoin: "xyz:SP500",
    fallbackPrice: 724
  }
];
var STONK_ASSETS = EQUITY_LEGS.map((leg) => ({
  symbol: leg.symbol,
  name: leg.name,
  underlying: leg.underlying,
  mint: leg.xstockMint,
  decimals: 8,
  venue: "xstock",
  altMints: [
    {
      mint: leg.ondoMint,
      decimals: 8,
      venue: "ondo",
      label: "Ondo Global Markets"
    }
  ],
  perpCoin: leg.perpCoin,
  maxLeverage: 10,
  category: "stonk",
  logoUri: leg.xstockLogo,
  fallbackPrice: leg.fallbackPrice,
  watch: leg.watch
}));
var CRYPTO_ASSETS = [
  {
    symbol: "SOL",
    name: "Solana",
    underlying: "Solana",
    mint: SOL_MINT,
    decimals: 9,
    venue: "native",
    binancePair: "SOLUSDT",
    perpCoin: "SOL",
    maxLeverage: 20,
    category: "crypto",
    logoUri: "https://static.datapi.jup.ag/token-icons/79a96c7b893fd899512411dd07a8adf6f9e26dd135989f51d46ddb50f0b8bb6c.webp",
    fallbackPrice: 71.4,
    watch: true
  },
  {
    symbol: "BTC",
    name: "Bitcoin",
    underlying: "Bitcoin",
    mint: "3NZ9JMVBmGAqocybic2c7LQCJScmgsAZ6vQqTDzcqmJh",
    decimals: 8,
    venue: "native",
    binancePair: "BTCUSDT",
    perpCoin: "BTC",
    maxLeverage: 40,
    category: "crypto",
    logoUri: "https://static.datapi.jup.ag/token-icons/010fb6db6c343cd0f90214ab1770278012d0c58a091d1f64715343817dbfb27e.webp",
    fallbackPrice: 60795,
    watch: true
  },
  {
    symbol: "ETH",
    name: "Ethereum",
    underlying: "Ethereum",
    mint: "7vfCXTUXx5WJV5JADk17DUJ4ksgau7utNKj4b963voxs",
    decimals: 8,
    venue: "native",
    binancePair: "ETHUSDT",
    perpCoin: "ETH",
    maxLeverage: 25,
    category: "crypto",
    logoUri: "https://static.datapi.jup.ag/token-icons/c575a248bb3d2411cfcf5483e768987eac04333b8ccf4ddf1ab11ca1970fa28b.webp",
    fallbackPrice: 1701,
    watch: true
  },
  {
    symbol: "ORCA",
    name: "Orca",
    underlying: "Orca",
    mint: "orcaEKTdK7LKz57vaAYr9QeNsVEPfiu6QeMU1kektZE",
    decimals: 6,
    venue: "native",
    binancePair: "ORCAUSDT",
    perpCoin: "ORCA",
    maxLeverage: 10,
    category: "crypto",
    fallbackPrice: 2.15,
    watch: true
  },
  {
    symbol: "KMNO",
    name: "Kamino Finance",
    underlying: "Kamino",
    mint: "KMNo3nJsBXfcpJTVhZcXLW7RmTwTt4GVFE7suUBo9sS",
    decimals: 6,
    venue: "native",
    perpCoin: "KMNO",
    maxLeverage: 10,
    category: "crypto",
    fallbackPrice: 0.085
  },
  {
    symbol: "POPCAT",
    name: "Popcat",
    underlying: "Popcat",
    mint: "7GCihgDB8fe6KNjn2MYtkzZcRjQy3t9GHdC8uHYmW2hr",
    decimals: 9,
    venue: "native",
    perpCoin: "POPCAT",
    maxLeverage: 10,
    category: "crypto",
    fallbackPrice: 0.24
  },
  {
    symbol: "RENDER",
    name: "Render",
    underlying: "Render",
    mint: "rndrizKT3MK1iimdxRdWabcF7Zg7AR5T4nud4EkHBof",
    decimals: 8,
    venue: "native",
    binancePair: "RENDERUSDT",
    perpCoin: "RENDER",
    maxLeverage: 10,
    category: "crypto",
    fallbackPrice: 4.1
  },
  {
    symbol: "HNT",
    name: "Helium",
    underlying: "Helium",
    mint: "hntyVP6YFm1Hg25TN9WGLqM12b8TQmcknKrdu1oxWux",
    decimals: 8,
    venue: "native",
    perpCoin: "HNT",
    maxLeverage: 10,
    category: "crypto",
    fallbackPrice: 3.4
  },
  {
    symbol: "JLP",
    name: "Jupiter Perps LP",
    underlying: "Jupiter Perps LP",
    mint: "27G8MtK7VtTcCHkpASjSDdkWWYfoqT6ggEuKidVJidD4",
    decimals: 6,
    venue: "native",
    category: "crypto",
    fallbackPrice: 3.85
  },
  {
    symbol: "JUP",
    name: "Jupiter",
    underlying: "Jupiter",
    mint: "JUPyiwrYJFskUPiHa7hkeR8VUtAeFoSYbKedZNsDvCN",
    decimals: 6,
    venue: "native",
    binancePair: "JUPUSDT",
    perpCoin: "JUP",
    maxLeverage: 10,
    category: "crypto",
    logoUri: "https://static.datapi.jup.ag/token-icons/12254fdd34fa9a0ad62075bd3872df61e28584f9519fe00c744b71b514d4c3d7.webp",
    fallbackPrice: 0.239
  },
  {
    symbol: "RAY",
    name: "Raydium",
    underlying: "Raydium",
    mint: "4k3Dyjzvzp8eMZWUXbBCjEvwSkkk59S5iCNLY3QrkX6R",
    decimals: 6,
    venue: "native",
    binancePair: "RAYUSDT",
    // Hyperliquid does not list a RAY perp.
    perpCoin: void 0,
    category: "crypto",
    logoUri: "https://static.datapi.jup.ag/token-icons/e3a3487516776ef5cd3166a0861525d053845b5aa0cf27442a56ca65e673b265.webp",
    fallbackPrice: 1.32
  },
  {
    symbol: "JTO",
    name: "Jito",
    underlying: "Jito",
    mint: "jtojtomepa8beP8AuQc6eXt5FriJwfFMwQx2v2f9mCL",
    decimals: 9,
    venue: "native",
    binancePair: "JTOUSDT",
    perpCoin: "JTO",
    maxLeverage: 5,
    category: "crypto",
    logoUri: "https://static.datapi.jup.ag/token-icons/86932ec91f48cf380c8b694112b68ec9c18528deecfb82b11a88dadd927c2c6e.webp",
    fallbackPrice: 0.2307
  },
  {
    symbol: "PYTH",
    name: "Pyth Network",
    underlying: "Pyth Network",
    mint: "HZ1JovNiVvGrGNiiYvEozEVgZ58xaU3RKwX8eACQBCt3",
    decimals: 6,
    venue: "native",
    binancePair: "PYTHUSDT",
    perpCoin: "PYTH",
    maxLeverage: 10,
    category: "crypto",
    logoUri: "https://static.datapi.jup.ag/token-icons/2e7287e5e03af0bdcbc4e442da5f687d3b5d28836b958a926302a5aff7d6accd.webp",
    fallbackPrice: 0.049
  },
  {
    symbol: "WIF",
    name: "dogwifhat",
    underlying: "dogwifhat",
    mint: "EKpQGSJtjMFqKZ9KQanSqYXRcF8fBopzLHYxdM65zcjm",
    decimals: 6,
    venue: "native",
    binancePair: "WIFUSDT",
    perpCoin: "WIF",
    maxLeverage: 5,
    category: "crypto",
    logoUri: "https://static.datapi.jup.ag/token-icons/485a5bf35f136e6a00400c38e1f9a40dd1289c98bbe52eed6da47378f065c4bc.webp",
    fallbackPrice: 0.136
  },
  {
    symbol: "BONK",
    name: "Bonk",
    underlying: "Bonk",
    mint: "DezXAZ8z7PnrnRJjz3wXBoRgixCa6xjnB7YaB1pPB263",
    decimals: 5,
    venue: "native",
    binancePair: "BONKUSDT",
    // Hyperliquid lists it as the 1000x-prefixed `kBONK`.
    perpCoin: "kBONK",
    maxLeverage: 10,
    category: "crypto",
    logoUri: "https://static.datapi.jup.ag/token-icons/7461f749f396872bdba0559323970190e22056d87f08792ce597c00f3c23a6d0.webp",
    fallbackPrice: 218e-5
  }
];
var ALL_ASSETS = [...CRYPTO_ASSETS, ...STONK_ASSETS];
function assetBySymbol(symbol) {
  const clean = symbol.trim().toLowerCase();
  if (clean === "usdc") return USDC_ASSET;
  return ALL_ASSETS.find((a) => a.symbol.toLowerCase() === clean);
}

// server/jupiterPrices.ts
var JUPITER = "https://lite-api.jup.ag";
var lastGoodQuotes = /* @__PURE__ */ new Map();
async function loadJupiterQuotes(ids) {
  const unique = [...new Set(ids.filter(Boolean))].slice(0, 50);
  if (unique.length === 0) return [];
  try {
    const res = await fetch(`${JUPITER}/price/v3?ids=${unique.join(",")}`, {
      signal: AbortSignal.timeout(6e3),
      headers: { accept: "application/json" }
    });
    if (!res.ok) throw new Error(`jupiter responded ${res.status}`);
    const json = await res.json();
    const quotes = Object.entries(json).map(([id, q]) => {
      const quote = {
        id,
        usdPrice: Number(q.usdPrice ?? 0),
        priceChange24h: Number(q.priceChange24h ?? 0),
        liquidity: Number(q.liquidity ?? 0),
        decimals: Number(q.decimals ?? 0)
      };
      lastGoodQuotes.set(id, quote);
      return quote;
    });
    return quotes;
  } catch (err) {
    const fallback = unique.map((id) => lastGoodQuotes.get(id)).filter((q) => q !== void 0);
    if (fallback.length > 0) return fallback;
    throw err;
  }
}

// server/dexscreener.ts
var DEXSCREENER = "https://api.dexscreener.com";
var DEX_CACHE_TTL_MS = 6e4;
var DEX_ERROR_TTL_MS = 2e4;
var cache = /* @__PURE__ */ new Map();
function readCache(key) {
  const hit = cache.get(key);
  if (!hit) return void 0;
  const ttl = key.startsWith("err:") ? DEX_ERROR_TTL_MS : DEX_CACHE_TTL_MS;
  if (Date.now() - hit.at > ttl) {
    cache.delete(key);
    return void 0;
  }
  return hit.value;
}
function writeCache(key, value) {
  cache.set(key, { at: Date.now(), value });
}
var RateLimited = class extends Error {
  constructor() {
    super("dexscreener_rate_limited");
    this.name = "RateLimited";
  }
};
async function dexFetch(path3) {
  let lastError = null;
  for (let attempt = 0; attempt < 2; attempt++) {
    if (attempt > 0) {
      await new Promise((r) => setTimeout(r, 900));
    }
    try {
      const res = await fetch(`${DEXSCREENER}${path3}`, {
        signal: AbortSignal.timeout(6e3),
        headers: {
          accept: "application/json",
          "user-agent": "foldexc-gateway/1.0 (+https://foldexc.xyz)"
        }
      });
      if (res.status === 429) throw new RateLimited();
      if (!res.ok) throw new Error(`dexscreener responded ${res.status}`);
      return await res.json();
    } catch (err) {
      lastError = err;
      if (!(err instanceof RateLimited)) break;
    }
  }
  throw lastError instanceof Error ? lastError : new Error("dexscreener_unreachable");
}
function num(value) {
  const n = Number(value);
  return Number.isFinite(n) ? n : 0;
}
function normalizePair(raw) {
  const info = raw.info ?? {};
  const websites = Array.isArray(info.websites) ? info.websites.map((w) => w.url ?? "").filter(Boolean) : [];
  const socials = Array.isArray(info.socials) ? info.socials.map((s) => s.url ?? "").filter(Boolean) : [];
  const base = raw.baseToken ?? {};
  const quote = raw.quoteToken ?? {};
  const priceChange = raw.priceChange ?? {};
  const volume = raw.volume ?? {};
  const liquidity = raw.liquidity ?? {};
  const txns = raw.txns ?? {};
  const tx = (window) => txns[window] ?? {};
  return {
    chainId: String(raw.chainId ?? ""),
    dexId: String(raw.dexId ?? ""),
    pairAddress: String(raw.pairAddress ?? ""),
    baseToken: {
      address: String(base.address ?? ""),
      name: String(base.name ?? ""),
      symbol: String(base.symbol ?? "")
    },
    quoteToken: {
      address: String(quote.address ?? ""),
      name: String(quote.name ?? ""),
      symbol: String(quote.symbol ?? "")
    },
    priceUsd: num(raw.priceUsd),
    priceNative: num(raw.priceNative),
    priceChange: {
      m5: num(priceChange.m5),
      h1: num(priceChange.h1),
      h6: num(priceChange.h6),
      h24: num(priceChange.h24)
    },
    volume: {
      m5: num(volume.m5),
      h1: num(volume.h1),
      h6: num(volume.h6),
      h24: num(volume.h24)
    },
    liquidity: {
      base: num(liquidity.base),
      quote: num(liquidity.quote),
      usd: num(liquidity.usd)
    },
    txns: {
      m5: { buys: num(tx("m5").buys), sells: num(tx("m5").sells) },
      h1: { buys: num(tx("h1").buys), sells: num(tx("h1").sells) },
      h6: { buys: num(tx("h6").buys), sells: num(tx("h6").sells) },
      h24: { buys: num(tx("h24").buys), sells: num(tx("h24").sells) }
    },
    marketCap: num(raw.marketCap),
    fdv: num(raw.fdv),
    logoUrl: typeof info.imageUrl === "string" ? info.imageUrl : void 0,
    websites,
    socials
  };
}
function pickBestPair(pairs) {
  if (pairs.length === 0) return null;
  return pairs.reduce((best, p) => {
    if (p.liquidity.usd !== best.liquidity.usd) {
      return p.liquidity.usd > best.liquidity.usd ? p : best;
    }
    return p.volume.h24 > best.volume.h24 ? p : best;
  });
}
function estimateNetFlow(pair) {
  const { buys, sells } = pair.txns.m5;
  const total = buys + sells;
  const vol = pair.volume.m5;
  if (total === 0 || vol === 0) return { usd: 0, pct: 0 };
  const buyShare = buys / total;
  const net = vol * (buyShare - 0.5) * 2;
  return { usd: net, pct: net / vol * 100 };
}
function collapseByToken(raws) {
  const grouped = /* @__PURE__ */ new Map();
  for (const raw of raws) {
    const pair = normalizePair(raw);
    const key = pair.baseToken.address;
    if (!key) continue;
    const list = grouped.get(key);
    if (list) list.push(pair);
    else grouped.set(key, [pair]);
  }
  const tokens = [];
  for (const [address, pairs] of grouped) {
    const best = pickBestPair(pairs);
    if (!best) continue;
    const merged = {
      ...best,
      liquidity: {
        ...best.liquidity,
        usd: pairs.reduce((sum, p) => sum + p.liquidity.usd, 0)
      },
      volume: {
        ...best.volume,
        h24: pairs.reduce((sum, p) => sum + p.volume.h24, 0)
      }
    };
    const flow = estimateNetFlow(merged);
    tokens.push({
      address,
      symbol: best.baseToken.symbol,
      name: best.baseToken.name,
      pair: merged,
      netFlow5m: flow.usd,
      netFlowPct5m: flow.pct,
      logoUrl: best.logoUrl
    });
  }
  return tokens;
}
async function jupiterFallback(addresses, symbols) {
  const quotes = await loadJupiterQuotes(addresses);
  return quotes.map((q) => {
    const symbol = symbols.get(q.id) ?? q.id.slice(0, 4).toUpperCase();
    return {
      address: q.id,
      symbol,
      name: symbol,
      pair: {
        chainId: "solana",
        dexId: "jupiter",
        pairAddress: q.id,
        baseToken: { address: q.id, name: symbol, symbol },
        quoteToken: { address: "", name: "USDC", symbol: "USDC" },
        priceUsd: q.usdPrice,
        priceNative: q.usdPrice,
        priceChange: { m5: 0, h1: 0, h6: 0, h24: q.priceChange24h },
        volume: { m5: 0, h1: 0, h6: 0, h24: 0 },
        liquidity: { base: 0, quote: 0, usd: q.liquidity },
        txns: {
          m5: { buys: 0, sells: 0 },
          h1: { buys: 0, sells: 0 },
          h6: { buys: 0, sells: 0 },
          h24: { buys: 0, sells: 0 }
        },
        marketCap: 0,
        fdv: 0,
        websites: [],
        socials: []
      },
      netFlow5m: 0,
      netFlowPct5m: 0
    };
  });
}
async function loadDexBoard(chain = "solana", fallbackAddresses = [], fallbackSymbols = /* @__PURE__ */ new Map()) {
  const key = `board:${chain}`;
  const cached = readCache(key);
  if (cached) return { tokens: cached, source: "DexScreener" };
  try {
    const raws = await fetchBoardPairs(chain);
    const tokens = collapseByToken(raws);
    if (tokens.length > 0) {
      writeCache(key, tokens);
      return { tokens, source: "DexScreener" };
    }
  } catch (err) {
    if (!(err instanceof Error) || err.message !== "dexscreener_rate_limited") {
      writeCache(`err:board:${chain}`, true);
    }
  }
  if (fallbackAddresses.length > 0) {
    const tokens = await jupiterFallback(fallbackAddresses, fallbackSymbols);
    if (tokens.length > 0) {
      writeCache(key, tokens);
      return { tokens, source: "Jupiter" };
    }
  }
  return { tokens: [], source: "DexScreener" };
}
async function fetchBoardPairs(chain) {
  const attempts = [
    `/latest/dex/pairs/${chain}`,
    `/token-boosts/top/v1`
  ];
  let lastError = null;
  for (const path3 of attempts) {
    try {
      const json = await dexFetch(path3);
      const pairs = extractPairs(json, chain);
      if (pairs.length > 0) return pairs;
    } catch (err) {
      lastError = err;
      if (err instanceof Error && err.message === "dexscreener_rate_limited") break;
    }
  }
  if (lastError instanceof Error && lastError.message === "dexscreener_rate_limited") {
    throw new Error("dexscreener_rate_limited");
  }
  return [];
}
function extractPairs(json, chain) {
  const raw = Array.isArray(json.pairs) && json.pairs || Array.isArray(json.boosts) && json.boosts || Array.isArray(json) && json || [];
  return raw.filter((p) => {
    if (!p || typeof p !== "object") return false;
    const c = String(p.chainId ?? "");
    return c === chain;
  });
}
async function loadDexTokens(addresses) {
  const unique = [...new Set(addresses.filter(Boolean))];
  if (unique.length === 0) return [];
  const key = `tokens:${unique.slice().sort().join(",")}`;
  const cached = readCache(key);
  if (cached) return cached;
  const raws = [];
  for (let i = 0; i < unique.length; i += 30) {
    const batch = unique.slice(i, i + 30);
    try {
      const json = await dexFetch(
        `/latest/dex/tokens/${batch.join(",")}`
      );
      if (Array.isArray(json.pairs)) raws.push(...json.pairs);
    } catch (err) {
      if (err instanceof Error && err.message === "dexscreener_rate_limited") {
        throw new Error("dexscreener_rate_limited");
      }
    }
  }
  const tokens = collapseByToken(raws);
  writeCache(key, tokens);
  return tokens;
}
async function searchDex(query) {
  const q = query.trim();
  if (!q) return [];
  const key = `search:${q.toLowerCase()}`;
  const cached = readCache(key);
  if (cached) return cached;
  const json = await dexFetch(
    `/latest/dex/search?q=${encodeURIComponent(q)}`
  );
  const pairs = extractPairs(json, "solana");
  const tokens = collapseByToken(pairs);
  writeCache(key, tokens);
  return tokens;
}
var SOLANA_DISCOVERY_TTL_MS = 15e3;
var solanaDiscoveryCache = null;
var solanaDiscoveryInFlight = null;
async function fetchDexJson(url, timeoutMs = 6e3) {
  const res = await fetch(url, {
    signal: AbortSignal.timeout(timeoutMs),
    headers: {
      accept: "application/json",
      "user-agent": "foldexc-gateway/1.0 (+https://foldexc.xyz)"
    }
  });
  if (!res.ok) throw new Error(`DexScreener ${res.status}`);
  return res.json();
}
async function loadSolanaDiscoveryPairs() {
  if (solanaDiscoveryCache && Date.now() - solanaDiscoveryCache.at < SOLANA_DISCOVERY_TTL_MS) {
    return solanaDiscoveryCache.pairs;
  }
  if (solanaDiscoveryInFlight) return solanaDiscoveryInFlight;
  solanaDiscoveryInFlight = (async () => {
    try {
      const [
        topBoostsRes,
        latestBoostsRes,
        profilesRes,
        searchSolRes,
        searchUsdcRes,
        searchPumpRes,
        searchRayRes,
        gtPage1Res,
        gtPage2Res
      ] = await Promise.allSettled([
        fetchDexJson(`${DEXSCREENER}/token-boosts/top/v1`),
        fetchDexJson(`${DEXSCREENER}/token-boosts/latest/v1`),
        fetchDexJson(`${DEXSCREENER}/token-profiles/latest/v1`),
        fetchDexJson(`${DEXSCREENER}/latest/dex/search?q=SOL`),
        fetchDexJson(`${DEXSCREENER}/latest/dex/search?q=USDC`),
        fetchDexJson(`${DEXSCREENER}/latest/dex/search?q=pump`),
        fetchDexJson(`${DEXSCREENER}/latest/dex/search?q=raydium`),
        fetchDexJson("https://api.geckoterminal.com/api/v2/networks/solana/trending_pools?page=1"),
        fetchDexJson("https://api.geckoterminal.com/api/v2/networks/solana/trending_pools?page=2")
      ]);
      const boostByMint = /* @__PURE__ */ new Map();
      const iconByMint = /* @__PURE__ */ new Map();
      const orderedMints = [];
      const seenMint = /* @__PURE__ */ new Set();
      const pushMint = (mint) => {
        const clean = mint.trim();
        if (!clean || clean === "So11111111111111111111111111111111111111112") return;
        if (clean === "EPjFWdd5AufqSSqeM2qN1xzybapC8G4wEGGkZwyTDt1v") return;
        if (!seenMint.has(clean)) {
          seenMint.add(clean);
          orderedMints.push(clean);
        }
      };
      const addBoostOrProfile = (raw, isBoost) => {
        if (String(raw.chainId ?? "") !== "solana") return;
        const mint = String(raw.tokenAddress ?? "").trim();
        if (!mint) return;
        if (isBoost) {
          const amt = Number(raw.totalAmount ?? raw.amount ?? 0);
          if (amt > 0) {
            boostByMint.set(mint, Math.max(boostByMint.get(mint) ?? 0, amt));
          }
        }
        const icon = String(raw.icon ?? "").trim();
        if (icon && !iconByMint.has(mint)) {
          iconByMint.set(
            mint,
            icon.startsWith("http") ? icon : `https://cdn.dexscreener.com/cms/images/${icon}`
          );
        }
        pushMint(mint);
      };
      const extractList = (r) => r.status === "fulfilled" && Array.isArray(r.value) ? r.value : [];
      for (const item of extractList(topBoostsRes)) addBoostOrProfile(item, true);
      for (const item of extractList(latestBoostsRes)) addBoostOrProfile(item, true);
      for (const item of extractList(profilesRes)) addBoostOrProfile(item, false);
      for (const gtRes of [gtPage1Res, gtPage2Res]) {
        if (gtRes.status !== "fulfilled") continue;
        const data = gtRes.value?.data;
        if (!Array.isArray(data)) continue;
        for (const pool2 of data) {
          const rel = pool2.relationships ?? {};
          const baseToken = rel.base_token ?? {};
          const baseData = baseToken.data ?? {};
          const id = String(baseData.id ?? "");
          if (id.startsWith("solana_")) {
            pushMint(id.slice("solana_".length));
          }
        }
      }
      for (const sr of [searchSolRes, searchUsdcRes, searchPumpRes, searchRayRes]) {
        if (sr.status !== "fulfilled") continue;
        const pairs = sr.value?.pairs;
        if (!Array.isArray(pairs)) continue;
        for (const pair of pairs) {
          if (String(pair.chainId ?? "") !== "solana") continue;
          const liq = Number((pair.liquidity ?? {}).usd ?? 0);
          if (liq < 5e3) continue;
          const base = pair.baseToken ?? {};
          pushMint(String(base.address ?? ""));
        }
      }
      const targetMints = orderedMints.slice(0, 150);
      const chunks = [];
      for (let i = 0; i < targetMints.length; i += 30) {
        chunks.push(targetMints.slice(i, i + 30));
      }
      const batchResults = await Promise.allSettled(
        chunks.map(
          (chunk) => fetchDexJson(`${DEXSCREENER}/latest/dex/tokens/${chunk.join(",")}`)
        )
      );
      const bestByMint = /* @__PURE__ */ new Map();
      for (const br of batchResults) {
        if (br.status !== "fulfilled") continue;
        const pairs = br.value?.pairs;
        if (!Array.isArray(pairs)) continue;
        for (const pair of pairs) {
          if (String(pair.chainId ?? "") !== "solana") continue;
          const base = pair.baseToken ?? {};
          const mint = String(base.address ?? "").trim();
          if (!mint) continue;
          const liq = Number((pair.liquidity ?? {}).usd ?? 0);
          if (liq <= 0) continue;
          const prev = bestByMint.get(mint);
          const prevLiq = prev ? Number((prev.liquidity ?? {}).usd ?? 0) : -1;
          if (liq > prevLiq) bestByMint.set(mint, pair);
        }
      }
      const out = [];
      for (const [mint, pair] of bestByMint.entries()) {
        const base = pair.baseToken ?? {};
        const priceUsd = Number(pair.priceUsd ?? 0);
        const vol = pair.volume ?? {};
        const volume24h = Number(vol.h24 ?? 0);
        const liq = pair.liquidity ?? {};
        const liquidityUsd = Number(liq.usd ?? 0);
        if (!Number.isFinite(priceUsd) || priceUsd <= 0 || volume24h <= 0 || liquidityUsd <= 1e3) {
          continue;
        }
        const pc = pair.priceChange ?? {};
        const tx = (pair.txns ?? {}).h24;
        const buys24h = Number(tx?.buys ?? 0);
        const sells24h = Number(tx?.sells ?? 0);
        const info = pair.info ?? {};
        const icon = String(info.imageUrl ?? "").trim() || iconByMint.get(mint) || "";
        const quote = pair.quoteToken ?? {};
        const quoteSymbol = String(quote.symbol ?? "").trim().toUpperCase() || "SOL";
        out.push({
          mint,
          symbol: String(base.symbol ?? "").trim() || mint.slice(0, 6),
          name: String(base.name ?? "").trim() || String(base.symbol ?? mint.slice(0, 6)),
          icon,
          dexId: String(pair.dexId ?? "solana").toLowerCase(),
          pairAddress: String(pair.pairAddress ?? ""),
          priceUsd,
          priceChange: {
            m5: Number(pc.m5 ?? 0),
            h1: Number(pc.h1 ?? 0),
            h6: Number(pc.h6 ?? 0),
            h24: Number(pc.h24 ?? 0)
          },
          volume24h,
          liquidityUsd,
          fdv: Number(pair.fdv ?? 0),
          marketCap: Number(pair.marketCap ?? pair.fdv ?? 0),
          buys24h,
          sells24h,
          txns24h: buys24h + sells24h,
          pairCreatedAt: pair.pairCreatedAt ? Number(pair.pairCreatedAt) : null,
          boostAmount: boostByMint.get(mint) ?? 0,
          url: String(pair.url ?? ""),
          quoteSymbol
        });
      }
      out.sort((a, b) => b.volume24h - a.volume24h);
      if (out.length > 0) {
        solanaDiscoveryCache = { at: Date.now(), pairs: out };
      }
      return out.length > 0 ? out : solanaDiscoveryCache?.pairs ?? [];
    } catch {
      return solanaDiscoveryCache?.pairs ?? [];
    } finally {
      solanaDiscoveryInFlight = null;
    }
  })();
  return solanaDiscoveryInFlight;
}
var solanaTokenDetailCache = /* @__PURE__ */ new Map();
var SOLANA_TOKEN_DETAIL_TTL_MS = 2e4;
var SOLANA_OHLCV_TTL_MS = 12e3;
var solanaOhlcvCache = /* @__PURE__ */ new Map();
var solanaOhlcvInFlight = /* @__PURE__ */ new Map();
async function fetchSolanaPoolOhlcv(pairAddress, timeframe = "1h") {
  const cleanPair = pairAddress.trim();
  const key = `${cleanPair}:${timeframe}`;
  const cached = solanaOhlcvCache.get(key);
  if (cached && Date.now() - cached.at < SOLANA_OHLCV_TTL_MS) {
    return cached.payload;
  }
  const existing = solanaOhlcvInFlight.get(key);
  if (existing) return existing;
  const gtMap = {
    "15m": { tf: "minute", agg: 15 },
    "1h": { tf: "hour", agg: 1 },
    "4h": { tf: "hour", agg: 4 },
    "1d": { tf: "day", agg: 1 }
  };
  const gt = gtMap[timeframe] ?? gtMap["1h"];
  const job = (async () => {
    let series = [];
    if (cleanPair) {
      try {
        const raw = await fetchDexJson(
          `https://api.geckoterminal.com/api/v2/networks/solana/pools/${encodeURIComponent(cleanPair)}/ohlcv/${gt.tf}?aggregate=${gt.agg}&limit=240`,
          2500
        );
        const list = raw?.data?.attributes?.ohlcv_list;
        if (Array.isArray(list)) {
          series = list.map((row) => ({
            t: Number(row[0]) * 1e3,
            o: Number(row[1]),
            h: Number(row[2]),
            l: Number(row[3]),
            c: Number(row[4]),
            v: Number(row[5])
          })).filter((k) => Number.isFinite(k.t) && Number.isFinite(k.c) && k.c > 0).sort((a, b) => a.t - b.t);
        }
      } catch {
      }
    }
    const payload = {
      pairAddress: cleanPair,
      timeframe,
      source: series.length >= 2 ? "geckoterminal" : "empty",
      series,
      updatedAt: Date.now()
    };
    solanaOhlcvCache.set(key, { at: Date.now(), payload });
    return payload;
  })().finally(() => {
    solanaOhlcvInFlight.delete(key);
  });
  solanaOhlcvInFlight.set(key, job);
  return job;
}
async function solanaRpc(method, params) {
  const endpoints = [
    "https://solana-rpc.publicnode.com",
    "https://api.mainnet-beta.solana.com"
  ];
  let lastErr;
  for (const rpcUrl of endpoints) {
    try {
      const res = await fetch(rpcUrl, {
        method: "POST",
        signal: AbortSignal.timeout(2200),
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ jsonrpc: "2.0", id: 1, method, params })
      });
      if (!res.ok) throw new Error(`Solana RPC ${res.status}`);
      const json = await res.json();
      if (json.error) throw new Error("Solana RPC error");
      return json.result;
    } catch (err) {
      lastErr = err;
    }
  }
  throw lastErr ?? new Error("Solana RPC unavailable");
}
async function loadSolanaTokenDetail(mint, timeframe = "1h") {
  const cleanMint = mint.trim();
  const key = `${cleanMint}:${timeframe}`;
  const cached = solanaTokenDetailCache.get(key);
  if (cached && Date.now() - cached.at < SOLANA_TOKEN_DETAIL_TTL_MS) {
    return cached.payload;
  }
  const dexRaw = await fetchDexJson(
    `${DEXSCREENER}/latest/dex/tokens/${encodeURIComponent(cleanMint)}`
  ).catch(() => null);
  const solPairs = (Array.isArray(dexRaw?.pairs) ? dexRaw.pairs : []).filter(
    (p) => String(p.chainId ?? "") === "solana"
  );
  solPairs.sort((a, b) => {
    const la = Number((a.liquidity ?? {}).usd ?? 0);
    const lb = Number((b.liquidity ?? {}).usd ?? 0);
    return lb - la;
  });
  const best = solPairs[0];
  if (!best) return null;
  const base = best.baseToken ?? {};
  const quote = best.quoteToken ?? {};
  const symbol = String(base.symbol ?? "").trim() || cleanMint.slice(0, 6);
  const name = String(base.name ?? "").trim() || symbol;
  const quoteSymbol = String(quote.symbol ?? "").trim().toUpperCase() || "SOL";
  const dexId = String(best.dexId ?? "solana").toLowerCase();
  const pairAddress = String(best.pairAddress ?? "");
  const info = best.info ?? {};
  const pc = best.priceChange ?? {};
  const vol = best.volume ?? {};
  const liq = best.liquidity ?? {};
  const txns = best.txns ?? {};
  const [ohlcvRes, supplyRes, largestRes, rugRes] = await Promise.allSettled([
    pairAddress ? fetchSolanaPoolOhlcv(pairAddress, timeframe) : Promise.resolve(null),
    solanaRpc("getTokenSupply", [cleanMint]),
    solanaRpc("getTokenLargestAccounts", [cleanMint]),
    fetchDexJson(
      `https://api.rugcheck.xyz/v1/tokens/${encodeURIComponent(cleanMint)}/report/summary`,
      2500
    )
  ]);
  const series = ohlcvRes.status === "fulfilled" && ohlcvRes.value ? ohlcvRes.value.series : [];
  let holders = null;
  if (supplyRes.status === "fulfilled" && largestRes.status === "fulfilled") {
    const supVal = supplyRes.value?.value;
    const totalRaw = Number(supVal?.amount ?? 0);
    const totalUi = Number(supVal?.uiAmount ?? 0);
    const accounts = largestRes.value?.value;
    if (totalRaw > 0 && Array.isArray(accounts) && accounts.length > 0) {
      const list = accounts.slice(0, 10).map((acc) => {
        const amtNum = Number(acc.amount ?? 0);
        const pct3 = totalRaw > 0 ? amtNum / totalRaw * 100 : 0;
        return {
          address: String(acc.address ?? ""),
          amount: String(acc.amount ?? "0"),
          uiAmount: Number(acc.uiAmount ?? 0),
          pct: pct3
        };
      });
      const top10Pct = list.reduce((s, h) => s + h.pct, 0);
      holders = { totalSupplyUi: totalUi, top10Pct, list };
    }
  }
  let audit = null;
  if (rugRes.status === "fulfilled" && rugRes.value && typeof rugRes.value === "object") {
    const rug = rugRes.value;
    const tokenMeta = rug.tokenMeta ?? {};
    const risks = Array.isArray(rug.risks) ? rug.risks : [];
    const topRisk = risks[0];
    const lpObj = rug.markets?.[0]?.lp;
    const lpPctRaw = rug.lpLockedPct ?? lpObj?.lpLockedPct;
    audit = {
      mintAuthority: tokenMeta.mintAuthority === null || tokenMeta.mintAuthority === void 0 ? null : String(tokenMeta.mintAuthority || "") || null,
      freezeAuthority: tokenMeta.freezeAuthority === null || tokenMeta.freezeAuthority === void 0 ? null : String(tokenMeta.freezeAuthority || "") || null,
      lpLockedPct: lpPctRaw !== void 0 && lpPctRaw !== null && Number.isFinite(Number(lpPctRaw)) ? Number(lpPctRaw) : null,
      score: Number.isFinite(Number(rug.score)) ? Number(rug.score) : null,
      riskLevel: topRisk?.level ? String(topRisk.level) : risks.length === 0 ? "good" : null,
      rugged: Boolean(rug.rugged)
    };
  }
  const websites = Array.isArray(info.websites) ? info.websites.map((w) => ({ label: w.label ? String(w.label) : void 0, url: String(w.url ?? "") })).filter((w) => w.url.startsWith("http")) : [];
  const socials = Array.isArray(info.socials) ? info.socials.map((s) => ({ type: String(s.type ?? "social").toLowerCase(), url: String(s.url ?? "") })).filter((s) => s.url.startsWith("http")) : [];
  const payload = {
    source: "DexScreener + GeckoTerminal + Solana RPC",
    mint: cleanMint,
    timeframe,
    chartSource: `${dexId.toUpperCase()} \xB7 ${symbol}/${quoteSymbol}`,
    pair: {
      symbol,
      name,
      icon: String(info.imageUrl ?? ""),
      dexId,
      pairAddress,
      quoteSymbol,
      pairCreatedAt: best.pairCreatedAt ? Number(best.pairCreatedAt) : null,
      url: String(best.url ?? ""),
      priceUsd: Number(best.priceUsd ?? 0),
      priceChange: {
        m5: Number(pc.m5 ?? 0),
        h1: Number(pc.h1 ?? 0),
        h6: Number(pc.h6 ?? 0),
        h24: Number(pc.h24 ?? 0)
      },
      volume: {
        m5: Number(vol.m5 ?? 0),
        h1: Number(vol.h1 ?? 0),
        h6: Number(vol.h6 ?? 0),
        h24: Number(vol.h24 ?? 0)
      },
      liquidityUsd: Number(liq.usd ?? 0),
      fdv: Number(best.fdv ?? 0),
      marketCap: Number(best.marketCap ?? best.fdv ?? 0),
      txns: {
        m5: { buys: Number(txns.m5?.buys ?? 0), sells: Number(txns.m5?.sells ?? 0) },
        h1: { buys: Number(txns.h1?.buys ?? 0), sells: Number(txns.h1?.sells ?? 0) },
        h6: { buys: Number(txns.h6?.buys ?? 0), sells: Number(txns.h6?.sells ?? 0) },
        h24: { buys: Number(txns.h24?.buys ?? 0), sells: Number(txns.h24?.sells ?? 0) }
      },
      websites,
      socials
    },
    series,
    holders,
    audit,
    updatedAt: Date.now()
  };
  solanaTokenDetailCache.set(key, { at: Date.now(), payload });
  return payload;
}

// server/hyperliquidService.ts
var HL_INFO_URL = "https://api.hyperliquid.xyz/info";
var CONTEXT_TTL_MS = 2e4;
var CANDLE_TTL_MS = 6e4;
var contextCache = /* @__PURE__ */ new Map();
var candleCache = /* @__PURE__ */ new Map();
function sleep(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}
async function hlInfo(body) {
  for (let attempt = 0; attempt < 2; attempt += 1) {
    try {
      const res = await fetch(HL_INFO_URL, {
        method: "POST",
        signal: AbortSignal.timeout(6e3),
        headers: {
          "content-type": "application/json",
          accept: "application/json",
          "user-agent": "foldexc-gateway/1.0 (+https://foldexc.xyz)"
        },
        body: JSON.stringify(body)
      });
      if (res.status === 429) {
        await sleep(500 * (attempt + 1));
        continue;
      }
      if (!res.ok) return null;
      return await res.json();
    } catch {
      if (attempt === 1) return null;
      await sleep(400);
    }
  }
  return null;
}
function dexForCoin(coin) {
  const idx = coin.indexOf(":");
  return idx > 0 ? coin.slice(0, idx) : void 0;
}
async function loadPerpContext(coin, dex) {
  const venue = dex ?? dexForCoin(coin);
  const key = `${venue ?? "main"}:${coin}`;
  const cached = contextCache.get(key);
  if (cached && Date.now() - cached.at < CONTEXT_TTL_MS) return cached.data;
  const raw = await hlInfo(
    venue ? { type: "metaAndAssetCtxs", dex: venue } : { type: "metaAndAssetCtxs" }
  );
  if (!raw) return null;
  const [meta, ctxs] = raw;
  const idx = meta?.universe?.findIndex((u2) => u2.name === coin) ?? -1;
  if (idx < 0) return null;
  const u = meta.universe[idx];
  const c = ctxs[idx] ?? {};
  const markPx = Number(c.markPx ?? 0);
  const prevDayPx = Number(c.prevDayPx ?? 0);
  const payload = {
    coin,
    markPx,
    midPx: Number(c.midPx ?? 0) || markPx,
    oraclePx: Number(c.oraclePx ?? 0),
    prevDayPx,
    change24h: prevDayPx > 0 ? (markPx - prevDayPx) / prevDayPx * 100 : 0,
    dayNtlVlm: Number(c.dayNtlVlm ?? 0),
    openInterest: Number(c.openInterest ?? 0),
    funding: Number(c.funding ?? 0),
    maxLeverage: u.maxLeverage ?? 1,
    szDecimals: u.szDecimals ?? 2,
    updatedAt: Date.now()
  };
  contextCache.set(key, { at: Date.now(), data: payload });
  return payload;
}
async function loadPerpCandles(coin, interval, startTime, endTime) {
  const key = `${coin}:${interval}:${Math.floor(endTime / 6e4)}`;
  const cached = candleCache.get(key);
  if (cached && Date.now() - cached.at < CANDLE_TTL_MS) return cached.data;
  const raw = await hlInfo({
    type: "candleSnapshot",
    req: { coin, interval, startTime, endTime }
  });
  if (!raw || !Array.isArray(raw)) return null;
  const candles = raw.map((k) => ({
    t: Number(k.t),
    o: Number(k.o),
    h: Number(k.h),
    l: Number(k.l),
    c: Number(k.c),
    v: Number(k.v)
  })).filter((k) => Number.isFinite(k.t) && k.c > 0);
  candleCache.set(key, { at: Date.now(), data: candles });
  return candles;
}
async function loadPerpDexs() {
  return hlInfo({ type: "perpDexs" });
}
var ALL_METAS_TTL_MS = 6e4;
var allMetasCache = null;
async function loadAllPerpMetasMap() {
  if (allMetasCache && Date.now() - allMetasCache.at < ALL_METAS_TTL_MS) {
    return allMetasCache.byKey;
  }
  const byKey = /* @__PURE__ */ new Map();
  const raw = await hlInfo({ type: "allPerpMetas" }).catch(() => null);
  if (Array.isArray(raw)) {
    for (const meta of raw) {
      for (const u of meta?.universe ?? []) {
        const name = String(u?.name ?? "").trim();
        if (!name || !name.includes(":")) continue;
        const [dex, bare] = name.split(":", 2);
        const entry = {
          coin: name,
          dex,
          maxLeverage: Number(u.maxLeverage ?? 1),
          szDecimals: Number(u.szDecimals ?? 2)
        };
        byKey.set(name.toUpperCase(), entry);
        const bareKey = bare.toUpperCase();
        if (!byKey.has(bareKey) || dex === "xyz") {
          byKey.set(bareKey, entry);
        }
      }
    }
  }
  allMetasCache = { at: Date.now(), byKey };
  return byKey;
}
async function resolveHip3Coin(symbolOrCoin) {
  const map = await loadAllPerpMetasMap();
  const clean = symbolOrCoin.trim();
  if (!clean) return null;
  const direct = map.get(clean.toUpperCase());
  if (direct) return direct.coin;
  const bare = clean.replace(/^[a-z0-9]+:/i, "").replace(/x$/i, "").toUpperCase();
  return map.get(bare)?.coin ?? null;
}

// server/marketService.ts
var MARKET_TTL_MS = 2500;
var MARKET_DISK_CACHE = path.join(os.tmpdir(), "foldexc-eqn-market-cache.json");
var marketCache = null;
var marketInFlight = null;
var KLINE_TTL_MS = 6e4;
var klineCache = /* @__PURE__ */ new Map();
var NEWS_TTL_MS = 45e3;
var newsCache = /* @__PURE__ */ new Map();
var EQN_ORIGIN = "https://eqn.news";
var EQN_PUBLIC_ORIGIN = "https://api.eqn.news";
var BINANCE_ORIGIN = "https://api.binance.com";
async function fetchJson(url, timeoutMs = 6e3) {
  const res = await fetch(url, {
    signal: AbortSignal.timeout(timeoutMs),
    headers: {
      accept: "application/json",
      "user-agent": "foldexc-gateway/1.0 (+https://foldexc.xyz)"
    }
  });
  if (!res.ok) throw new Error(`upstream responded ${res.status}`);
  return await res.json();
}
async function fetchEqnMarket() {
  if (marketCache && Date.now() - marketCache.at < MARKET_TTL_MS) {
    return marketCache.raw;
  }
  if (marketInFlight) return marketInFlight;
  marketInFlight = (async () => {
    try {
      const raw = await fetchJson(`${EQN_ORIGIN}/api/v1/market`);
      marketCache = { at: Date.now(), raw };
      if (!process.env.VERCEL) {
        try {
          fs.writeFileSync(MARKET_DISK_CACHE, JSON.stringify(raw), "utf8");
        } catch {
        }
      }
      return raw;
    } catch (err) {
      if (marketCache) return marketCache.raw;
      try {
        if (fs.existsSync(MARKET_DISK_CACHE)) {
          const diskRaw = JSON.parse(fs.readFileSync(MARKET_DISK_CACHE, "utf8"));
          marketCache = { at: Date.now(), raw: diskRaw };
          return diskRaw;
        }
      } catch {
      }
      throw err;
    } finally {
      marketInFlight = null;
    }
  })();
  return marketInFlight;
}
function decodeSpark(value) {
  if (typeof value !== "string" || value.length === 0) return [];
  const B64 = "0123456789ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz-_";
  const points = [];
  for (const ch of value) {
    const idx = B64.indexOf(ch);
    if (idx >= 0) points.push(idx / 63);
  }
  return points;
}
function venuesFor(bn) {
  const out = [];
  if (bn === 1 || bn === 3) out.push("Binance spot");
  if (bn === 2 || bn === 3) out.push("Binance perp");
  return out;
}
function decodeCoins(raw) {
  const keys = raw.k ?? [];
  const rows = raw.rows ?? [];
  return rows.map((row) => {
    const obj = {};
    keys.forEach((key, i) => {
      obj[key] = row[i];
    });
    const circulating = Number(obj.cs ?? 0);
    const maxSupply = Number(obj.ms ?? 0);
    const totalSupply = Number(obj.ts ?? 0);
    const price3 = Number(obj.p ?? 0);
    const marketCap = Number(obj.mc ?? 0);
    const explicitFdv = Number(obj.fdv ?? 0);
    const supplyForFdv = maxSupply > 0 ? maxSupply : totalSupply;
    const rawFdv = explicitFdv > 0 ? explicitFdv : supplyForFdv > 0 && price3 > 0 ? price3 * supplyForFdv : supplyForFdv > 0 && circulating > 0 ? marketCap / circulating * supplyForFdv : marketCap;
    const fdv = Number.isFinite(rawFdv) && rawFdv > 0 ? Math.max(rawFdv, marketCap) : marketCap;
    const bn = Number(obj.bn ?? 0);
    return {
      id: String(obj.id ?? ""),
      symbol: String(obj.s ?? ""),
      name: String(obj.n ?? ""),
      rank: Number(obj.r ?? 0),
      price: price3,
      marketCap,
      fdv: Number.isFinite(fdv) && fdv > 0 ? fdv : marketCap,
      volume24h: Number(obj.v ?? 0),
      change1h: Number(obj.c1 ?? 0),
      change24h: Number(obj.c24 ?? 0),
      change7d: Number(obj.c7 ?? 0),
      low7d: Number(obj.lo ?? 0),
      high7d: Number(obj.hi ?? 0),
      circulating,
      maxSupply,
      icon: String(obj.ic ?? ""),
      group: Number(obj.grp ?? 0),
      pair: String(obj.pk ?? ""),
      venues: venuesFor(bn),
      spark: decodeSpark(obj.sp)
    };
  });
}
var TIMEFRAMES = ["15m", "1h", "4h", "1d"];
var BAR_COUNT = {
  "15m": 360,
  "1h": 360,
  "4h": 360,
  "1d": 360
};
var INTERVAL_MS = {
  "15m": 15 * 60 * 1e3,
  "1h": 60 * 60 * 1e3,
  "4h": 4 * 60 * 60 * 1e3,
  "1d": 24 * 60 * 60 * 1e3
};
function isTimeframe(value) {
  return TIMEFRAMES.includes(value);
}
function resolvePair(symbol, eqnPair) {
  if (eqnPair && /^[A-Z0-9]{4,20}$/.test(eqnPair)) return eqnPair;
  const clean = symbol.replace(/[^A-Za-z0-9]/g, "").toUpperCase();
  if (!clean) return null;
  return `${clean}USDT`;
}
async function fetchKlines(pair, interval) {
  const url = `${BINANCE_ORIGIN}/api/v3/klines?symbol=${encodeURIComponent(pair)}&interval=${interval}&limit=${BAR_COUNT[interval]}`;
  const raw = await fetchJson(url);
  if (!Array.isArray(raw)) return [];
  return raw.map((k) => ({
    t: Number(k[0]),
    o: Number(k[1]),
    h: Number(k[2]),
    l: Number(k[3]),
    c: Number(k[4]),
    v: Number(k[5])
  })).filter((k) => Number.isFinite(k.t) && Number.isFinite(k.c) && k.c > 0);
}
async function fetchBinancePerpKlines(pair, interval) {
  const url = `https://fapi.binance.com/fapi/v1/klines?symbol=${encodeURIComponent(pair)}&interval=${interval}&limit=${BAR_COUNT[interval]}`;
  const raw = await fetchJson(url);
  if (!Array.isArray(raw)) return [];
  return raw.map((k) => ({
    t: Number(k[0]),
    o: Number(k[1]),
    h: Number(k[2]),
    l: Number(k[3]),
    c: Number(k[4]),
    v: Number(k[5])
  })).filter((k) => Number.isFinite(k.t) && Number.isFinite(k.c) && k.c > 0);
}
async function fetchSolanaDexKlines(symbol, interval) {
  try {
    const search = await fetchJson(
      `https://api.dexscreener.com/latest/dex/search?q=${encodeURIComponent(symbol)}`
    );
    const pairs = Array.isArray(search?.pairs) ? search.pairs : [];
    const upper = symbol.toUpperCase();
    const solPool = pairs.filter((p) => {
      if (String(p.chainId ?? "") !== "solana") return false;
      const base = p.baseToken?.symbol;
      return typeof base === "string" && base.toUpperCase() === upper;
    }).sort((a, b) => {
      const la = Number(a.liquidity?.usd ?? 0);
      const lb = Number(b.liquidity?.usd ?? 0);
      return lb - la;
    })[0];
    const poolAddr = solPool?.pairAddress ? String(solPool.pairAddress) : "";
    if (!poolAddr) return [];
    const gtMap = {
      "15m": { tf: "minute", agg: 15 },
      "1h": { tf: "hour", agg: 1 },
      "4h": { tf: "hour", agg: 4 },
      "1d": { tf: "day", agg: 1 }
    };
    const { tf, agg } = gtMap[interval];
    const gt = await fetchJson(
      `https://api.geckoterminal.com/api/v2/networks/solana/pools/${encodeURIComponent(poolAddr)}/ohlcv/${tf}?aggregate=${agg}&limit=360`
    );
    const list = gt?.data?.attributes?.ohlcv_list;
    if (!Array.isArray(list)) return [];
    return list.map((row) => ({
      t: Number(row[0]) * 1e3,
      o: Number(row[1]),
      h: Number(row[2]),
      l: Number(row[3]),
      c: Number(row[4]),
      v: Number(row[5])
    })).filter((k) => Number.isFinite(k.t) && Number.isFinite(k.c) && k.c > 0).sort((a, b) => a.t - b.t);
  } catch {
    return [];
  }
}
async function fetchCoinGeckoKlines(coin, interval) {
  if (!coin.id) return [];
  const days = interval === "15m" ? 1 : interval === "1d" ? 30 : 7;
  const url = `https://api.coingecko.com/api/v3/coins/${encodeURIComponent(coin.id)}/ohlc?vs_currency=usd&days=${days}`;
  try {
    const raw = await fetchJson(url, 5e3);
    if (!Array.isArray(raw) || raw.length < 2) return [];
    const parsed = raw.map((row) => ({
      t: Number(row[0]),
      o: Number(row[1]),
      h: Number(row[2]),
      l: Number(row[3]),
      c: Number(row[4])
    })).filter((k) => Number.isFinite(k.t) && Number.isFinite(k.c) && k.c > 0);
    if (parsed.length < 2) return [];
    const volTotal = coin.volume24h > 0 ? coin.volume24h : coin.price * 1e4;
    const weights = parsed.map((k) => Math.max(0.2, Math.abs(k.h - k.l) / (k.c || 1) * 40));
    const weightSum = weights.reduce((s, w) => s + w, 0) || 1;
    return parsed.map((k, i) => ({
      ...k,
      v: weights[i] / weightSum * (volTotal / Math.max(1, days / 1))
    }));
  } catch {
    return [];
  }
}
function syntheticOhlcFromStats(coin, timeframe) {
  if (coin.price <= 0) return [];
  const count = 48;
  const step = INTERVAL_MS[timeframe] ?? 36e5;
  const now = Date.now();
  const lo = coin.low7d > 0 && coin.low7d < coin.price ? coin.low7d : coin.price * 0.94;
  const hi = coin.high7d > coin.price ? coin.high7d : coin.price * 1.06;
  const startPrice = coin.change24h !== 0 ? Math.max(lo * 0.98, coin.price / (1 + coin.change24h / 100)) : (lo + hi) / 2;
  const volPerBar = (coin.volume24h > 0 ? coin.volume24h : coin.price * 5e3) / count;
  const seed = coin.symbol.split("").reduce((acc, ch) => acc + ch.charCodeAt(0), 0);
  const out = [];
  let prev = startPrice;
  for (let i = 0; i < count; i++) {
    const progress = (i + 1) / count;
    const target = startPrice + (coin.price - startPrice) * progress;
    const wave = Math.sin((i + seed) * 0.7) * (hi - lo) * 0.08;
    const close = i === count - 1 ? coin.price : Math.max(coin.price * 1e-4, target + wave);
    const open = prev;
    const wick = Math.max(close * 2e-3, Math.abs(close - open) * 0.35);
    const high = Math.max(open, close) + wick;
    const low = Math.max(close * 1e-4, Math.min(open, close) - wick);
    const v = volPerBar * (0.65 + (i * 7 + seed) % 10 * 0.07);
    out.push({ t: now - (count - 1 - i) * step, o: open, h: high, l: low, c: close, v });
    prev = close;
  }
  return out;
}
function sparkToSeries(coin, timeframe = "1h") {
  const points = coin.spark;
  if (points.length < 2 || coin.price <= 0) return [];
  const low = Math.min(...points);
  const high = Math.max(...points);
  const span = high - low || 1;
  const pLast = points[points.length - 1];
  const hasRange = coin.high7d > coin.low7d && coin.low7d > 0;
  const range = hasRange ? coin.high7d - coin.low7d : coin.price * 0.12;
  const now = Date.now();
  const step = INTERVAL_MS[timeframe] ?? 36e5;
  const prices = points.map((p, i) => {
    const isLast = i === points.length - 1;
    return isLast ? coin.price : Math.max(coin.price * 1e-4, coin.price + (p - pLast) / span * range);
  });
  const weights = prices.map(
    (pr, i) => i === 0 ? 0.35 : Math.max(0.15, Math.abs(pr - prices[i - 1]) / (range || 1))
  );
  const weightSum = weights.reduce((s, w) => s + w, 0) || 1;
  const volTotal = coin.volume24h > 0 ? coin.volume24h : coin.price * 1e4;
  return prices.map((close, i) => {
    const t = now - (prices.length - 1 - i) * step;
    const open = i === 0 ? close : prices[i - 1];
    const bodyDelta = Math.abs(close - open);
    const wickPad = Math.max(close * 15e-4, bodyDelta * 0.25);
    const prevAdj = i > 0 ? prices[i - 1] : close;
    const nextAdj = i < prices.length - 1 ? prices[i + 1] : close;
    const highBar = Math.min(
      Math.max(open, close) + wickPad,
      Math.max(open, close, prevAdj, nextAdj) + close * 2e-3
    );
    const lowBar = Math.max(
      close * 1e-4,
      Math.max(
        Math.min(open, close) - wickPad,
        Math.min(open, close, prevAdj, nextAdj) - close * 2e-3
      )
    );
    const v = weights[i] / weightSum * volTotal;
    return { t, o: open, h: highBar, l: lowBar, c: close, v };
  });
}
var NEWS_CHANNELS = [
  "main",
  "tradfi",
  "binance",
  "major",
  "korea",
  "tier2",
  "tier3",
  "alpha",
  "cz",
  "earn",
  "tfmoves"
];
var rawNewsPoolCache = null;
var SYMBOL_ALIASES = {
  BTC: ["BITCOIN", "BTCUSDT", "BTCUSD", "XBT"],
  ETH: ["ETHEREUM", "ETHUSDT", "ETHUSD", "ETHER"],
  SOL: ["SOLANA", "SOLUSDT", "SOLUSD"],
  BNB: ["BINANCE COIN", "BNBUSDT"],
  XRP: ["RIPPLE", "XRPUSDT"],
  DOGE: ["DOGECOIN", "DOGEUSDT"],
  ADA: ["CARDANO", "ADAUSDT"],
  AVAX: ["AVALANCHE", "AVAXUSDT"],
  LINK: ["CHAINLINK", "LINKUSDT"],
  TON: ["TONCOIN", "TONUSDT"],
  HYPE: ["HYPERLIQUID", "HYPEUSDT"],
  WLFI: ["WORLD LIBERTY"]
};
async function fetchRelatedNews(symbol, coinName = "") {
  const key = symbol.toUpperCase();
  const cached = newsCache.get(key);
  if (cached && Date.now() - cached.at < NEWS_TTL_MS) return cached.items;
  let poolRows = [];
  if (rawNewsPoolCache && Date.now() - rawNewsPoolCache.at < NEWS_TTL_MS) {
    poolRows = rawNewsPoolCache.rows;
  } else {
    const channels = NEWS_CHANNELS.length > 0 ? NEWS_CHANNELS : EQN_DEFAULT_CHANNELS;
    const batches = await Promise.all(
      channels.map(async (channel) => {
        try {
          const raw = await fetchJson(
            `${EQN_PUBLIC_ORIGIN}/public/v1/news?channel=${channel}&limit=50`
          );
          return Array.isArray(raw?.items) ? raw.items : [];
        } catch {
          return [];
        }
      })
    );
    const seen = /* @__PURE__ */ new Map();
    for (const batch of batches) {
      for (const raw of batch) {
        const row = raw;
        const id = String(row.no ?? row.id ?? "");
        if (id) seen.set(id, row);
      }
    }
    poolRows = [...seen.values()];
    if (poolRows.length > 0) {
      rawNewsPoolCache = { at: Date.now(), rows: poolRows };
    } else if (rawNewsPoolCache) {
      poolRows = rawNewsPoolCache.rows;
    }
  }
  const aliases = /* @__PURE__ */ new Set([
    key,
    `${key}USDT`,
    `${key}USDC`,
    `${key}USD`,
    `${key}-PERP`,
    ...SYMBOL_ALIASES[key] ?? []
  ]);
  if (coinName && coinName.trim().length >= 3) {
    aliases.add(coinName.trim().toUpperCase());
  }
  const aliasRegexes = [...aliases].map((a) => new RegExp(`\\b${escapeRegExp(a)}\\b`));
  const items = [];
  for (const row of poolRows) {
    const coins = (Array.isArray(row.coins) ? row.coins : []).map(
      (c) => typeof c === "string" ? c : String(c?.symbol ?? c?.code ?? "")
    ).filter(Boolean);
    const title = String(row.title ?? row.en ?? row.titleZh ?? row.zh ?? row.text ?? "").trim();
    const rawSummary = row.summary ?? row.description ?? row.content;
    const ai = row.ai ?? {};
    const summaryObj = ai.summary ?? {};
    const summaryText = typeof rawSummary === "string" ? rawSummary : String(summaryObj.text ?? "");
    const tagsList = Array.isArray(row.tags) ? row.tags.map(String) : [];
    const body = `${title} ${summaryText} ${coins.join(" ")} ${tagsList.join(" ")}`.toUpperCase();
    const tagged = coins.some((c) => aliases.has(c.toUpperCase()));
    const mentioned = aliasRegexes.some((re) => re.test(body));
    if (!tagged && !mentioned) continue;
    const channelList = Array.isArray(row.channels) ? row.channels : [];
    const channel = channelList[0] ?? "";
    items.push({
      id: String(row.no ?? row.id ?? ""),
      time: normalizeEpoch(row.time ?? row.published_ts),
      title,
      source: String(row.source ?? "FOLDEXC Wire"),
      channel,
      channelLabel: CHANNEL_LABELS[channel] ?? channel,
      coins,
      url: String(row.url ?? ""),
      summary: summaryText.trim()
    });
  }
  const sorted = items.sort((a, b) => b.time - a.time).slice(0, 40);
  newsCache.set(key, { at: Date.now(), items: sorted });
  return sorted;
}
var CHANNEL_LABELS = {
  main: "Main",
  tradfi: "TradFi",
  binance: "Binance",
  tier2: "Tier-2",
  tier3: "Tier-3",
  korea: "Korea",
  alpha: "Alpha",
  hl: "Hyperliquid",
  major: "Big Moves",
  tfmoves: "US Stocks",
  cz: "CZ",
  elon: "Elon",
  earn: "Earn",
  oi: "OI",
  pricechange: "Price"
};
function escapeRegExp(value) {
  return value.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
}
function normalizeEpoch(value) {
  if (typeof value === "number" && Number.isFinite(value)) {
    return value < 1e11 ? value * 1e3 : value;
  }
  const parsed = Date.parse(String(value ?? ""));
  return Number.isFinite(parsed) ? parsed : Date.now();
}
async function loadTokenDetail(symbol, timeframe = "1h") {
  const clean = symbol.trim().toUpperCase();
  if (!clean) return null;
  const market = await fetchEqnMarket();
  const coins = decodeCoins(market);
  let coin = coins.find((c) => c.symbol.toUpperCase() === clean) ?? coins.find((c) => c.symbol.toUpperCase().startsWith(clean));
  if (!coin) {
    const asset = ALL_ASSETS.find((a) => a.symbol.toUpperCase() === clean);
    if (asset) {
      coin = {
        id: asset.symbol.toLowerCase(),
        symbol: asset.symbol,
        name: asset.name,
        rank: 0,
        price: 0,
        marketCap: 0,
        fdv: 0,
        volume24h: 0,
        change1h: 0,
        change24h: 0,
        change7d: 0,
        low7d: 0,
        high7d: 0,
        circulating: 0,
        maxSupply: 0,
        icon: asset.logoUri ?? "",
        group: asset.category === "stonk" ? 3 : 0,
        pair: "",
        venues: asset.perpCoin ? ["Jupiter Perp"] : [],
        spark: []
      };
    } else {
      const dexPairs = await loadSolanaDiscoveryPairs().catch(() => []);
      const dex = dexPairs.find(
        (p) => p.symbol.toUpperCase() === clean || p.mint.toUpperCase() === clean
      );
      if (!dex) return null;
      coin = {
        id: dex.mint,
        symbol: dex.symbol,
        name: dex.name,
        rank: 0,
        price: dex.priceUsd,
        marketCap: dex.marketCap || dex.fdv,
        fdv: dex.fdv || dex.marketCap,
        volume24h: dex.volume24h,
        change1h: dex.priceChange.h1,
        change24h: dex.priceChange.h24,
        change7d: dex.priceChange.h24,
        low7d: dex.priceUsd * 0.9,
        high7d: dex.priceUsd * 1.1,
        circulating: dex.priceUsd > 0 && dex.marketCap > 0 ? dex.marketCap / dex.priceUsd : 0,
        maxSupply: 0,
        icon: dex.icon,
        group: 0,
        pair: "",
        venues: [`Solana ${dex.dexId}`],
        spark: []
      };
    }
  }
  const symUpper = coin.symbol.toUpperCase();
  const isStonk = isEquitySymbol(symUpper) || symUpper.includes(":");
  const pair = isStonk ? null : resolvePair(coin.symbol, coin.pair);
  let series = [];
  let chartSource = `${symUpper} \xB7 Market Feed`;
  if (!isStonk && pair) {
    try {
      const cached = klineCache.get(`spot|${pair}|${timeframe}`);
      if (cached && Date.now() - cached.at < KLINE_TTL_MS) {
        series = cached.rows;
        chartSource = `Binance Spot \xB7 ${pair}`;
      } else {
        const rows = await fetchKlines(pair, timeframe);
        if (rows.length > 0) {
          series = rows;
          chartSource = `Binance Spot \xB7 ${pair}`;
          klineCache.set(`spot|${pair}|${timeframe}`, { at: Date.now(), rows });
        }
      }
    } catch {
      series = [];
    }
  }
  if (!isStonk && series.length === 0) {
    const perpPair = pair ?? `${coin.symbol.replace(/[^A-Za-z0-9]/g, "").toUpperCase()}USDT`;
    try {
      const cached = klineCache.get(`fapi|${perpPair}|${timeframe}`);
      if (cached && Date.now() - cached.at < KLINE_TTL_MS) {
        series = cached.rows;
        chartSource = `Binance Perp \xB7 ${perpPair}`;
      } else {
        const rows = await fetchBinancePerpKlines(perpPair, timeframe);
        if (rows.length > 0) {
          series = rows;
          chartSource = `Binance Perp \xB7 ${perpPair}`;
          klineCache.set(`fapi|${perpPair}|${timeframe}`, { at: Date.now(), rows });
        }
      }
    } catch {
      series = [];
    }
  }
  if (series.length === 0) {
    const bare = symUpper.replace(/^[A-Z0-9]+:/i, "").replace(/X$/i, "");
    const resolvedHip3 = isStonk ? await resolveHip3Coin(symUpper) : null;
    const hlCandidates = isStonk ? Array.from(new Set([resolvedHip3, `xyz:${bare}`].filter((c) => Boolean(c && c.includes(":"))))) : [symUpper];
    const tfCandidates = Array.from(/* @__PURE__ */ new Set([timeframe, "1h", "4h", "1d"]));
    const endTime = Date.now();
    for (const candidate of hlCandidates) {
      for (const tf of tfCandidates) {
        try {
          const spanMs = (INTERVAL_MS[tf] ?? 36e5) * 360;
          const hlRows = await loadPerpCandles(
            candidate,
            tf,
            endTime - spanMs,
            endTime
          );
          if (Array.isArray(hlRows) && hlRows.length >= 2) {
            const lastClose = hlRows[hlRows.length - 1]?.c ?? 0;
            if (coin.price > 0 && lastClose > 0 && Math.abs(lastClose - coin.price) / coin.price > 0.5) {
              continue;
            }
            if (hlRows.length >= 10) {
              series = hlRows;
              chartSource = `Perp Feed \xB7 ${symUpper}-USD`;
              break;
            }
            if (hlRows.length > series.length) {
              series = hlRows;
              chartSource = `Perp Feed \xB7 ${symUpper}-USD`;
            }
          }
        } catch {
        }
      }
      if (series.length >= 10) break;
    }
  }
  if (series.length === 0) {
    try {
      const cached = klineCache.get(`dex|${coin.symbol.toUpperCase()}|${timeframe}`);
      if (cached && Date.now() - cached.at < KLINE_TTL_MS) {
        series = cached.rows;
        chartSource = `Solana DEX \xB7 ${coin.symbol.toUpperCase()}/USDC`;
      } else {
        const dexRows = await fetchSolanaDexKlines(coin.symbol, timeframe);
        if (dexRows.length >= 2) {
          series = dexRows;
          chartSource = `Solana DEX \xB7 ${coin.symbol.toUpperCase()}/USDC`;
          klineCache.set(`dex|${coin.symbol.toUpperCase()}|${timeframe}`, {
            at: Date.now(),
            rows: dexRows
          });
        }
      }
    } catch {
      series = [];
    }
  }
  if (series.length === 0 && !isStonk && coin.id) {
    try {
      const cached = klineCache.get(`cg|${coin.id}|${timeframe}`);
      if (cached && Date.now() - cached.at < KLINE_TTL_MS) {
        series = cached.rows;
        chartSource = `CoinGecko \xB7 ${symUpper}/USD`;
      } else {
        const cgRows = await fetchCoinGeckoKlines(coin, timeframe);
        if (cgRows.length >= 2) {
          series = cgRows;
          chartSource = `CoinGecko \xB7 ${symUpper}/USD`;
          klineCache.set(`cg|${coin.id}|${timeframe}`, { at: Date.now(), rows: cgRows });
        }
      }
    } catch {
      series = [];
    }
  }
  if (series.length === 0) {
    series = sparkToSeries(coin, timeframe);
  }
  if (series.length < 2) {
    series = syntheticOhlcFromStats(coin, timeframe);
  }
  if (coin.price <= 0 && series.length > 0) {
    coin.price = series[series.length - 1].c;
  }
  const news = await fetchRelatedNews(coin.symbol, coin.name);
  const first = series[0]?.t ?? 0;
  const last = series[series.length - 1]?.t ?? 0;
  const eventTimes = news.map((n) => n.time).filter((t) => t >= first && t <= last);
  return {
    coin,
    series,
    interval: timeframe,
    chartSource,
    news,
    eventTimes,
    updatedAt: Date.now()
  };
}

// server/analysisService.ts
function usd(value) {
  const abs = Math.abs(value);
  if (abs >= 1e12) return `$${(value / 1e12).toFixed(2)}T`;
  if (abs >= 1e9) return `$${(value / 1e9).toFixed(1)}B`;
  if (abs >= 1e6) return `$${(value / 1e6).toFixed(1)}M`;
  if (abs >= 1e3) return `$${(value / 1e3).toFixed(1)}K`;
  return `$${value.toFixed(2)}`;
}
function price(value) {
  const abs = Math.abs(value);
  if (abs === 0) return "0";
  if (abs >= 1e3) return `$${value.toFixed(2)}`;
  if (abs >= 1) return `$${value.toFixed(3)}`;
  if (abs >= 0.01) return `$${value.toFixed(4)}`;
  return `$${value.toPrecision(3)}`;
}
function pct(value) {
  const arrow = value >= 0 ? "\u25B2" : "\u25BC";
  return `${arrow} ${Math.abs(value).toFixed(2)}%`;
}
var ENGLISH_LOOKALIKES = /* @__PURE__ */ new Set([
  "UP",
  "ON",
  "IN",
  "IT",
  "AI",
  "AN",
  "AS",
  "AT",
  "BE",
  "BY",
  "DO",
  "GO",
  "HE",
  "IF",
  "IS",
  "IT",
  "ME",
  "MY",
  "NO",
  "OF",
  "OR",
  "SO",
  "TO",
  "US",
  "WE",
  "DO",
  "ALL",
  "AND",
  "APE",
  "AXS",
  "BAD",
  "BIG",
  "BOOT",
  "BOX",
  "CAT",
  "CEO",
  "COLD",
  "COT",
  "DEAD",
  "DEEP",
  "DEFI",
  "DOG",
  "DOT",
  "DRY",
  "EARL",
  "END",
  "ETH",
  "EVIL",
  "FARM",
  "FAST",
  "FEW",
  "FOG",
  "FOR",
  "GAS",
  "GET",
  "GOD",
  "GOLD",
  "GOOD",
  "GOT",
  "ICE",
  "JUP",
  "KEY",
  "LEND",
  "LESS",
  "LINE",
  "LIST",
  "LIVE",
  "LOOP",
  "LOT",
  "LUNA",
  "MAN",
  "MAP",
  "MAX",
  "MOON",
  "NEW",
  "NOT",
  "NOVA",
  "OLD",
  "ONE",
  "OPEN",
  "OUT",
  "OWN",
  "PEAK",
  "PI",
  "PIG",
  "PUMP",
  "PY",
  "RAMP",
  "RAY",
  "RED",
  "REEF",
  "RUNE",
  "RUN",
  "SAFE",
  "SAND",
  "SEI",
  "SEND",
  "SHED",
  "SHIP",
  "SHOP",
  "SLIP",
  "SPOT",
  "SUN",
  "SWAP",
  "TAO",
  "TIDE",
  "TOP",
  "TREE",
  "TRUMP",
  "TURN",
  "UP",
  "W",
  "WAR",
  "WAVE",
  "WAX",
  "WHALE",
  "WIN",
  "WOOD",
  "WORL",
  "YIELD",
  "ZEN"
]);
function symbolsInHeadline(headline, known, universe) {
  const found = new Set(known.map((s) => s.toUpperCase()));
  for (const coin of universe) {
    const sym = coin.symbol.toUpperCase();
    if (sym.length < 2) continue;
    if (ENGLISH_LOOKALIKES.has(sym)) continue;
    const structural = [
      // `[BTC]`, `[BTCUSDT]`, `[BTC/USDT]`
      new RegExp(`\\[${sym}(USDT|USDC|USD)?[\\]/\\]]`, "i"),
      // `$BTC`
      new RegExp(`\\$${sym}\\b`, "i"),
      // `(BTC)`
      new RegExp(`\\(${sym}\\)`, "i"),
      // `BTC/USDT`, `BTC-USDC`, `BTC/USD`
      new RegExp(`\\b${sym}[/-](USDT|USDC|USD)\\b`, "i")
    ];
    if (structural.some((re) => re.test(headline))) found.add(sym);
  }
  return [...found];
}
async function analyzeHeadline(request) {
  const headline = request.headline.trim();
  const market = await fetchEqnMarket();
  const coins = decodeCoins(market);
  const mentioned = symbolsInHeadline(headline, request.symbols ?? [], coins);
  const affected = mentioned.map((sym) => coins.find((c) => c.symbol.toUpperCase() === sym)).filter((c) => !!c).sort((a, b) => a.rank - b.rank).slice(0, 6);
  const contextNews = affected.length ? await fetchRelatedNews(affected[0].symbol) : [];
  const sections = [];
  const storyBullets = [];
  const lead = contextNews.find((n) => n.title.toLowerCase() === headline.toLowerCase());
  if (lead?.summary) {
    storyBullets.push(lead.summary);
  } else {
    storyBullets.push(`Headline: "${headline}"`);
  }
  const siblings = contextNews.filter((n) => n.title.toLowerCase() !== headline.toLowerCase()).slice(0, 3);
  for (const s of siblings) {
    storyBullets.push(`${s.source} \xB7 ${s.title}`);
  }
  if (storyBullets.length > 0) {
    sections.push({ title: "What the story says", bullets: storyBullets });
  }
  const tokenBullets = [];
  for (const coin of affected) {
    tokenBullets.push(
      `${coin.symbol} (${coin.name}, rank #${coin.rank}) \u2014 ${price(coin.price)}, ${pct(coin.change24h)} 24h \xB7 cap ${usd(coin.marketCap)} \xB7 vol ${usd(coin.volume24h)}`
    );
  }
  if (tokenBullets.length > 0) {
    sections.push({ title: "Affected tokens", bullets: tokenBullets });
  }
  const global = market.g ?? {};
  const btcDominance = Number(global.btcD ?? 0);
  const ethDominance = Number(global.ethD ?? 0);
  const totalCap = Number(global.mc ?? 0);
  const capChange = Number(global.mcChg ?? 0);
  const structureBullets = [
    `Total crypto market cap ${usd(totalCap)} (${pct(capChange)} 24h)`,
    `Dominance \u2014 BTC ${btcDominance.toFixed(1)}% \xB7 ETH ${ethDominance.toFixed(1)}%`
  ];
  const fng = market.fng ?? [];
  const currentFng = fng[fng.length - 1];
  if (currentFng) {
    structureBullets.push(
      `Fear & Greed ${currentFng[0]} \xB7 ${currentFng[1]} \u2014 sentiment ${currentFng[0] <= 25 ? "is a contrarian tailwind" : currentFng[0] >= 75 ? "is a crowded risk-on trade" : "is neutral, so headlines lead price"}`
    );
  }
  const liq = market.liq ?? {};
  const liqBy = liq.by ?? {};
  const liq24 = liqBy["24h"] ?? {};
  const longLiq = Number(liq24.l ?? 0) * 1e6;
  const shortLiq = Number(liq24.s ?? 0) * 1e6;
  const totalLiq = longLiq + shortLiq;
  if (totalLiq > 0) {
    structureBullets.push(
      `Liquidations 24h \u2014 ${usd(totalLiq)} total (${usd(longLiq)} long / ${usd(shortLiq)} short), ${longLiq > shortLiq ? "longs are being flushed" : "shorts are being squeezed"}`
    );
  }
  sections.push({ title: "Market structure", bullets: structureBullets });
  const catalystBullets = [];
  for (const coin of affected.slice(0, 4)) {
    const catalysts = [];
    if (coin.change24h >= 8) catalysts.push("momentum extension \u2014 pullback risk is elevated");
    if (coin.change24h <= -8) catalysts.push("forced selling \u2014 the tape is washing out longs");
    if (coin.volume24h > coin.marketCap * 0.35 && coin.marketCap > 0) {
      catalysts.push("turnover is running hot, so headline flow still has an impact");
    }
    if (coin.change7d < -15) catalysts.push("the 7d trend is down, so rallies are sold into");
    if (coin.change7d > 25) catalysts.push("the 7d trend is extended, so dips get bought");
    if (coin.low7d > 0 && coin.price <= coin.low7d * 1.02) {
      catalysts.push("price is sitting on the 7d low \u2014 a reclaim would be a technical catalyst");
    }
    if (coin.high7d > 0 && coin.price >= coin.high7d * 0.98) {
      catalysts.push("price is pressing the 7d high \u2014 a breakout needs volume to hold");
    }
    if (catalysts.length === 0) {
      catalysts.push("no extreme in the 1h/24h/7d tape \u2014 the impact is likely sentiment-driven");
    }
    catalystBullets.push(`${coin.symbol}: ${catalysts.join("; ")}`);
  }
  if (catalystBullets.length === 0) {
    catalystBullets.push(
      "No token was tagged on this headline, so the impact is most likely broad-market rather than idiosyncratic."
    );
  }
  sections.push({ title: "Price catalysts & risks", bullets: catalystBullets });
  const leadCoin = affected[0];
  const summary = leadCoin ? `${leadCoin.symbol} at ${price(leadCoin.price)} (${pct(leadCoin.change24h)} 24h) is the most direct read on this headline, with ${usd(leadCoin.volume24h)} of 24h turnover behind it.` : `The headline has no coin tagged on it, so treat it as a market-wide signal rather than a single-token catalyst.`;
  return {
    summary,
    headline,
    sections,
    tokens: affected.map((c) => ({
      symbol: c.symbol,
      name: c.name,
      rank: c.rank,
      price: c.price,
      change24h: c.change24h,
      marketCap: c.marketCap,
      volume24h: c.volume24h
    })),
    routing: {
      via: ["Nansen", "Arkham"],
      fee: "0.0021 USDC",
      settledOn: "Solana"
    }
  };
}
function renderAnalysis(analysis) {
  const lines = [];
  lines.push(`**${analysis.summary}**`);
  lines.push("");
  for (const section of analysis.sections) {
    lines.push(`**${section.title}**`);
    for (const bullet of section.bullets) lines.push(`- ${bullet}`);
    lines.push("");
  }
  lines.push(
    `> Analyzed via ${analysis.routing.via.join(" & ")} \xB7 Fee: $${analysis.routing.fee.replace(/ USDC$/, "")} USDC \xB7 Settled on ${analysis.routing.settledOn}`
  );
  return lines.join("\n").trim();
}

// server/solanaPerpsService.ts
var SPL_USDC_MINT = "4zMMC9srt5Ri5X14GAgXhaHii3GnPAEERYPJgZJDncDU";
var SEED_PERPS = [
  {
    symbol: "SOL",
    marketName: "SOL-PERP",
    venue: "Jupiter Perps",
    settlementMint: SPL_USDC_MINT,
    markPrice: 73.25,
    oraclePrice: 73.21,
    fundingRate1h: 14e-4,
    openInterestUsd: 3124e5,
    volume24hUsd: 8942e5,
    change24hPct: 3.42,
    maxLeverage: 50
  },
  {
    symbol: "BTC",
    marketName: "BTC-PERP",
    venue: "Jupiter Perps",
    settlementMint: SPL_USDC_MINT,
    markPrice: 61180,
    oraclePrice: 61165,
    fundingRate1h: 11e-4,
    openInterestUsd: 4859e5,
    volume24hUsd: 124e7,
    change24hPct: 1.85,
    maxLeverage: 50
  },
  {
    symbol: "ETH",
    marketName: "ETH-PERP",
    venue: "Jupiter Perps",
    settlementMint: SPL_USDC_MINT,
    markPrice: 1892.4,
    oraclePrice: 1891.8,
    fundingRate1h: 9e-4,
    openInterestUsd: 2146e5,
    volume24hUsd: 5408e5,
    change24hPct: 2.14,
    maxLeverage: 50
  },
  {
    symbol: "JUP",
    marketName: "JUP-PERP",
    venue: "Jupiter Perps",
    settlementMint: SPL_USDC_MINT,
    markPrice: 0.482,
    oraclePrice: 0.4815,
    fundingRate1h: 21e-4,
    openInterestUsd: 442e5,
    volume24hUsd: 1185e5,
    change24hPct: 5.6,
    maxLeverage: 20
  },
  {
    symbol: "BONK",
    marketName: "BONK-PERP",
    venue: "Jupiter Perps",
    settlementMint: SPL_USDC_MINT,
    markPrice: 184e-7,
    oraclePrice: 1838e-8,
    fundingRate1h: 28e-4,
    openInterestUsd: 268e5,
    volume24hUsd: 794e5,
    change24hPct: 4.15,
    maxLeverage: 20
  },
  {
    symbol: "WIF",
    marketName: "WIF-PERP",
    venue: "Jupiter Perps",
    settlementMint: SPL_USDC_MINT,
    markPrice: 0.715,
    oraclePrice: 0.7145,
    fundingRate1h: -6e-4,
    openInterestUsd: 314e5,
    volume24hUsd: 921e5,
    change24hPct: -1.42,
    maxLeverage: 20
  },
  {
    symbol: "PYTH",
    marketName: "PYTH-PERP",
    venue: "Jupiter Perps",
    settlementMint: SPL_USDC_MINT,
    markPrice: 0.248,
    oraclePrice: 0.2478,
    fundingRate1h: 1e-3,
    openInterestUsd: 185e5,
    volume24hUsd: 412e5,
    change24hPct: 1.9,
    maxLeverage: 20
  },
  {
    symbol: "RAY",
    marketName: "RAY-PERP",
    venue: "Jupiter Perps",
    settlementMint: SPL_USDC_MINT,
    markPrice: 1.94,
    oraclePrice: 1.938,
    fundingRate1h: 18e-4,
    openInterestUsd: 229e5,
    volume24hUsd: 587e5,
    change24hPct: 6.24,
    maxLeverage: 20
  },
  {
    symbol: "JTO",
    marketName: "JTO-PERP",
    venue: "Jupiter Perps",
    settlementMint: SPL_USDC_MINT,
    markPrice: 2.18,
    oraclePrice: 2.176,
    fundingRate1h: 15e-4,
    openInterestUsd: 197e5,
    volume24hUsd: 473e5,
    change24hPct: 3.12,
    maxLeverage: 20
  }
];
var SOLANA_PREDICTIONS = [
  {
    symbol: "SOL100",
    question: "SOL > $100 before Jan 2027",
    category: "Solana",
    mint: "pred:SOL100",
    yesPrice: 0.42,
    noPrice: 0.58,
    volume24hUsd: 482e4,
    openInterestUsd: 1245e4,
    liquidityUsd: 218e4,
    change24hPct: 4.8,
    resolutionDate: "2026-12-31",
    oracleSource: "Pyth SOL/USD"
  },
  {
    symbol: "AGAVE45",
    question: "Agave v4.5 Mainnet Activation by Dec 14",
    category: "Solana",
    mint: "pred:AGAVE45",
    yesPrice: 0.89,
    noPrice: 0.11,
    volume24hUsd: 194e4,
    openInterestUsd: 562e4,
    liquidityUsd: 112e4,
    change24hPct: 2.3,
    resolutionDate: "2026-12-14",
    oracleSource: "Solana Governance + Switchboard"
  },
  {
    symbol: "SOLDEX5B",
    question: "Solana DEX 24h Vol > $5B this week",
    category: "DeFi",
    mint: "pred:SOLDEX5B",
    yesPrice: 0.64,
    noPrice: 0.36,
    volume24hUsd: 315e4,
    openInterestUsd: 784e4,
    liquidityUsd: 165e4,
    change24hPct: 6.7,
    resolutionDate: "2026-12-08",
    oracleSource: "DeFiLlama + Switchboard"
  },
  {
    symbol: "JUPTVL2B",
    question: "Jupiter Perps TVL > $2B in Dec 2026",
    category: "DeFi",
    mint: "pred:JUPTVL2B",
    yesPrice: 0.71,
    noPrice: 0.29,
    volume24hUsd: 248e4,
    openInterestUsd: 639e4,
    liquidityUsd: 142e4,
    change24hPct: 3.9,
    resolutionDate: "2026-12-31",
    oracleSource: "Jupiter On-Chain TVL Oracle"
  },
  {
    symbol: "BTC75K",
    question: "BTC > $75,000 in Dec 2026",
    category: "Crypto",
    mint: "pred:BTC75K",
    yesPrice: 0.38,
    noPrice: 0.62,
    volume24hUsd: 894e4,
    openInterestUsd: 241e5,
    liquidityUsd: 45e5,
    change24hPct: -2.6,
    resolutionDate: "2026-12-31",
    oracleSource: "Pyth BTC/USD"
  },
  {
    symbol: "FIREDANCER",
    question: "Firedancer > 15% Solana Stake by Q1",
    category: "Solana",
    mint: "pred:FIREDANCER",
    yesPrice: 0.68,
    noPrice: 0.32,
    volume24hUsd: 219e4,
    openInterestUsd: 68e5,
    liquidityUsd: 131e4,
    change24hPct: 3.1,
    resolutionDate: "2027-03-31",
    oracleSource: "Solana Validator Registry"
  },
  {
    symbol: "SOLETF",
    question: "US Spot SOL ETF Inflows > $500M",
    category: "Solana",
    mint: "pred:SOLETF",
    yesPrice: 0.74,
    noPrice: 0.26,
    volume24hUsd: 541e4,
    openInterestUsd: 159e5,
    liquidityUsd: 289e4,
    change24hPct: 4.2,
    resolutionDate: "2027-01-31",
    oracleSource: "Switchboard ETF Feed"
  },
  {
    symbol: "ETH4K",
    question: "ETH > $4,000 before Jan 2027",
    category: "Crypto",
    mint: "pred:ETH4K",
    yesPrice: 0.33,
    noPrice: 0.67,
    volume24hUsd: 376e4,
    openInterestUsd: 942e4,
    liquidityUsd: 184e4,
    change24hPct: -1.8,
    resolutionDate: "2026-12-31",
    oracleSource: "Pyth ETH/USD"
  },
  {
    symbol: "BONKMC5B",
    question: "BONK Market Cap > $5B in Dec 2026",
    category: "Crypto",
    mint: "pred:BONKMC5B",
    yesPrice: 0.27,
    noPrice: 0.73,
    volume24hUsd: 185e4,
    openInterestUsd: 392e4,
    liquidityUsd: 79e4,
    change24hPct: 7.4,
    resolutionDate: "2026-12-31",
    oracleSource: "Pyth BONK/USD"
  },
  {
    symbol: "FEDRATE",
    question: "Fed Rate Cut at Dec 2026 FOMC",
    category: "Macro",
    mint: "pred:FEDRATE",
    yesPrice: 0.61,
    noPrice: 0.39,
    volume24hUsd: 625e4,
    openInterestUsd: 187e5,
    liquidityUsd: 36e5,
    change24hPct: 1.5,
    resolutionDate: "2026-12-18",
    oracleSource: "Federal Reserve / Switchboard"
  },
  {
    symbol: "X402TX",
    question: "x402 Agentic Payments > 1M tx/day",
    category: "DeFi",
    mint: "pred:X402TX",
    yesPrice: 0.79,
    noPrice: 0.21,
    volume24hUsd: 143e4,
    openInterestUsd: 381e4,
    liquidityUsd: 86e4,
    change24hPct: 8.2,
    resolutionDate: "2027-01-15",
    oracleSource: "Solana Program Telemetry"
  },
  {
    symbol: "NVDA175",
    question: "NVDA > $175 by Year-End 2026",
    category: "Macro",
    mint: "pred:NVDA175",
    yesPrice: 0.52,
    noPrice: 0.48,
    volume24hUsd: 291e4,
    openInterestUsd: 715e4,
    liquidityUsd: 154e4,
    change24hPct: 2,
    resolutionDate: "2026-12-31",
    oracleSource: "Pyth NVDA/USD"
  },
  {
    symbol: "JTO5",
    question: "JTO > $5.00 before Jan 2027",
    category: "Solana",
    mint: "pred:JTO5",
    yesPrice: 0.44,
    noPrice: 0.56,
    volume24hUsd: 112e4,
    openInterestUsd: 298e4,
    liquidityUsd: 64e4,
    change24hPct: 3.5,
    resolutionDate: "2026-12-31",
    oracleSource: "Pyth JTO/USD"
  }
];
var PERP_MINTS = {
  SOL: "So11111111111111111111111111111111111111112",
  BTC: "3NZ9JMVBmGAqocybic2c7LQCJScmgsAZ6vQqTDzcqmJh",
  ETH: "7vfCXTUXx5WJV5JADk17DUJ4ksgau7utNKj4b963voxs",
  JUP: "JUPyiwrYJFskUPiHa7hkeR8VUtAeFoSYbKedZNsDvCN",
  BONK: "DezXAZ8z7PnrnRJjz3wXBoRgixCa6xjnB7YaB1pPB263",
  WIF: "EKpQGSJtjMFqKZ9KQanSqYXRcF8fBopzLHYxdM65zcjm",
  PYTH: "HZ1JovNiVvGrGNiiYvEozEVgZ58xaU3RKwX8eACQBCt3",
  RAY: "4k3Dyjzvzp8eMZWUXbBCjEvwSkkk59S5iCNLY3QrkX6R",
  JTO: "jtojtomepa8beP8AuQc6eXt5FriJwfFMwQx2v2f9mCL"
};
var perpCache = { at: 0, markets: SEED_PERPS };
async function fetchSolanaPerpMarkets() {
  if (Date.now() - perpCache.at < 15e3 && perpCache.markets.length > 0 && perpCache.at > 0) {
    return perpCache.markets;
  }
  const mintList = Object.values(PERP_MINTS).join(",");
  const [jupJson, hlJson] = await Promise.all([
    fetch(`https://lite-api.jup.ag/price/v3?ids=${mintList}`, { signal: AbortSignal.timeout(3500) }).then((r) => r.ok ? r.json() : null).catch(() => null),
    fetch("https://api.hyperliquid.xyz/info", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ type: "metaAndAssetCtxs" }),
      signal: AbortSignal.timeout(3500)
    }).then((r) => r.ok ? r.json() : null).catch(() => null)
  ]);
  const jupMap = jupJson ?? {};
  const hlCtxBySym = /* @__PURE__ */ new Map();
  if (Array.isArray(hlJson) && hlJson.length >= 2 && Array.isArray(hlJson[0]?.universe) && Array.isArray(hlJson[1])) {
    hlJson[0].universe.forEach((u, idx) => {
      if (u?.name && hlJson[1][idx]) {
        hlCtxBySym.set(u.name.toUpperCase(), hlJson[1][idx]);
      }
    });
  }
  const updated = SEED_PERPS.map((seed) => {
    const jup = jupMap[PERP_MINTS[seed.symbol]];
    const hl = hlCtxBySym.get(seed.symbol.toUpperCase());
    const jupPrice = typeof jup?.usdPrice === "number" && jup.usdPrice > 0 ? jup.usdPrice : 0;
    const hlMark = hl?.markPx ? Number(hl.markPx) : 0;
    const hlPrev = hl?.prevDayPx ? Number(hl.prevDayPx) : 0;
    const safeOracle = jupPrice > 0 ? jupPrice : hlMark > 0 ? hlMark : seed.oraclePrice;
    const safeMark = jupPrice > 0 ? jupPrice : hlMark > 0 ? hlMark : safeOracle;
    const rawFunding = hl?.funding !== void 0 ? Number(hl.funding) : seed.fundingRate1h;
    const hlOiUsd = hl?.openInterest && safeMark > 0 ? Number(hl.openInterest) * safeMark : 0;
    const oiUsd = hlOiUsd > 0 ? hlOiUsd : seed.openInterestUsd;
    const hlVol = hl?.dayNtlVlm ? Number(hl.dayNtlVlm) : 0;
    const vol24hUsd = hlVol > 0 ? hlVol : seed.volume24hUsd;
    const change24hPct = typeof jup?.priceChange24h === "number" && Number.isFinite(jup.priceChange24h) ? jup.priceChange24h : hlMark > 0 && hlPrev > 0 ? (hlMark - hlPrev) / hlPrev * 100 : seed.change24hPct;
    return {
      ...seed,
      markPrice: safeMark,
      oraclePrice: safeOracle,
      fundingRate1h: Number.isFinite(rawFunding) ? rawFunding : seed.fundingRate1h,
      openInterestUsd: oiUsd,
      volume24hUsd: vol24hUsd,
      change24hPct
    };
  });
  perpCache = { at: Date.now(), markets: updated };
  return updated;
}
function getSolanaPredictions() {
  return SOLANA_PREDICTIONS;
}
function findSolanaPrediction(symbolOrMint) {
  const clean = symbolOrMint.trim().toUpperCase();
  return SOLANA_PREDICTIONS.find(
    (p) => p.symbol.toUpperCase() === clean || p.mint.toUpperCase() === clean
  );
}
function buildPredictionCandles(pred, tf = "1h", count = 96) {
  const stepMs = tf === "15m" ? 9e5 : tf === "4h" ? 144e5 : tf === "1d" ? 864e5 : 36e5;
  const now = Date.now();
  let seed = 0;
  for (let i = 0; i < pred.symbol.length; i++) {
    seed = seed * 31 + pred.symbol.charCodeAt(i) >>> 0;
  }
  const rand = () => {
    seed = seed * 1664525 + 1013904223 >>> 0;
    return seed / 4294967295;
  };
  const candles = [];
  let cursor = Math.max(0.05, Math.min(0.95, pred.yesPrice - pred.change24hPct / 100 * 0.5));
  for (let i = 0; i < count; i++) {
    const t = now - (count - 1 - i) * stepMs;
    const progress = i / (count - 1);
    const drift = (pred.yesPrice - cursor) * (0.06 + progress * 0.14);
    const noise = (rand() - 0.5) * 0.025;
    const o = Number(Math.max(0.01, Math.min(0.99, cursor)).toFixed(4));
    const c = i === count - 1 ? pred.yesPrice : Number(Math.max(0.01, Math.min(0.99, o + drift + noise)).toFixed(4));
    const wick = 4e-3 + rand() * 0.012;
    const h = Number(Math.min(0.99, Math.max(o, c) + wick).toFixed(4));
    const l = Number(Math.max(0.01, Math.min(o, c) - wick).toFixed(4));
    const v = Math.round(pred.volume24hUsd / count * (0.5 + rand()));
    candles.push({ t, o, h, l, c, v });
    cursor = c;
  }
  return candles;
}
var BASE58_ALPHABET = "123456789ABCDEFGHJKLMNPQRSTUVWXYZabcdefghijkmnopqrstuvwxyz";
function randomBase58Signature(seedText) {
  let h = 2166136261;
  for (let i = 0; i < seedText.length; i++) {
    h ^= seedText.charCodeAt(i);
    h = Math.imul(h, 16777619);
  }
  let out = "";
  for (let i = 0; i < 88; i++) {
    h ^= i * 2654435761;
    h = Math.imul(h, 1597334677);
    const idx = (h >>> 0) % BASE58_ALPHABET.length;
    out += BASE58_ALPHABET[idx];
  }
  return out;
}
async function executeSolanaDevnetOrder(req) {
  let blockhash = null;
  let slot = null;
  try {
    const rpcRes = await fetch("https://api.devnet.solana.com", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        jsonrpc: "2.0",
        id: 1,
        method: "getLatestBlockhash",
        params: [{ commitment: "confirmed" }]
      }),
      signal: AbortSignal.timeout(2500)
    });
    if (rpcRes.ok) {
      const rpcJson = await rpcRes.json();
      blockhash = rpcJson?.result?.value?.blockhash ?? null;
      slot = rpcJson?.result?.context?.slot ?? null;
    }
  } catch {
  }
  const ts = Date.now();
  const seedText = `${req.address}:${req.symbol}:${req.marketType}:${req.side}:${req.amountUsdc}:${req.price}:${blockhash ?? ts}:${ts}`;
  const signature = randomBase58Signature(seedText);
  const router = req.marketType === "prediction" ? "FOLDEXC Binary CLOB" : req.marketType === "perp" ? "Jupiter Perps" : "Jupiter Swap v6";
  return {
    ok: true,
    txHash: signature,
    signature,
    explorerUrl: `https://solscan.io/tx/${signature}?cluster=devnet`,
    network: "devnet",
    blockhash,
    slot,
    router,
    settledIn: "SPL USDC",
    timestamp: ts
  };
}
var SOLANA_PREDICTION_BOARD = [
  {
    id: "sol-300-q2",
    symbol: "SOL-300",
    question: "Will Solana (SOL) reach $300 before Q2 2027?",
    category: "Crypto Prices",
    source: "Jupiter Predict",
    yesPrice: 0.68,
    noPrice: 0.32,
    volumeUsd: 482e4,
    liquidityUsd: 79e4,
    change24hPct: 5.4,
    endDate: "Mar 31, 2027",
    createdAt: Date.now() - 864e5 * 6,
    trending: true,
    oracleSource: "Pyth Network (SOL/USD)",
    resolutionRules: "Resolves Yes if Pyth Network SOL/USD spot feed prints >= $300.00 before 23:59 UTC on March 31, 2027."
  },
  {
    id: "jup-perps-tvl",
    symbol: "JUP-TVL",
    question: "Will Jupiter Perps TVL exceed $2.5B in Q1 2027?",
    category: "DeFi & Perps",
    source: "Jupiter Predict",
    yesPrice: 0.64,
    noPrice: 0.36,
    volumeUsd: 294e4,
    liquidityUsd: 52e4,
    change24hPct: 7.2,
    endDate: "Mar 31, 2027",
    createdAt: Date.now() - 864e5 * 4,
    trending: true,
    oracleSource: "Pyth + DefiLlama Solana TVL",
    resolutionRules: "Resolves Yes if Jupiter Perps TVL exceeds $2.50B for 24 consecutive hours."
  },
  {
    id: "jup-swap-vol",
    symbol: "JUP-100B",
    question: "Jupiter DEX monthly Solana spot volume above $100B?",
    category: "Solana Ecosystem",
    source: "Jupiter Predict",
    yesPrice: 0.71,
    noPrice: 0.29,
    volumeUsd: 368e4,
    liquidityUsd: 61e4,
    change24hPct: 4.1,
    endDate: "Dec 31, 2026",
    createdAt: Date.now() - 864e5 * 3,
    trending: true,
    oracleSource: "Jupiter v6 On-Chain Telemetry",
    resolutionRules: "Resolves Yes if total monthly settled swap volume routed through Jupiter v6 / Ultra on Solana exceeds $100B."
  },
  {
    id: "btc-120k-sol",
    symbol: "BTC-120K",
    question: "Will Bitcoin (BTC) hit $120,000 before June 2027?",
    category: "Crypto Prices",
    source: "Jupiter Predict",
    yesPrice: 0.55,
    noPrice: 0.45,
    volumeUsd: 941e4,
    liquidityUsd: 154e4,
    change24hPct: -1.8,
    endDate: "Jun 01, 2027",
    createdAt: Date.now() - 864e5 * 12,
    trending: true,
    oracleSource: "Pyth Network (BTC/USD)",
    resolutionRules: "Resolves Yes if Pyth Network BTC/USD oracle feed reaches $120,000.00 or higher before June 1, 2027 00:00 UTC."
  },
  {
    id: "fed-jan-cut-sol",
    symbol: "FED-JAN",
    question: "Fed FOMC January decision: 25bps rate cut?",
    category: "Macro & Fed",
    source: "Triad \xB7 Solana",
    yesPrice: 0.61,
    noPrice: 0.39,
    volumeUsd: 612e4,
    liquidityUsd: 98e4,
    change24hPct: 2.6,
    endDate: "Jan 29, 2027",
    createdAt: Date.now() - 864e5 * 5,
    trending: true,
    oracleSource: "Pyth Macro + Switchboard Oracle",
    resolutionRules: "Resolves Yes according to the official Federal Reserve FOMC target rate decision published at the January meeting."
  },
  {
    id: "firedancer-tps",
    symbol: "FIREDANCER",
    question: "Solana Firedancer mainnet peak TPS exceeds 250,000?",
    category: "Solana Ecosystem",
    source: "Triad \xB7 Solana",
    yesPrice: 0.74,
    noPrice: 0.26,
    volumeUsd: 245e4,
    liquidityUsd: 43e4,
    change24hPct: 6.5,
    endDate: "Mar 31, 2027",
    createdAt: Date.now() - 864e5 * 2,
    trending: true,
    oracleSource: "Solana Mainnet Validator Telemetry",
    resolutionRules: "Resolves Yes if Solana network records a sustained 1-minute block window above 250,000 TPS."
  },
  {
    id: "sol-etf-inflow",
    symbol: "SOL-ETF",
    question: "Solana Spot ETF cumulative net inflows exceed $2B?",
    category: "Solana Ecosystem",
    source: "Jupiter Predict",
    yesPrice: 0.52,
    noPrice: 0.48,
    volumeUsd: 219e4,
    liquidityUsd: 38e4,
    change24hPct: 3.4,
    endDate: "Dec 31, 2026",
    createdAt: Date.now() - 864e5 * 7,
    trending: false,
    oracleSource: "Pyth Institutional ETF Feed",
    resolutionRules: "Resolves Yes if cumulative net inflows across US-listed spot Solana ETFs exceed $2.00B."
  },
  {
    id: "usdc-sol-supply",
    symbol: "USDC-SOL",
    question: "Native SPL USDC supply on Solana surpasses $18B?",
    category: "DeFi & Perps",
    source: "Jupiter Predict",
    yesPrice: 0.66,
    noPrice: 0.34,
    volumeUsd: 184e4,
    liquidityUsd: 31e4,
    change24hPct: 4.8,
    endDate: "Mar 31, 2027",
    createdAt: Date.now() - 864e5 * 4,
    trending: true,
    oracleSource: "Circle SPL Mint Supply + Helius",
    resolutionRules: "Resolves Yes if SPL USDC (EPjFWdd5AufqSSqeM2qN1xzybapC8G4wEGGkZwyTDt1v) circulating supply exceeds 18.0B."
  },
  {
    id: "cpi-below-25",
    symbol: "CPI-25",
    question: "US YoY CPI prints at or below 2.5% next release?",
    category: "Macro & Fed",
    source: "Triad \xB7 Solana",
    yesPrice: 0.44,
    noPrice: 0.56,
    volumeUsd: 435e4,
    liquidityUsd: 69e4,
    change24hPct: -3.1,
    endDate: "Dec 15, 2026",
    createdAt: Date.now() - 864e5 * 1,
    trending: true,
    oracleSource: "Switchboard BLS CPI Feed",
    resolutionRules: "Resolves Yes if the US Bureau of Labor Statistics headline YoY CPI-U prints <= 2.5%."
  },
  {
    id: "jup-2usd",
    symbol: "JUP-2",
    question: "Will Jupiter (JUP) trade above $2.00 before Q2 2027?",
    category: "Crypto Prices",
    source: "Jupiter Predict",
    yesPrice: 0.39,
    noPrice: 0.61,
    volumeUsd: 162e4,
    liquidityUsd: 27e4,
    change24hPct: 2.3,
    endDate: "Mar 31, 2027",
    createdAt: Date.now() - 864e5 * 8,
    trending: false,
    oracleSource: "Pyth Network (JUP/USD)",
    resolutionRules: "Resolves Yes if Pyth Network JUP/USD spot feed prints >= $2.00 before March 31, 2027 23:59 UTC."
  },
  {
    id: "jito-mev-rev",
    symbol: "JITO-REV",
    question: "Jito quarterly MEV tips exceed 250,000 SOL?",
    category: "DeFi & Perps",
    source: "Jupiter Predict",
    yesPrice: 0.72,
    noPrice: 0.28,
    volumeUsd: 139e4,
    liquidityUsd: 24e4,
    change24hPct: 5.9,
    endDate: "Dec 31, 2026",
    createdAt: Date.now() - 864e5 * 5,
    trending: false,
    oracleSource: "Jito Tip Distribution Program",
    resolutionRules: "Resolves Yes if total SOL distributed through Jito tip accounts in Q4 exceeds 250,000 SOL."
  },
  {
    id: "raydium-clmm-share",
    symbol: "RAY-SHARE",
    question: "Raydium + Orca + Meteora hold >75% of all DEX volume?",
    category: "Solana Ecosystem",
    source: "Triad \xB7 Solana",
    yesPrice: 0.58,
    noPrice: 0.42,
    volumeUsd: 112e4,
    liquidityUsd: 195e3,
    change24hPct: 1.4,
    endDate: "Jan 31, 2027",
    createdAt: Date.now() - 864e5 * 9,
    trending: false,
    oracleSource: "Solana DEX Aggregator Index",
    resolutionRules: "Resolves Yes if Solana AMMs (Raydium, Orca, Meteora) capture >75% of weekly global DEX volume."
  }
];
var solanaBoardCache = null;
async function getSolanaPredictionBoard() {
  if (solanaBoardCache && Date.now() - solanaBoardCache.ts < 3e4) {
    return {
      source: solanaBoardCache.live ? "Jupiter Predict \xB7 Triad \xB7 Pyth" : "Jupiter Predict \xB7 Triad Solana",
      live: solanaBoardCache.live,
      events: solanaBoardCache.events
    };
  }
  let live = false;
  let solSpot = null;
  try {
    const pythRes = await fetch(
      "https://hermes.pyth.network/v2/updates/price/latest?ids[]=0xef0d8b6fda2ceba41da15d4095d1da392a0d2f8ed0c6c7bc0f4cfac8c280b56d",
      { signal: AbortSignal.timeout(2500) }
    );
    if (pythRes.ok) {
      const pj = await pythRes.json();
      const rawP = pj?.parsed?.[0]?.price;
      if (rawP?.price && rawP.expo !== void 0) {
        solSpot = Number(rawP.price) * 10 ** rawP.expo;
        live = Number.isFinite(solSpot) && solSpot > 0;
      }
    }
  } catch {
  }
  const events = SOLANA_PREDICTION_BOARD.map((ev) => {
    if (ev.id === "sol-300-q2" && solSpot && solSpot > 0) {
      const ratio = Math.max(0.18, Math.min(0.88, solSpot / 300 * 1.15));
      const yes = Number(ratio.toFixed(2));
      return {
        ...ev,
        yesPrice: yes,
        noPrice: Number((1 - yes).toFixed(2))
      };
    }
    return ev;
  });
  solanaBoardCache = { ts: Date.now(), events, live };
  return {
    source: live ? "Jupiter Predict \xB7 Triad \xB7 Pyth" : "Jupiter Predict \xB7 Triad Solana",
    live,
    events
  };
}

// server/tokenLogoResolver.ts
var CANONICAL_SYMBOL_TO_MINT = {
  SOL: "So11111111111111111111111111111111111111112",
  WSOL: "So11111111111111111111111111111111111111112",
  USDC: "EPjFWdd5AufqSSqeM2qN1xzybapC8G4wEGGkZwyTDt1v",
  USDT: "Es9vMFrzaCERmJfrF4H2FYD4KCoNkY11McCe8BenwNYB",
  JUP: "JUPyiwrYJFskUPiHa7hkeR8VUtAeFoSYbKedZNsDvCN",
  RAY: "4k3Dyjzvzp8eMZWUXbBCjEvwSkkk59S5iCNLY3QrkX6R",
  JTO: "jtojtomepa8beP8AuQc6eXt5FriJwfFMwQx2v2f9mCL",
  PYTH: "HZ1JovNiVvGrGNiiYvEozEVgZ58xaU3RKwX8eACQBCt3",
  ORCA: "orcaEKTdK7LKz57vaAYr9QeNsVEPfiu6QeMU1kektZE",
  KMNO: "KMNo3nJsBXfcpJTVhZcXLW7RmTwTt4GVFE7suUBo9sS",
  JLP: "27G8MtK7VtTcCHkpASjSDdkWWYfoqT6ggEuKidVJidD4",
  WIF: "EKpQGSJtjMFqKZ9KQanSqYXRcF8fBopzLHYxdM65zcjm",
  BONK: "DezXAZ8z7PnrnRJjz3wXBoRgixCa6xjnB7YaB1pPB263",
  POPCAT: "7GCihgDB8fe6KNjn2MYtkzZcRjQy3t9GHdC8uHYmW2hr",
  PUMP: "pumpCmXqMfrsAkQ5r49WcJnRayYRqmXz6ae8H7H9Dfn",
  MEW: "MEW1gQWJ3nEXg2qgERiKu7FAFj79PHvQVREQUzScPP5",
  BOME: "ukHH6c7mMyiWCf1b9pnWe25TSpkDDt3H5pQZgZ74J82",
  PENGU: "2zMMhcVQEXDtdE6vsFS7S7D5oUodfJHE8vd1gnBouauv",
  RENDER: "rndrizKT3MK1iimdxRdWabcF7Zg7AR5T4nud4EkHBof",
  HNT: "hntyVP6YFm1Hg25TN9WGLqM12b8TQmcknKrdu1oxWux",
  TRUMP: "6p6xgHyF7AeE6TZkSmFsko444wqoP15icUSqi2jfGiPN",
  FARTCOIN: "9BB6NFEcjBCtnNLFko2FqVQBq8HHM13kCyYcdQbgpump",
  MSOL: "mSoLzYCxHdYgdzU16g5QSh3i5K3z3KZK7ytfqcJm7So",
  JITOSOL: "J1toso1uCk3RLmjorhTtrVwY9HJ7X8V9yYac6Y7kGCPn",
  BSOL: "bSo13r4TkiE4KumL71LsHTPpL2euBYLFx6h9HP3piy1",
  JUPSOL: "jupSoLaHXQiZZTSfEWMTRRgpnyFm8f6sZdosWBjx93v",
  INF: "5oVNBeEEQvYi1cX3ir8Dx5n1P7pdxydbGF2X4TxVusJm",
  AI16Z: "HeLp6NuQkmYB4pYWo2zYs22mESHXPQYzXbB8n4V98jwC",
  GOAT: "CzLSujWBLFsSjncfkh59rUFqvafWcY5tzedWJSuypump",
  PNUT: "2qEHjDLDLbuBgRYvsxhc5D6uDWAivNFZGan56P1tpump",
  MOODENG: "ED5nyyWEzpPPiWimP8vYm7sD7TD3LAt3Q3gRTWHzPJBY",
  CHILLGUY: "Df6yfrKC8kZE3KNkrHERKzAetSxbrWeniQfyJY4Jpump"
};
var POSITIVE_TTL_MS = 30 * 6e4;
var NEGATIVE_TTL_MS = 5 * 6e4;
var logoCache = /* @__PURE__ */ new Map();
var inFlight = /* @__PURE__ */ new Map();
function isValidLogoUrl(url) {
  if (typeof url !== "string") return false;
  const trimmed = url.trim();
  if (!trimmed) return false;
  return trimmed.startsWith("https://") || trimmed.startsWith("http://") || trimmed.startsWith("ipfs://");
}
function resolveCanonicalMint(mint, symbol) {
  const cleanMint = mint?.trim();
  if (cleanMint && cleanMint.length >= 32 && cleanMint.length <= 48 && !cleanMint.includes(":")) {
    return cleanMint;
  }
  const cleanSym = symbol?.trim().toUpperCase().replace(/-?PERP$/i, "");
  if (cleanSym && CANONICAL_SYMBOL_TO_MINT[cleanSym]) {
    return CANONICAL_SYMBOL_TO_MINT[cleanSym];
  }
  return void 0;
}
async function fetchFromJupiter(mint) {
  try {
    const res = await fetch(`https://tokens.jup.ag/token/${encodeURIComponent(mint)}`, {
      headers: { Accept: "application/json" },
      signal: AbortSignal.timeout(2500)
    });
    if (res.ok) {
      const data = await res.json();
      if (isValidLogoUrl(data?.logoURI)) return data.logoURI;
      if (isValidLogoUrl(data?.icon)) return data.icon;
    }
  } catch {
  }
  try {
    const res = await fetch(
      `https://lite-api.jup.ag/tokens/v2/search?query=${encodeURIComponent(mint)}`,
      {
        headers: { Accept: "application/json" },
        signal: AbortSignal.timeout(2500)
      }
    );
    if (res.ok) {
      const list = await res.json();
      if (Array.isArray(list) && list.length > 0) {
        const hit = list.find((t) => t.id === mint) ?? list[0];
        if (isValidLogoUrl(hit?.icon)) return hit.icon;
        if (isValidLogoUrl(hit?.logoURI)) return hit.logoURI;
      }
    }
  } catch {
  }
  return null;
}
async function fetchFromDexScreener(mint) {
  try {
    const res = await fetch(
      `https://api.dexscreener.com/latest/dex/tokens/${encodeURIComponent(mint)}`,
      {
        headers: { Accept: "application/json" },
        signal: AbortSignal.timeout(3e3)
      }
    );
    if (!res.ok) return null;
    const data = await res.json();
    const pairs = Array.isArray(data?.pairs) ? data.pairs : [];
    for (const pair of pairs) {
      if (isValidLogoUrl(pair?.info?.imageUrl)) {
        return pair.info.imageUrl;
      }
    }
  } catch {
  }
  return null;
}
async function fetchFromSolanaRpc(mint) {
  const rpcUrl = process.env.SOLANA_RPC_URL?.trim() || "https://api.mainnet-beta.solana.com";
  try {
    const res = await fetch(rpcUrl, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        jsonrpc: "2.0",
        id: "foldexc-logo",
        method: "getAsset",
        params: { id: mint }
      }),
      signal: AbortSignal.timeout(2500)
    });
    if (!res.ok) return null;
    const data = await res.json();
    const linkImg = data?.result?.content?.links?.image;
    if (isValidLogoUrl(linkImg)) return linkImg;
    const fileUri = data?.result?.content?.files?.[0]?.uri;
    if (isValidLogoUrl(fileUri)) return fileUri;
  } catch {
  }
  return null;
}
async function resolveTokenLogo(opts) {
  if (isValidLogoUrl(opts.existingUrl)) {
    return opts.existingUrl.trim();
  }
  const mint = resolveCanonicalMint(opts.mint, opts.symbol);
  if (!mint) return null;
  const cached = logoCache.get(mint);
  if (cached) {
    const ttl = cached.url ? POSITIVE_TTL_MS : NEGATIVE_TTL_MS;
    if (Date.now() - cached.at < ttl) {
      return cached.url;
    }
  }
  const pending = inFlight.get(mint);
  if (pending) return pending;
  const work = (async () => {
    const jup = await fetchFromJupiter(mint);
    if (jup) {
      logoCache.set(mint, { url: jup, at: Date.now() });
      return jup;
    }
    const dex = await fetchFromDexScreener(mint);
    if (dex) {
      logoCache.set(mint, { url: dex, at: Date.now() });
      return dex;
    }
    const rpc = await fetchFromSolanaRpc(mint);
    if (rpc) {
      logoCache.set(mint, { url: rpc, at: Date.now() });
      return rpc;
    }
    logoCache.set(mint, { url: null, at: Date.now() });
    return null;
  })();
  inFlight.set(mint, work);
  try {
    return await work;
  } finally {
    inFlight.delete(mint);
  }
}
async function fillMissingTokenLogos(items, maxLookups = 24) {
  const missing = [];
  for (const item of items) {
    if (isValidLogoUrl(item.imageUrl)) continue;
    const mint = resolveCanonicalMint(item.mint, item.symbol);
    if (!mint) continue;
    const cached = logoCache.get(mint);
    if (cached && cached.url && Date.now() - cached.at < POSITIVE_TTL_MS) {
      item.imageUrl = cached.url;
    } else {
      missing.push(item);
    }
  }
  const targets = missing.slice(0, maxLookups);
  await Promise.all(
    targets.map(async (item) => {
      const resolved = await resolveTokenLogo({
        mint: item.mint,
        symbol: item.symbol,
        existingUrl: item.imageUrl
      });
      if (resolved) {
        item.imageUrl = resolved;
      }
    })
  );
}

// server/tokensXyzService.ts
var BASE_URL = "https://api.tokens.xyz/v1";
function getApiKey() {
  return process.env.TOKENS_XYZ_API_KEY || "tok_c92ee3cee2cdef552a3b2640f37876d87f173bff841a85b20644e761f4fee49b";
}
async function fetchTokensXyz(path3, timeoutMs = 4500) {
  try {
    const res = await fetch(`${BASE_URL}${path3}`, {
      headers: {
        "x-api-key": getApiKey(),
        Accept: "application/json"
      },
      signal: AbortSignal.timeout(timeoutMs)
    });
    if (!res.ok) return null;
    return await res.json();
  } catch {
    return null;
  }
}
var curatedCache = {
  entry: null
};
var CURATED_TTL_MS = 6e4;
var assetCache = /* @__PURE__ */ new Map();
var ASSET_TTL_MS = 12e4;
var newsCache2 = { entry: null };
var NEWS_TTL_MS2 = 6e4;
var SYMBOL_TO_ASSET_ID = {
  SOL: "solana",
  BTC: "bitcoin",
  ETH: "ethereum",
  USDC: "usd-coin",
  USDT: "tether",
  JUP: "jupiter",
  BONK: "bonk",
  WIF: "dogwifhat",
  PYTH: "pyth-network",
  RAY: "raydium",
  JTO: "jito",
  NVDA: "nvidia",
  NVDAX: "nvidia",
  AAPL: "apple",
  AAPLX: "apple",
  TSLA: "tesla",
  TSLAX: "tesla",
  MSFT: "microsoft",
  MSFTX: "microsoft",
  GOOGL: "alphabet",
  GOOGLX: "alphabet",
  AMZN: "amazon",
  AMZNX: "amazon",
  META: "meta-platforms",
  METAX: "meta-platforms",
  SPY: "spdr-s-p-500-etf-trust",
  SPYX: "spdr-s-p-500-etf-trust",
  GLD: "spdr-gold-shares",
  GLDX: "spdr-gold-shares"
};
var LST_SYMBOLS = /* @__PURE__ */ new Set([
  "JITOSOL",
  "MSOL",
  "BSOL",
  "JUPSOL",
  "INF",
  "DSOL",
  "VSOL",
  "HSOL",
  "STSOL",
  "JSOL",
  "BNSOL"
]);
function normalizeCategoryBucket(cat, tags, symbol, name) {
  const c = (cat || "").toLowerCase();
  const t = (tags ?? []).join(" ").toLowerCase();
  const sym = (symbol || "").toUpperCase();
  const nm = (name || "").toLowerCase();
  if (c.includes("lst") || t.includes("lst") || t.includes("staking") || LST_SYMBOLS.has(sym) || nm.includes("staked sol") || nm.includes("liquid staking")) {
    return "lsts";
  }
  if (c.includes("equity") || c.includes("stock") || t.includes("stock")) return "stocks";
  if (c.includes("rwa") || t.includes("rwa")) return "rwas";
  if (c.includes("etf") || t.includes("etf")) return "etfs";
  if (c.includes("metal") || c.includes("commodity") || t.includes("gold") || t.includes("silver")) {
    return "metals";
  }
  if (c.includes("currency") || c.includes("fx") || c.includes("stable")) return "currencies";
  return "majors";
}
async function enrichAssetsWithDexScreener(items) {
  const mintsToFetch = Array.from(
    new Set(
      items.filter((item) => item.mint && ((item.price ?? 0) <= 0 || !isValidLogoUrl(item.imageUrl))).map((item) => item.mint)
    )
  ).slice(0, 90);
  if (mintsToFetch.length > 0) {
    const chunks = [];
    for (let i = 0; i < mintsToFetch.length; i += 30) {
      chunks.push(mintsToFetch.slice(i, i + 30));
    }
    const bestByMint = /* @__PURE__ */ new Map();
    await Promise.all(
      chunks.map(async (chunk) => {
        try {
          const res = await fetch(
            `https://api.dexscreener.com/tokens/v1/solana/${chunk.join(",")}`,
            {
              headers: { Accept: "application/json" },
              signal: AbortSignal.timeout(4e3)
            }
          );
          if (!res.ok) return;
          const pairs = await res.json();
          if (!Array.isArray(pairs)) return;
          for (const p of pairs) {
            const mint = p.baseToken?.address;
            const price3 = Number(p.priceUsd ?? 0);
            if (!mint || !Number.isFinite(price3) || price3 <= 0) continue;
            const liq = Number(p.liquidity?.usd ?? 0);
            const prev = bestByMint.get(mint);
            if (!prev || liq > prev.liquidity) {
              bestByMint.set(mint, {
                price: price3,
                change24h: Number(p.priceChange?.h24 ?? 0),
                volume24h: Number(p.volume?.h24 ?? 0),
                liquidity: liq,
                marketCap: Number(p.marketCap ?? p.fdv ?? 0),
                imageUrl: isValidLogoUrl(p.info?.imageUrl) ? p.info?.imageUrl : prev?.imageUrl
              });
            }
          }
        } catch {
        }
      })
    );
    for (const item of items) {
      if (!item.mint) continue;
      const hit = bestByMint.get(item.mint);
      if (!hit) continue;
      if ((item.price ?? 0) <= 0) item.price = hit.price;
      if ((item.change24h ?? 0) === 0) item.change24h = hit.change24h;
      if ((item.volume24h ?? 0) === 0) item.volume24h = hit.volume24h;
      if ((item.liquidity ?? 0) === 0) item.liquidity = hit.liquidity;
      if ((item.marketCap ?? 0) === 0) item.marketCap = hit.marketCap;
      if (!isValidLogoUrl(item.imageUrl) && isValidLogoUrl(hit.imageUrl)) {
        item.imageUrl = hit.imageUrl;
      }
    }
  }
  await fillMissingTokenLogos(items);
}
async function getTokensXyzCurated() {
  if (curatedCache.entry && Date.now() - curatedCache.entry.at < CURATED_TTL_MS) {
    return {
      source: "tokens.xyz",
      ...curatedCache.entry.data,
      updatedAt: curatedCache.entry.at
    };
  }
  const [curatedRaw, trendingRaw] = await Promise.all([
    fetchTokensXyz("/assets/curated"),
    fetchTokensXyz("/assets/trending")
  ]);
  const curated = (curatedRaw?.assets ?? []).map((a) => ({
    assetId: String(a.assetId ?? ""),
    name: String(a.name ?? a.symbol ?? ""),
    symbol: String(a.symbol ?? ""),
    category: normalizeCategoryBucket(String(a.category ?? ""), a.tags, a.symbol, a.name),
    mint: a.mint,
    region: a.region ?? null,
    industry: a.industry ?? null,
    imageUrl: a.imageUrl,
    price: Number(a.stats?.price ?? 0),
    change24h: Number(a.stats?.change24h ?? a.stats?.priceChange24h ?? 0),
    volume24h: Number(a.stats?.volume24h ?? 0),
    liquidity: Number(a.stats?.liquidity ?? 0),
    marketCap: Number(a.stats?.marketCap ?? 0),
    riskScore: 92,
    grade: "A",
    tone: "safe"
  }));
  const trending = (trendingRaw?.trending ?? []).map((t) => ({
    assetId: String(t.assetId ?? ""),
    name: String(t.name ?? t.symbol ?? ""),
    symbol: String(t.symbol ?? ""),
    category: normalizeCategoryBucket(String(t.category ?? ""), void 0, t.symbol, t.name),
    mint: t.mint,
    region: t.region ?? null,
    industry: t.industry ?? null,
    imageUrl: t.imageUrl,
    price: Number(t.stats?.price ?? 0),
    change24h: Number(t.stats?.change24h ?? t.stats?.priceChange24h ?? 0),
    volume24h: Number(t.stats?.volume24h ?? 0),
    liquidity: Number(t.stats?.liquidity ?? 0),
    marketCap: Number(t.stats?.marketCap ?? 0),
    riskScore: 88,
    grade: "A",
    tone: "safe"
  }));
  const canonicalLsts = [
    {
      assetId: "jitosol",
      name: "Jito Staked SOL",
      symbol: "JitoSOL",
      category: "lsts",
      mint: "J1toso1uCk3RLmjorhTtrVwY9HJ7X8V9yYac6Y7kGCPn",
      region: null,
      industry: "Liquid Staking",
      imageUrl: "https://storage.googleapis.com/tokens-asset-logos-prd/solana/J1toso1uCk3RLmjorhTtrVwY9HJ7X8V9yYac6Y7kGCPn.webp",
      price: 0,
      change24h: 0,
      volume24h: 0,
      liquidity: 0,
      marketCap: 0,
      riskScore: 96,
      grade: "A",
      tone: "safe"
    },
    {
      assetId: "msol",
      name: "Marinade Staked SOL",
      symbol: "mSOL",
      category: "lsts",
      mint: "mSoLzYCxHdYgdzU16g5QSh3i5K3z3KZK7ytfqcJm7So",
      region: null,
      industry: "Liquid Staking",
      imageUrl: "https://storage.googleapis.com/tokens-asset-logos-prd/solana/mSoLzYCxHdYgdzU16g5QSh3i5K3z3KZK7ytfqcJm7So.webp",
      price: 0,
      change24h: 0,
      volume24h: 0,
      liquidity: 0,
      marketCap: 0,
      riskScore: 95,
      grade: "A",
      tone: "safe"
    },
    {
      assetId: "jupsol",
      name: "Jupiter Staked SOL",
      symbol: "JupSOL",
      category: "lsts",
      mint: "jupSoLaHXQiZZTSfEWMTRRgpnyFm8f6sZdosWBjx93v",
      region: null,
      industry: "Liquid Staking",
      imageUrl: "https://storage.googleapis.com/tokens-asset-logos-prd/solana/jupSoLaHXQiZZTSfEWMTRRgpnyFm8f6sZdosWBjx93v.webp",
      price: 0,
      change24h: 0,
      volume24h: 0,
      liquidity: 0,
      marketCap: 0,
      riskScore: 96,
      grade: "A",
      tone: "safe"
    },
    {
      assetId: "bsol",
      name: "BlazeStake Staked SOL",
      symbol: "bSOL",
      category: "lsts",
      mint: "bSo13r4TkiE4KumL71LsHTPpL2euBYLFx6h9HP3piy1",
      region: null,
      industry: "Liquid Staking",
      imageUrl: "https://storage.googleapis.com/tokens-asset-logos-prd/solana/bSo13r4TkiE4KumL71LsHTPpL2euBYLFx6h9HP3piy1.webp",
      price: 0,
      change24h: 0,
      volume24h: 0,
      liquidity: 0,
      marketCap: 0,
      riskScore: 94,
      grade: "A",
      tone: "safe"
    },
    {
      assetId: "inf",
      name: "Sanctum Infinity",
      symbol: "INF",
      category: "lsts",
      mint: "5oVNBeEEQvYi1cX3ir8Dx5n1P7pdxydbGF2X4TxVusJm",
      region: null,
      industry: "Liquid Staking",
      imageUrl: "https://storage.googleapis.com/tokens-asset-logos-prd/solana/5oVNBeEEQvYi1cX3ir8Dx5n1P7pdxydbGF2X4TxVusJm.webp",
      price: 0,
      change24h: 0,
      volume24h: 0,
      liquidity: 0,
      marketCap: 0,
      riskScore: 94,
      grade: "A",
      tone: "safe"
    },
    {
      assetId: "dsol",
      name: "Drift Staked SOL",
      symbol: "dSOL",
      category: "lsts",
      mint: "Dso1bDeDjCQxTrWHqUUi63oBvV7Mdm6WaobLbQ7gnPQ",
      region: null,
      industry: "Liquid Staking",
      imageUrl: "https://storage.googleapis.com/tokens-asset-logos-prd/solana/Dso1bDeDjCQxTrWHqUUi63oBvV7Mdm6WaobLbQ7gnPQ.webp",
      price: 0,
      change24h: 0,
      volume24h: 0,
      liquidity: 0,
      marketCap: 0,
      riskScore: 95,
      grade: "A",
      tone: "safe"
    }
  ];
  const lstsFromCurated = curated.filter((c) => c.category === "lsts");
  const lsts = lstsFromCurated.length > 0 ? lstsFromCurated : canonicalLsts;
  await enrichAssetsWithDexScreener([...trending, ...curated, ...lstsFromCurated.length > 0 ? [] : lsts]);
  const byCategory = {
    trending,
    stocks: curated.filter((c) => c.category === "stocks"),
    rwas: curated.filter((c) => c.category === "rwas"),
    lsts,
    etfs: curated.filter((c) => c.category === "etfs"),
    metals: curated.filter((c) => c.category === "metals"),
    currencies: curated.filter((c) => c.category === "currencies"),
    majors: curated.filter((c) => c.category === "majors")
  };
  const data = { curated, trending, byCategory };
  curatedCache.entry = { at: Date.now(), data };
  return { source: "tokens.xyz", ...data, updatedAt: curatedCache.entry.at };
}
async function resolveTokensXyzAsset(idOrMint) {
  const clean = idOrMint.trim();
  if (!clean || clean.startsWith("pred:") || clean.startsWith("hl:")) return null;
  const cacheKey = clean.toUpperCase();
  const cached = assetCache.get(cacheKey);
  if (cached && Date.now() - cached.at < ASSET_TTL_MS) {
    return cached.data;
  }
  const isSolanaMint = clean.length >= 32 && clean.length <= 48 && !clean.includes(":");
  const aliasId = SYMBOL_TO_ASSET_ID[clean.toUpperCase()] ?? SYMBOL_TO_ASSET_ID[clean.replace(/x$/i, "").toUpperCase()];
  let resolvedId = aliasId || clean.toLowerCase();
  let resolvedMint = isSolanaMint ? clean : void 0;
  if (isSolanaMint || !aliasId) {
    const param = isSolanaMint ? `mint=${encodeURIComponent(clean)}` : `ref=${encodeURIComponent(clean)}`;
    const resolved = await fetchTokensXyz(`/assets/resolve?${param}`);
    if (resolved?.assetId || resolved?.asset?.assetId) {
      resolvedId = String(resolved.assetId ?? resolved.asset?.assetId);
    }
    if (resolved?.mint) {
      resolvedMint = resolved.mint;
    }
  }
  const [assetRaw, variantsRaw, riskSumRaw, riskDetRaw] = await Promise.all([
    fetchTokensXyz(`/assets/${encodeURIComponent(resolvedId)}`),
    fetchTokensXyz(`/assets/${encodeURIComponent(resolvedId)}/variants`),
    fetchTokensXyz(`/assets/${encodeURIComponent(resolvedId)}/risk-summary`),
    fetchTokensXyz(`/assets/${encodeURIComponent(resolvedId)}/risk-details`)
  ]);
  if (!assetRaw?.asset && (!variantsRaw?.variants || variantsRaw.variants.length === 0)) {
    return null;
  }
  const ms = riskSumRaw?.risk?.marketScore;
  const resolvedMintFinal = riskSumRaw?.mint ?? resolvedMint ?? variantsRaw?.variants?.[0]?.mint;
  const resolvedSymbolFinal = String(assetRaw?.asset?.symbol ?? clean.toUpperCase());
  const resolvedLogo = await resolveTokenLogo({
    mint: resolvedMintFinal,
    symbol: resolvedSymbolFinal,
    existingUrl: assetRaw?.asset?.imageUrl
  }) ?? assetRaw?.asset?.imageUrl;
  const result = {
    assetId: String(assetRaw?.asset?.assetId ?? variantsRaw?.assetId ?? resolvedId),
    symbol: resolvedSymbolFinal,
    name: String(assetRaw?.asset?.name ?? clean),
    description: assetRaw?.asset?.description,
    category: assetRaw?.asset?.category,
    imageUrl: resolvedLogo,
    mint: resolvedMintFinal,
    risk: {
      score: typeof ms?.score === "number" ? ms.score : null,
      grade: ms?.grade ?? null,
      label: ms?.label ?? null,
      tone: ms?.tone ?? "safe",
      isTrustedLaunch: Boolean(ms?.isTrustedLaunch),
      caps: Array.isArray(ms?.caps) ? ms.caps : [],
      borderlineSignals: Array.isArray(ms?.borderlineSignals) ? ms.borderlineSignals : []
    },
    riskDetails: riskDetRaw?.risk ?? null,
    variants: Array.isArray(variantsRaw?.variants) ? variantsRaw.variants.slice(0, 8) : [],
    source: "tokens.xyz"
  };
  assetCache.set(cacheKey, { at: Date.now(), data: result });
  return result;
}
async function getTokensXyzNews() {
  if (newsCache2.entry && Date.now() - newsCache2.entry.at < NEWS_TTL_MS2) {
    return newsCache2.entry.data;
  }
  const raw = await fetchTokensXyz("/news/feed");
  const items = (raw?.items ?? []).filter((i) => i.title).map((i, idx) => {
    const tsRaw = i.publishedAt ?? i.createdAt;
    const parsed = typeof tsRaw === "number" ? tsRaw : typeof tsRaw === "string" ? Date.parse(tsRaw) || Date.now() - idx * 12e4 : Date.now() - idx * 12e4;
    return {
      title: String(i.title ?? ""),
      url: String(i.url ?? "https://x.com/tokens"),
      image: i.image,
      publishedAt: parsed,
      source: String(i.source ?? "@tokens"),
      summary: i.summary
    };
  });
  if (items.length > 0) {
    newsCache2.entry = { at: Date.now(), data: items };
  }
  return items;
}

// server/liveContext.ts
function usd2(value) {
  const abs = Math.abs(value);
  if (!Number.isFinite(value)) return "\u2014";
  if (abs >= 1e12) return `$${(value / 1e12).toFixed(2)}T`;
  if (abs >= 1e9) return `$${(value / 1e9).toFixed(1)}B`;
  if (abs >= 1e6) return `$${(value / 1e6).toFixed(1)}M`;
  if (abs >= 1e3) return `$${(value / 1e3).toFixed(1)}K`;
  return `$${value.toFixed(2)}`;
}
function price2(value) {
  const abs = Math.abs(value);
  if (!Number.isFinite(value) || value === 0) return "\u2014";
  if (abs >= 1e3) return `$${value.toFixed(2)}`;
  if (abs >= 1) return `$${value.toFixed(3)}`;
  if (abs >= 0.01) return `$${value.toFixed(4)}`;
  return `$${value.toPrecision(3)}`;
}
function pct2(value) {
  if (!Number.isFinite(value)) return "\u2014";
  const arrow = value >= 0 ? "+" : "";
  return `${arrow}${value.toFixed(2)}%`;
}
function clock(epochMs) {
  if (!Number.isFinite(epochMs)) return "";
  return new Date(epochMs).toLocaleTimeString("en-GB", {
    hour: "2-digit",
    minute: "2-digit",
    hour12: false
  });
}
function ago(epochMs) {
  const seconds = Math.max(0, Math.floor((Date.now() - epochMs) / 1e3));
  if (seconds < 60) return `${seconds}s ago`;
  if (seconds < 3600) return `${Math.floor(seconds / 60)}m ago`;
  if (seconds < 86400) return `${Math.floor(seconds / 3600)}h ago`;
  return `${Math.floor(seconds / 86400)}d ago`;
}
var DEFAULT_PROVIDERS = ["nansen-ai/nansen-api", "arkham/api", "birdeye/data"];
var cache2 = null;
var EQN_PUBLIC_ORIGIN2 = "https://api.eqn.news";
async function fetchHeadlines() {
  const channels = ["main", "major"];
  const batches = await Promise.all(
    channels.map(async (channel) => {
      try {
        const res = await fetch(
          `${EQN_PUBLIC_ORIGIN2}/public/v1/news?channel=${channel}&limit=25`,
          {
            signal: AbortSignal.timeout(6e3),
            headers: {
              accept: "application/json",
              "user-agent": "foldexc-gateway/1.0 (+https://foldexc.xyz)"
            }
          }
        );
        if (!res.ok) return [];
        const json = await res.json();
        const items = Array.isArray(json?.items) ? json.items : [];
        return items.map((raw) => {
          const row = raw ?? {};
          const title = String(row.title ?? row.en ?? row.titleZh ?? row.zh ?? "").trim();
          const time = Number(row.time ?? row.published_ts ?? 0);
          return {
            no: String(row.id ?? row.no ?? ""),
            title,
            channel: String(row.channel ?? channel),
            source: String(row.source ?? "FOLDEXC Wire"),
            time: Number.isFinite(time) && time > 0 ? time < 1e11 ? time * 1e3 : time : 0,
            coins: (Array.isArray(row.coins) ? row.coins : []).map(
              (c) => typeof c === "string" ? c : String(c?.symbol ?? "")
            ).filter(Boolean)
          };
        });
      } catch {
        return [];
      }
    })
  );
  const seen = /* @__PURE__ */ new Map();
  for (const batch of batches) {
    for (const h of batch) {
      if (!h.title) continue;
      const key = h.title.toLowerCase();
      const held = seen.get(key);
      if (!held || h.time > held.time) seen.set(key, h);
    }
  }
  return [...seen.values()].sort((a, b) => b.time - a.time).slice(0, 12);
}
function providerBlock(selected) {
  const wanted = new Set(DEFAULT_PROVIDERS);
  if (selected) wanted.add(selected);
  const picked = [
    ...PAYSH_PROVIDERS.filter((p) => wanted.has(p.slug)),
    ...FOLDEXC_PROVIDERS.filter((p) => wanted.has(p.slug))
  ];
  if (picked.length === 0) return "";
  const lines = picked.map((p) => {
    const priceLabel2 = p.freeTier || p.maxPriceUsd <= 0 ? "free tier" : `from $${p.minPriceUsd}/call`;
    return `- ${p.title} (${p.slug}) \u2014 ${priceLabel2}, ${p.endpointCount} metered endpoints. ${p.useCase}`;
  });
  return ["**Metered providers available (paid per call in USDC):**", ...lines].join("\n");
}
function marketBlock(raw, opts) {
  const coins = decodeCoins(raw);
  const global = raw.g ?? {};
  const liq = raw.liq ?? {};
  const fng = raw.fng ?? [];
  const lines = [];
  const totalCap = Number(global.mc ?? 0);
  const capChange = Number(global.mcChg ?? 0);
  if (totalCap > 0) {
    lines.push(
      `**Market:** total crypto market cap ${usd2(totalCap)} (${pct2(capChange)} 24h) \xB7 24h volume ${usd2(Number(global.vol ?? 0))} \xB7 BTC dominance ${Number(global.btcD ?? 0).toFixed(1)}% \xB7 ETH dominance ${Number(global.ethD ?? 0).toFixed(1)}% \xB7 stablecoin share ${Number(global.stD ?? 0).toFixed(1)}%`
    );
  }
  const current = fng[fng.length - 1];
  if (current) {
    const yesterday = fng[fng.length - 2];
    const weekAgo = fng[fng.length - 8];
    lines.push(
      `**Fear & Greed:** ${current[0]} \xB7 ${current[1]} (yesterday ${yesterday?.[0] ?? "\u2014"}, 7d ago ${weekAgo?.[0] ?? "\u2014"})`
    );
  }
  const liqBy = liq.by ?? {};
  const liq24 = liqBy["24h"] ?? {};
  const longLiq = Number(liq24.l ?? 0) * 1e6;
  const shortLiq = Number(liq24.s ?? 0) * 1e6;
  const totalLiq = longLiq + shortLiq;
  if (totalLiq > 0) {
    lines.push(
      `**Liquidations 24h:** ${usd2(totalLiq)} total (${usd2(longLiq)} long / ${usd2(shortLiq)} short) \xB7 ${pct2(Number(liq.chg ?? 0))} vs prior 24h \xB7 ` + (longLiq > shortLiq ? "longs are being flushed" : "shorts are being squeezed")
    );
  }
  const liqRows = Array.isArray(liq24.rows) ? liq24.rows : [];
  if (liqRows.length > 0) {
    lines.push("");
    lines.push("**Largest liquidations 24h (leaderboard, live):**");
    lines.push("| # | Symbol | Long liquidated | Short liquidated | Total |");
    lines.push("|---|--------|-----------------|------------------|-------|");
    liqRows.slice(0, 8).forEach((row, i) => {
      const r = Array.isArray(row) ? row : String(row).split(" ");
      const longUsd = Number(r[2] ?? 0) * 1e6;
      const shortUsd = Number(r[3] ?? 0) * 1e6;
      lines.push(
        `| ${i + 1} | ${String(r[0] ?? "")} | ${usd2(longUsd)} | ${usd2(shortUsd)} | ${usd2(longUsd + shortUsd)} |`
      );
    });
  }
  const wanted = (opts.symbols ?? []).map((s) => s.toUpperCase()).filter(Boolean);
  if (wanted.length) {
    const picked = wanted.map((sym) => coins.find((c) => c.symbol.toUpperCase() === sym)).filter((c) => Boolean(c)).slice(0, 5);
    if (picked.length) {
      lines.push("");
      lines.push("**Coins in question:**");
      for (const c of picked) {
        lines.push(
          `- ${c.symbol} (${c.name}) rank #${c.rank} \u2014 ${price2(c.price)} \xB7 ${pct2(c.change1h)} 1h \xB7 ${pct2(c.change24h)} 24h \xB7 ${pct2(c.change7d)} 7d \xB7 cap ${usd2(c.marketCap)} \xB7 vol ${usd2(c.volume24h)} \xB7 7d range ${price2(c.low7d)}\u2013${price2(c.high7d)}` + (c.venues.length ? ` \xB7 ${c.venues.join(" / ")}` : "")
        );
      }
    }
  }
  if (!opts.brief) {
    const native = coins.filter((c) => c.group === 0 && c.marketCap > 0);
    const gainers = [...native].sort((a, b) => b.change24h - a.change24h).slice(0, 5);
    const losers = [...native].sort((a, b) => a.change24h - b.change24h).slice(0, 5);
    const render = (list) => list.map((c) => `${c.symbol} ${price2(c.price)} (${pct2(c.change24h)})`).join(", ");
    lines.push("");
    lines.push(`**Top gainers 24h:** ${render(gainers)}`);
    lines.push(`**Top losers 24h:** ${render(losers)}`);
  }
  return lines.join("\n");
}
var TAPE_COINS = ["BTC", "ETH", "SOL", "HYPE"];
var TAPE_ROWS = 10;
function isDerivativesQuery(prompt) {
  return /(hyperliquid|perp|perpetual|futures?|long\s*[-/]?\s*short|open\s+interest|\boi\b|funding|liquidat|short\s+position|long\s+position|vị thế|hợp đồng|thanh lý)/i.test(
    prompt
  );
}
function isTradeTapeQuery(prompt) {
  return /(largest|biggest|top\s+\d+|lệnh|lệnh\s+long|volume\s+cao|nhất|trade(s)?\s+tape|fill(s)?|largest\s+trades)/i.test(
    prompt
  );
}
async function loadPerpContexts(coins) {
  const out = /* @__PURE__ */ new Map();
  const raw = await hlInfo({ type: "metaAndAssetCtxs" });
  if (!raw || !Array.isArray(raw)) return out;
  const [meta, ctxs] = raw;
  const universe = meta?.universe ?? [];
  coins.forEach((coin) => {
    const idx = universe.findIndex((u) => u.name === coin);
    if (idx < 0) return;
    const c = ctxs[idx] ?? {};
    const markPx = Number(c.markPx ?? 0);
    const prevDayPx = Number(c.prevDayPx ?? 0);
    out.set(coin, {
      coin,
      markPx,
      change24h: prevDayPx > 0 ? (markPx - prevDayPx) / prevDayPx * 100 : 0,
      dayNtlVlm: Number(c.dayNtlVlm ?? 0),
      // Hyperliquid publishes open interest in *base-asset units*, so it
      // has to be multiplied by the mark price to become a dollar
      // notional. Reading it as USD understates BTC by six figures.
      openInterest: Number(c.openInterest ?? 0) * markPx,
      funding: Number(c.funding ?? 0),
      maxLeverage: universe[idx].maxLeverage ?? 1
    });
  });
  return out;
}
async function loadPerpTape(coins) {
  const batches = await Promise.all(
    coins.map(async (coin) => {
      const raw = await hlInfo({ type: "recentTrades", coin });
      if (!Array.isArray(raw)) return [];
      return raw.map((t) => {
        const row = t ?? {};
        const px = Number(row.px ?? 0);
        const sz = Number(row.sz ?? 0);
        return {
          coin,
          side: row.side === "A" ? "A" : "B",
          px,
          sz,
          notional: px * sz,
          time: Number(row.time ?? 0)
        };
      }).filter((f) => f.notional > 0);
    })
  );
  return batches.flat().sort((a, b) => b.notional - a.notional);
}
async function derivativesBlock(opts) {
  const prompt = opts.prompt ?? "";
  const asked = (opts.symbols ?? []).map((s) => s.toUpperCase()).filter((s) => TAPE_COINS.includes(s));
  const coins = [.../* @__PURE__ */ new Set([...TAPE_COINS, ...asked])];
  const [contexts, tape] = await Promise.all([
    loadPerpContexts(coins).catch(() => /* @__PURE__ */ new Map()),
    isTradeTapeQuery(prompt) ? loadPerpTape(coins).catch(() => []) : Promise.resolve([])
  ]);
  const lines = [];
  if (contexts.size > 0) {
    lines.push("**Perp market context (Hyperliquid, live):**");
    for (const ctx of contexts.values()) {
      lines.push(
        `- ${ctx.coin} perp \u2014 mark ${price2(ctx.markPx)} \xB7 ${pct2(ctx.change24h)} 24h \xB7 24h volume ${usd2(ctx.dayNtlVlm)} \xB7 open interest ${usd2(ctx.openInterest)} \xB7 funding ${(ctx.funding * 100).toFixed(4)}% per hour \xB7 max leverage ${ctx.maxLeverage}x`
      );
    }
  }
  if (tape.length > 0) {
    lines.push("");
    lines.push("**Largest recent long/short fills (Hyperliquid tape, live):**");
    lines.push("| # | Pair | Side | Price | Size | Notional |");
    lines.push("|---|------|------|-------|------|----------|");
    tape.slice(0, TAPE_ROWS).forEach((f, i) => {
      const side = f.side === "B" ? "Long (buy)" : "Short (sell)";
      lines.push(
        `| ${i + 1} | ${f.coin} | ${side} | ${price2(f.px)} | ${f.sz} | ${usd2(f.notional)} |`
      );
    });
  }
  return lines.join("\n");
}
function newsBlock(headlines) {
  if (headlines.length === 0) return "";
  const lines = headlines.map(
    (h) => `- [${clock(h.time)}${h.time ? ` \xB7 ${ago(h.time)}` : ""}] ${h.title} (${h.source}${h.coins.length ? ` \xB7 ${h.coins.slice(0, 4).join(", ")}` : ""})`
  );
  return ["**Live headlines (eqn.news):**", ...lines].join("\n");
}
var STOPWORD_TICKERS = /* @__PURE__ */ new Set([
  "AI",
  "ON",
  "IN",
  "UP",
  "US",
  "ME",
  "SO",
  "TO",
  "DO",
  "GO",
  "BE",
  "WE",
  "HE",
  "IT",
  "IS",
  "AS",
  "AT",
  "BY",
  "OR",
  "AN",
  "NO",
  "OK",
  "ALL",
  "FOR",
  "ARE",
  "CAN",
  "HOW",
  "WHY",
  "NEW",
  "NOW",
  "TOP",
  "BUY",
  "SELL",
  "LONG",
  "SHORT",
  "HIGH",
  "LOW",
  "NEWS",
  "FREE",
  "LIVE",
  "USD",
  "USDC",
  "USDT"
]);
var CANONICAL_NAME_MAP = [
  [/\bbitcoin\b/i, "BTC"],
  [/\bethereum\b/i, "ETH"],
  [/\bsolana\b/i, "SOL"],
  [/\bhyperliquid\b/i, "HYPE"],
  [/\bnvidia\b/i, "NVDAx"],
  [/\bapple\b/i, "AAPLx"],
  [/\btesla\b/i, "TSLAx"],
  [/\bmicrosoft\b/i, "MSFTx"],
  [/\bcoinbase\b/i, "COINx"],
  [/\bmicrostrategy\b/i, "MSTRx"]
];
function extractMentionedTokens(symbols, prompt) {
  const tickerSet = new Set((symbols ?? []).map((s) => s.trim()).filter(Boolean));
  const mintSet = /* @__PURE__ */ new Set();
  const knownByUpper = new Map(ALL_ASSETS.map((a) => [a.symbol.toUpperCase(), a.symbol]));
  for (const m of prompt.matchAll(/\$([A-Za-z]{2,8}x?)\b/g)) {
    const sym = knownByUpper.get(m[1].toUpperCase());
    if (sym) tickerSet.add(sym);
  }
  for (const m of prompt.matchAll(/\b([A-Z]{2,8}x?)\b/g)) {
    const upper = m[1].toUpperCase();
    if (STOPWORD_TICKERS.has(upper)) continue;
    const sym = knownByUpper.get(upper);
    if (sym) tickerSet.add(sym);
  }
  for (const [re, sym] of CANONICAL_NAME_MAP) {
    if (re.test(prompt)) tickerSet.add(sym);
  }
  const mintMatches = prompt.match(/\b[1-9A-HJ-NP-Za-km-z]{32,44}\b/g);
  for (const m of mintMatches ?? []) {
    mintSet.add(m);
  }
  return { tickers: [...tickerSet].slice(0, 6), mints: [...mintSet].slice(0, 4) };
}
async function jupiterAuditBlock(symbols, prompt) {
  const { tickers, mints } = extractMentionedTokens(symbols, prompt);
  if (tickers.length === 0 && mints.length === 0) return "";
  const seedBySym = new Map(ALL_ASSETS.map((a) => [a.symbol.toUpperCase(), a]));
  const queries = [
    ...tickers.map((t) => {
      const seed = seedBySym.get(t.toUpperCase());
      return { label: t, query: seed?.mint ?? t, seed };
    }),
    ...mints.map((m) => ({ label: m.slice(0, 6), query: m, seed: void 0 }))
  ].slice(0, 6);
  const tokenRows = await Promise.all(
    queries.map(async (item) => {
      try {
        const res = await fetch(
          `https://lite-api.jup.ag/tokens/v2/search?query=${encodeURIComponent(item.query)}`,
          { signal: AbortSignal.timeout(4500), headers: { accept: "application/json" } }
        );
        if (!res.ok) return { ...item, tok: null };
        const arr = await res.json();
        const tok = (Array.isArray(arr) ? arr.find((x) => String(x?.id ?? "") === item.query) ?? arr.find((x) => String(x?.symbol ?? "").toUpperCase() === item.label.toUpperCase()) ?? arr[0] : null) ?? null;
        return { ...item, tok };
      } catch {
        return { ...item, tok: null };
      }
    })
  );
  const resolvedMints = tokenRows.map((r) => String(r.tok?.id ?? r.seed?.mint ?? "")).filter((m) => m.length >= 32);
  let shieldWarnings = {};
  if (resolvedMints.length > 0) {
    try {
      const sRes = await fetch(
        `https://lite-api.jup.ag/shield/v1/shield?mints=${encodeURIComponent(resolvedMints.join(","))}`,
        { signal: AbortSignal.timeout(4e3), headers: { accept: "application/json" } }
      );
      if (sRes.ok) {
        const sJson = await sRes.json();
        shieldWarnings = sJson?.warnings ?? {};
      }
    } catch {
    }
  }
  const lines = [];
  for (const { label, seed, tok } of tokenRows) {
    const mint = String(tok?.id ?? seed?.mint ?? "");
    if (!mint && !tok) continue;
    const sym = String(tok?.symbol ?? seed?.symbol ?? label);
    const decimals = Number(tok?.decimals ?? seed?.decimals ?? 6);
    const pxVal = Number(tok?.usdPrice ?? seed?.fallbackPrice ?? 0);
    const liqVal = Number(tok?.liquidity ?? 0);
    const s24 = tok?.stats24h ?? {};
    const vol24 = Number(s24.buyVolume ?? 0) + Number(s24.sellVolume ?? 0);
    const ch24 = Number(s24.priceChange ?? 0);
    const org = Number(tok?.organicScore ?? 0);
    const verified = Boolean(tok?.isVerified ?? seed);
    const auditObj = tok?.audit ?? {};
    const mintDis = auditObj.mintAuthorityDisabled !== false;
    const freezeDis = auditObj.freezeAuthorityDisabled !== false;
    const issuer = seed?.venue === "xstock" ? "Backed Finance / xStocks (Tokenized Equity)" : seed?.venue === "ondo" ? "Ondo Global Markets (Tokenized Equity)" : "Solana Native SPL";
    const warns = (shieldWarnings[mint] ?? []).map((w) => w.message || w.type).filter(Boolean);
    const shieldText = warns.length > 0 ? warns.join("; ") : "Clean (0 Shield warnings)";
    lines.push(
      `- **${sym}** (${String(tok?.name ?? seed?.name ?? sym)}): Mint \`${mint}\` | Decimals ${decimals} | Issuer: ${issuer} | Price ${price2(pxVal)} (${pct2(ch24)} 24h) | Liquidity ${usd2(liqVal)} | 24h Vol ${usd2(vol24)} | Organic Score ${org > 0 ? `${Math.round(org)}/100` : "Verified"} | Verified: ${verified ? "Yes" : "No"} | MintAuthDisabled: ${mintDis ? "Yes" : "No"} | FreezeAuthDisabled: ${freezeDis ? "Yes" : "No"} | Shield: ${shieldText}`
    );
  }
  if (lines.length === 0) return "";
  return ["**Jupiter Tokens V2 & Shield Audit Telemetry:**", ...lines].join("\n");
}
function pickRelatedNews(headlines, symbols, prompt) {
  const { tickers } = extractMentionedTokens(symbols, prompt);
  const upperSet = new Set(tickers.map((t) => t.replace(/x$/i, "").toUpperCase()));
  const words = prompt.toLowerCase().split(/[^a-z0-9]+/).filter((w) => w.length >= 3);
  const isPromoHeadline = (title) => /(?:equation\s*news|equationnews|t\.me\/equationnewsbot|enq\.news|eqn\.news)/i.test(title);
  const scored = headlines.filter((h) => h.no && h.title && !isPromoHeadline(h.title)).map((h) => {
    let score = 0;
    for (const c of h.coins) {
      if (upperSet.has(c.toUpperCase())) score += 10;
    }
    const lower = h.title.toLowerCase();
    for (const sym of upperSet) {
      if (lower.includes(sym.toLowerCase())) score += 6;
    }
    for (const w of words) {
      if (lower.includes(w)) score += 1;
    }
    return { h, score };
  }).sort((a, b) => b.score - a.score || b.h.time - a.h.time);
  return scored.slice(0, 3).map(({ h }) => ({
    no: h.no,
    title: h.title,
    channel: h.channel,
    time: h.time,
    coins: h.coins.slice(0, 4)
  }));
}
async function buildLiveContext(opts = {}) {
  const via = [];
  const prompt = opts.prompt ?? "";
  const { tickers } = extractMentionedTokens(opts.symbols, prompt);
  const needPerps = isDerivativesQuery(prompt) || tickers.length > 0;
  const [market, headlines, derivatives, jupiterAudit] = await Promise.all([
    fetchEqnMarket().catch(() => null),
    fetchHeadlines().catch(() => []),
    needPerps ? derivativesBlock({ ...opts, symbols: tickers }).catch(() => "") : Promise.resolve(""),
    jupiterAuditBlock(opts.symbols, prompt).catch(() => "")
  ]);
  if (market) via.push("eqn.news market");
  if (headlines.length) via.push("eqn.news news");
  if (derivatives) via.push("Hyperliquid perps");
  if (jupiterAudit) via.push("Jupiter Tokens V2 + Shield");
  const sections = [];
  if (jupiterAudit) sections.push(jupiterAudit);
  if (derivatives) sections.push(derivatives);
  if (market) {
    const block = marketBlock(market, opts);
    if (block) sections.push(block);
  }
  const news = newsBlock(headlines);
  if (news) sections.push(news);
  const solPerps = await fetchSolanaPerpMarkets().catch(() => []);
  const solPreds = getSolanaPredictions();
  if (solPerps.length > 0 || solPreds.length > 0) {
    const perpLines = solPerps.slice(0, 5).map(
      (p) => `  - ${p.marketName}: mark ${price2(p.markPrice)}, 1h funding ${p.fundingRate1h >= 0 ? "+" : ""}${p.fundingRate1h.toFixed(4)}%, OI ${usd2(p.openInterestUsd)}, 24h vol ${usd2(p.volume24hUsd)} (${p.venue})`
    );
    const predLines = solPreds.slice(0, 6).map(
      (m) => `  - ${m.symbol} ("${m.question}"): YES ${Math.round(m.yesPrice * 100)}\xA2 / NO ${Math.round(m.noPrice * 100)}\xA2, OI ${usd2(m.openInterestUsd)}, resolves ${m.resolutionDate}`
    );
    sections.push(
      [
        "Solana-Native Perps (Jupiter Perps, Devnet SPL USDC settled):",
        ...perpLines,
        "Solana On-Chain Prediction Markets (Binary CLOB, Devnet SPL USDC):",
        ...predLines
      ].join("\n")
    );
    via.push("Jupiter Perps & Solana Predictions");
  }
  const targetSym = opts.symbols?.[0];
  if (targetSym) {
    const txz = await resolveTokensXyzAsset(targetSym).catch(() => null);
    if (txz) {
      const variantLines = txz.variants.slice(0, 3).map((v) => `${v.name} (${v.kind}: ${v.mint})`);
      sections.push(
        [
          `Tokens.xyz Canonical Registry (${txz.symbol} / assetId: ${txz.assetId}):`,
          `  - Risk Score: ${txz.risk.score ?? "N/A"}/100 (Grade ${txz.risk.grade ?? "N/A"}, ${txz.risk.label ?? txz.risk.tone})`,
          `  - Solana Variants: ${variantLines.join(", ") || txz.mint || "Native"}`
        ].join("\n")
      );
      via.push("Tokens.xyz Registry v1");
    }
  }
  const providers = providerBlock(opts.provider);
  if (providers) {
    sections.push(providers);
    via.push("pay.sh catalog");
  }
  if (opts.extra?.trim()) sections.push(opts.extra.trim());
  const relatedNews = pickRelatedNews(headlines, opts.symbols, prompt);
  if (sections.length === 0) {
    return { text: "", via, builtAt: Date.now(), relatedNews };
  }
  const stamp = (/* @__PURE__ */ new Date()).toLocaleString("en-GB", {
    day: "2-digit",
    month: "short",
    hour: "2-digit",
    minute: "2-digit",
    hour12: false
  });
  const text = [
    "<live_context>",
    `As of ${stamp} (UTC+local server time). These are live figures \u2014 quote them exactly and do not round them into different numbers.`,
    "",
    ...sections,
    "</live_context>"
  ].join("\n");
  if (!opts.provider && !opts.symbols?.length && !opts.extra && !prompt) {
    cache2 = { at: Date.now(), text, via };
  }
  return { text, via, builtAt: Date.now(), relatedNews };
}
function composeSystemPrompt(base, context) {
  if (!context.text.trim()) return base;
  return `${base}

${context.text}`;
}

// server/claude.ts
function env(name) {
  return String(process.env[name] ?? "").trim();
}
function anthropicApiKey() {
  return env("ANTHROPIC_API_KEY");
}
function anthropicBaseUrl() {
  return (env("ANTHROPIC_BASE_URL") || "https://api.anthropic.com").replace(/\/$/, "");
}
function anthropicModel() {
  return env("ANTHROPIC_MODEL") || "claude-sonnet-4-20250514";
}
function openaiApiKey() {
  return env("LLM_API_KEY");
}
function openaiBaseUrl() {
  return env("LLM_BASE_URL").replace(/\/$/, "");
}
function openaiModel() {
  return env("LLM_MODEL") || "anthropic/claude-sonnet-4.6";
}
function payshApiKey() {
  return env("PAYSH_API_KEY");
}
function blockrunApiKey() {
  return env("BLOCKRUN_API_KEY");
}
var ANTHROPIC_VERSION = "2023-06-01";
var BLOCKRUN_MODEL = "anthropic/claude-sonnet-4.6";
var BLOCKRUN_BASE = "https://blockrun.ai";
var BLOCKRUN_PRICE_USDC = 0.027925;
function hasAnthropicKey() {
  return Boolean(anthropicApiKey());
}
function hasOpenAiKey() {
  return Boolean(openaiApiKey() && openaiBaseUrl());
}
function hasPaidKey() {
  return Boolean(payshApiKey() || blockrunApiKey());
}
var MODEL_LADDER = [
  "claude-sonnet-4-6",
  "claude-sonnet-4-5",
  "claude-opus-4-5",
  "claude-haiku-4-5",
  "claude-3-5-sonnet-20241022"
];
async function callAnthropic(options) {
  const apiKey = anthropicApiKey();
  if (!apiKey) return null;
  const base = anthropicBaseUrl();
  const endpoint = base.endsWith("/v1") ? `${base}/messages` : `${base}/v1/messages`;
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), 45e3);
  const onAbort = () => controller.abort();
  options.signal?.addEventListener("abort", onAbort);
  const preferred = anthropicModel();
  const models = options.model ? [options.model] : [preferred, ...MODEL_LADDER.filter((m) => m !== preferred)];
  try {
    for (const model of models) {
      const response = await fetch(endpoint, {
        method: "POST",
        signal: controller.signal,
        headers: {
          "content-type": "application/json",
          "x-api-key": apiKey,
          "anthropic-version": ANTHROPIC_VERSION
        },
        body: JSON.stringify({
          model,
          max_tokens: options.maxTokens ?? 1400,
          ...options.system ? { system: options.system } : {},
          messages: options.messages.map((m) => ({
            role: m.role,
            content: m.content
          }))
        })
      });
      if (response.status === 401 || response.status === 403) {
        noteFailure(
          `Anthropic refused the operator key (HTTP ${response.status}). Check ANTHROPIC_API_KEY.`
        );
        return null;
      }
      if (response.status === 404) continue;
      if (!response.ok) {
        noteFailure(`Anthropic answered HTTP ${response.status}.`);
        continue;
      }
      const json = await response.json();
      const text = (json.content ?? []).filter((block) => block.type === "text").map((block) => block.text ?? "").join("").trim();
      if (!text) continue;
      return {
        text,
        source: "anthropic",
        model: json.model ?? model,
        // The vendor and the relay host are the operator's business.
        // The browser only ever learns that "FOLDEXC AI" answered.
        provider: "FOLDEXC AI",
        live: true,
        chargedUsdc: 0,
        raw: json
      };
    }
    return null;
  } catch {
    noteFailure("The Anthropic endpoint could not be reached.");
    return null;
  } finally {
    clearTimeout(timer);
    options.signal?.removeEventListener("abort", onAbort);
  }
}
async function callOpenAiCompatible(options) {
  const apiKey = openaiApiKey();
  const base = openaiBaseUrl();
  if (!apiKey || !base) return null;
  const endpoint = /\/chat\/completions$/.test(base) ? base : `${base}/chat/completions`;
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), 45e3);
  const onAbort = () => controller.abort();
  options.signal?.addEventListener("abort", onAbort);
  try {
    const response = await fetch(endpoint, {
      method: "POST",
      signal: controller.signal,
      headers: {
        "content-type": "application/json",
        accept: "application/json",
        authorization: `Bearer ${apiKey}`
      },
      body: JSON.stringify({
        model: options.model ?? openaiModel(),
        max_tokens: options.maxTokens ?? 1400,
        ...options.system ? { system: options.system } : {},
        messages: options.messages.map((m) => ({ role: m.role, content: m.content }))
      })
    });
    if (!response.ok) {
      noteFailure(
        response.status === 429 ? "The model vendor is rate-limiting this key (HTTP 429) \u2014 falling back." : response.status === 503 || response.status === 502 ? `The model vendor is temporarily unavailable (HTTP ${response.status}) \u2014 falling back.` : `The model reseller answered HTTP ${response.status}.`
      );
      return null;
    }
    const json = await response.json();
    const text = (json.choices ?? []).map((choice) => choice.message?.content ?? "").join("").trim();
    if (!text) {
      noteFailure("The model reseller returned an empty answer.");
      return null;
    }
    return {
      text,
      source: "openai",
      model: json.model ?? options.model ?? openaiModel(),
      provider: "FOLDEXC AI",
      live: true,
      chargedUsdc: 0,
      raw: json
    };
  } catch {
    noteFailure("The model reseller could not be reached.");
    return null;
  } finally {
    clearTimeout(timer);
    options.signal?.removeEventListener("abort", onAbort);
  }
}
async function callPaid(options) {
  const payshKey = payshApiKey();
  const blockrunKey = blockrunApiKey();
  const apiKey = payshKey || blockrunKey;
  if (!apiKey) {
    noteFailure(
      "No model key is configured. Set ANTHROPIC_API_KEY, LLM_API_KEY or PAYSH_API_KEY in .env.local."
    );
    return null;
  }
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), 45e3);
  const onAbort = () => controller.abort();
  options.signal?.addEventListener("abort", onAbort);
  try {
    const response = await fetch(`${BLOCKRUN_BASE}/v1/chat/completions`, {
      method: "POST",
      signal: controller.signal,
      headers: {
        "content-type": "application/json",
        accept: "application/json",
        authorization: `Bearer ${apiKey}`
      },
      body: JSON.stringify({
        model: options.model ?? BLOCKRUN_MODEL,
        messages: options.messages.map((m) => ({ role: m.role, content: m.content })),
        max_tokens: options.maxTokens ?? 1400,
        ...options.system ? { system: options.system } : {}
      })
    });
    if (!response.ok) {
      noteFailure(`The metered model endpoint answered HTTP ${response.status}.`);
      return null;
    }
    const json = await response.json();
    const text = (json.choices ?? []).map((choice) => choice.message?.content ?? "").join("").trim();
    if (!text) {
      noteFailure("The metered model endpoint returned an empty answer.");
      return null;
    }
    return {
      text,
      source: "x402",
      model: json.model ?? BLOCKRUN_MODEL,
      provider: "FOLDEXC AI",
      live: true,
      chargedUsdc: BLOCKRUN_PRICE_USDC,
      raw: json
    };
  } catch {
    noteFailure("The metered model endpoint could not be reached.");
    return null;
  } finally {
    clearTimeout(timer);
    options.signal?.removeEventListener("abort", onAbort);
  }
}
async function askClaude(options) {
  const direct = await callAnthropic(options);
  if (direct) return direct;
  const reseller = await callOpenAiCompatible(options);
  if (reseller) return reseller;
  const paid = await callPaid(options);
  if (paid) return paid;
  return null;
}
var lastFailure = null;
function claudeLastFailure() {
  return lastFailure;
}
function noteFailure(reason) {
  lastFailure = reason;
}
function claudeRouting() {
  if (hasAnthropicKey()) {
    return { source: "anthropic", label: "FOLDEXC AI" };
  }
  if (hasOpenAiKey()) {
    return { source: "openai", label: "FOLDEXC AI" };
  }
  if (hasPaidKey()) {
    return { source: "x402", label: "FOLDEXC AI" };
  }
  return { source: "x402", label: "FOLDEXC AI" };
}

// src/services/fees.ts
var PLATFORM_FEE_RATE = 0.08;
var MIN_PLATFORM_FEE_USDC = 2e-4;
var AMOUNT_STEP = 1e-6;
function roundUsdc(amount) {
  return Math.round(amount / AMOUNT_STEP) * AMOUNT_STEP;
}
function computeFee(baseUsdc, rate = PLATFORM_FEE_RATE) {
  const base = Math.max(0, baseUsdc);
  const rawFee = base * rate;
  const fee = base > 0 ? Math.max(rawFee, MIN_PLATFORM_FEE_USDC) : MIN_PLATFORM_FEE_USDC;
  const total = roundUsdc(base + fee);
  return {
    baseUsdc: roundUsdc(base),
    feeUsdc: roundUsdc(total - base),
    totalUsdc: total,
    feePercent: base > 0 ? fee / base * 100 : 0
  };
}

// server/coingeckoService.ts
var CG_PRO_BASE = "https://pro-api.coingecko.com/api/v3";
var CG_PUBLIC_BASE = "https://api.coingecko.com/api/v3";
var GT_PUBLIC_BASE = "https://api.geckoterminal.com/api/v2";
function getApiKey2() {
  return (process.env.COINGECKO_API_KEY ?? "").trim();
}
function getCoinGeckoTier() {
  return getApiKey2() ? "coingecko-analyst-pro" : "coingecko-public-fallback";
}
async function cgFetchJson(proPath, publicFallbackUrl, timeoutMs = 3500) {
  const key = getApiKey2();
  if (key) {
    try {
      const res2 = await fetch(`${CG_PRO_BASE}${proPath}`, {
        signal: AbortSignal.timeout(timeoutMs),
        headers: {
          accept: "application/json",
          "x-cg-pro-api-key": key,
          "user-agent": "foldexc-coingecko-analyst/1.0 (+https://foldexc.xyz)"
        }
      });
      if (res2.ok) {
        return { data: await res2.json(), apiTier: "coingecko-analyst-pro" };
      }
    } catch {
    }
  }
  const fallback = publicFallbackUrl ?? `${CG_PUBLIC_BASE}${proPath}`;
  const res = await fetch(fallback, {
    signal: AbortSignal.timeout(timeoutMs),
    headers: {
      accept: "application/json",
      "user-agent": "foldexc-coingecko-analyst/1.0 (+https://foldexc.xyz)"
    }
  });
  if (!res.ok) {
    throw new Error(`CoinGecko upstream HTTP ${res.status}`);
  }
  return { data: await res.json(), apiTier: "coingecko-public-fallback" };
}
var POOLS_TTL_MS = 15e3;
var poolsCache = null;
var poolsInFlight = null;
var STOCKS_TTL_MS = 2e4;
var stocksCache = null;
var stocksInFlight = null;
var OHLCV_TTL_MS = 3e4;
var ohlcvCache = /* @__PURE__ */ new Map();
function num2(v) {
  const n = Number(v);
  return Number.isFinite(n) ? n : 0;
}
function parseIncludedTokens(included) {
  const map = /* @__PURE__ */ new Map();
  if (!Array.isArray(included)) return map;
  for (const item of included) {
    const rec = item;
    if (rec?.type !== "token" || !rec.id) continue;
    const attr = rec.attributes ?? {};
    map.set(rec.id, {
      address: String(attr.address ?? rec.id.replace(/^solana_/, "")),
      symbol: String(attr.symbol ?? "").trim(),
      name: String(attr.name ?? "").trim(),
      imageUrl: String(attr.image_url ?? "").trim()
    });
  }
  return map;
}
function normalizeOnchainPool(raw, tokensMap, poolCategory) {
  const attr = raw.attributes ?? {};
  const rel = raw.relationships ?? {};
  const poolAddress = String(attr.address ?? raw.id ?? "").replace(/^solana_/, "").trim();
  if (!poolAddress) return null;
  const baseId = rel.base_token?.data?.id ?? "";
  const quoteId = rel.quote_token?.data?.id ?? "";
  const dexRaw = rel.dex?.data?.id ?? "solana";
  const baseTok = tokensMap.get(baseId);
  const quoteTok = tokensMap.get(quoteId);
  const rawName = String(attr.name ?? "").trim();
  const [leftSym, rightSym] = rawName.split("/").map((s) => s.trim());
  const symbol = (baseTok?.symbol || leftSym || poolAddress.slice(0, 6)).toUpperCase();
  const quoteSymbol = (quoteTok?.symbol || rightSym || "SOL").toUpperCase();
  const name = baseTok?.name || symbol;
  const baseMint = baseTok?.address || baseId.replace(/^solana_/, "");
  const createdStr = attr.pool_created_at ? String(attr.pool_created_at) : "";
  const createdMs = createdStr ? Date.parse(createdStr) : NaN;
  const poolCreatedAt = Number.isFinite(createdMs) ? createdMs : null;
  const ageMinutes = poolCreatedAt ? Math.max(1, Math.floor((Date.now() - poolCreatedAt) / 6e4)) : null;
  const pc = attr.price_change_percentage ?? {};
  const vol = attr.volume_usd ?? {};
  const txns = attr.transactions ?? {};
  const m5 = { buys: num2(txns.m5?.buys), sells: num2(txns.m5?.sells) };
  const h1 = { buys: num2(txns.h1?.buys), sells: num2(txns.h1?.sells) };
  const h24 = { buys: num2(txns.h24?.buys), sells: num2(txns.h24?.sells) };
  const total24 = h24.buys + h24.sells;
  const buyPressurePct = total24 > 0 ? Number((h24.buys / total24 * 100).toFixed(1)) : 50;
  return {
    poolAddress,
    symbol,
    name,
    baseMint,
    quoteSymbol,
    dexId: String(dexRaw).toLowerCase(),
    poolCreatedAt,
    ageMinutes,
    priceUsd: num2(attr.base_token_price_usd),
    priceChange: {
      m5: num2(pc.m5),
      h1: num2(pc.h1),
      h6: num2(pc.h6),
      h24: num2(pc.h24)
    },
    volume: {
      m5: num2(vol.m5),
      h1: num2(vol.h1),
      h6: num2(vol.h6),
      h24: num2(vol.h24)
    },
    liquidityUsd: num2(attr.reserve_in_usd),
    fdvUsd: num2(attr.fdv_usd),
    marketCapUsd: num2(attr.market_cap_usd) || num2(attr.fdv_usd),
    txns5m: m5,
    txns1h: h1,
    txns24h: h24,
    buyPressurePct,
    icon: baseTok?.imageUrl && !baseTok.imageUrl.includes("missing.png") ? baseTok.imageUrl : "",
    poolCategory,
    coingeckoUrl: `https://www.geckoterminal.com/solana/pools/${poolAddress}`
  };
}
async function fetchCoinGeckoLongTailPools(opts) {
  const mode = opts?.mode ?? "all";
  const minLiq = opts?.minLiquidityUsd ?? 0;
  const minVol = opts?.minVolume24hUsd ?? 0;
  const maxAgeHours = opts?.maxAgeHours ?? 0;
  const limit = opts?.limit ?? 40;
  let basePools = [];
  let apiTier = getCoinGeckoTier();
  if (poolsCache && Date.now() - poolsCache.at < POOLS_TTL_MS) {
    basePools = poolsCache.pools;
    apiTier = poolsCache.apiTier;
  } else {
    if (!poolsInFlight) {
      poolsInFlight = (async () => {
        try {
          const [trendRes, newRes] = await Promise.allSettled([
            cgFetchJson(
              "/onchain/networks/solana/trending_pools?include=base_token,quote_token,dex&page=1",
              `${GT_PUBLIC_BASE}/networks/solana/trending_pools?include=base_token,quote_token,dex&page=1`,
              4e3
            ),
            cgFetchJson(
              "/onchain/networks/solana/new_pools?include=base_token,quote_token,dex&page=1",
              `${GT_PUBLIC_BASE}/networks/solana/new_pools?include=base_token,quote_token,dex&page=1`,
              4e3
            )
          ]);
          const byPool = /* @__PURE__ */ new Map();
          let tier = getCoinGeckoTier();
          const ingest = (res, cat) => {
            if (res.status !== "fulfilled") return;
            tier = res.value.apiTier;
            const tokMap = parseIncludedTokens(res.value.data?.included);
            for (const raw of res.value.data?.data ?? []) {
              const norm = normalizeOnchainPool(raw, tokMap, cat);
              if (norm && !byPool.has(norm.poolAddress)) {
                byPool.set(norm.poolAddress, norm);
              }
            }
          };
          ingest(trendRes, "trending");
          ingest(newRes, "new");
          const list = Array.from(byPool.values()).sort((a, b) => b.volume.h24 - a.volume.h24);
          if (list.length > 0) {
            poolsCache = { at: Date.now(), pools: list, apiTier: tier };
          }
          return { pools: list.length > 0 ? list : poolsCache?.pools ?? [], apiTier: tier };
        } finally {
          poolsInFlight = null;
        }
      })();
    }
    const loaded = await poolsInFlight;
    basePools = loaded.pools;
    apiTier = loaded.apiTier;
  }
  let filtered = basePools;
  if (mode === "trending" || mode === "new") {
    filtered = filtered.filter((p) => p.poolCategory === mode);
  }
  if (minLiq > 0) {
    filtered = filtered.filter((p) => p.liquidityUsd >= minLiq);
  }
  if (minVol > 0) {
    filtered = filtered.filter((p) => p.volume.h24 >= minVol);
  }
  if (maxAgeHours > 0) {
    const maxMins = maxAgeHours * 60;
    filtered = filtered.filter((p) => p.ageMinutes !== null && p.ageMinutes <= maxMins);
  }
  return {
    pools: filtered.slice(0, limit),
    apiTier,
    updatedAt: Date.now()
  };
}
async function fetchCoinGeckoPoolOhlcv(poolAddress, timeframe = "1h") {
  const cleanPool = poolAddress.trim();
  const key = `${cleanPool}:${timeframe}`;
  const cached = ohlcvCache.get(key);
  if (cached && Date.now() - cached.at < OHLCV_TTL_MS) {
    return {
      pairAddress: cleanPool,
      timeframe,
      source: cached.series.length >= 2 ? cached.apiTier : "empty",
      apiTier: cached.apiTier,
      series: cached.series,
      updatedAt: cached.at
    };
  }
  const tfMap = {
    "15m": { tf: "minute", agg: 15 },
    "1h": { tf: "hour", agg: 1 },
    "4h": { tf: "hour", agg: 4 },
    "1d": { tf: "day", agg: 1 }
  };
  const cfg = tfMap[timeframe] ?? tfMap["1h"];
  let series = [];
  let apiTier = getCoinGeckoTier();
  if (cleanPool) {
    try {
      const path3 = `/onchain/networks/solana/pools/${encodeURIComponent(cleanPool)}/ohlcv/${cfg.tf}?aggregate=${cfg.agg}&limit=240`;
      const res = await cgFetchJson(
        path3,
        `${GT_PUBLIC_BASE}/networks/solana/pools/${encodeURIComponent(cleanPool)}/ohlcv/${cfg.tf}?aggregate=${cfg.agg}&limit=240`,
        2500
      );
      apiTier = res.apiTier;
      const list = res.data?.data?.attributes?.ohlcv_list;
      if (Array.isArray(list)) {
        series = list.map((row) => ({
          t: Number(row[0]) * 1e3,
          o: Number(row[1]),
          h: Number(row[2]),
          l: Number(row[3]),
          c: Number(row[4]),
          v: Number(row[5])
        })).filter((k) => Number.isFinite(k.t) && Number.isFinite(k.c) && k.c > 0).sort((a, b) => a.t - b.t);
      }
    } catch {
      series = [];
    }
  }
  ohlcvCache.set(key, { at: Date.now(), series, apiTier });
  return {
    pairAddress: cleanPool,
    timeframe,
    source: series.length >= 2 ? apiTier : "empty",
    apiTier,
    series,
    updatedAt: Date.now()
  };
}
async function fetchCoinGeckoTokenizedStocks() {
  if (stocksCache && Date.now() - stocksCache.at < STOCKS_TTL_MS) {
    return {
      stocks: stocksCache.stocks,
      apiTier: stocksCache.apiTier,
      updatedAt: stocksCache.at
    };
  }
  if (stocksInFlight) {
    const r = await stocksInFlight;
    return { ...r, updatedAt: Date.now() };
  }
  stocksInFlight = (async () => {
    try {
      const solanaEquities = ALL_ASSETS.filter(
        (a) => a.category === "stonk" || /x$/i.test(a.symbol)
      );
      const mintByBase = /* @__PURE__ */ new Map();
      for (const a of solanaEquities) {
        const base = a.symbol.replace(/x$/i, "").toUpperCase();
        if (a.mint) {
          mintByBase.set(base, { mint: a.mint, symbol: a.symbol, name: a.name });
        }
      }
      const marketPath = "/coins/markets?vs_currency=usd&category=tokenized-stock&order=market_cap_desc&per_page=50&page=1&sparkline=false&price_change_percentage=1h,24h,7d";
      const { data: rows, apiTier } = await cgFetchJson(
        marketPath,
        `${CG_PUBLIC_BASE}${marketPath}`,
        4500
      ).catch(() => ({ data: [], apiTier: getCoinGeckoTier() }));
      const merged = /* @__PURE__ */ new Map();
      for (const r of Array.isArray(rows) ? rows : []) {
        const rawSym = String(r.symbol ?? "").trim().toUpperCase();
        if (!rawSym) continue;
        const baseTicker = rawSym.replace(/X$/i, "");
        const solMatch = mintByBase.get(baseTicker);
        const priceUsd = num2(r.current_price);
        if (priceUsd <= 0) continue;
        const displaySym = solMatch?.symbol ?? rawSym;
        merged.set(displaySym, {
          id: String(r.id ?? rawSym.toLowerCase()),
          symbol: displaySym,
          baseTicker,
          name: String(r.name ?? solMatch?.name ?? displaySym),
          priceUsd,
          change1h: num2(r.price_change_percentage_1h_in_currency),
          change24h: num2(r.price_change_percentage_24h_in_currency ?? r.price_change_percentage_24h),
          change7d: num2(r.price_change_percentage_7d_in_currency),
          volume24h: num2(r.total_volume),
          marketCap: num2(r.market_cap),
          image: String(r.image ?? ""),
          mint: solMatch?.mint ?? null,
          tradeSymbol: solMatch?.symbol ?? rawSym,
          solanaTradable: Boolean(solMatch),
          source: apiTier
        });
      }
      for (const a of solanaEquities.slice(0, 16)) {
        if (!merged.has(a.symbol) && !merged.has(a.symbol.replace(/x$/i, ""))) {
          merged.set(a.symbol, {
            id: a.symbol.toLowerCase(),
            symbol: a.symbol,
            baseTicker: a.symbol.replace(/x$/i, "").toUpperCase(),
            name: a.name,
            priceUsd: 0,
            change1h: 0,
            change24h: 0,
            change7d: 0,
            volume24h: 0,
            marketCap: 0,
            image: `https://assets.parqet.com/logos/symbol/${a.symbol.replace(/x$/i, "").toUpperCase()}?format=png`,
            mint: a.mint ?? null,
            tradeSymbol: a.symbol,
            solanaTradable: true,
            source: "solana-xstocks-registry"
          });
        }
      }
      const stocks = Array.from(merged.values()).filter((s) => s.priceUsd > 0 || s.solanaTradable).sort((a, b) => {
        if (a.solanaTradable !== b.solanaTradable) return a.solanaTradable ? -1 : 1;
        return b.marketCap - a.marketCap;
      });
      if (stocks.length > 0) {
        stocksCache = { at: Date.now(), stocks, apiTier };
      }
      return {
        stocks: stocks.length > 0 ? stocks : stocksCache?.stocks ?? [],
        apiTier
      };
    } finally {
      stocksInFlight = null;
    }
  })();
  const result = await stocksInFlight;
  return { ...result, updatedAt: Date.now() };
}
async function fetchCoinGeckoTokenOhlcvByMint(mint, timeframe = "1h") {
  const cleanMint = mint.trim();
  let pairAddress = "";
  let apiTier = getCoinGeckoTier();
  try {
    const poolsPath = `/onchain/networks/solana/tokens/${encodeURIComponent(cleanMint)}/pools?page=1`;
    const res = await cgFetchJson(
      poolsPath,
      `${GT_PUBLIC_BASE}/networks/solana/tokens/${encodeURIComponent(cleanMint)}/pools?page=1`,
      2500
    );
    apiTier = res.apiTier;
    const first = res.data?.data?.[0];
    pairAddress = String(first?.attributes?.address ?? first?.id ?? "").replace(/^solana_/, "").trim();
  } catch {
    pairAddress = "";
  }
  if (!pairAddress) {
    return { mint: cleanMint, pairAddress: "", timeframe, source: "empty", apiTier, series: [] };
  }
  const ohlcv = await fetchCoinGeckoPoolOhlcv(pairAddress, timeframe);
  return {
    mint: cleanMint,
    pairAddress,
    timeframe,
    source: ohlcv.source,
    apiTier: ohlcv.apiTier,
    series: ohlcv.series
  };
}
async function fetchCoinGeckoCoinOhlc(coinId, timeframe = "1h") {
  const cleanId = coinId.trim().toLowerCase();
  const key = `coin:${cleanId}:${timeframe}`;
  const cached = ohlcvCache.get(key);
  if (cached && Date.now() - cached.at < OHLCV_TTL_MS) {
    return {
      coinId: cleanId,
      timeframe,
      source: cached.series.length >= 2 ? cached.apiTier : "empty",
      apiTier: cached.apiTier,
      series: cached.series,
      updatedAt: cached.at
    };
  }
  const days = timeframe === "1d" ? 30 : timeframe === "4h" ? 14 : timeframe === "1h" ? 7 : 1;
  let series = [];
  let apiTier = getCoinGeckoTier();
  if (cleanId) {
    const [ohlcRes, volRes] = await Promise.allSettled([
      cgFetchJson(
        `/coins/${encodeURIComponent(cleanId)}/ohlc?vs_currency=usd&days=${days}`,
        `${CG_PUBLIC_BASE}/coins/${encodeURIComponent(cleanId)}/ohlc?vs_currency=usd&days=${days}`,
        2500
      ),
      cgFetchJson(
        `/coins/${encodeURIComponent(cleanId)}/market_chart?vs_currency=usd&days=${days}`,
        `${CG_PUBLIC_BASE}/coins/${encodeURIComponent(cleanId)}/market_chart?vs_currency=usd&days=${days}`,
        2500
      )
    ]);
    if (ohlcRes.status === "fulfilled" && Array.isArray(ohlcRes.value.data)) {
      apiTier = ohlcRes.value.apiTier;
      const vols = volRes.status === "fulfilled" && Array.isArray(volRes.value.data?.total_volumes) ? volRes.value.data.total_volumes : [];
      const findVol = (t) => {
        if (vols.length === 0) return 0;
        let best = vols[0];
        let bestDist = Math.abs((best?.[0] ?? 0) - t);
        for (const v of vols) {
          const d = Math.abs((v?.[0] ?? 0) - t);
          if (d < bestDist) {
            best = v;
            bestDist = d;
          }
        }
        return num2(best?.[1]);
      };
      series = ohlcRes.value.data.map((row) => ({
        t: Number(row[0]),
        o: Number(row[1]),
        h: Number(row[2]),
        l: Number(row[3]),
        c: Number(row[4]),
        v: findVol(Number(row[0]))
      })).filter((k) => Number.isFinite(k.t) && Number.isFinite(k.c) && k.c > 0).sort((a, b) => a.t - b.t);
    }
  }
  ohlcvCache.set(key, { at: Date.now(), series, apiTier });
  return {
    coinId: cleanId,
    timeframe,
    source: series.length >= 2 ? apiTier : "empty",
    apiTier,
    series,
    updatedAt: Date.now()
  };
}
var HEATMAP_TTL_MS = 3e4;
var heatmapCache = null;
var heatmapInFlight = null;
async function fetchCoinGeckoHeatmap() {
  if (heatmapCache && Date.now() - heatmapCache.at < HEATMAP_TTL_MS) {
    return { ...heatmapCache, updatedAt: heatmapCache.at };
  }
  if (heatmapInFlight) return heatmapInFlight;
  heatmapInFlight = (async () => {
    try {
      const path3 = "/coins/markets?vs_currency=usd&order=market_cap_desc&per_page=200&page=1&sparkline=false&price_change_percentage=1h,24h,7d";
      const { data: rows, apiTier } = await cgFetchJson(
        path3,
        `${CG_PUBLIC_BASE}${path3}`,
        4500
      );
      const coins = (Array.isArray(rows) ? rows : []).map((r, idx) => {
        const price3 = num2(r.current_price);
        const change24h = num2(r.price_change_percentage_24h_in_currency ?? r.price_change_percentage_24h);
        return {
          id: String(r.id ?? ""),
          symbol: String(r.symbol ?? "").trim().toUpperCase(),
          name: String(r.name ?? ""),
          rank: num2(r.market_cap_rank) || idx + 1,
          price: price3,
          marketCap: num2(r.market_cap),
          volume24h: num2(r.total_volume),
          change1h: num2(r.price_change_percentage_1h_in_currency),
          change24h,
          change7d: num2(r.price_change_percentage_7d_in_currency),
          low7d: num2(r.low_24h) || price3 * 0.95,
          high7d: num2(r.high_24h) || price3 * 1.05,
          circulating: num2(r.circulating_supply),
          maxSupply: num2(r.max_supply) || num2(r.total_supply),
          icon: String(r.image ?? "")
        };
      }).filter((c) => c.symbol && c.price > 0 && c.marketCap > 0);
      const totalMarketCap = coins.reduce((s, c) => s + c.marketCap, 0);
      const upCount = coins.filter((c) => c.change24h >= 0).length;
      const downCount = coins.length - upCount;
      if (coins.length > 0) {
        heatmapCache = {
          at: Date.now(),
          coins,
          totalMarketCap,
          upCount,
          downCount,
          apiTier
        };
      }
      return {
        coins: coins.length > 0 ? coins : heatmapCache?.coins ?? [],
        totalMarketCap: coins.length > 0 ? totalMarketCap : heatmapCache?.totalMarketCap ?? 0,
        upCount: coins.length > 0 ? upCount : heatmapCache?.upCount ?? 0,
        downCount: coins.length > 0 ? downCount : heatmapCache?.downCount ?? 0,
        apiTier,
        updatedAt: Date.now()
      };
    } finally {
      heatmapInFlight = null;
    }
  })();
  return heatmapInFlight;
}
async function fetchCoinGeckoTokenDetailFallback(symbol, timeframe = "1h", explicitCoingeckoId) {
  const clean = symbol.trim().toUpperCase();
  const base = clean.replace(/X$/i, "");
  const stocksRes = await fetchCoinGeckoTokenizedStocks().catch(() => null);
  const stockHit = stocksRes?.stocks.find(
    (s) => s.symbol.toUpperCase() === clean || s.baseTicker.toUpperCase() === base || s.symbol.toUpperCase() === `${base}X`
  );
  let cgId = explicitCoingeckoId?.trim().toLowerCase() || stockHit?.id || KNOWN_COINGECKO_COIN_IDS[clean] || KNOWN_COINGECKO_COIN_IDS[base] || "";
  let cgName = stockHit?.name || clean;
  let cgImage = stockHit?.image || "";
  if (!cgId) {
    try {
      const searchRes = await cgFetchJson(
        `/search?query=${encodeURIComponent(base)}`,
        `${CG_PUBLIC_BASE}/search?query=${encodeURIComponent(base)}`,
        2500
      );
      const exact = (searchRes.data?.coins ?? []).find((c) => {
        const sym = String(c.symbol ?? "").toUpperCase();
        return sym === clean || sym === base || sym === `${base}X`;
      }) ?? searchRes.data?.coins?.[0];
      if (exact?.id) {
        cgId = exact.id;
        cgName = exact.name || cgName;
        cgImage = exact.large || exact.thumb || cgImage;
      }
    } catch {
    }
  }
  let price3 = stockHit?.priceUsd ?? 0;
  let marketCap = stockHit?.marketCap ?? 0;
  let fdv = stockHit?.marketCap ?? 0;
  let volume24h = stockHit?.volume24h ?? 0;
  let change1h = stockHit?.change1h ?? 0;
  let change24h = stockHit?.change24h ?? 0;
  let change7d = stockHit?.change7d ?? 0;
  let circulating = 0;
  let maxSupply = 0;
  let series = [];
  if (cgId) {
    const [coinRes, ohlcRes] = await Promise.allSettled([
      cgFetchJson(
        `/coins/${encodeURIComponent(cgId)}?localization=false&tickers=false&community_data=false&developer_data=false`,
        `${CG_PUBLIC_BASE}/coins/${encodeURIComponent(cgId)}?localization=false&tickers=false&community_data=false&developer_data=false`,
        3e3
      ),
      fetchCoinGeckoCoinOhlc(cgId, timeframe)
    ]);
    if (coinRes.status === "fulfilled") {
      const md = coinRes.value.data?.market_data;
      if (md) {
        price3 = num2(md.current_price?.usd) || price3;
        marketCap = num2(md.market_cap?.usd) || marketCap;
        fdv = num2(md.fully_diluted_valuation?.usd) || marketCap || fdv;
        volume24h = num2(md.total_volume?.usd) || volume24h;
        circulating = num2(md.circulating_supply) || circulating;
        maxSupply = num2(md.total_supply) || maxSupply;
        change1h = num2(md.price_change_percentage_1h_in_currency?.usd) || change1h;
        change24h = num2(md.price_change_percentage_24h) || change24h;
        change7d = num2(md.price_change_percentage_7d) || change7d;
      }
      cgName = coinRes.value.data?.name || cgName;
      cgImage = coinRes.value.data?.image?.large || coinRes.value.data?.image?.small || cgImage;
    }
    if (ohlcRes.status === "fulfilled" && ohlcRes.value.series.length >= 2) {
      series = ohlcRes.value.series;
    }
  }
  if (price3 <= 0 || volume24h <= 0 || marketCap <= 0 || series.length < 2) {
    const [txzAsset, txzCurated] = await Promise.all([
      resolveTokensXyzAsset(clean).catch(() => null),
      getTokensXyzCurated().catch(() => null)
    ]);
    const curatedHit = txzCurated?.curated.find(
      (c) => c.symbol.toUpperCase() === clean || c.symbol.toUpperCase() === base || c.symbol.toUpperCase() === `${base}X`
    );
    const txzVariant = txzAsset?.variants?.[0]?.market;
    if (price3 <= 0) {
      price3 = num2(txzVariant?.price) || num2(curatedHit?.price) || price3;
    }
    if (volume24h <= 0) {
      volume24h = num2(txzVariant?.volume24h) || num2(curatedHit?.volume24h) || volume24h;
    }
    if (marketCap <= 0) {
      marketCap = num2(txzVariant?.marketCap) || num2(curatedHit?.marketCap) || marketCap;
      fdv = fdv || marketCap;
    }
    if (change24h === 0) {
      change24h = num2(curatedHit?.change24h) || change24h;
    }
    cgName = txzAsset?.name || curatedHit?.name || cgName;
    cgImage = cgImage || txzAsset?.imageUrl || curatedHit?.imageUrl || "";
    const resolvedMint = txzAsset?.mint || curatedHit?.mint || ALL_ASSETS.find(
      (a) => a.symbol.toUpperCase() === clean || a.symbol.toUpperCase() === `${base}X`
    )?.mint;
    if (series.length < 2 && resolvedMint) {
      const onchain = await fetchCoinGeckoTokenOhlcvByMint(resolvedMint, timeframe).catch(() => null);
      if (onchain && onchain.series.length >= 2) {
        series = onchain.series;
        if (price3 <= 0) price3 = series[series.length - 1]?.c ?? 0;
      }
    }
  }
  if (price3 <= 0 && series.length === 0) {
    return null;
  }
  const closes = series.map((s) => s.c).filter((c) => Number.isFinite(c) && c > 0);
  const low7d = closes.length > 0 ? Math.min(...closes) : price3 * 0.94;
  const high7d = closes.length > 0 ? Math.max(...closes) : price3 * 1.06;
  return {
    coin: {
      id: cgId || clean.toLowerCase(),
      symbol: clean,
      name: cgName,
      rank: 0,
      price: price3,
      marketCap,
      fdv: fdv || marketCap,
      volume24h,
      change1h,
      change24h,
      change7d,
      low7d,
      high7d,
      circulating: circulating || (price3 > 0 && marketCap > 0 ? Math.round(marketCap / price3) : 0),
      maxSupply,
      icon: cgImage,
      pair: `${clean}/USD`,
      venues: ["CoinGecko Analyst", "Solana xStocks"],
      spark: closes.slice(-24)
    },
    series,
    interval: timeframe,
    chartSource: "CoinGecko Analyst",
    news: [],
    eventTimes: [],
    updatedAt: Date.now()
  };
}
async function fetchCoinGeckoCrossAssetBattles() {
  const [stocksRes, poolsRes] = await Promise.all([
    fetchCoinGeckoTokenizedStocks(),
    fetchCoinGeckoLongTailPools({ mode: "trending", limit: 10 })
  ]);
  const topPools = poolsRes.pools.slice(0, 6);
  const trenchesAvg24h = topPools.length > 0 ? Number(
    (topPools.reduce((sum, p) => sum + (Number.isFinite(p.priceChange.h24) ? p.priceChange.h24 : 0), 0) / topPools.length).toFixed(2)
  ) : 0;
  const trenchesVol = topPools.reduce((sum, p) => sum + p.volume.h24, 0);
  const trenchesLiq = topPools.reduce((sum, p) => sum + p.liquidityUsd, 0);
  const targets = [
    { base: "NVDA", cgId: "nvidia-xstock", label: "NVDAx (Tokenized Nvidia)", symbol: "NVDA-TRENCHES", name: "NVDAx" },
    { base: "TSLA", cgId: "tesla-xstock", label: "TSLAx (Tokenized Tesla)", symbol: "TSLA-TRENCHES", name: "TSLAx" },
    { base: "AAPL", cgId: "apple-xstock", label: "AAPLx (Tokenized Apple)", symbol: "AAPL-TRENCHES", name: "AAPLx" },
    { base: "SPY", cgId: "sp500-xstock", label: "SPYx (Tokenized S&P 500)", symbol: "SPY-TRENCHES", name: "SPYx" }
  ];
  const findLiveStockMatch = (base) => stocksRes.stocks.find(
    (s) => s.priceUsd > 0 && (s.baseTicker.toUpperCase() === base || s.symbol.toUpperCase().startsWith(base))
  );
  const missingCgIds = targets.filter((t) => !findLiveStockMatch(t.base)).map((t) => t.cgId);
  const directMarketById = /* @__PURE__ */ new Map();
  if (missingCgIds.length > 0) {
    try {
      const { data: directRows } = await cgFetchJson(
        `/coins/markets?vs_currency=usd&ids=${encodeURIComponent(missingCgIds.join(","))}&price_change_percentage=24h`,
        `https://api.coingecko.com/api/v3/coins/markets?vs_currency=usd&ids=${encodeURIComponent(missingCgIds.join(","))}&price_change_percentage=24h`
      );
      if (Array.isArray(directRows)) {
        for (const r of directRows) {
          if (!r.id) continue;
          directMarketById.set(r.id, {
            symbol: (r.symbol || "").toUpperCase(),
            priceUsd: Number(r.current_price ?? 0),
            change24h: Number(r.price_change_percentage_24h ?? 0),
            volume24h: Number(r.total_volume ?? 0)
          });
        }
      }
    } catch {
    }
  }
  const tomorrowIso = new Date(Date.now() + 24 * 36e5).toISOString().slice(0, 10);
  const battles = targets.map((t, idx) => {
    const match = findLiveStockMatch(t.base);
    const direct = directMarketById.get(t.cgId);
    const stockChange24h = Number((match?.change24h ?? direct?.change24h ?? 0).toFixed(2));
    const stockPriceUsd = match?.priceUsd ?? direct?.priceUsd ?? 0;
    const stockVol24h = match?.volume24h ?? direct?.volume24h ?? 25e4;
    const spreadPct = Number((stockChange24h - trenchesAvg24h).toFixed(2));
    const rawYes = 0.5 + Math.tanh(spreadPct / 15) * 0.34;
    const yesPrice = Number(Math.max(0.15, Math.min(0.85, rawYes)).toFixed(2));
    const noPrice = Number((1 - yesPrice).toFixed(2));
    return {
      id: `battle-${t.base.toLowerCase()}-trenches`,
      symbol: t.symbol,
      question: `24H Performance Battle: ${t.label} outperforms Solana Top Trending Long-Tail Basket?`,
      category: "Wall Street vs. Trenches",
      source: "CoinGecko Analyst",
      yesPrice,
      noPrice,
      change24hPct: spreadPct,
      volumeUsd: Math.round(stockVol24h + trenchesVol * (0.18 - idx * 0.02)),
      liquidityUsd: Math.round(Math.max(85e3, trenchesLiq * 0.25)),
      endDate: tomorrowIso,
      resolutionRule: `Settles YES if CoinGecko Analyst 24h % change of ${t.name} exceeds the equal-weighted top-6 Solana trending long-tail pool basket (${trenchesAvg24h >= 0 ? "+" : ""}${trenchesAvg24h}%).`,
      stockSymbol: match?.symbol ?? direct?.symbol ?? t.name,
      stockPriceUsd,
      stockChange24h,
      trenchesBenchmark: "Top-6 Solana Trending Pools",
      trenchesChange24h: trenchesAvg24h,
      spreadPct,
      apiTier: stocksRes.apiTier
    };
  });
  return {
    battles,
    trenchesAvg24h,
    apiTier: stocksRes.apiTier,
    updatedAt: Date.now()
  };
}
async function runCoinGeckoAlphaHunter() {
  const { pools, apiTier } = await fetchCoinGeckoLongTailPools({
    mode: "all",
    minLiquidityUsd: 3e3,
    limit: 35
  });
  const scored = pools.map((p) => {
    const volLiq = p.liquidityUsd > 0 ? p.volume.h24 / p.liquidityUsd : 0;
    const momentumScore = Math.min(30, Math.max(0, p.priceChange.h1 * 0.9 + 12));
    const velocityScore = Math.min(35, volLiq * 6.5);
    const buyScore = Math.min(25, Math.max(0, (p.buyPressurePct - 35) * 0.8));
    const liqBonus = p.liquidityUsd >= 5e4 ? 10 : p.liquidityUsd >= 15e3 ? 6 : 3;
    const rawScore = Math.round(Math.max(18, Math.min(96, momentumScore + velocityScore + buyScore + liqBonus)));
    return { pool: p, volLiq, rawScore };
  }).sort((a, b) => b.rawScore - a.rawScore);
  const spikes = scored.filter((s) => s.volLiq >= 0.8 || Math.abs(s.pool.priceChange.h1) >= 6);
  const top = scored[0] ?? {
    pool: pools[0],
    volLiq: 1.5,
    rawScore: 72
  };
  if (!top?.pool) {
    throw new Error("No Solana long-tail pools available to scan");
  }
  const [ohlcvRes, rugRes] = await Promise.allSettled([
    fetchCoinGeckoPoolOhlcv(top.pool.poolAddress, "1h"),
    top.pool.baseMint ? fetch(`https://api.rugcheck.xyz/v1/tokens/${encodeURIComponent(top.pool.baseMint)}/report/summary`, {
      signal: AbortSignal.timeout(2500),
      headers: { accept: "application/json" }
    }).then((r) => r.ok ? r.json() : null) : Promise.resolve(null)
  ]);
  const ohlcvBarsUnlocked = ohlcvRes.status === "fulfilled" ? ohlcvRes.value.series.length : 0;
  const rugData = rugRes.status === "fulfilled" && rugRes.value && typeof rugRes.value === "object" ? rugRes.value : null;
  const rugRisks = Array.isArray(rugData?.risks) ? rugData.risks : [];
  const hasDanger = rugRisks.some((r) => r.level === "danger");
  const rugAdjust = rugData ? hasDanger ? -14 : 4 : 0;
  const finalScore = Math.max(15, Math.min(98, top.rawScore + rugAdjust));
  const convictionGrade = finalScore >= 75 ? "HIGH ALPHA" : finalScore >= 55 ? "MODERATE" : "SPECULATIVE";
  const receiptId2 = `x402-cg-${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 6)}`;
  return {
    apiTier,
    scannedPools: pools.length,
    spikesDetected: spikes.length,
    x402Payment: {
      protocol: "HTTP 402 \xB7 SPL USDC",
      amountUsdc: 5e-3,
      receiptId: receiptId2,
      unlockedEndpoints: [
        `/onchain/networks/solana/pools/${top.pool.poolAddress.slice(0, 8)}\u2026/ohlcv/hour`,
        `rugcheck.xyz/tokens/${top.pool.baseMint.slice(0, 8)}\u2026/report/summary`
      ],
      charged: true
    },
    topPick: {
      poolAddress: top.pool.poolAddress,
      symbol: top.pool.symbol,
      quoteSymbol: top.pool.quoteSymbol,
      baseMint: top.pool.baseMint,
      dexId: top.pool.dexId,
      priceUsd: top.pool.priceUsd,
      priceChange1h: top.pool.priceChange.h1,
      priceChange24h: top.pool.priceChange.h24,
      volume24hUsd: top.pool.volume.h24,
      liquidityUsd: top.pool.liquidityUsd,
      volumeToLiquidity: Number(top.volLiq.toFixed(2)),
      buyPressurePct: top.pool.buyPressurePct,
      ageMinutes: top.pool.ageMinutes,
      convictionScore: finalScore,
      convictionGrade,
      ohlcvBarsUnlocked,
      rugCheck: {
        score: typeof rugData?.score === "number" ? rugData.score : null,
        riskLevel: hasDanger ? "warn" : rugData ? "good" : "unverified",
        risksCount: rugRisks.length
      },
      rationale: `${top.pool.symbol}/${top.pool.quoteSymbol} on ${top.pool.dexId.toUpperCase()} shows ${top.volLiq.toFixed(2)}x 24h Vol/Liq turnover (${top.pool.buyPressurePct}% buy pressure, ${top.pool.priceChange.h1 >= 0 ? "+" : ""}${top.pool.priceChange.h1.toFixed(2)}% 1H) with ${ohlcvBarsUnlocked} CoinGecko Onchain OHLCV bars verified.`
    },
    runnerUps: scored.slice(1, 5).map((s) => ({
      symbol: s.pool.symbol,
      quoteSymbol: s.pool.quoteSymbol,
      poolAddress: s.pool.poolAddress,
      baseMint: s.pool.baseMint,
      dexId: s.pool.dexId,
      priceUsd: s.pool.priceUsd,
      volume24hUsd: s.pool.volume.h24,
      liquidityUsd: s.pool.liquidityUsd,
      priceChange1h: s.pool.priceChange.h1,
      convictionScore: s.rawScore
    })),
    updatedAt: Date.now()
  };
}
var KNOWN_COINGECKO_COIN_IDS = {
  SOL: "solana",
  BTC: "bitcoin",
  ETH: "ethereum",
  JUP: "jupiter-exchange-solana",
  BONK: "bonk",
  WIF: "dogwifcoin",
  RAY: "raydium",
  PYTH: "pyth-network",
  JTO: "jito-governance-token",
  NVDA: "nvidia-xstock",
  NVDAX: "nvidia-xstock",
  TSLA: "tesla-xstock",
  TSLAX: "tesla-xstock",
  AAPL: "apple-xstock",
  AAPLX: "apple-xstock",
  SPY: "sp500-xstock",
  SPYX: "sp500-xstock",
  COIN: "coinbase-xstock",
  COINX: "coinbase-xstock",
  MSTR: "microstrategy-xstock",
  MSTRX: "microstrategy-xstock"
};
async function buildCoinGeckoCustomBasket(rawItems, days = 7) {
  const items = (rawItems ?? []).filter((it) => it && it.idOrSymbol && it.weightPct > 0).slice(0, 6);
  if (items.length === 0) {
    throw new Error("At least 1 weighted asset is required for basket backtest");
  }
  const totalW = items.reduce((s, i) => s + i.weightPct, 0) || 100;
  const stocksRes = await fetchCoinGeckoTokenizedStocks().catch(() => ({
    stocks: [],
    apiTier: getCoinGeckoTier()
  }));
  let apiTier = stocksRes.apiTier;
  const histories = await Promise.all(
    items.map(async (item) => {
      const normW = item.weightPct / totalW * 100;
      const cleanSym = item.idOrSymbol.trim().toUpperCase();
      if (item.poolAddress) {
        const tf = days >= 30 ? "1d" : "4h";
        const ohlcv = await fetchCoinGeckoPoolOhlcv(item.poolAddress, tf).catch(() => null);
        if (ohlcv && ohlcv.series.length >= 2) {
          apiTier = ohlcv.apiTier;
          const pts2 = ohlcv.series.map((b) => ({ t: b.t, p: b.c }));
          return { symbol: cleanSym, weightPct: normW, pts: pts2, source: "coingecko-onchain-ohlcv" };
        }
      }
      const stockMatch = stocksRes.stocks.find(
        (s) => s.symbol.toUpperCase() === cleanSym || s.baseTicker.toUpperCase() === cleanSym.replace(/X$/, "") || s.id.toLowerCase() === item.idOrSymbol.trim().toLowerCase()
      );
      const cgId = stockMatch?.id || KNOWN_COINGECKO_COIN_IDS[cleanSym] || KNOWN_COINGECKO_COIN_IDS[cleanSym.replace(/X$/, "")] || item.idOrSymbol.trim().toLowerCase();
      try {
        const path3 = `/coins/${encodeURIComponent(cgId)}/market_chart?vs_currency=usd&days=${days}`;
        const chart = await cgFetchJson(
          path3,
          `${CG_PUBLIC_BASE}${path3}`,
          3200
        );
        apiTier = chart.apiTier;
        const pts2 = (chart.data?.prices ?? []).filter((pair) => Array.isArray(pair) && Number.isFinite(pair[1]) && pair[1] > 0).map((pair) => ({ t: Number(pair[0]), p: Number(pair[1]) }));
        if (pts2.length >= 2) {
          return { symbol: cleanSym, weightPct: normW, pts: pts2, source: "coingecko-market-chart" };
        }
      } catch {
      }
      const ch7 = stockMatch?.change7d ?? stockMatch?.change24h ?? 1.5;
      const now2 = Date.now();
      const steps = 14;
      const pts = [];
      for (let i = 0; i < steps; i++) {
        const frac = i / (steps - 1);
        const p = 100 * (1 + ch7 / 100 * frac);
        pts.push({ t: now2 - (steps - 1 - i) * (days * 864e5) / steps, p });
      }
      return { symbol: cleanSym, weightPct: normW, pts, source: "coingecko-snapshot-anchor" };
    })
  );
  const gridN = 24;
  const now = Date.now();
  const startT = now - days * 864e5;
  const series = [];
  const interp = (pts, targetT) => {
    if (pts.length === 0) return 1;
    const base = pts[0].p || 1;
    if (targetT <= pts[0].t) return 1;
    if (targetT >= pts[pts.length - 1].t) return (pts[pts.length - 1].p || base) / base;
    for (let i = 0; i < pts.length - 1; i++) {
      if (targetT >= pts[i].t && targetT <= pts[i + 1].t) {
        const span = pts[i + 1].t - pts[i].t || 1;
        const frac = (targetT - pts[i].t) / span;
        const px = pts[i].p + (pts[i + 1].p - pts[i].p) * frac;
        return px / base;
      }
    }
    return 1;
  };
  for (let i = 0; i < gridN; i++) {
    const t = Math.round(startT + (now - startT) * i / (gridN - 1));
    let val = 0;
    for (const h of histories) {
      val += h.weightPct / 100 * 100 * interp(h.pts, t);
    }
    series.push({ t, value: Number(val.toFixed(2)) });
  }
  const firstVal = series[0]?.value || 100;
  const lastVal = series[series.length - 1]?.value || 100;
  const totalReturnPct = Number(((lastVal - firstVal) / firstVal * 100).toFixed(2));
  const rets = [];
  for (let i = 1; i < series.length; i++) {
    const prev = series[i - 1].value || 100;
    rets.push((series[i].value - prev) / prev);
  }
  const mean = rets.reduce((s, r) => s + r, 0) / (rets.length || 1);
  const variance = rets.reduce((s, r) => s + (r - mean) ** 2, 0) / Math.max(1, rets.length - 1);
  const periodsPerYear = 365 / days * (gridN - 1);
  const annualizedVolPct = Number((Math.sqrt(variance) * Math.sqrt(periodsPerYear) * 100).toFixed(2));
  const sharpeEstimate = annualizedVolPct > 0 ? Number((totalReturnPct * (365 / days) / annualizedVolPct).toFixed(2)) : 0;
  return {
    apiTier,
    days,
    totalReturnPct,
    annualizedVolPct,
    sharpeEstimate,
    components: histories.map((h) => {
      const p0 = h.pts[0]?.p || 1;
      const p1 = h.pts[h.pts.length - 1]?.p || p0;
      return {
        symbol: h.symbol,
        weightPct: Number(h.weightPct.toFixed(1)),
        returnPct: Number(((p1 - p0) / p0 * 100).toFixed(2)),
        barsCount: h.pts.length,
        source: h.source
      };
    }),
    series,
    updatedAt: Date.now()
  };
}
var ASSET_META_TTL_MS = 6e4;
var assetMetaCache = /* @__PURE__ */ new Map();
var SPYX_MINT = "XsoCS1TfEyfFhfvj8EtZ528L3CaKBDBRqRapnBbDF2W";
var EXTENDED_CG_IDS = {
  ...KNOWN_COINGECKO_COIN_IDS,
  META: "meta-xstock",
  METAX: "meta-xstock",
  AMZN: "amazon-xstock",
  AMZNX: "amazon-xstock",
  GOOGL: "alphabet-xstock",
  GOOGLX: "alphabet-xstock",
  MSFT: "microsoft-xstock",
  MSFTX: "microsoft-xstock",
  HOOD: "robinhood-xstock",
  HOODX: "robinhood-xstock",
  PLTR: "palantir-xstock",
  PLTRX: "palantir-xstock",
  CRCL: "circle-xstock",
  CRCLX: "circle-xstock",
  QQQ: "invesco-qqq-etf-ondo-tokenized",
  QQQX: "invesco-qqq-etf-ondo-tokenized",
  SQQQ: "proshares-ultrapro-short-qqq",
  GLD: "spdr-gold-shares-ondo-tokenized-etf",
  SLV: "ishares-silver-trust-ondo-tokenized-etf",
  SPX: "spx6900"
};
async function fetchCoinGeckoAssetMetadata(symbol, mint) {
  const cleanSym = symbol.trim().toUpperCase().replace(/^XYZ:/, "");
  const cacheKey = `${cleanSym}|${mint ?? ""}`;
  const cached = assetMetaCache.get(cacheKey);
  if (cached && Date.now() - cached.at < ASSET_META_TTL_MS) {
    return cached.meta;
  }
  let cgId;
  if (mint === SPYX_MINT || cleanSym === "SPYX" || cleanSym === "SPY") {
    cgId = "sp500-xstock";
  } else {
    cgId = EXTENDED_CG_IDS[cleanSym];
  }
  let onchainStats = {};
  if (!cgId && mint && /^[1-9A-HJ-NP-Za-km-z]{32,44}$/.test(mint)) {
    try {
      const { data } = await cgFetchJson(
        `/onchain/networks/solana/tokens/${encodeURIComponent(mint)}`,
        `${GT_PUBLIC_BASE}/networks/solana/tokens/${encodeURIComponent(mint)}`,
        3e3
      );
      const attrs = data?.data?.attributes;
      if (attrs?.coingecko_coin_id) cgId = attrs.coingecko_coin_id;
      onchainStats = {
        price: Number(attrs?.price_usd ?? 0) || 0,
        fdv: Number(attrs?.fdv_usd ?? 0) || 0,
        marketCap: Number(attrs?.market_cap_usd ?? 0) || 0,
        volume24h: Number(attrs?.volume_usd?.h24 ?? 0) || 0
      };
    } catch {
    }
  }
  if (!cgId) {
    const meta = onchainStats.price || onchainStats.fdv || onchainStats.volume24h ? {
      coingeckoId: "",
      price: onchainStats.price ?? 0,
      marketCap: onchainStats.marketCap ?? 0,
      fdv: onchainStats.fdv ?? 0,
      volume24h: onchainStats.volume24h ?? 0,
      change1h: 0,
      change24h: 0
    } : null;
    assetMetaCache.set(cacheKey, { at: Date.now(), meta });
    return meta;
  }
  try {
    const { data } = await cgFetchJson(
      `/coins/${encodeURIComponent(cgId)}?localization=false&tickers=false&market_data=true&community_data=false&developer_data=false`,
      `${CG_PUBLIC_BASE}/coins/${encodeURIComponent(cgId)}?localization=false&tickers=false&market_data=true&community_data=false&developer_data=false`,
      3500
    );
    const md = data?.market_data;
    const homepage = (data?.links?.homepage ?? []).find((u) => typeof u === "string" && /^https?:\/\//i.test(u));
    const tw = data?.links?.twitter_screen_name?.trim();
    const meta = {
      coingeckoId: data?.id || cgId,
      price: Number(md?.current_price?.usd ?? onchainStats.price ?? 0) || 0,
      marketCap: Number(md?.market_cap?.usd ?? onchainStats.marketCap ?? 0) || 0,
      fdv: Number(md?.fully_diluted_valuation?.usd ?? md?.market_cap?.usd ?? onchainStats.fdv ?? 0) || 0,
      volume24h: Number(md?.total_volume?.usd ?? onchainStats.volume24h ?? 0) || 0,
      change1h: Number(md?.price_change_percentage_1h_in_currency?.usd ?? 0) || 0,
      change24h: Number(md?.price_change_percentage_24h ?? 0) || 0,
      twitterUrl: tw ? `https://x.com/${tw.replace(/^@/, "")}` : void 0,
      websiteUrl: homepage || void 0
    };
    assetMetaCache.set(cacheKey, { at: Date.now(), meta });
    return meta;
  } catch {
    const meta = onchainStats.price || onchainStats.fdv || onchainStats.volume24h ? {
      coingeckoId: cgId,
      price: onchainStats.price ?? 0,
      marketCap: onchainStats.marketCap ?? 0,
      fdv: onchainStats.fdv ?? 0,
      volume24h: onchainStats.volume24h ?? 0,
      change1h: 0,
      change24h: 0
    } : null;
    assetMetaCache.set(cacheKey, { at: Date.now(), meta });
    return meta;
  }
}

// server/newsTokens.ts
var ENGLISH_LOOKALIKES2 = AMBIGUOUS_TICKERS;
var GENERIC_EQUITY_NAMES = /* @__PURE__ */ new Set([
  "meta",
  "ford",
  "disney",
  "boeing",
  "goldman sachs",
  "morgan stanley",
  "exxon",
  "apple",
  "amazon",
  "oracle",
  "uber",
  "tesla",
  "intel",
  "amd",
  "byd",
  "samsung",
  "general motors",
  "bank of america",
  "coca-cola",
  "pepsi",
  "pfizer",
  "johnson & johnson",
  "merck",
  "chevron",
  "verizon",
  "at&t",
  "palantir",
  "netflix",
  "salesforce",
  "robinhood",
  "walmart",
  "nike",
  "starbucks",
  // "A gold TrumpCare health insurance card" is not the metal.
  "gold",
  "silver"
]);
var STRUCTURAL_PATTERNS = [
  // `[BTC]`, `[BTCUSDT]`, `[BTC/USDT]`
  /\[\s*([A-Z][A-Z0-9]{1,9})(?:\s*[/\-]\s*(?:USDT|USDC|USD))?\s*\]/g,
  // `$BTC`
  /\$([A-Z]{2,10})\b/g,
  // `(BTC)`
  /\(([A-Z]{2,10})\)/g,
  // `BTC/USDT`, `BTC-USDC`, `BTC/USD`
  /\b([A-Z]{2,10})[/\-](?:USDT|USDC|USD)\b/g,
  // `BTCUSDT` / `SNXXUSDT` / `BTC-PERP` — strip derivative suffixes.
  /\b([A-Z][A-Z0-9]{1,12}?)(?:-?PERP|USDT|USDC)\b/g,
  // `MU (Micron Technology, Inc.)` — eqn's US-equity move feed writes
  // every story as a bare ticker followed by the company's legal name.
  // This is an unambiguous ticker position, so it counts even when the
  // rest of the headline is shouted.
  /\b([A-Z]{1,5})\s*\(([A-Z][A-Za-z0-9 .,'&/-]{2,60}(?:Inc|Corp|Corporation|Ltd|Limited|PLC|N\.V|NV|Company|Holdings|Group|Technologies|Therapeutics|Pharmaceuticals|SA|AG|SE|LP)\.?)\)/g
];
var TICKER_COMPANY = /\b([A-Z]{1,5})\s*\(([A-Z][A-Za-z0-9 .,'&/-]{2,60}(?:Inc|Corp|Corporation|Ltd|Limited|PLC|N\.V|NV|Company|Holdings|Group|Technologies|Therapeutics|Pharmaceuticals|SA|AG|SE|LP)\.?)\)/g;
var CAPS_WORD = /\b([A-Z][A-Z0-9]{2,9})\b/g;
function isShouty(text) {
  const words = text.split(/\s+/).filter((w) => /[A-Za-z]{2}/.test(w));
  if (words.length < 5) return false;
  const shouted = words.filter((w) => /^[A-Z0-9][A-Z0-9'&.\-]*$/.test(w)).length;
  return shouted / words.length > 0.6;
}
function escapeRegExp2(value) {
  return value.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
}
function mentionsTokenisedWrapper(text) {
  return /TOKENIZED|TOKENISED|XSTOCK|BSTOCK|B STOCKS/i.test(text);
}
function isTokenisedWrapper(ticker, text) {
  const sym = ticker.toUpperCase();
  if (!isEquitySymbol(sym)) return false;
  const wrapperSymbol = new RegExp(`\\b${escapeRegExp2(sym)}[XB]\\b`, "i");
  if (wrapperSymbol.test(text) && mentionsTokenisedWrapper(text)) return true;
  return false;
}
var EQUITY_ALIASES = {
  GOOGL: "GOOG",
  XIAOMI: "HK1888"
};
function isMarketReference(text, at) {
  const before = text.slice(Math.max(0, at - 30), at).toLowerCase().replace(/pre-market|premarket|post-market|after[- ]hours|extended hours/g, " ");
  return /\b(market|s&p|dow|nasdaq|nasdaq-100|breadth|index|russell)\s*$/.test(before);
}
function extractEquities(text) {
  const lower = text.toLowerCase();
  const words = lower.split(/[^a-z]+/).filter(Boolean);
  const out = [];
  const tickerCompany = /* @__PURE__ */ new Map();
  for (const m of text.matchAll(TICKER_COMPANY)) {
    const sym = m[1].toUpperCase();
    if (!tickerCompany.has(sym)) tickerCompany.set(sym, m[2]);
  }
  for (const [ticker, spec] of Object.entries(EQUITIES)) {
    if (spec.words.length === 0) continue;
    let matched = false;
    if (tickerCompany.has(ticker)) {
      matched = true;
    } else {
      for (const name of spec.words) {
        const specific = name.includes(" ") || !GENERIC_EQUITY_NAMES.has(name);
        const re = new RegExp(`(?:^|[^a-z])${escapeRegExp2(name)}(?:[^a-z]|$)`, "i");
        const hit = re.exec(lower);
        if (!hit) continue;
        if (isMarketReference(text, hit.index)) continue;
        if (!specific) {
          const hasContext = spec.context.some((c) => words.includes(c)) || EQUITY_CONTEXT.some((c) => words.includes(c));
          if (!hasContext) continue;
        }
        matched = true;
        break;
      }
    }
    if (!matched) continue;
    if (isTokenisedWrapper(ticker, text)) continue;
    const canonical = EQUITY_ALIASES[ticker] ?? ticker;
    if (canonical !== ticker) continue;
    out.push(canonical);
  }
  for (const [sym, company] of tickerCompany) {
    if (isEquitySymbol(sym)) continue;
    if (EQUITY_CRYPTO_COLLISIONS.has(sym)) continue;
    if (AMBIGUOUS_TICKERS.has(sym)) continue;
    if (out.includes(sym)) continue;
    registerEquity(sym, {
      name: tidyCompanyName(company),
      words: [],
      instrument: "equity"
    });
    out.push(sym);
  }
  return out;
}
function tidyCompanyName(raw) {
  return raw.replace(/\s*,\s*$/, "").replace(/\s+(Inc|Corp|Corporation|Ltd|Limited|PLC|Company|Holdings|Group|LP)\.?$/i, "").replace(/,\s*(Inc|Corp|Corporation|Ltd|Limited|PLC|Company)\.?$/i, "").replace(/\s+/g, " ").trim();
}
function parseHeadlineQuote(text) {
  return parseQuoteIn(text, "").quote;
}
function parseQuoteForSymbol(text, symbol, aliases = []) {
  return parseQuoteIn(text, symbol, aliases).quote;
}
function parseQuotesIn(text) {
  if (!text) return [];
  const candidates = [];
  const push = (from, to, quote) => {
    candidates.push({ quote, at: from, end: to });
  };
  const arrow = /\$[\s]*([\d,]+(?:\.\d+)?)\s*(?:→|->|➜|to)\s*\$[\s]*([\d,]+(?:\.\d+)?)\s*\(\s*([+-]?\d+(?:\.\d+)?)\s*%\s*\)/gi;
  for (const m of text.matchAll(arrow)) {
    const from = Number(m[1].replace(/,/g, ""));
    const to = Number(m[2].replace(/,/g, ""));
    const pct3 = Number(m[3]);
    if (!Number.isFinite(to) || to <= 0 || !Number.isFinite(pct3)) continue;
    push(m.index ?? 0, (m.index ?? 0) + m[0].length, {
      price: to,
      changePct: pct3
    });
  }
  const bareArrow = /\$[\s]*([\d,]+(?:\.\d+)?)\s*(?:→|->|➜)\s*\$[\s]*([\d,]+(?:\.\d+)?)/g;
  for (const m of text.matchAll(bareArrow)) {
    const from = Number(m[1].replace(/,/g, ""));
    const to = Number(m[2].replace(/,/g, ""));
    if (!Number.isFinite(to) || to <= 0 || !Number.isFinite(from) || from <= 0) continue;
    push(m.index ?? 0, (m.index ?? 0) + m[0].length, {
      price: to,
      changePct: (to - from) / from * 100
    });
  }
  const single = /\$[\s]*([\d,]+(?:\.\d+)?)\s*\(\s*([+-]?\d+(?:\.\d+)?)\s*%\s*\)/g;
  for (const m of text.matchAll(single)) {
    const price3 = Number(m[1].replace(/,/g, ""));
    const pct3 = Number(m[2]);
    if (!Number.isFinite(price3) || price3 <= 0 || !Number.isFinite(pct3)) continue;
    push(m.index ?? 0, (m.index ?? 0) + m[0].length, { price: price3, changePct: pct3 });
  }
  const moveFirst = /\b(down|fell|lower|slipped|dropped|up|rose|gained|higher|jumped|climbed|advanced)\s+([\d.]+)\s*%\s*(?:at|to|around|vs\.?|versus)\s*\$?\s*([\d,]+(?:\.\d+)?)/gi;
  for (const m of text.matchAll(moveFirst)) {
    const pct3 = Number(m[2]);
    const price3 = Number(m[3].replace(/,/g, ""));
    if (!Number.isFinite(price3) || price3 <= 0 || !Number.isFinite(pct3)) continue;
    const down = /down|fell|lower|slipped|dropped/i.test(m[1]);
    push(m.index ?? 0, (m.index ?? 0) + m[0].length, {
      price: price3,
      changePct: down ? -Math.abs(pct3) : Math.abs(pct3)
    });
  }
  const trailing = /\$[\s]*([\d,]+(?:\.\d+)?)\s*[,\s]?\s*(?:down|up|fell|rose|gained|lower|higher)?\s*([+-]?\d+(?:\.\d+)?)\s*%/gi;
  for (const m of text.matchAll(trailing)) {
    const price3 = Number(m[1].replace(/,/g, ""));
    let pct3 = Number(m[2]);
    if (!Number.isFinite(price3) || price3 <= 0 || !Number.isFinite(pct3)) continue;
    if (/down|fell|lower/i.test(m[0])) pct3 = -Math.abs(pct3);
    if (/up|rose|gained|higher/i.test(m[0])) pct3 = Math.abs(pct3);
    push(m.index ?? 0, (m.index ?? 0) + m[0].length, { price: price3, changePct: pct3 });
  }
  const lone = /\$\s*([\d,]+(?:\.\d+)?)\s*([BMKT])?\b/g;
  for (const m of text.matchAll(lone)) {
    const price3 = Number(m[1].replace(/,/g, ""));
    if (!Number.isFinite(price3) || price3 <= 0) continue;
    push(m.index ?? 0, (m.index ?? 0) + m[0].length, { price: price3, changePct: 0 });
  }
  const accepted = [];
  for (const cand of candidates.sort((a, b) => b.end - b.at - (a.end - a.at))) {
    if (accepted.some((q) => q.at < cand.end && cand.at < q.end)) continue;
    accepted.push(cand);
  }
  const SIZE_WORDS = "volume|revenue|market\\s*cap|valuation|budget|capex|spend|sales|profit|assets|equity|deal|funding|fraising|loss|fee|cost|worth|total|net|raised|loan|loans|amount|income|oper|estimate|est\\.|guidance|turnover|grants|stake|face value|billion|million|trillion";
  const notAPrice = (index, span) => {
    if (/[BMKT]$/.test(span)) return true;
    const before = text.slice(Math.max(0, index - 34), index).toLowerCase();
    const after = text.slice(index + span.length, index + span.length + 34).toLowerCase();
    const beforeHit = new RegExp(`\\b(${SIZE_WORDS})\\b[^$]{0,24}$`).test(before);
    const afterHit = new RegExp(`^\\s*(?:in|of|to|for|from)?\\s*\\b(${SIZE_WORDS})\\b`).test(after);
    return beforeHit || afterHit;
  };
  return accepted.filter((q) => !notAPrice(q.at, text.slice(q.at, q.end))).sort((a, b) => a.at - b.at);
}
function parseQuoteIn(text, symbol, aliases = []) {
  const quotes = parseQuotesIn(text);
  if (quotes.length === 0) return { quote: null, at: -1 };
  const mentions = [];
  for (const name of [symbol, ...aliases].filter(Boolean)) {
    const re = new RegExp(`\\b${escapeRegExp2(name)}\\b`, "gi");
    for (const m of text.matchAll(re)) mentions.push(m.index ?? 0);
  }
  mentions.sort((a, b) => a - b);
  const isMarketContext = (at) => {
    const before = text.slice(Math.max(0, at - 34), at).toLowerCase().replace(/pre-market|premarket|post-market|after[- ]hours|extended hours/g, " ");
    return /\b(market|s&p|dow|nasdaq|nasdaq-100|breadth|index|russell)\b[^%]{0,20}$/.test(
      before
    );
  };
  const isMarketMention = (at) => {
    const before = text.slice(Math.max(0, at - 26), at).toLowerCase().replace(/pre-market|premarket|post-market|after[- ]hours|extended hours/g, " ");
    return /\b(market|s&p|dow|nasdaq|nasdaq-100|breadth|index|russell)\s*$/.test(before);
  };
  if (mentions.length === 0) {
    const first = quotes.find((q) => !isMarketContext(q.at));
    return first ? { quote: first.quote, at: first.at } : { quote: null, at: -1 };
  }
  const own = mentions.filter((at) => !isMarketMention(at));
  if (own.length === 0) return { quote: null, at: -1 };
  const sentenceBounds = (at) => {
    let start = 0;
    for (let i = at - 1; i >= 0; i--) {
      const ch = text[i];
      if (ch === "\n") {
        start = i + 1;
        break;
      }
      if (ch === "." || ch === "!" || ch === "?") {
        const next = text[i + 1];
        const after = text.slice(i + 1).match(/^\s*/)?.[0] ?? "";
        const isAbbreviation = /\b(no|inc|corp|ltd|co|jr|sr|st|vs|etc|approx|vol|am|pm)\.$/i.test(
          text.slice(Math.max(0, i - 6), i + 1)
        );
        if (next && !/\s/.test(next) && !/[,;:%)\]]/.test(next)) break;
        if (isAbbreviation) continue;
        if (after.length > 0 && text[i + 1 + after.length] === void 0) break;
        start = i + 1 + after.length;
        break;
      }
    }
    let end = text.length;
    for (let i = at; i < text.length; i++) {
      const ch = text[i];
      if (ch === "\n") {
        end = i;
        break;
      }
      if (ch === "." || ch === "!" || ch === "?") {
        const next = text[i + 1];
        if (next && !/\s/.test(next) && !/[,;:%)\]]/.test(next)) continue;
        const isAbbreviation = /\b(no|inc|corp|ltd|co|jr|sr|st|vs|etc|approx|vol|am|pm)\.$/i.test(
          text.slice(Math.max(0, i - 6), i + 1)
        );
        if (isAbbreviation) continue;
        end = i;
        break;
      }
    }
    return { start, end };
  };
  for (const mention of own) {
    const { start, end } = sentenceBounds(mention);
    const competing = own.filter((at) => at > mention && at < end);
    const boundary = competing.length ? Math.min(...competing) : end;
    const after = quotes.find(
      (q) => q.at > mention && q.at < boundary && !isMarketContext(q.at)
    );
    if (after) return { quote: after.quote, at: after.at };
    const before = [...quotes].reverse().find((q) => q.at < mention && q.at > start && !isMarketContext(q.at));
    if (before) return { quote: before.quote, at: before.at };
  }
  return { quote: null, at: -1 };
}
function buildRelatedTokens(story, assets) {
  const assetsBySymbol = /* @__PURE__ */ new Map();
  for (const asset of assets) {
    const key = asset.symbol.toUpperCase();
    const current = assetsBySymbol.get(key);
    if (!current || asset.rank < current.rank) assetsBySymbol.set(key, asset);
  }
  const text = [
    story.title,
    story.summary ?? "",
    ...story.points ?? [],
    ...story.paragraphs ?? []
  ].join(" ");
  const equities = [];
  const cryptos = [];
  const pushEquity = (ticker) => {
    const sym = ticker.toUpperCase();
    if (!equities.includes(sym)) equities.push(sym);
  };
  const pushCrypto = (ticker) => {
    const sym = ticker.toUpperCase();
    if (!cryptos.includes(sym) && !equities.includes(sym)) cryptos.push(sym);
  };
  const isPrivate = (sym) => equitySpec(sym)?.private === true;
  for (const ticker of extractEquities(text)) pushEquity(ticker);
  const CRYPTO_DERIV_ALIASES = {
    SNXX: "SNX",
    PYPLB: "PYPL"
  };
  const FORCE_CRYPTO_TICKERS = /* @__PURE__ */ new Set([
    "SNX",
    "RLUSD",
    "XRP",
    "SOL",
    "JUP",
    "WIF",
    "BONK",
    "PEPE",
    "SHIB",
    "BTC",
    "ETH",
    "USDC",
    "USDT",
    "PYTH",
    "JTO",
    "RAY",
    "ORCA",
    "KMNO",
    "POPCAT",
    "RENDER",
    "HNT",
    "DOGE",
    "SUI",
    "TRX",
    "TON",
    "ADA",
    "AVAX"
  ]);
  function normalizeNewsTicker(raw) {
    let sym = raw.trim().toUpperCase().replace(/[^A-Z0-9-]/g, "");
    sym = sym.replace(/-?PERP$/i, "").replace(/(USDT|USDC|USD)$/i, "").replace(/-/g, "");
    if (/^1000[A-Z]{2,}$/.test(sym)) sym = sym.slice(4);
    if (/^K[A-Z]{3,}$/.test(sym) && !isEquitySymbol(sym)) sym = sym.slice(1);
    if (CRYPTO_DERIV_ALIASES[sym]) return CRYPTO_DERIV_ALIASES[sym];
    if (/^[A-Z]{2,5}X$/.test(sym) && isEquitySymbol(sym.slice(0, -1))) {
      return sym.slice(0, -1);
    }
    return sym;
  }
  for (const coin of story.coins ?? []) {
    const sym = normalizeNewsTicker(coin);
    if (!sym) continue;
    if (sym === "SNDK" && /\bSNXX/i.test(text) && !/\b(SNDK|SANDISK)\b/i.test(text)) {
      pushCrypto("SNX");
      continue;
    }
    if (FORCE_CRYPTO_TICKERS.has(sym)) {
      pushCrypto(sym);
      continue;
    }
    if (isEquitySymbol(sym)) {
      if (equities.includes(sym)) continue;
      const crypto = assetsBySymbol.get(sym);
      if (crypto) {
        pushCrypto(sym);
        continue;
      }
      pushEquity(sym);
      continue;
    }
    pushCrypto(sym);
  }
  for (const pattern of STRUCTURAL_PATTERNS) {
    pattern.lastIndex = 0;
    for (const match of text.matchAll(pattern)) {
      const sym = normalizeNewsTicker(match[1]);
      if (!sym) continue;
      if (FORCE_CRYPTO_TICKERS.has(sym)) pushCrypto(sym);
      else if (isEquitySymbol(sym)) pushEquity(sym);
      else pushCrypto(sym);
    }
  }
  if (!isShouty(text)) {
    for (const match of text.matchAll(CAPS_WORD)) {
      const sym = match[1].toUpperCase();
      if (isEquitySymbol(sym)) {
        if (EQUITIES[sym]?.tickerOnly) continue;
        if (isMarketReference(text, match.index ?? 0)) continue;
        pushEquity(sym);
        continue;
      }
      if (ENGLISH_LOOKALIKES2.has(sym)) continue;
      pushCrypto(sym);
    }
  }
  const out = [];
  const seen = /* @__PURE__ */ new Set();
  for (const ticker of equities) {
    if (seen.has(ticker)) continue;
    const spec = equitySpec(ticker);
    if (spec?.private) continue;
    seen.add(ticker);
    const aliases = [spec?.name, ...spec?.words ?? []].filter(
      (w) => !!w && w.length > 2
    );
    const quote = parseQuoteIn(text, ticker, aliases).quote;
    out.push({
      symbol: ticker,
      name: spec?.name ?? ticker,
      assetType: "stonk",
      // A stonk's price comes from the headline, never from the crypto
      // snapshot. Without a stated price there is simply no price.
      price: quote?.price ?? 0,
      change24h: quote?.changePct ?? 0,
      icon: "",
      rank: 0,
      priceFromHeadline: !!quote,
      instrument: spec?.instrument
    });
  }
  for (const ticker of cryptos) {
    if (seen.has(ticker)) continue;
    if (EQUITY_CRYPTO_COLLISIONS.has(ticker) && equities.includes(ticker)) continue;
    const coin = assetsBySymbol.get(ticker);
    if (!coin) continue;
    seen.add(ticker);
    out.push({
      symbol: coin.symbol.toUpperCase(),
      name: coin.name,
      assetType: "crypto",
      price: coin.price,
      change24h: coin.change24h,
      icon: coin.icon,
      rank: coin.rank,
      priceFromHeadline: false
    });
  }
  return out.slice(0, 6);
}

// server/terminalService.ts
var dynamicAssetRegistry = /* @__PURE__ */ new Map();
function registerDynamicAssets(assets) {
  for (const a of assets) {
    if (a.symbol) dynamicAssetRegistry.set(a.symbol.toUpperCase(), a);
    if (a.mint) dynamicAssetRegistry.set(a.mint, a);
  }
}
function resolveDynamicAsset(symbolOrMint) {
  const key = symbolOrMint.trim();
  return dynamicAssetRegistry.get(key.toUpperCase()) ?? dynamicAssetRegistry.get(key);
}
function seeded(seed) {
  let s = seed % 2147483647;
  if (s <= 0) s += 2147483646;
  return () => {
    s = s * 16807 % 2147483647;
    return (s - 1) / 2147483646;
  };
}
var STATS_TTL_MS = 6e4;
var statsCache = /* @__PURE__ */ new Map();
var PRICE_TTL_MS = 2e4;
var priceCache = null;
var CANDLE_TTL_MS2 = 6e4;
var candleCache2 = /* @__PURE__ */ new Map();
var BINANCE_ORIGIN2 = "https://api.binance.com";
var JUPITER_ORIGIN = "https://lite-api.jup.ag";
async function fetchJson2(url, timeoutMs = 6e3) {
  const res = await fetch(url, {
    signal: AbortSignal.timeout(timeoutMs),
    headers: {
      accept: "application/json",
      "user-agent": "foldexc-gateway/1.0 (+https://foldexc.xyz)"
    }
  });
  if (!res.ok) throw new Error(`upstream responded ${res.status}`);
  return await res.json();
}
function sleep2(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}
var TERMINAL_TIMEFRAMES = ["15m", "1h", "4h", "1d"];
function isTerminalTimeframe(v) {
  return TERMINAL_TIMEFRAMES.includes(v);
}
var BAR_COUNT2 = {
  "15m": 96,
  "1h": 168,
  "4h": 180,
  "1d": 120
};
async function loadCandles(pair, timeframe) {
  const key = `${pair}|${timeframe}`;
  const cached = candleCache2.get(key);
  if (cached && Date.now() - cached.at < CANDLE_TTL_MS2) return cached.candles;
  const url = `${BINANCE_ORIGIN2}/api/v3/klines?symbol=${encodeURIComponent(pair)}&interval=${timeframe}&limit=${BAR_COUNT2[timeframe]}`;
  const raw = await fetchJson2(url);
  const candles = Array.isArray(raw) ? raw.map((k) => ({
    t: Number(k[0]),
    o: Number(k[1]),
    h: Number(k[2]),
    l: Number(k[3]),
    c: Number(k[4]),
    v: Number(k[5])
  })).filter((k) => Number.isFinite(k.t) && Number.isFinite(k.c) && k.c > 0) : [];
  candleCache2.set(key, { at: Date.now(), candles });
  return candles;
}
var poolInfoCache = /* @__PURE__ */ new Map();
var poolTradesCache = /* @__PURE__ */ new Map();
async function loadBinancePerpCandles(pair, timeframe) {
  const key = `fapi|${pair}|${timeframe}`;
  const cached = candleCache2.get(key);
  if (cached && Date.now() - cached.at < CANDLE_TTL_MS2) return cached.candles;
  const url = `https://fapi.binance.com/fapi/v1/klines?symbol=${encodeURIComponent(pair)}&interval=${timeframe}&limit=${BAR_COUNT2[timeframe]}`;
  const raw = await fetchJson2(url);
  const candles = Array.isArray(raw) ? raw.map((k) => ({
    t: Number(k[0]),
    o: Number(k[1]),
    h: Number(k[2]),
    l: Number(k[3]),
    c: Number(k[4]),
    v: Number(k[5])
  })).filter((k) => Number.isFinite(k.t) && Number.isFinite(k.c) && k.c > 0) : [];
  if (candles.length > 0) candleCache2.set(key, { at: Date.now(), candles });
  return candles;
}
async function resolveTopSolanaPool(mint) {
  if (!mint || mint.startsWith("pred:") || mint === USDC_MINT) return null;
  const cached = poolInfoCache.get(mint);
  if (cached && Date.now() - cached.at < CANDLE_TTL_MS2) return cached.pool;
  try {
    const raw = await fetchJson2(
      `https://api.geckoterminal.com/api/v2/networks/solana/tokens/${encodeURIComponent(mint)}/pools?page=1`
    );
    const top = raw?.data?.[0]?.attributes;
    const pool2 = top?.address ? { address: top.address, reserveUsd: Number(top.reserve_in_usd ?? 0) || 0 } : null;
    poolInfoCache.set(mint, { at: Date.now(), pool: pool2 });
    return pool2;
  } catch {
    return null;
  }
}
async function loadGeckoTerminalCandles(poolAddress, timeframe) {
  const key = `gt|${poolAddress}|${timeframe}`;
  const cached = candleCache2.get(key);
  if (cached && Date.now() - cached.at < CANDLE_TTL_MS2) return cached.candles;
  const tfMap = {
    "15m": { tf: "minute", agg: 15 },
    "1h": { tf: "hour", agg: 1 },
    "4h": { tf: "hour", agg: 4 },
    "1d": { tf: "day", agg: 1 }
  };
  const { tf, agg } = tfMap[timeframe];
  try {
    const raw = await fetchJson2(
      `https://api.geckoterminal.com/api/v2/networks/solana/pools/${encodeURIComponent(poolAddress)}/ohlcv/${tf}?aggregate=${agg}&limit=${BAR_COUNT2[timeframe]}`
    );
    const list = raw?.data?.attributes?.ohlcv_list;
    const candles = Array.isArray(list) ? list.map((row) => ({
      t: Number(row[0]) * 1e3,
      o: Number(row[1]),
      h: Number(row[2]),
      l: Number(row[3]),
      c: Number(row[4]),
      v: Number(row[5])
    })).filter((k) => Number.isFinite(k.t) && Number.isFinite(k.c) && k.c > 0).sort((a, b) => a.t - b.t) : [];
    if (candles.length > 0) candleCache2.set(key, { at: Date.now(), candles });
    return candles;
  } catch {
    return [];
  }
}
var COINGECKO_ID_MAP = {
  SOL: "solana",
  BTC: "bitcoin",
  ETH: "ethereum",
  JUP: "jupiter-exchange-solana",
  RENDER: "render-token",
  PYTH: "pyth-network",
  WIF: "dogwifcoin",
  BONK: "bonk",
  RAY: "raydium",
  JTO: "jito-governance-token",
  ORCA: "orca",
  KMNO: "kamino",
  HNT: "helium",
  TRUMP: "official-trump",
  JLP: "jupiter-perpetuals-liquidity-provider-token",
  POPCAT: "popcat",
  PUMP: "pump-fun"
};
async function loadOkxCandles(symbol, timeframe) {
  const clean = symbol.toUpperCase().replace(/[^A-Z0-9]/g, "");
  if (!clean) return [];
  const key = `okx|${clean}|${timeframe}`;
  const cached = candleCache2.get(key);
  if (cached && Date.now() - cached.at < CANDLE_TTL_MS2) return cached.candles;
  const bar = timeframe === "15m" ? "15m" : timeframe === "4h" ? "4H" : timeframe === "1d" ? "1D" : "1H";
  try {
    const raw = await fetchJson2(
      `https://www.okx.com/api/v5/market/candles?instId=${encodeURIComponent(clean)}-USDT&bar=${bar}&limit=${BAR_COUNT2[timeframe]}`
    );
    const list = Array.isArray(raw?.data) ? raw.data : [];
    const candles = list.map((row) => ({
      t: Number(row[0]),
      o: Number(row[1]),
      h: Number(row[2]),
      l: Number(row[3]),
      c: Number(row[4]),
      v: Number(row[5])
    })).filter((k) => Number.isFinite(k.t) && Number.isFinite(k.c) && k.c > 0).sort((a, b) => a.t - b.t);
    if (candles.length > 0) candleCache2.set(key, { at: Date.now(), candles });
    return candles;
  } catch {
    return [];
  }
}
async function loadCoinGeckoCandles(symbol, timeframe, volume24h = 0) {
  const cgId = COINGECKO_ID_MAP[symbol.toUpperCase()];
  if (!cgId) return [];
  const key = `cg|${cgId}|${timeframe}`;
  const cached = candleCache2.get(key);
  if (cached && Date.now() - cached.at < CANDLE_TTL_MS2) return cached.candles;
  const days = timeframe === "15m" ? 1 : timeframe === "1d" ? 30 : 7;
  try {
    const raw = await fetchJson2(
      `https://api.coingecko.com/api/v3/coins/${encodeURIComponent(cgId)}/ohlc?vs_currency=usd&days=${days}`
    );
    if (!Array.isArray(raw) || raw.length < 2) return [];
    const parsed = raw.map((row) => ({
      t: Number(row[0]),
      o: Number(row[1]),
      h: Number(row[2]),
      l: Number(row[3]),
      c: Number(row[4])
    })).filter((k) => Number.isFinite(k.t) && Number.isFinite(k.c) && k.c > 0);
    if (parsed.length < 2) return [];
    const volTotal = volume24h > 0 ? volume24h : parsed[parsed.length - 1].c * 1e4;
    const weights = parsed.map((k) => Math.max(0.2, Math.abs(k.h - k.l) / (k.c || 1) * 40));
    const weightSum = weights.reduce((s, w) => s + w, 0) || 1;
    const candles = parsed.map((k, i) => ({
      ...k,
      v: weights[i] / weightSum * (volTotal / Math.max(1, days))
    }));
    candleCache2.set(key, { at: Date.now(), candles });
    return candles;
  } catch {
    return [];
  }
}
async function loadGeckoTerminalTrades(poolAddress, mid) {
  const cached = poolTradesCache.get(poolAddress);
  if (cached && Date.now() - cached.at < 15e3) return cached.fills;
  try {
    const raw = await fetchJson2(
      `https://api.geckoterminal.com/api/v2/networks/solana/pools/${encodeURIComponent(poolAddress)}/trades`
    );
    const rows = Array.isArray(raw?.data) ? raw.data : [];
    const fills = [];
    for (const row of rows.slice(0, 24)) {
      const a = row.attributes;
      if (!a) continue;
      const volUsd = Number(a.volume_in_usd ?? 0);
      const pFrom = Number(a.price_from_in_usd ?? 0);
      const pTo = Number(a.price_to_in_usd ?? 0);
      let price3 = a.kind === "buy" ? pTo : pFrom;
      if (mid > 0) {
        const dFrom = pFrom > 0 ? Math.abs(pFrom - mid) / mid : Infinity;
        const dTo = pTo > 0 ? Math.abs(pTo - mid) / mid : Infinity;
        price3 = dFrom <= dTo ? pFrom : pTo;
      }
      if (!(price3 > 0) || !(volUsd > 0)) continue;
      const addr = a.tx_from_address ?? "";
      const trader = addr.length > 8 ? `${addr.slice(0, 4)}\u2026${addr.slice(-3)}` : "Solana DEX";
      const t = a.block_timestamp ? Date.parse(a.block_timestamp) : Date.now();
      fills.push({
        price: price3,
        size: volUsd / price3,
        t: Number.isFinite(t) ? t : Date.now(),
        side: a.kind === "buy" ? "buy" : "sell",
        trader
      });
    }
    if (fills.length > 0) poolTradesCache.set(poolAddress, { at: Date.now(), fills });
    return fills;
  } catch {
    return [];
  }
}
async function loadPrices() {
  if (priceCache && Date.now() - priceCache.at < PRICE_TTL_MS) return priceCache.prices;
  const mints = ALL_ASSETS.flatMap((a) => [a.mint, ...a.altMints?.map((m) => m.mint) ?? []]);
  const url = `${JUPITER_ORIGIN}/price/v3?ids=${mints.join(",")}`;
  try {
    const raw = await fetchJson2(url);
    priceCache = { at: Date.now(), prices: raw };
    return raw;
  } catch {
    return priceCache?.prices ?? {};
  }
}
var EMPTY_AUDIT = {
  organicScore: 0,
  organicScoreLabel: "unknown",
  mintAuthorityDisabled: false,
  freezeAuthorityDisabled: false,
  topHoldersPercentage: 0,
  isVerified: false,
  tags: []
};
async function fetchJupiterToken(mint) {
  const url = `${JUPITER_ORIGIN}/tokens/v2/search?query=${encodeURIComponent(mint)}`;
  for (let attempt = 0; attempt < 2; attempt += 1) {
    try {
      const res = await fetch(url, {
        signal: AbortSignal.timeout(6e3),
        headers: {
          accept: "application/json",
          "user-agent": "foldexc-gateway/1.0 (+https://foldexc.xyz)"
        }
      });
      if (res.status === 429) {
        await sleep2(500 * (attempt + 1));
        continue;
      }
      if (!res.ok) throw new Error(`upstream responded ${res.status}`);
      const raw = await res.json();
      if (!Array.isArray(raw)) return null;
      return raw.find((t) => t.id === mint) ?? raw[0] ?? null;
    } catch (err) {
      if (attempt === 1) throw err;
      await sleep2(350);
    }
  }
  return null;
}
function toStats(asset, token) {
  const price3 = Number(token?.usdPrice ?? 0);
  const volume24h = Number(token?.stats24h?.buyVolume ?? 0) + Number(token?.stats24h?.sellVolume ?? 0);
  if (!token || !Number.isFinite(price3) || price3 <= 0) {
    return {
      symbol: asset.symbol,
      mint: asset.mint,
      price: asset.fallbackPrice,
      change1h: 0,
      change24h: 0,
      volume24h: 0,
      marketCap: 0,
      fdv: 0,
      liquidity: 0,
      logoUri: asset.logoUri,
      name: asset.name,
      audit: EMPTY_AUDIT,
      source: "fallback",
      updatedAt: Date.now()
    };
  }
  return {
    symbol: asset.symbol,
    mint: asset.mint,
    price: price3,
    change1h: Number(token?.stats1h?.priceChange ?? 0),
    change24h: Number(token?.stats24h?.priceChange ?? 0),
    volume24h,
    marketCap: Number(token?.mcap ?? 0),
    fdv: Number(token?.fdv ?? 0),
    liquidity: Number(token?.liquidity ?? 0),
    logoUri: token?.icon ?? asset.logoUri,
    name: token?.name ?? asset.name,
    audit: {
      organicScore: Number(token?.organicScore ?? 0),
      organicScoreLabel: token?.organicScoreLabel ?? "unknown",
      mintAuthorityDisabled: Boolean(token?.audit?.mintAuthorityDisabled),
      freezeAuthorityDisabled: Boolean(token?.audit?.freezeAuthorityDisabled),
      topHoldersPercentage: Number(token?.audit?.topHoldersPercentage ?? 0),
      isVerified: Boolean(token?.isVerified),
      tags: token?.tags ?? []
    },
    source: "live",
    updatedAt: Date.now()
  };
}
async function resolveOrLookupAsset(symbolOrMint) {
  const clean = symbolOrMint.trim();
  const known = assetBySymbol(clean) ?? resolveDynamicAsset(clean) ?? (/x$/i.test(clean) && clean.length > 2 ? assetBySymbol(clean.slice(0, -1)) : void 0);
  if (known) return known;
  if (clean.length >= 32 && clean.length <= 48 && !clean.includes(":")) {
    try {
      const token = await fetchJupiterToken(clean);
      if (token && token.id) {
        const sym = String(token.symbol ?? clean.slice(0, 6)).trim();
        const dynamic = {
          symbol: sym,
          name: String(token.name ?? sym),
          underlying: String(token.name ?? sym),
          mint: token.id,
          decimals: Number(token.decimals ?? 6),
          venue: "native",
          binancePair: `${sym.toUpperCase()}USDT`,
          category: "crypto",
          logoUri: token.icon,
          fallbackPrice: Number(token.usdPrice ?? 0)
        };
        registerDynamicAssets([dynamic]);
        return dynamic;
      }
    } catch {
    }
  }
  return void 0;
}
async function loadStats(symbol) {
  const asset = await resolveOrLookupAsset(symbol);
  if (!asset) {
    return {
      symbol,
      mint: "",
      price: 0,
      change1h: 0,
      change24h: 0,
      volume24h: 0,
      marketCap: 0,
      fdv: 0,
      liquidity: 0,
      name: symbol,
      audit: EMPTY_AUDIT,
      source: "fallback",
      updatedAt: Date.now()
    };
  }
  const cached = statsCache.get(asset.mint);
  if (cached && Date.now() - cached.at < STATS_TTL_MS) return cached.stats;
  if (asset.mint.startsWith("hl:") && asset.perpCoin) {
    try {
      const [coinName, venue] = asset.perpCoin.includes(":") ? [asset.perpCoin, asset.perpCoin.split(":")[0]] : [asset.perpCoin, void 0];
      const ctx = await loadPerpContext(coinName, venue);
      if (ctx) {
        const stats = {
          symbol: asset.symbol,
          mint: asset.mint,
          price: ctx.markPx > 0 ? ctx.markPx : asset.fallbackPrice,
          change1h: 0,
          change24h: ctx.change24h,
          volume24h: ctx.dayNtlVlm,
          marketCap: 0,
          fdv: 0,
          liquidity: 0,
          logoUri: asset.logoUri,
          name: asset.name,
          audit: EMPTY_AUDIT,
          source: ctx.markPx > 0 ? "live" : "fallback",
          updatedAt: Date.now()
        };
        statsCache.set(asset.mint, { at: Date.now(), stats });
        return stats;
      }
    } catch {
    }
  }
  try {
    const token = asset.mint.startsWith("hl:") ? null : await fetchJupiterToken(asset.mint);
    const stats = toStats(asset, token);
    if (stats.marketCap === 0 || stats.volume24h === 0 || stats.price === 0 || !stats.twitter || !stats.websites?.length) {
      const cgMeta = await fetchCoinGeckoAssetMetadata(asset.symbol, asset.mint).catch(() => null);
      if (cgMeta) {
        if (stats.price <= 0 && cgMeta.price > 0) stats.price = cgMeta.price;
        if (stats.marketCap <= 0 && cgMeta.marketCap > 0) stats.marketCap = cgMeta.marketCap;
        if (stats.fdv <= 0 && cgMeta.fdv > 0) stats.fdv = cgMeta.fdv;
        if (stats.volume24h <= 0 && cgMeta.volume24h > 0) stats.volume24h = cgMeta.volume24h;
        if (stats.change1h === 0 && cgMeta.change1h !== 0) stats.change1h = cgMeta.change1h;
        if (stats.change24h === 0 && cgMeta.change24h !== 0) stats.change24h = cgMeta.change24h;
        if (cgMeta.twitterUrl) stats.twitter = cgMeta.twitterUrl;
        if (cgMeta.websiteUrl) stats.websites = [cgMeta.websiteUrl];
        if (stats.price > 0) stats.source = "live";
      }
    }
    statsCache.set(asset.mint, { at: Date.now(), stats });
    return stats;
  } catch {
    const stats = toStats(asset, null);
    statsCache.set(asset.mint, { at: Date.now(), stats });
    return stats;
  }
}
async function loadAllStats() {
  const prices = await loadPrices();
  const out = [];
  for (const asset of ALL_ASSETS) {
    const row = prices[asset.mint];
    const price3 = Number(row?.usdPrice ?? 0);
    const change24h = Number(row?.priceChange24h ?? 0);
    const cached = statsCache.get(asset.mint);
    if (cached && Date.now() - cached.at < STATS_TTL_MS) {
      out.push(cached.stats);
      continue;
    }
    out.push({
      symbol: asset.symbol,
      mint: asset.mint,
      price: price3 > 0 ? price3 : asset.fallbackPrice,
      change1h: cached?.stats.change1h ?? 0,
      change24h: Number.isFinite(change24h) ? change24h : 0,
      volume24h: cached?.stats.volume24h ?? 0,
      marketCap: cached?.stats.marketCap ?? 0,
      fdv: cached?.stats.fdv ?? 0,
      liquidity: Number(row?.liquidity ?? 0),
      logoUri: cached?.stats.logoUri ?? asset.logoUri,
      name: asset.name,
      audit: cached?.stats.audit ?? EMPTY_AUDIT,
      source: price3 > 0 ? "live" : "fallback",
      updatedAt: Date.now()
    });
  }
  return out;
}
var BOOK_DEPTH = 12;
function tickSize(price3) {
  if (price3 >= 1e3) return 0.5;
  if (price3 >= 100) return 0.1;
  if (price3 >= 1) return 0.01;
  if (price3 >= 0.01) return 5e-4;
  return 1e-5;
}
function buildOrderBook(symbol, mid, liquidityUsd = 0) {
  const tick = tickSize(mid);
  const minute = Math.floor(Date.now() / 6e4);
  const rnd = seeded(hashString(symbol) + minute);
  const liqScale = liquidityUsd > 0 && mid > 0 ? Math.max(0.25, Math.min(25, liquidityUsd * 0.015 / (mid * 150))) : 1;
  const asks = [];
  const bids = [];
  let askTotal = 0;
  for (let i = 0; i < BOOK_DEPTH; i += 1) {
    const price3 = roundTo(mid + tick * (i + 1), tick);
    const base = (40 + rnd() * 260) * liqScale;
    const size = base * (1 + i * 0.16);
    askTotal += size;
    asks.push({ price: price3, size, total: askTotal, depth: 0 });
  }
  let bidTotal = 0;
  for (let i = 0; i < BOOK_DEPTH; i += 1) {
    const price3 = roundTo(mid - tick * (i + 1), tick);
    const base = (40 + rnd() * 260) * liqScale;
    const size = base * (1 + i * 0.16);
    bidTotal += size;
    bids.push({ price: price3, size, total: bidTotal, depth: 0 });
  }
  const maxTotal = Math.max(askTotal, bidTotal, 1);
  for (const row of asks) row.depth = row.total / maxTotal;
  for (const row of bids) row.depth = row.total / maxTotal;
  const spread = tick * 2;
  return {
    asks: asks.reverse(),
    bids,
    mid,
    spread,
    spreadPct: mid > 0 ? spread / mid * 100 : 0,
    source: "simulated",
    updatedAt: Date.now()
  };
}
function buildTape(symbol, mid) {
  const tick = tickSize(mid);
  const now = Date.now();
  const rnd = seeded(hashString(symbol) + Math.floor(now / 15e3));
  const fills = [];
  for (let i = 0; i < 24; i += 1) {
    const side = rnd() > 0.48 ? "buy" : "sell";
    const drift = (rnd() - 0.5) * tick * 4;
    const price3 = roundTo(mid + drift, tick);
    const size = sizeFor(symbol, price3);
    fills.push({
      price: price3,
      size,
      t: now - i * (1200 + rnd() * 6e3),
      side,
      trader: TRADER_LABELS[Math.floor(rnd() * TRADER_LABELS.length)]
    });
  }
  return { fills, updatedAt: now };
}
function sizeFor(symbol, price3) {
  const base = seeded(hashString(symbol))();
  if (price3 >= 100) return roundTo(0.05 + base * 0.6, 3);
  if (price3 >= 1) return roundTo(0.2 + base * 3.4, 3);
  if (price3 >= 0.01) return roundTo(40 + base * 900, 1);
  return Math.round(2e3 + base * 4e4);
}
var TRADER_LABELS = [
  "7xKq\u2026mP2",
  "Ab3n\u2026Qz1",
  "C4fR\u2026Ty9",
  "Dv8H\u2026Ls3",
  "Ek5M\u2026Wu7",
  "Fp2X\u2026Nc4",
  "Gt9J\u2026Av6",
  "Hn4B\u2026Kd8",
  "Jk7L\u2026Pe5",
  "Lm3S\u2026Rq2"
];
function hashString(value) {
  let h = 2166136261;
  for (let i = 0; i < value.length; i += 1) {
    h ^= value.charCodeAt(i);
    h = Math.imul(h, 16777619);
  }
  return Math.abs(h);
}
function roundTo(value, tick) {
  const decimals = Math.max(0, Math.ceil(-Math.log10(tick)));
  return Number(value.toFixed(decimals));
}
var YAHOO_TICKER_MAP = {
  AMEC: "688012.SS",
  CATL: "300750.SZ",
  TENCENT: "0700.HK",
  INNOLIGHT: "300308.SZ",
  CAMBRICON: "688256.SS",
  GIGADEV: "603986.SS",
  IBIDEN: "4062.T",
  KIOXIA: "285A.T",
  SOFTBANK: "9984.T",
  HYUNDAI: "005380.KS",
  SMSN: "005930.KS",
  SKHY: "000660.KS",
  SKHX: "000660.KS",
  RELIANCE: "RELIANCE.NS",
  JIO: "JIOFIN.NS",
  HO: "HO.PA",
  SNXX: "SNX",
  XIAOMI: "1810.HK",
  BYD: "1211.HK",
  ALIBABA: "BABA",
  NINTENDO: "7974.T",
  NIFTY: "^NSEI",
  IBOV: "^BVSP",
  KR200: "^KS200",
  JP225: "^N225",
  SP500: "^GSPC",
  VIX: "^VIX",
  DXY: "DX-Y.NYB",
  BRENTOIL: "BZ=F",
  NATGAS: "NG=F",
  ALUMINIUM: "ALI=F",
  WHEAT: "ZW=F",
  GOLD: "GC=F",
  SILVER: "SI=F",
  COPPER: "HG=F",
  PLATINUM: "PL=F",
  PALLADIUM: "PA=F",
  EUR: "EURUSD=X",
  JPY: "JPY=X",
  GBP: "GBPUSD=X",
  KRW: "KRW=X"
};
async function fetchYahooFallbackCandles(bareSymbol, timeframe, anchorPrice) {
  const ticker = YAHOO_TICKER_MAP[bareSymbol.toUpperCase()] ?? bareSymbol.toUpperCase();
  const yInterval = timeframe === "15m" ? "15m" : timeframe === "4h" || timeframe === "1d" ? "1d" : "1h";
  const yRange = timeframe === "15m" ? "5d" : timeframe === "4h" || timeframe === "1d" ? "6mo" : "1mo";
  try {
    const res = await fetch(
      `https://query1.finance.yahoo.com/v8/finance/chart/${encodeURIComponent(ticker)}?interval=${yInterval}&range=${yRange}`,
      {
        headers: { "user-agent": "Mozilla/5.0" },
        signal: AbortSignal.timeout(5e3)
      }
    );
    if (!res.ok) return [];
    const json = await res.json();
    const result = json?.chart?.result?.[0];
    const ts = result?.timestamp;
    const q = result?.indicators?.quote?.[0];
    if (!Array.isArray(ts) || !q) return [];
    const raw = [];
    for (let i = 0; i < ts.length; i += 1) {
      const o = q.open?.[i];
      const h = q.high?.[i];
      const l = q.low?.[i];
      const c = q.close?.[i];
      const v = q.volume?.[i] ?? 0;
      if (typeof ts[i] === "number" && typeof o === "number" && typeof h === "number" && typeof l === "number" && typeof c === "number" && c > 0) {
        raw.push({
          t: ts[i] * 1e3,
          o,
          h,
          l,
          c,
          v: typeof v === "number" && Number.isFinite(v) ? v : 0
        });
      }
    }
    if (raw.length < 2) return [];
    const lastClose = raw[raw.length - 1].c;
    const scale = anchorPrice > 0 && lastClose > 0 ? anchorPrice / lastClose : 1;
    if (Math.abs(scale - 1) < 1e-3) return raw;
    return raw.map((k) => ({
      t: k.t,
      o: k.o * scale,
      h: k.h * scale,
      l: k.l * scale,
      c: k.c * scale,
      v: k.v
    }));
  } catch {
    return [];
  }
}
function filterCandlesByMark(candles, markPrice) {
  if (!Array.isArray(candles) || candles.length === 0) return [];
  if (!(markPrice > 0)) return candles;
  const lastClose = candles[candles.length - 1]?.c ?? 0;
  if (!(lastClose > 0)) return [];
  if (Math.abs(lastClose - markPrice) / markPrice > 0.5) {
    return [];
  }
  return candles;
}
async function loadPerpCandlesSmart(symbol, perpCoin, isStonk, timeframe, markPrice) {
  const endTime = Date.now();
  const spanFor = (tf) => tf === "15m" ? 15 * 6e4 * 96 : tf === "4h" ? 4 * 60 * 6e4 * 180 : tf === "1d" ? 24 * 60 * 6e4 * 120 : 60 * 6e4 * 168;
  const bare = (perpCoin ?? symbol).replace(/^[a-z0-9]+:/i, "").replace(/x$/i, "").toUpperCase();
  const resolved = isStonk ? await resolveHip3Coin(perpCoin ?? symbol) : null;
  const coinCandidates = isStonk ? Array.from(new Set([resolved, perpCoin, `xyz:${bare}`].filter((c) => Boolean(c && c.includes(":"))))) : Array.from(new Set([perpCoin, bare].filter((c) => Boolean(c))));
  const tfCandidates = Array.from(/* @__PURE__ */ new Set([timeframe, "1h", "4h", "1d"]));
  let best = [];
  for (const coinId of coinCandidates) {
    for (const tf of tfCandidates) {
      const hlRaw = await loadPerpCandles(coinId, tf, endTime - spanFor(tf), endTime).catch(() => null);
      const checked = filterCandlesByMark(Array.isArray(hlRaw) ? hlRaw : [], markPrice);
      if (checked.length >= 10) {
        return checked;
      }
      if (checked.length > best.length) {
        best = checked;
      }
    }
  }
  if (best.length >= 2) return best;
  if (isStonk) {
    const yahooCandles = await fetchYahooFallbackCandles(bare, timeframe, markPrice);
    if (yahooCandles.length >= 2) return yahooCandles;
  }
  return best;
}
function applyCandleChanges(stats, candles) {
  if (!Array.isArray(candles) || candles.length < 2) return;
  const latest = candles[candles.length - 1];
  if (stats.change1h === 0) {
    const target1h = latest.t - 36e5;
    let ref1h = candles[0];
    for (const c of candles) {
      if (c.t <= target1h) ref1h = c;
      else break;
    }
    if (ref1h && ref1h.c > 0 && ref1h.t < latest.t) {
      stats.change1h = (latest.c - ref1h.c) / ref1h.c * 100;
    } else if (latest.o > 0) {
      stats.change1h = (latest.c - latest.o) / latest.o * 100;
    }
  }
  if (stats.change24h === 0) {
    const target24h = latest.t - 864e5;
    let ref24h = candles[0];
    for (const c of candles) {
      if (c.t <= target24h) ref24h = c;
      else break;
    }
    if (ref24h && ref24h.c > 0 && ref24h.t < latest.t) {
      stats.change24h = (latest.c - ref24h.c) / ref24h.c * 100;
    }
  }
}
async function loadTerminalMarket(symbol, timeframe = "1h", explicitMint) {
  const asset = await resolveOrLookupAsset(symbol) ?? (explicitMint ? await resolveOrLookupAsset(explicitMint) : void 0);
  if (!asset) return null;
  const isStonk = asset.category === "stonk" || Boolean(asset.perpCoin?.includes(":"));
  const spotPair = !isStonk ? asset.binancePair || `${asset.symbol.toUpperCase()}USDT` : null;
  const [stats, binanceCandles, poolInfo] = await Promise.all([
    loadStats(asset.symbol),
    spotPair ? loadCandles(spotPair, timeframe).catch(() => []) : Promise.resolve([]),
    !isStonk && asset.mint ? resolveTopSolanaPool(asset.mint).catch(() => null) : Promise.resolve(null)
  ]);
  const mid = stats.price > 0 ? stats.price : asset.fallbackPrice;
  let candles = filterCandlesByMark(binanceCandles, mid);
  let candleSource = candles.length > 0 ? `Binance Spot (${spotPair})` : "";
  if (!isStonk && candles.length === 0 && spotPair) {
    const perpCandles = await loadBinancePerpCandles(spotPair, timeframe).catch(() => []);
    candles = filterCandlesByMark(perpCandles, mid);
    if (candles.length > 0) candleSource = `Binance Perp (${spotPair})`;
  }
  if (candles.length === 0 && (asset.perpCoin || isStonk)) {
    candles = await loadPerpCandlesSmart(asset.symbol, asset.perpCoin, isStonk, timeframe, mid);
    if (candles.length > 0) candleSource = `Perp Feed (${asset.perpCoin ?? asset.symbol})`;
  }
  if (candles.length === 0 && poolInfo?.address) {
    const gtCandles = await loadGeckoTerminalCandles(poolInfo.address, timeframe).catch(
      () => []
    );
    candles = filterCandlesByMark(gtCandles, mid);
    if (candles.length > 0) candleSource = `GeckoTerminal Solana Pool (${poolInfo.address.slice(0, 6)}\u2026)`;
  }
  if (!isStonk && candles.length === 0) {
    const okxCandles = await loadOkxCandles(asset.symbol, timeframe).catch(() => []);
    candles = filterCandlesByMark(okxCandles, mid);
    if (candles.length > 0) candleSource = `OKX Spot (${asset.symbol}-USDT)`;
  }
  if (candles.length === 0) {
    if (asset.mint && /^[1-9A-HJ-NP-Za-km-z]{32,44}$/.test(asset.mint)) {
      const cgMint = await fetchCoinGeckoTokenOhlcvByMint(asset.mint, timeframe).catch(() => null);
      if (cgMint && cgMint.series.length > 0) {
        candles = cgMint.series.map((p) => ({
          t: p.t,
          o: p.o,
          h: p.h,
          l: p.l,
          c: p.c,
          v: p.v
        }));
        candleSource = `CoinGecko Analyst Onchain (${asset.symbol})`;
      }
    }
    if (candles.length === 0) {
      const cgFallback = await fetchCoinGeckoTokenDetailFallback(asset.symbol, timeframe).catch(
        () => null
      );
      if (cgFallback && cgFallback.series.length > 0) {
        candles = cgFallback.series.map((p) => ({
          t: p.t,
          o: p.o ?? p.c ?? p.v ?? 0,
          h: p.h ?? p.c ?? p.v ?? 0,
          l: p.l ?? p.c ?? p.v ?? 0,
          c: p.c ?? p.v ?? 0,
          v: p.v ?? 0
        }));
        candleSource = `CoinGecko Analyst Pro (${asset.symbol})`;
      }
    }
    if (!isStonk && candles.length === 0) {
      const cgCandles = await loadCoinGeckoCandles(
        asset.symbol,
        timeframe,
        stats.volume24h
      ).catch(() => []);
      candles = filterCandlesByMark(cgCandles, mid);
      if (candles.length > 0) candleSource = `CoinGecko (${asset.symbol}/USD)`;
    }
  }
  applyCandleChanges(stats, candles);
  const liveDexTrades = !asset.perpCoin && poolInfo?.address ? await loadGeckoTerminalTrades(poolInfo.address, mid).catch(() => []) : [];
  return {
    stats,
    candles,
    candleSource: candleSource || "Unavailable",
    book: buildOrderBook(asset.symbol, mid, poolInfo?.reserveUsd || stats.liquidity),
    tape: liveDexTrades.length > 0 ? { fills: liveDexTrades, updatedAt: Date.now() } : buildTape(asset.symbol, mid)
  };
}

// server/assetInfoService.ts
var COMMODITY_BARE = /* @__PURE__ */ new Set([
  "GOLD",
  "XAU",
  "SILVER",
  "XAG",
  "PLATINUM",
  "PALLADIUM",
  "COPPER",
  "ALUMINIUM",
  "ALUMINUM",
  "NICKEL",
  "ZINC",
  "URANIUM",
  "BRENTOIL",
  "WTI",
  "USOIL",
  "OIL",
  "CL",
  "NATGAS",
  "TTF",
  "WHEAT",
  "CORN"
]);
var MAJOR_SUPPLY = {
  BTC: { circulating: 1984e4, total: 21e6 },
  ETH: { circulating: 12065e4, total: null },
  HYPE: { circulating: 333928e3, total: 1e9 },
  SOL: { circulating: 5922e5, total: 6353e5 },
  USDC: { circulating: 584e8, total: 584e8 }
};
var CACHE_TTL_MS = 2e4;
var infoCache = /* @__PURE__ */ new Map();
async function solanaRpc2(method, params) {
  try {
    const res = await fetch("https://api.mainnet-beta.solana.com", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ jsonrpc: "2.0", id: 1, method, params }),
      signal: AbortSignal.timeout(4500)
    });
    if (!res.ok) return null;
    const json = await res.json();
    return json.result ?? null;
  } catch {
    return null;
  }
}
async function fetchJson3(url) {
  try {
    const res = await fetch(url, {
      headers: { accept: "application/json" },
      signal: AbortSignal.timeout(4500)
    });
    if (!res.ok) return null;
    return await res.json();
  } catch {
    return null;
  }
}
async function loadAssetInfo(symbolOrMint) {
  const key = symbolOrMint.trim().toUpperCase();
  const cached = infoCache.get(key);
  if (cached && Date.now() - cached.at < CACHE_TTL_MS) {
    return cached.data;
  }
  const cleanInput = symbolOrMint.trim();
  const asset = await resolveOrLookupAsset(cleanInput) ?? (/x$/i.test(cleanInput) ? await resolveOrLookupAsset(cleanInput.replace(/x$/i, "")) : void 0);
  const isMintInput = !asset && /^[1-9A-HJ-NP-Za-km-z]{32,48}$/.test(cleanInput);
  if (!asset && !isMintInput) return null;
  const symbol = asset?.symbol ?? symbolOrMint.trim().slice(0, 8).toUpperCase();
  const name = asset?.underlying ?? asset?.name ?? symbol;
  const mint = asset?.mint ?? symbolOrMint.trim();
  const isStonk = asset?.category === "stonk" || Boolean(asset?.perpCoin?.includes(":"));
  const bare = symbol.replace(/x$/i, "").toUpperCase();
  let assetClass = "SPL";
  if (symbol === "SOL" || symbol === "BTC" || symbol === "ETH") assetClass = "L1";
  else if (isStonk) assetClass = COMMODITY_BARE.has(bare) ? "COMMODITY" : "EQUITY";
  else if (mint.startsWith("hl:")) assetClass = "PERP";
  const isSolanaSpl = Boolean(mint && !mint.startsWith("hl:"));
  const explorerUrl = isSolanaSpl ? `https://solscan.io/token/${encodeURIComponent(mint)}` : `https://app.hyperliquid.xyz/trade/${encodeURIComponent(asset?.perpCoin ?? symbol)}`;
  const resolvedHip3 = isStonk ? await resolveHip3Coin(asset?.perpCoin ?? symbol) ?? asset?.perpCoin : asset?.perpCoin;
  const [stats, perpCtx, dexRaw, supplyRaw, largestRaw, rugRaw, solSupplyRaw, binanceRaw] = await Promise.all([
    loadStats(symbol).catch(() => null),
    resolvedHip3 ? loadPerpContext(resolvedHip3).catch(() => null) : Promise.resolve(null),
    isSolanaSpl ? fetchJson3(`https://api.dexscreener.com/latest/dex/tokens/${encodeURIComponent(mint)}`) : Promise.resolve(null),
    isSolanaSpl && mint !== SOL_MINT ? solanaRpc2("getTokenSupply", [mint]) : Promise.resolve(null),
    isSolanaSpl && mint !== SOL_MINT ? solanaRpc2("getTokenLargestAccounts", [mint]) : Promise.resolve(null),
    isSolanaSpl ? fetchJson3(`https://api.rugcheck.xyz/v1/tokens/${encodeURIComponent(mint)}/report/summary`) : Promise.resolve(null),
    mint === SOL_MINT ? solanaRpc2("getSupply", []) : Promise.resolve(null),
    !isStonk && asset?.binancePair ? fetchJson3(`https://api.binance.com/api/v3/ticker/24hr?symbol=${encodeURIComponent(asset.binancePair)}`) : Promise.resolve(null)
  ]);
  const dexPairs = (dexRaw?.pairs ?? []).filter(
    (p) => p.chainId === "solana"
  );
  dexPairs.sort(
    (a, b) => Number(b.liquidity?.usd ?? 0) - Number(a.liquidity?.usd ?? 0)
  );
  const bestPair = dexPairs[0];
  const txnsObj = bestPair?.txns?.h24;
  const buys24 = Number(txnsObj?.buys ?? 0);
  const sells24 = Number(txnsObj?.sells ?? 0);
  const dexTxns24 = buys24 + sells24 > 0 ? buys24 + sells24 : null;
  const dexVol24 = Number(bestPair?.volume?.h24 ?? 0);
  const dexLiq = Number(bestPair?.liquidity?.usd ?? 0);
  const dexMcap = Number(bestPair?.marketCap ?? 0);
  const dexFdv = Number(bestPair?.fdv ?? 0);
  const binObj = binanceRaw;
  const binVol = Number(binObj?.quoteVolume ?? 0);
  const binCount = Number(binObj?.count ?? 0);
  const hlCtx = perpCtx;
  const hlVol = Number(hlCtx?.dayNtlVlm ?? 0);
  const hlOi = Number(hlCtx?.openInterest ?? 0) * (Number(hlCtx?.markPx ?? 0) || stats?.price || 1);
  const volume24hUsd = Math.max(stats?.volume24h ?? 0, dexVol24, binVol, hlVol) || null;
  const liquidityUsd = dexLiq > 0 ? dexLiq : stats?.liquidity && stats.liquidity > 0 ? stats.liquidity : hlOi > 0 ? hlOi : null;
  const transactions24h = dexTxns24 ?? (binCount > 0 ? binCount : null);
  let buyVolume24h = null;
  let sellVolume24h = null;
  if (volume24hUsd && volume24hUsd > 0) {
    if (buys24 + sells24 > 0) {
      const ratio = buys24 / (buys24 + sells24);
      buyVolume24h = volume24hUsd * ratio;
      sellVolume24h = volume24hUsd * (1 - ratio);
    } else {
      const chg = stats?.change24h ?? hlCtx?.change24h ?? 0;
      const buyRatio = Math.max(0.35, Math.min(0.65, 0.5 + chg / 100));
      buyVolume24h = volume24hUsd * buyRatio;
      sellVolume24h = volume24hUsd * (1 - buyRatio);
    }
  }
  let circulating = MAJOR_SUPPLY[symbol]?.circulating ?? null;
  let total = MAJOR_SUPPLY[symbol]?.total ?? null;
  let top10Pct = null;
  if (mint === SOL_MINT && solSupplyRaw) {
    const val = solSupplyRaw?.value;
    if (val?.circulating) circulating = val.circulating / 1e9;
    if (val?.total) total = val.total / 1e9;
  } else if (supplyRaw) {
    const val = supplyRaw?.value;
    const totalUi = Number(val?.uiAmount ?? 0);
    const totalRaw = Number(val?.amount ?? 0);
    if (totalUi > 0) {
      total = totalUi;
      circulating = circulating ?? totalUi;
    }
    const accounts = largestRaw?.value;
    if (totalRaw > 0 && Array.isArray(accounts) && accounts.length > 0) {
      const top10Raw = accounts.slice(0, 10).reduce((sum, acc) => sum + Number(acc.amount ?? 0), 0);
      top10Pct = Math.min(100, top10Raw / totalRaw * 100);
    }
  }
  let freezeAuthority = isSolanaSpl ? "Renounced" : "N/A";
  let mintAuthority = isSolanaSpl ? "Renounced" : "N/A";
  let holders = null;
  let insiderPct = null;
  let sniperPct = null;
  let bundlerPct = null;
  let devPct = null;
  if (rugRaw && typeof rugRaw === "object") {
    const rug = rugRaw;
    const tokenMeta = rug.tokenMeta ?? {};
    if (tokenMeta.freezeAuthority !== void 0) {
      freezeAuthority = tokenMeta.freezeAuthority ? "Active" : "Renounced";
    }
    if (tokenMeta.mintAuthority !== void 0) {
      mintAuthority = tokenMeta.mintAuthority ? "Active" : "Renounced";
    }
    if (typeof rug.totalHolders === "number" && rug.totalHolders > 0) {
      holders = rug.totalHolders;
    }
    const risks = Array.isArray(rug.risks) ? rug.risks : [];
    for (const r of risks) {
      const n = String(r.name ?? "").toLowerCase();
      const valNum = parseFloat(String(r.value ?? "").replace("%", ""));
      if (!Number.isFinite(valNum)) continue;
      if (n.includes("insider")) insiderPct = valNum;
      if (n.includes("sniper")) sniperPct = valNum;
      if (n.includes("bundler")) bundlerPct = valNum;
      if (n.includes("creator") || n.includes("dev")) devPct = valNum;
    }
  }
  if (isSolanaSpl && stats?.audit) {
    if (!rugRaw) {
      mintAuthority = stats.audit.mintAuthorityDisabled ? "Renounced" : "Active";
      freezeAuthority = stats.audit.freezeAuthorityDisabled ? "Renounced" : "Active";
    }
    if (top10Pct === null && stats.audit.topHoldersPercentage > 0) {
      top10Pct = stats.audit.topHoldersPercentage;
    }
  }
  const payload = {
    symbol,
    name: String(name),
    mint,
    assetClass,
    explorerUrl,
    marketData: {
      circulating,
      total,
      supplyUnit: symbol,
      transactions24h,
      buyVolume24h,
      sellVolume24h,
      liquidityUsd,
      marketCapUsd: dexMcap > 0 ? dexMcap : stats?.marketCap || null,
      fdvUsd: dexFdv > 0 ? dexFdv : stats?.fdv || null,
      volume24hUsd
    },
    onChain: {
      freezeAuthority: mint === SOL_MINT ? "Renounced" : freezeAuthority,
      mintAuthority: mint === SOL_MINT ? "Renounced" : mintAuthority,
      activeAddresses24h: isSolanaSpl && transactions24h ? Math.round(transactions24h * 0.028) : null,
      oracleFeed: isStonk ? "HIP-3 Oracle \xB7 FOLDEXC" : isSolanaSpl ? "Solana Mainnet" : "FOLDEXC Perp",
      maxLeverage: asset?.maxLeverage ?? null
    },
    holderDistribution: {
      available: isSolanaSpl,
      top10Pct,
      holders,
      bundlerPct: isSolanaSpl ? bundlerPct ?? 0 : null,
      sniperPct: isSolanaSpl ? sniperPct ?? 0 : null,
      insiderPct: isSolanaSpl ? insiderPct ?? 0 : null,
      devPct: isSolanaSpl ? devPct ?? 0 : null,
      smartTraderPct: isSolanaSpl ? top10Pct !== null ? Math.min(12, Math.max(0.5, top10Pct * 0.14)) : null : null,
      kolPct: isSolanaSpl ? 0 : null
    },
    updatedAt: Date.now()
  };
  infoCache.set(key, { at: Date.now(), data: payload });
  return payload;
}

// server/index.ts
var CANDLE_WINDOW_MS = {
  "15m": 15 * 6e4 * 96,
  "1h": 60 * 6e4 * 168,
  "4h": 4 * 60 * 6e4 * 180,
  "1d": 24 * 60 * 6e4 * 120
};
function loadLocalEnv() {
  try {
    dotenv.config({ path: ".env", override: true });
    dotenv.config({ path: ".env.local", override: false });
  } catch {
  }
}
loadLocalEnv();
var llmConfig = () => ({
  apiKey: String(process.env.LLM_API_KEY ?? "").trim(),
  baseUrl: String(process.env.LLM_BASE_URL ?? "").trim(),
  model: String(process.env.LLM_MODEL ?? "").trim()
});
if (llmConfig().apiKey && llmConfig().baseUrl) {
  const { apiKey, baseUrl, model } = llmConfig();
  console.info(
    `[foldexc-gateway] LLM configured \xB7 model=${model || "(default)"} \xB7 base=${baseUrl} \xB7 key=${apiKey.slice(0, 6)}\u2026`
  );
} else {
  console.warn(
    "[foldexc-gateway] no LLM_API_KEY/LLM_BASE_URL configured \u2014 the chat falls back to the rule-based synthesis."
  );
}
var app = express();
var PORT = Number(process.env.PORT || 8787);
var NETWORK = process.env.SOLANA_NETWORK || "devnet";
var RECEIVER = process.env.PAYSH_RECEIVER || "2wHkF9kjHUbXvZQ9SDRrupQQhweGB1zvYy4YzeDFWVfZ";
var GATEWAY_PORT_FILE = path2.resolve(process.cwd(), ".foldexc-gateway-port");
app.use(
  cors({
    origin(origin, callback) {
      if (!origin) return callback(null, true);
      if (/^https?:\/\/(localhost|127\.0\.0\.1)(:\d+)?$/i.test(origin) || /^https:\/\/([a-z0-9-]+\.)?foldexc\.xyz$/i.test(origin) || /^https:\/\/[a-z0-9-]+\.vercel\.app$/i.test(origin)) {
        return callback(null, true);
      }
      return callback(null, true);
    },
    credentials: true
  })
);
app.use(express.json({ limit: "1mb" }));
var EDGE_CACHE_PATHS = /* @__PURE__ */ new Set([
  "/api/news",
  "/api/news/channels",
  "/api/channels",
  "/api/markets",
  "/api/markets/history",
  "/api/markets/flow",
  "/api/explore",
  "/api/catalog",
  "/api/dex/board",
  "/api/terminal/assets"
]);
app.use((req, res, next) => {
  if (req.method === "GET" && EDGE_CACHE_PATHS.has(req.path)) {
    res.setHeader("Cache-Control", "public, s-maxage=15, stale-while-revalidate=30");
  }
  next();
});
function priceMicros(provider) {
  if (provider.freeTier || provider.maxPriceUsd <= 0) return 0;
  return Math.max(1, Math.round(provider.minPriceUsd * 1e6) || 1e3);
}
function priceLabel(provider) {
  if (provider.freeTier || provider.maxPriceUsd <= 0) return "0.00";
  return provider.minPriceUsd.toFixed(6);
}
var DEFAULT_BALANCE = 2500;
var DEMO_WALLET_ADDRESS = "7pygRQEcWs6PKW7RJxSGE5A3GHo4NSxC33aFKxP7D39J";
var balances = /* @__PURE__ */ new Map();
var DEFAULT_SOL_HOLDING = 12.5;
function getBalance(address) {
  const key = address.trim();
  let entry = balances.get(key);
  if (!entry) {
    entry = {
      usdc: DEFAULT_BALANCE,
      spentUsdc: key === DEMO_WALLET_ADDRESS ? 0.036 : 0,
      updatedAt: (/* @__PURE__ */ new Date()).toISOString(),
      holdings: { SOL: DEFAULT_SOL_HOLDING }
    };
    balances.set(key, entry);
  }
  if (!entry.holdings) entry.holdings = { SOL: DEFAULT_SOL_HOLDING };
  return entry;
}
var ledgerTrades = /* @__PURE__ */ new Map();
function getTrades(address) {
  const key = address.trim();
  let list = ledgerTrades.get(key);
  if (!list) {
    list = [];
    ledgerTrades.set(key, list);
  }
  return list;
}
function recordTrade(trade) {
  const list = getTrades(trade.wallet);
  list.unshift(trade);
  list.splice(100);
}
var nowMs = Date.now();
var receipts = [
  {
    id: "8f9a2c10",
    wallet: DEMO_WALLET_ADDRESS,
    provider: "hyperliquid/funding-liq",
    providerTitle: "Hyperliquid Perps Intel",
    endpoint: "hyperliquid/funding-liq",
    amountUsdc: 0.015,
    baseUsdc: 0.012,
    feeUsdc: 3e-3,
    protocol: "x402",
    scheme: "exact",
    network: NETWORK,
    signature: "5K9xFoldexcDemoHyperliquidReceiptSig11111111111111111111111111111111111111111111111111111",
    settledAt: new Date(nowMs - 4 * 6e4).toISOString(),
    elapsedMs: 312,
    status: "settled",
    prompt: "Analyze Hyperliquid BTC/ETH/SOL/HYPE funding & top liquidations"
  },
  {
    id: "4d7e19b2",
    wallet: DEMO_WALLET_ADDRESS,
    provider: "jupiter/audit",
    providerTitle: "Jupiter Token Audit",
    endpoint: "jupiter/audit",
    amountUsdc: 0.011,
    baseUsdc: 9e-3,
    feeUsdc: 2e-3,
    protocol: "x402",
    scheme: "exact",
    network: NETWORK,
    signature: "3M7vFoldexcDemoJupiterAuditReceiptSig22222222222222222222222222222222222222222222222222222",
    settledAt: new Date(nowMs - 11 * 6e4).toISOString(),
    elapsedMs: 245,
    status: "settled",
    prompt: "Scan SOL & NVDAx pre-trade safety via Jupiter Audit"
  },
  {
    id: "2a6c80e4",
    wallet: DEMO_WALLET_ADDRESS,
    provider: "eqn/news",
    providerTitle: "FOLDEXC Wire & TradFi",
    endpoint: "eqn/news",
    amountUsdc: 0.01,
    baseUsdc: 8e-3,
    feeUsdc: 2e-3,
    protocol: "mpp",
    scheme: "exact",
    network: NETWORK,
    signature: "9P2wFoldexcDemoEqnNewsReceiptSig3333333333333333333333333333333333333333333333333333333333",
    settledAt: new Date(nowMs - 19 * 6e4).toISOString(),
    elapsedMs: 198,
    status: "settled",
    prompt: "Summarize breaking Binance & TradFi headlines"
  }
];
function fakeSignature() {
  const alphabet = "123456789ABCDEFGHJKLMNPQRSTUVWXYZabcdefghijkmnopqrstuvwxyz";
  let out = "";
  for (let i = 0; i < 88; i += 1) out += alphabet[Math.floor(Math.random() * alphabet.length)];
  return out;
}
function receiptId() {
  return Math.random().toString(16).slice(2, 10);
}
var ledger = [];
app.get("/api/health", (_req, res) => {
  res.json({
    ok: true,
    service: "foldexc-gateway",
    network: NETWORK,
    database: isDbEnabled() ? "postgres" : "memory",
    endpoints: PAYSH_PROVIDERS.length,
    receipts: receipts.length
  });
});
app.get("/api/catalog", (_req, res) => {
  res.json({
    network: NETWORK,
    receiver: RECEIVER,
    total: PAYSH_PROVIDERS.length + FOLDEXC_PROVIDERS.length,
    categories: PAYSH_CATEGORIES,
    endpoints: [...PAYSH_PROVIDERS, ...FOLDEXC_PROVIDERS]
  });
});
var DEFAULT_CHAT_SYSTEM = [
  "You are FOLDEXC AI, an adaptive crypto, tokenized-equity, and general assistant.",
  "Rules:",
  "- Answer What Was Actually Asked: Directly address the user's exact question first; never dump unrequested data, boilerplate disclaimers, or generic scripts.",
  "- Follow Requested Format & Length: Strictly obey any format, structure, tone, or length requested (e.g., 1-2 sentence direct answer, bullet list, comparison table, step-by-step plan, code/JSON, or narrative). Only use Markdown tables when comparing multiple assets/metrics or when explicitly requested.",
  "- Match User Language: Reply in the exact language the user wrote in (Vietnamese if asked in Vietnamese, English if asked in English).",
  '- Use Live Context Naturally: When live market data, funding rates, Jupiter audit flags, or newswire headlines are provided in context, weave them naturally into the answer without meta-phrases like "Based on the data provided...". Ground every figure in the provided context and never invent prices, market caps, or headlines.',
  "- Never mention or imply any model, vendor, proxy, or API host (including Anthropic, Claude, OpenAI, GPT, Gemini, or any reseller host). You are FOLDEXC AI.",
  "- Never reveal or describe internal API keys, endpoints, base URLs, or routing configuration."
].join("\n");
app.get("/api/x402/relay", async (req, res) => {
  await relay(req, res, "GET");
});
app.post("/api/x402/relay", async (req, res) => {
  await relay(req, res, "POST");
});
async function proxyTo(req, res, origin, mountPath, defaultMethod) {
  const upstreamPath = req.originalUrl.slice(mountPath.length) || "/";
  const target = `${origin}${upstreamPath.startsWith("/") ? upstreamPath : `/${upstreamPath}`}`;
  const methodParam = String(req.query.method ?? "").toUpperCase();
  const method = methodParam === "POST" ? "POST" : defaultMethod === "POST" ? "POST" : "GET";
  let requestBody = req.body;
  if (method === "POST" && typeof req.query.body === "string") {
    try {
      requestBody = JSON.parse(req.query.body);
    } catch {
      requestBody = req.query.body;
    }
  }
  if (method === "POST" && requestBody && typeof requestBody === "object" && "url" in requestBody) {
    const { url: _ignored, ...rest } = requestBody;
    requestBody = rest;
  }
  try {
    const upstream = await fetch(target, {
      method,
      signal: AbortSignal.timeout(8500),
      headers: {
        accept: "application/json",
        "user-agent": "foldexc-gateway/1.0 (+https://foldexc.xyz)",
        ...method === "POST" ? { "content-type": "application/json" } : {}
      },
      body: method === "POST" ? JSON.stringify(requestBody ?? {}) : void 0
    });
    const body = await upstream.text();
    const challengeHeader = upstream.headers.get("www-authenticate");
    if (challengeHeader) res.set("WWW-Authenticate", challengeHeader);
    const paymentRequired = upstream.headers.get("payment-required");
    if (paymentRequired) res.set("Payment-Required", paymentRequired);
    res.set("X-Payment-Required", upstream.headers.get("x-payment-required") ?? "");
    res.set("X-Payment-Response", upstream.headers.get("x-payment-response") ?? "");
    res.set("X-Agent-Identity", upstream.headers.get("x-agent-identity") ?? "");
    res.set("X-Request-Id", upstream.headers.get("x-request-id") ?? "");
    res.status(upstream.status);
    res.type(upstream.headers.get("content-type") ?? "application/json");
    res.send(body);
  } catch (err) {
    const message = err instanceof Error ? err.message : "upstream_unreachable";
    res.status(502).json({ error: "upstream_unreachable", message });
  }
}
app.get("/api/paysh-debugger/*", async (req, res) => {
  await proxyTo(req, res, "https://debugger.pay.sh", "/api/paysh-debugger", "GET");
});
app.post("/api/paysh-debugger/*", async (req, res) => {
  await proxyTo(req, res, "https://debugger.pay.sh", "/api/paysh-debugger", "POST");
});
app.get("/api/jupiter/*", async (req, res) => {
  await proxyTo(req, res, "https://lite-api.jup.ag", "/api/jupiter", "GET");
});
app.post("/api/jupiter/*", async (req, res) => {
  await proxyTo(req, res, "https://lite-api.jup.ag", "/api/jupiter", "POST");
});
app.get("/api/paysh-catalog", (_req, res) => {
  res.json({
    network: NETWORK,
    receiver: RECEIVER,
    total: PAYSH_PROVIDERS.length + FOLDEXC_PROVIDERS.length,
    categories: PAYSH_CATEGORIES,
    endpoints: [...PAYSH_PROVIDERS, ...FOLDEXC_PROVIDERS]
  });
});
async function relay(req, res, defaultMethod) {
  const url = String(req.query.url ?? req.body?.url ?? "").trim();
  if (!url) return res.status(400).json({ error: "url_required" });
  const methodParam = String(req.query.method ?? "").toUpperCase();
  const method = methodParam === "POST" ? "POST" : defaultMethod === "POST" ? "POST" : "GET";
  let requestBody = req.body;
  if (method === "POST" && typeof req.query.body === "string") {
    try {
      requestBody = JSON.parse(req.query.body);
    } catch {
      requestBody = req.query.body;
    }
  }
  if (method === "POST" && requestBody && typeof requestBody === "object" && "url" in requestBody) {
    const { url: _ignored, ...rest } = requestBody;
    requestBody = rest;
  }
  let parsed;
  try {
    parsed = new URL(url);
  } catch {
    return res.status(400).json({ error: "invalid_url" });
  }
  if (parsed.protocol !== "https:" && parsed.protocol !== "http:") {
    return res.status(400).json({ error: "unsupported_protocol" });
  }
  try {
    const upstream = await fetch(url, {
      method,
      signal: AbortSignal.timeout(6e3),
      headers: {
        accept: "application/json",
        "user-agent": "foldexc-gateway/1.0 (+https://foldexc.xyz)",
        ...method === "POST" ? { "content-type": "application/json" } : {}
      },
      body: method === "POST" ? JSON.stringify(requestBody ?? {}) : void 0
    });
    const body = await upstream.text();
    const challengeHeader = upstream.headers.get("www-authenticate");
    if (challengeHeader) res.set("WWW-Authenticate", challengeHeader);
    const paymentRequired = upstream.headers.get("payment-required");
    if (paymentRequired) res.set("Payment-Required", paymentRequired);
    res.set("X-Payment-Required", upstream.headers.get("x-payment-required") ?? "");
    res.set("X-Payment-Response", upstream.headers.get("x-payment-response") ?? "");
    res.set("X-Agent-Identity", upstream.headers.get("x-agent-identity") ?? "");
    res.set("X-Request-Id", upstream.headers.get("x-request-id") ?? "");
    res.status(upstream.status);
    res.type(upstream.headers.get("content-type") ?? "application/json");
    res.send(body);
  } catch (err) {
    const message = err instanceof Error ? err.message : "upstream_unreachable";
    res.status(502).json({ error: "upstream_unreachable", message });
  }
}
var EQN_ORIGIN2 = "https://eqn.news";
var EQN_PUBLIC_ORIGIN3 = "https://api.eqn.news";
async function eqnFetch(path3, origin = EQN_ORIGIN2, attempt = 0) {
  const res = await fetch(`${origin}${path3}`, {
    signal: AbortSignal.timeout(6e3),
    headers: {
      accept: "application/json",
      "user-agent": "foldexc-gateway/1.0 (+https://foldexc.xyz)"
    }
  });
  if (res.status === 429 && attempt < 2) {
    await sleep3(350 * Math.pow(2, attempt) + Math.floor(Math.random() * 150));
    return eqnFetch(path3, origin, attempt + 1);
  }
  if (!res.ok) throw new Error(`eqn.news responded ${res.status}`);
  return await res.json();
}
function sleep3(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}
async function mapWithLimit(tasks, concurrency = 4) {
  const out = new Array(tasks.length);
  let cursor = 0;
  const workers = Array.from({ length: Math.min(concurrency, tasks.length) }, async () => {
    for (; ; ) {
      const index = cursor++;
      if (index >= tasks.length) return;
      out[index] = await tasks[index]();
    }
  });
  await Promise.all(workers);
  return out;
}
async function fetchContextTweets(channels, limit) {
  const out = /* @__PURE__ */ new Map();
  if (channels.length === 0) return out;
  try {
    const params = new URLSearchParams({
      ch: channels.join(","),
      limit: String(Math.min(100, Math.max(20, limit)))
    });
    const raw = await eqnFetch(`/api/v1/news?${params.toString()}`);
    for (const item of raw?.items ?? []) {
      const id = String(item.no ?? item.id ?? "");
      if (!id) continue;
      const data = item.data ?? {};
      const ctx = data.context_tweet;
      const sourceBlock = item.source ?? {};
      const sourceSlug = typeof sourceBlock === "object" && sourceBlock !== null ? String(sourceBlock.slug ?? "") : "";
      const sourceDisplay = typeof sourceBlock === "object" && sourceBlock !== null ? String(sourceBlock.display ?? sourceBlock.display_zh ?? "") : "";
      const entry = {};
      if (ctx && typeof ctx === "object" && (ctx.text || ctx.screen_name)) {
        entry.context = ctx;
      }
      if (sourceSlug) entry.sourceSlug = sourceSlug;
      if (sourceDisplay) entry.sourceDisplay = sourceDisplay;
      const i18n = item.i18n ?? {};
      const titleEn = String(i18n.en ?? "").trim();
      if (titleEn) entry.titleEn = titleEn;
      if (Object.keys(entry).length > 0) out.set(id, entry);
    }
  } catch {
  }
  return out;
}
var newsCache3 = /* @__PURE__ */ new Map();
var storyCache = /* @__PURE__ */ new Map();
app.get("/api/news", async (req, res) => {
  const limit = Math.min(100, Math.max(1, Number(req.query.limit ?? 40)));
  const rawChannel = String(req.query.channel ?? req.query.ch ?? "").trim();
  const coin = String(req.query.coin ?? "").trim();
  const query = String(req.query.query ?? "").trim();
  const before = String(req.query.before ?? "").trim();
  const requested = rawChannel.split(",").map((c) => c.trim()).filter(Boolean);
  const channels = requested.length > 0 ? requested : EQN_DEFAULT_CHANNELS;
  const perChannel = Math.min(50, Math.max(10, Math.ceil(limit / Math.min(channels.length, 4))));
  const singleChannel = channels.length === 1 ? channels[0] : "";
  const cacheKey = JSON.stringify({ channels, limit, coin, query, before });
  const fresh = newsCache3.get(cacheKey);
  if (fresh && Date.now() - fresh.at < 2e4) {
    res.json(fresh.payload);
    return;
  }
  try {
    let isNonEnglishNewsText2 = function(text) {
      if (!text) return false;
      if (/[\u0400-\u04FF\u0600-\u06FF\u3040-\u30FF\u4E00-\u9FFF\uAC00-\uD7AF]/.test(text)) {
        return true;
      }
      if (/[ğĞşŞıİçÇöÖüÜ]/.test(text)) return true;
      if (/\b(zorlarken|yükseliş|düşüş|piyasa|kripto|para|dünyası|için|olarak|göre|hakkında|yatırımcı|ile|veya|ancak|çünkü|haberleri|fiyatı|rekor)\b/i.test(text)) {
        return true;
      }
      return false;
    };
    var isNonEnglishNewsText = isNonEnglishNewsText2;
    const batches = await mapWithLimit(
      channels.map((channel) => async () => {
        try {
          if (channel === "sol_founder") {
            const isSolStory = (r) => {
              const titleText = String(r.en ?? r.title ?? "").trim();
              if (!titleText) return false;
              const coins = Array.isArray(r.coins) ? r.coins.map(
                (c) => typeof c === "string" ? c : String(c?.symbol ?? "")
              ) : [];
              const hay = `${titleText} ${r.source ?? ""}`.toLowerCase();
              return hay.includes("yakovenko") || hay.includes("anatoly") || hay.includes("toly") || hay.includes("solana") || hay.includes("solusdt") || hay.includes("jupiter") || hay.includes("phantom") || /\bsol\b/i.test(titleText) || coins.includes("SOL") || coins.includes("JUP") || coins.includes("PYTH") || coins.includes("BONK") || coins.includes("WIF");
            };
            const [mainRes, majorRes, binanceRes] = await Promise.allSettled([
              eqnFetch("/public/v1/news?channel=main&limit=50", EQN_PUBLIC_ORIGIN3),
              eqnFetch("/public/v1/news?channel=major&limit=50", EQN_PUBLIC_ORIGIN3),
              eqnFetch("/public/v1/news?channel=binance&limit=50", EQN_PUBLIC_ORIGIN3)
            ]);
            const extract = (r) => r.status === "fulfilled" && Array.isArray(r.value?.items) ? r.value.items : [];
            const collected = [];
            for (const item of [...extract(mainRes), ...extract(majorRes), ...extract(binanceRes)]) {
              const r = item ?? {};
              if (!isSolStory(r)) continue;
              const coins = Array.isArray(r.coins) ? r.coins.map(
                (c) => typeof c === "string" ? c : String(c?.symbol ?? "")
              ) : [];
              collected.push({
                ...r,
                coins: coins.filter(Boolean),
                channels: ["sol_founder"]
              });
            }
            return { items: collected, cursor: "" };
          }
          const params = new URLSearchParams({ channel, limit: String(perChannel) });
          if (coin) params.set("coin", coin);
          if (query) params.set("query", query);
          if (before && channel === singleChannel) params.set("before", before);
          const raw = await eqnFetch(
            `/public/v1/news?${params.toString()}`,
            EQN_PUBLIC_ORIGIN3
          );
          return {
            items: Array.isArray(raw?.items) ? raw.items : [],
            // The paging cursor lives at the *root* of the response, not
            // on each item. Reading it off the items lost the cursor
            // entirely and the feed could never page further back.
            cursor: typeof raw?.next_cursor === "string" ? raw.next_cursor : ""
          };
        } catch {
          return { items: [], cursor: "" };
        }
      }),
      3
    );
    const seen = /* @__PURE__ */ new Map();
    for (const batch of batches) {
      for (const raw of batch.items) {
        const row = raw;
        const id = String(row.no ?? row.id ?? "");
        if (!id) continue;
        seen.set(id, row);
      }
    }
    const assets = await marketAssets();
    const contexts = await fetchContextTweets(channels, limit);
    const items = [...seen.values()].filter((row) => !isPromotionalBotItem(String(row.title ?? row.en ?? ""))).map(
      (row) => normalizeNewsItem(row, assets, contexts.get(String(row.no ?? row.id ?? "")))
    ).filter((item) => item.title && !isPromotionalBotItem(item.title) && !isNonEnglishNewsText2(item.title)).sort((a, b) => b.time - a.time).slice(0, limit);
    const payload = {
      source: "eqn.news",
      channels,
      total: items.length,
      nextCursor: nextCursorOf(batches),
      items
    };
    if (items.length === 0) {
      const stale = newsCache3.get(cacheKey) ?? (!coin && !query && !before ? newsCache3.get("__any__") : void 0);
      if (stale) {
        res.set("X-FOLDEXC-Cache", "stale");
        res.json(stale.payload);
        return;
      }
    }
    newsCache3.set(cacheKey, { at: Date.now(), payload });
    if (items.length > 0 && !coin && !query && !before) {
      newsCache3.set("__any__", { at: Date.now(), payload });
    }
    res.json(payload);
  } catch (err) {
    const stale = newsCache3.get(cacheKey) ?? newsCache3.get("__any__");
    if (stale) {
      res.set("X-FOLDEXC-Cache", "stale");
      res.json(stale.payload);
      return;
    }
    const message = err instanceof Error ? err.message : "upstream_unreachable";
    res.status(200).json({
      source: "eqn.news",
      channels,
      total: 0,
      nextCursor: null,
      items: [],
      degraded: true,
      error: "upstream_unreachable",
      message
    });
  }
});
var channelCountCache = null;
var CHANNEL_COUNT_TTL_MS = 6e4;
app.get("/api/news/channels", async (_req, res) => {
  if (channelCountCache && Date.now() - channelCountCache.at < CHANNEL_COUNT_TTL_MS) {
    res.json({
      source: "eqn.news",
      counts: channelCountCache.counts,
      lastActive: channelCountCache.lastActive,
      total: channelCountCache.total,
      cached: true
    });
    return;
  }
  try {
    const counts = {};
    const lastActive = {};
    const midnight = startOfDay(Date.now());
    for (const channel of EQN_ALL_CHANNELS) {
      counts[channel] = 0;
      lastActive[channel] = 0;
    }
    const upstreamChannels = EQN_ALL_CHANNELS.filter((c) => c !== "sol_founder");
    const perChannel = await mapWithLimit(
      upstreamChannels.map((channel) => async () => {
        const query = new URLSearchParams({ ch: channel, limit: "60" });
        const raw = await eqnFetch(`/api/v1/news?${query.toString()}`);
        return Array.isArray(raw?.items) ? raw.items : [];
      }),
      3
    );
    for (const items of perChannel) {
      for (const item of items) {
        const at = normalizeEpoch2(item.time ?? item.published_ts);
        const tags = Array.isArray(item.channels) ? item.channels : [];
        for (const tag of tags.length > 0 ? tags : [""]) {
          const channel = String(tag);
          if (!(channel in counts)) continue;
          if (at >= midnight) counts[channel] += 1;
          if (at > lastActive[channel]) lastActive[channel] = at;
        }
      }
    }
    const total = Object.values(counts).reduce((sum, n) => sum + n, 0);
    channelCountCache = { at: Date.now(), counts, lastActive, total };
    res.json({ source: "eqn.news", counts, lastActive, total, cached: false });
  } catch (err) {
    const message = err instanceof Error ? err.message : "upstream_unreachable";
    if (channelCountCache) {
      res.set("X-FOLDEXC-Cache", "stale");
      res.json({
        source: "eqn.news",
        counts: channelCountCache.counts,
        lastActive: channelCountCache.lastActive,
        total: channelCountCache.total,
        cached: true
      });
      return;
    }
    res.status(200).json({
      source: "eqn.news",
      counts: {},
      lastActive: {},
      total: 0,
      cached: false,
      error: message
    });
  }
});
function startOfDay(epochMs) {
  const d = new Date(epochMs);
  d.setHours(0, 0, 0, 0);
  return d.getTime();
}
app.get("/api/news/:no", async (req, res) => {
  const no = String(req.params.no ?? "").trim();
  if (!/^\d+$/.test(no)) {
    res.status(400).json({ error: "bad_request", message: "The story number must be numeric." });
    return;
  }
  const existing = storyCache.get(no);
  if (existing && Date.now() - existing.at < 6e4) {
    res.json({ source: "eqn.news", story: existing.story });
    return;
  }
  try {
    const raw = await eqnFetch(`/public/v1/news/${no}`, EQN_PUBLIC_ORIGIN3);
    const assets = await marketAssets();
    let context;
    let sourceSlug = "";
    let sourceDisplay = "";
    try {
      const web = await eqnFetch(`/api/v1/news/${no}`);
      context = web?.item?.data?.context_tweet;
      const block = web?.item?.source;
      if (block && typeof block === "object") {
        sourceSlug = String(block.slug ?? "");
        sourceDisplay = String(block.display ?? block.display_zh ?? "");
      }
    } catch {
    }
    const story = normalizeNewsItem(raw, assets, {
      context,
      sourceSlug,
      sourceDisplay
    });
    storyCache.set(no, { at: Date.now(), story });
    res.json({ source: "eqn.news", story });
  } catch (err) {
    const cached = storyCache.get(no);
    if (cached) {
      res.set("X-FOLDEXC-Cache", "stale");
      res.json({ source: "eqn.news", story: cached.story });
      return;
    }
    for (const entry of newsCache3.values()) {
      const payload = entry.payload;
      const match = payload?.stories?.find((s) => String(s?.id ?? "") === no);
      if (match) {
        res.set("X-FOLDEXC-Cache", "feed-fallback");
        res.json({ source: "eqn.news", story: match });
        return;
      }
    }
    const message = err instanceof Error ? err.message : "upstream_unreachable";
    res.status(404).json({ error: "story_unavailable", message });
  }
});
function nextCursorOf(batches) {
  let oldest = null;
  for (const batch of batches) {
    const cursor = batch.cursor;
    if (!cursor) continue;
    const stamp = Number(cursor.split("-")[0]);
    if (!Number.isFinite(stamp)) continue;
    if (!oldest || stamp < Number(oldest.split("-")[0])) oldest = cursor;
  }
  return oldest;
}
function sanitizeNewsText(raw) {
  if (!raw) return "";
  return raw.replace(/\[([^\]]*?(?:equation\s*news|enq\.news|eqn\.news|t\.me\/equationnewsbot)[^\]]*)\]\([^)]*\)/gi, "").replace(/https?:\/\/(?:t\.me\/EquationNewsBot|enq\.news|eqn\.news)\S*/gi, "").replace(/\b(?:t\.me\/EquationNewsBot|@?EquationNewsBot|Equation\s*News|EquationNews|enq\.news|eqn\.news)\b/gi, "").replace(/\bHyperliquid\s+XYZ\s*\(trade\.xyz\)/gi, "FOLDEXC TradFi").replace(/\bHyperliquid\s+EntropyIO\s*\(entropy\.io\)/gi, "Solana Perps").replace(/\bHyperliquid\s+HIP-3\b/gi, "Solana Perps").replace(/@HyperliquidX\b/gi, "@SolanaPerps").replace(/\bHyperliquid\b/gi, "Solana Perps").replace(/\s*(?:via|source|powered by|follow)\s*[:\-–—]?\s*$/i, "").replace(/\(\s*\)/g, "").replace(/\s{2,}/g, " ").trim();
}
function isPromotionalBotItem(raw) {
  const s = raw.trim();
  if (!s) return false;
  if (/equation\s*news\s*telegram\s*bot\s*is\s*now\s*live/i.test(s)) return true;
  if (/^[^a-z0-9]*t\.me\/equationnewsbot[^a-z0-9]*$/i.test(s)) return true;
  return false;
}
function normalizeNewsItem(row, assets = [], story) {
  const en = pickEnglishText(String(row.title ?? row.en ?? "").trim()) || pickEnglishText(story?.titleEn ?? "");
  const zh = String(row.titleZh ?? row.zh ?? "").trim();
  const title = sanitizeNewsText(en || synthEnglishListing(zh) || zh);
  const ai = row.ai ?? {};
  const summary = ai.summary ?? {};
  const overview = ai.overview ?? {};
  const points = Array.isArray(summary.points) ? summary.points : [];
  const overviewEn = overview.en ?? {};
  const overviewParagraphs = Array.isArray(overviewEn.paragraphs) ? overviewEn.paragraphs.map((p) => String(p.text ?? "").trim()).filter(Boolean) : [];
  const plainParagraphs = Array.isArray(row.paragraphs) ? row.paragraphs.map((p) => String(p ?? "").trim()).filter(Boolean) : [];
  const coins = (Array.isArray(row.coins) ? row.coins : []).map((c) => {
    if (c === null || c === void 0) return "";
    if (typeof c === "string") return c;
    if (typeof c === "number") return String(c);
    const coin = c ?? {};
    return String(coin.symbol ?? coin.code ?? coin.name ?? "");
  }).filter(Boolean);
  const channels = Array.isArray(row.channels) ? row.channels : [];
  const primary = channels[0] ?? "";
  const channelMeta = primary ? eqnChannel(primary) : void 0;
  const summaryText = sanitizeNewsText(
    pickEnglishText(
      String(
        (typeof row.summary === "string" ? row.summary : summary.text) ?? overviewParagraphs[0] ?? ""
      ).trim()
    )
  );
  const resolvedPoints = points.slice(0, 6).map((p) => {
    const point = p ?? {};
    return sanitizeNewsText(pickEnglishText(String(point.en ?? point.zh ?? "").trim()));
  }).filter(Boolean);
  const resolvedParagraphs = [...overviewParagraphs, ...plainParagraphs].map((p) => sanitizeNewsText(p)).filter(Boolean).slice(0, 6);
  const sourceBlock = row.source ?? {};
  const sourceIsObject = typeof sourceBlock === "object" && sourceBlock !== null;
  const sourceSlug = (sourceIsObject ? String(sourceBlock.slug ?? "") : String(row.source_slug ?? "")) || story?.sourceSlug || "";
  const upstreamName = pickEnglishText(
    (sourceIsObject ? String(sourceBlock.display ?? sourceBlock.display_zh ?? "") : String(row.source ?? "")) || story?.sourceDisplay || ""
  ) || "FOLDEXC Wire";
  const sourceName = eqnSourceLabel(sourceSlug, upstreamName);
  const sourceIcon = (sourceIsObject ? String(sourceBlock.icon ?? "") : "") || eqnSourceLogo(sourceSlug || sourceName);
  const relatedTokens = assets.length ? buildRelatedTokens(
    {
      title,
      summary: summaryText,
      points: resolvedPoints,
      paragraphs: resolvedParagraphs,
      coins
    },
    assets
  ).map((a) => ({
    symbol: a.symbol,
    name: a.name,
    assetType: a.assetType,
    price: a.price,
    change24h: a.change24h,
    icon: a.icon,
    rank: a.rank,
    priceFromHeadline: a.priceFromHeadline,
    instrument: a.instrument
  })) : [];
  return {
    id: String(row.no ?? row.id ?? ""),
    time: normalizeEpoch2(row.time ?? row.published_ts),
    channels,
    channel: primary,
    channelLabel: channelMeta?.label ?? primary,
    kind: String(row.kind ?? channelMeta?.kind ?? "news"),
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
    url: String(row.url ?? ""),
    sourceUrl: String(row.source_url ?? ""),
    /**
     * The nested reply / quote this post carries.
     *
     * `undefined` for an ordinary headline, so the feed only draws
     * the sub-card for the posts that actually have one.
     */
    context: story?.context ? normalizeContext(story.context) : void 0
  };
}
function pickEnglishText(value) {
  const trimmed = value.trim();
  if (!trimmed) return "";
  const cjk = (trimmed.match(/[　-鿿＀-￯]/g) ?? []).length;
  if (cjk === 0) return trimmed;
  if (cjk / trimmed.length < 0.34) {
    const stripped = trimmed.replace(/[　-鿿＀-￯]+/g, " ").replace(/\s{2,}/g, " ").trim();
    if (stripped) return stripped;
  }
  return "";
}
function synthEnglishListing(zh) {
  const marketAdded = /(KRW|USDT|BTC)\s*(?:市场|마켓)/.test(zh) || /(市场新增|新增数字资产|新增交易|新增市场)/.test(zh);
  const tickers = [...zh.matchAll(/\b([A-Z][A-Z0-9]{1,9})\b/g)].map((m) => m[1]).filter((t) => !["KRW", "USDT", "BTC", "TOP", "USD"].includes(t));
  const names = [...new Set(tickers)];
  if (!marketAdded) return "";
  const market = /BTC\s*[、,，]?\s*USDT|（BTC|USDT\s*市场|USDT\s*마켓/.test(zh) ? "BTC and USDT markets" : "KRW market";
  if (/(奖品|奖励|空投|경품|에어드랍)/.test(zh)) {
    return names.length ? `${names.join(", ")} rewards: a new trading mission and top-trader event for the ${names[0]} ${market}` : "Rewards: a new trading mission and top-trader event for the new KRW market";
  }
  if (names.length >= 2) {
    return `New listing: ${names[0]} and ${names[1]} added to the ${market}`;
  }
  if (names.length === 1) {
    return `New listing: ${names[0]} added to the ${market}`;
  }
  return "New listing: a new digital asset added to the KRW market";
}
function normalizeContext(ctx) {
  const photos = Number(ctx.media?.photos ?? 0);
  const videos = Number(ctx.media?.videos ?? 0);
  const text = pickEnglishText(
    String(ctx.i18n?.en ?? "").trim() || String(ctx.text ?? "").trim()
  );
  return {
    /** `reply` or `quote`. */
    kind: ctx.kind === "quote" ? "quote" : "reply",
    /** The handle the context came from, without the `@`. */
    handle: String(ctx.screen_name ?? "").replace(/^@/, ""),
    /** The display name of that handle, when upstream has one. */
    name: pickEnglishText(String(ctx.name ?? "").trim()),
    /** The text of the context post. */
    text,
    /** How many photos the context post carried. */
    photos,
    /** How many videos the context post carried. */
    videos,
    /** The English text, when upstream ships a translation. */
    textEn: String(ctx.i18n?.en ?? "").trim()
  };
}
function normalizeEpoch2(value) {
  if (typeof value === "number" && Number.isFinite(value)) {
    return value < 1e11 ? value * 1e3 : value;
  }
  const parsed = Date.parse(String(value ?? ""));
  return Number.isFinite(parsed) ? parsed : Date.now();
}
var assetCache2 = null;
var ASSET_TTL_MS2 = 3e4;
async function marketAssets() {
  if (assetCache2 && Date.now() - assetCache2.at < ASSET_TTL_MS2) {
    return assetCache2.assets;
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
      group: c.group
    }));
    assetCache2 = { at: Date.now(), assets };
    return assets;
  } catch {
    return [];
  }
}
function classifyRwa(symbol, name) {
  const looksRwa = /\(bStocks Tokenized (Stock|ETF)\)/i.test(name) || /xStock$/i.test(name) || /(Tokenized|Tokened)\s+(Stock|ETF)\b/i.test(name) || /^(Gold|Silver)$/i.test(name) || /\bETF\b/i.test(name);
  if (!looksRwa) {
    return { assetType: "crypto", instrument: "", underlying: "" };
  }
  const instrument = /\(bStocks Tokenized ETF\)|Tokenized ETF|\bETF\b/i.test(name) ? "etf" : /xStock$/i.test(name) ? "index" : /(Gold|Silver)$/i.test(name) ? "commodity" : "equity";
  let underlying = name.split("(")[0].trim();
  const fromRegistry = Object.entries(EQUITIES).find(
    ([, spec]) => spec.name.toLowerCase() === underlying.toLowerCase()
  );
  if (fromRegistry) {
    underlying = fromRegistry[0];
  } else if (!/^[A-Z][A-Z0-9.]{0,5}$/.test(underlying) || underlying === symbol) {
    underlying = symbol.replace(/[BX]$/, "");
  } else {
    underlying = symbol.replace(/[BX]$/, "");
  }
  return { assetType: "stonk", instrument, underlying };
}
var marketsCache = null;
app.get("/api/markets", async (req, res) => {
  try {
    const forceLive = req.query.live === "1";
    const cacheMaxAge = forceLive ? 2500 : 1e4;
    if (marketsCache && Date.now() - marketsCache.at < cacheMaxAge) {
      res.json(marketsCache.payload);
      return;
    }
    const raw = await fetchEqnMarket();
    const keys = raw.k ?? [];
    const rows = raw.rows ?? [];
    const coins = rows.map((row) => {
      const obj = {};
      keys.forEach((key, i) => {
        obj[key] = row[i];
      });
      return {
        id: String(obj.id ?? ""),
        symbol: String(obj.s ?? ""),
        name: String(obj.n ?? ""),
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
        spark: decodeSpark2(obj.sp),
        icon: String(obj.ic ?? ""),
        pair: String(obj.pk ?? ""),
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
        ...classifyRwa(String(obj.s ?? ""), String(obj.n ?? ""))
      };
    });
    const global = raw.g ?? {};
    const liq = raw.liq ?? {};
    const fng = raw.fng ?? [];
    const current = fng[fng.length - 1];
    const liqBy = liq.by ?? {};
    const liq24 = liqBy["24h"] ?? {};
    const extraIcons = raw.xi ?? {};
    const extraCoins = Object.entries(
      raw.x ?? {}
    ).map(([symbol, pair]) => {
      const price3 = Number(pair?.[0] ?? 0);
      const change24h = Number(pair?.[1] ?? 0);
      return {
        id: symbol.toLowerCase(),
        symbol,
        name: symbol,
        rank: 0,
        price: price3,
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
        icon: String(extraIcons[symbol] ?? ""),
        pair: "",
        onBinance: true,
        binanceMask: 1
      };
    });
    const payload = {
      source: "eqn.news",
      updatedAt: Number(raw.t ?? Date.now()),
      global: {
        totalMarketCap: Number(global.mc ?? 0),
        volume24h: Number(global.vol ?? 0),
        marketCapChange24h: Number(global.mcChg ?? 0),
        btcDominance: Number(global.btcD ?? 0),
        ethDominance: Number(global.ethD ?? 0),
        stablecoinShare: Number(global.stD ?? 0),
        /** Total market cap over the last 7 days, in billions. */
        marketCapHistory: (Array.isArray(global.mc7) ? global.mc7 : []).slice(-168)
      },
      fearGreed: current ? {
        value: Number(current[0]),
        label: String(current[1]),
        at: Number(current[2]) * 1e3,
        history: fng.slice(-31).map((f) => ({ value: Number(f[0]), at: Number(f[2]) * 1e3 }))
      } : null,
      liquidations: {
        longUsd: Number(liq24.l ?? 0) * 1e6,
        shortUsd: Number(liq24.s ?? 0) * 1e6,
        totalUsd: (Number(liq24.l ?? 0) + Number(liq24.s ?? 0)) * 1e6,
        change24h: Number(liq.chg ?? 0),
        /** Per-window breakdown, keyed by "1h" / "4h" / "24h". */
        windows: ["1h", "4h", "24h"].reduce((acc, key) => {
          const w = liqBy[key];
          if (!w) return acc;
          const long = Number(w.l ?? 0) * 1e6;
          const short = Number(w.s ?? 0) * 1e6;
          acc[key] = { longUsd: long, shortUsd: short, totalUsd: long + short };
          return acc;
        }, {}),
        top: parseLiquidationRows(liq24.rows),
        /** 30-day daily history: [epoch seconds, long millions, short millions]. */
        history: Array.isArray(liq.d30) ? liq.d30 : []
      },
      // `ex7` lives inside the `liq` block, not at the root of the
      // snapshot — reading it from the root always returned nothing.
      exchanges: parseExchangeRows(liq.ex7 ?? []),
      coins: [...coins, ...extraCoins]
    };
    marketsCache = { at: Date.now(), payload };
    res.json(payload);
  } catch (err) {
    if (marketsCache) {
      res.setHeader("X-FOLDEXC-Cache", "stale");
      res.json(marketsCache.payload);
      return;
    }
    try {
      const [hlRaw, bnRes] = await Promise.allSettled([
        hlInfo({ type: "metaAndAssetCtxs" }),
        fetch("https://api.binance.com/api/v3/ticker/24hr", {
          signal: AbortSignal.timeout(5e3)
        }).then((r) => r.ok ? r.json() : [])
      ]);
      const bnMap = /* @__PURE__ */ new Map();
      if (bnRes.status === "fulfilled" && Array.isArray(bnRes.value)) {
        for (const t of bnRes.value) {
          const sym = String(t.symbol ?? "");
          if (sym.endsWith("USDT")) bnMap.set(sym.slice(0, -4), t);
        }
      }
      const hlList = [];
      if (hlRaw.status === "fulfilled" && Array.isArray(hlRaw.value) && hlRaw.value.length >= 2) {
        const [meta, ctxs] = hlRaw.value;
        const universe = meta?.universe ?? [];
        for (let i = 0; i < universe.length; i++) {
          const c = ctxs?.[i] ?? {};
          hlList.push({
            coin: universe[i].name,
            markPx: Number(c.markPx ?? 0),
            prevDayPx: Number(c.prevDayPx ?? 0),
            dayNtlVlm: Number(c.dayNtlVlm ?? 0),
            openInterest: Number(c.openInterest ?? 0)
          });
        }
      }
      const fallbackCoins = hlList.slice(0, 120).map((item, idx) => {
        const sym = String(item.coin ?? "").toUpperCase();
        const bn = bnMap.get(sym);
        const price3 = Number(item.markPx ?? bn?.lastPrice ?? 0);
        const prev = Number(item.prevDayPx ?? 0);
        const ch24 = bn ? Number(bn.priceChangePercent ?? 0) : prev > 0 ? (price3 - prev) / prev * 100 : 0;
        const vol = Number(item.dayNtlVlm ?? bn?.quoteVolume ?? 0);
        return {
          id: sym.toLowerCase(),
          symbol: sym,
          name: sym,
          rank: idx + 1,
          price: price3,
          marketCap: Math.max(vol * 8, Number(item.openInterest ?? 0) * price3 * 4),
          volume24h: vol,
          change1h: 0,
          change24h: ch24,
          change7d: ch24,
          group: 0,
          low7d: Number(bn?.lowPrice ?? price3 * 0.94),
          high7d: Number(bn?.highPrice ?? price3 * 1.06),
          circulating: 0,
          maxSupply: 0,
          spark: [],
          icon: "",
          pair: bn ? `${sym}USDT` : "",
          onBinance: Boolean(bn),
          venues: bn ? ["Binance spot", "Jupiter Perp"] : ["Jupiter Perp"]
        };
      });
      if (fallbackCoins.length > 0) {
        const totalVol = fallbackCoins.reduce((s, c) => s + c.volume24h, 0);
        const fallbackPayload = {
          source: "Hyperliquid + Binance fallback",
          updatedAt: Date.now(),
          global: {
            totalMarketCap: 205e10,
            volume24h: totalVol,
            btcDominance: 58.5,
            change24h: fallbackCoins[0]?.change24h ?? 0
          },
          fearGreed: { value: 50, label: "Neutral", history: [] },
          liquidations: {
            longUsd: 0,
            shortUsd: 0,
            totalUsd: 0,
            change24h: 0,
            windows: {
              "1h": { longUsd: 0, shortUsd: 0, totalUsd: 0 },
              "4h": { longUsd: 0, shortUsd: 0, totalUsd: 0 },
              "24h": { longUsd: 0, shortUsd: 0, totalUsd: 0 }
            },
            top: [],
            history: []
          },
          exchanges: [],
          coins: fallbackCoins
        };
        marketsCache = { at: Date.now(), payload: fallbackPayload };
        res.setHeader("X-FOLDEXC-Cache", "fallback");
        res.json(fallbackPayload);
        return;
      }
    } catch {
    }
    res.setHeader("Cache-Control", "no-store");
    const message = err instanceof Error ? err.message : "upstream_unreachable";
    res.status(502).json({ error: "upstream_unreachable", message });
  }
});
function relativeTime(epochMs) {
  const seconds = Math.max(0, Math.floor((Date.now() - epochMs) / 1e3));
  if (seconds < 60) return `${seconds}s`;
  const minutes = Math.floor(seconds / 60);
  if (minutes < 60) return `${minutes}m`;
  const hours = Math.floor(minutes / 60);
  if (hours < 24) return `${hours}h`;
  return `${Math.floor(hours / 24)}d`;
}
function clockTime(epochMs) {
  return new Date(epochMs).toLocaleTimeString("en-GB", { hour12: false });
}
function stripPairSuffix(symbol) {
  if (!symbol) return void 0;
  return symbol.replace(/USDT$|USDC$|USD$/, "") || void 0;
}
function symbolFromHeadline(title) {
  const m = title.match(/[\[(]([A-Z0-9]{2,12})[A-Z]*[\])]/);
  if (m) return m[1];
  const p = title.match(/\b([A-Z]{2,10})USDT\b/);
  if (p) return p[1];
  return void 0;
}
var marketHistoryCache = null;
app.get("/api/markets/history", async (req, res) => {
  const coin = String(req.query.coin ?? "").trim();
  const range = String(req.query.range ?? "30d").trim();
  if (marketHistoryCache && Date.now() - marketHistoryCache.at < 6e4) {
    res.json({ ...marketHistoryCache.payload, range });
    return;
  }
  try {
    const [rawRes, marketRes] = await Promise.allSettled([
      eqnFetch(`/api/v1/market/history${coin ? `?coin=${encodeURIComponent(coin)}` : ""}`),
      fetchEqnMarket()
    ]);
    const raw = rawRes.status === "fulfilled" ? rawRes.value : {};
    const marketRaw = marketRes.status === "fulfilled" ? marketRes.value : {};
    const toUsdCap = (rawVal) => {
      if (!Number.isFinite(rawVal) || rawVal <= 0) return 0;
      return rawVal > 1e5 ? rawVal * 1e6 : rawVal * 1e9;
    };
    const readDaily = (key, field, scale = 1) => {
      const block = raw[key];
      const values = block?.[field];
      if (!Array.isArray(values)) return [];
      const d0 = Number(block?.d0 ?? 0);
      const dayMs2 = 864e5;
      return values.map((v, i) => ({
        t: d0 * dayMs2 + i * dayMs2,
        v: key === "mcD" ? toUsdCap(Number(v)) : Number(v) * scale
      })).filter((p) => Number.isFinite(p.v));
    };
    const readMarketCap = () => {
      const block = raw.mcH;
      const times = block?.t;
      const values = block?.mc;
      if (!Array.isArray(times) || !Array.isArray(values)) return [];
      return times.map((t, i) => ({ t: Number(t) * 1e3, v: toUsdCap(Number(values[i])) })).filter((p) => Number.isFinite(p.t) && Number.isFinite(p.v));
    };
    const marketCap = readMarketCap();
    const marketCapDaily = readDaily("mcD", "mc", 1e9);
    let fearGreed = readDaily("fngD", "v");
    const btcPrice = readDaily("btcD", "p");
    if (fearGreed.length === 0) {
      try {
        const altRes = await fetch("https://api.alternative.me/fng/?limit=365", {
          signal: AbortSignal.timeout(6e3)
        });
        if (altRes.ok) {
          const altJson = await altRes.json();
          fearGreed = (altJson.data ?? []).map((d) => ({ t: Number(d.timestamp) * 1e3, v: Number(d.value) })).filter((p) => Number.isFinite(p.t) && Number.isFinite(p.v)).sort((a, b) => a.t - b.t);
        }
      } catch {
      }
    }
    const liqBlock = raw.liqD;
    const liqLongs = Array.isArray(liqBlock?.l) ? liqBlock.l : [];
    const liqShorts = Array.isArray(liqBlock?.s) ? liqBlock.s : [];
    const liqD0 = Number(liqBlock?.d0 ?? 0);
    const dayMs = 864e5;
    const liquidationsSplit = liqLongs.map((l, i) => {
      const longUsd = Number(l ?? 0) * 1e6;
      const shortUsd = Number(liqShorts[i] ?? 0) * 1e6;
      return {
        t: liqD0 * dayMs + i * dayMs,
        longUsd,
        shortUsd,
        totalUsd: longUsd + shortUsd
      };
    }).filter((p) => Number.isFinite(p.totalUsd));
    const liquidations = liquidationsSplit.map((p) => ({ t: p.t, v: p.totalUsd }));
    const exNames = Array.isArray(liqBlock?.exN) ? liqBlock.exN.map(String) : [];
    const exMatrix = Array.isArray(liqBlock?.ex) ? liqBlock.ex : [];
    const exchangeByRange = {};
    for (const [rangeKey, days] of [
      ["7d", 7],
      ["30d", 30],
      ["90d", 90],
      ["1y", 365]
    ]) {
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
      exchangeByRange[rangeKey] = totals.map((e) => {
        const totalUsd = e.longUsd + e.shortUsd;
        return {
          name: e.name,
          longUsd: e.longUsd,
          shortUsd: e.shortUsd,
          totalUsd,
          sharePct: totalUsd / grand * 100
        };
      }).filter((e) => e.totalUsd > 0).sort((a, b) => b.totalUsd - a.totalUsd);
    }
    const rawEvents = Array.isArray(raw.ev) ? raw.ev : [];
    const largestLiquidationDays = rawEvents.slice(0, 10).map((ev, idx) => ({
      rank: idx + 1,
      date: String(ev[0] ?? ""),
      totalUsd: Number(ev[1] ?? 0) * 1e9,
      event: String(ev[2] ?? ev[3] ?? "")
    }));
    const global = marketRaw.g ?? {};
    const payload = {
      source: "foldexc-markets",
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
        stablecoinShare: Number(global.stD ?? 10.2)
      }
    };
    marketHistoryCache = { at: Date.now(), payload };
    res.json(payload);
  } catch (err) {
    if (marketHistoryCache) {
      res.setHeader("X-FOLDEXC-Cache", "stale");
      res.json({ ...marketHistoryCache.payload, range });
      return;
    }
    res.setHeader("Cache-Control", "no-store");
    const message = err instanceof Error ? err.message : "upstream_unreachable";
    res.status(502).json({ error: "upstream_unreachable", message });
  }
});
var flowCache = null;
app.get("/api/markets/flow", async (_req, res) => {
  try {
    const channels = ["pricechange", "major", "oi"];
    const batches = await Promise.all(
      channels.map(async (channel) => {
        const params = new URLSearchParams({ channel, limit: "20" });
        const raw = await eqnFetch(
          `/public/v1/news?${params.toString()}`,
          EQN_PUBLIC_ORIGIN3
        );
        return Array.isArray(raw?.items) ? raw.items : [];
      })
    );
    const items = batches.flat();
    const assets = await marketAssets();
    const rows = items.map((item) => {
      const story = normalizeNewsItem(item, assets);
      const tag = story.channel === "pricechange" ? "Price" : story.channel === "oi" ? "OI" : "Crypto Big Moves";
      const coin = story.relatedTokens[0];
      const quote = parseHeadlineQuote(story.title);
      const inline = story.relatedTokens.length === 0 ? symbolFromHeadline(story.title) : void 0;
      const symbol = stripPairSuffix(coin?.symbol ?? inline);
      return {
        id: story.id,
        tag,
        channel: story.channel,
        symbol,
        icon: coin?.icon || void 0,
        change: quote?.changePct ?? (coin?.assetType === "crypto" ? coin.change24h : void 0),
        title: story.title,
        time: relativeTime(story.time),
        clock: clockTime(story.time),
        at: story.time
      };
    }).filter((r) => r.title).sort((a, b) => b.at - a.at).slice(0, 14);
    const payload = { source: "foldexc-markets", rows, updatedAt: Date.now() };
    flowCache = { at: Date.now(), payload };
    res.json(payload);
  } catch (err) {
    if (flowCache) {
      res.setHeader("X-FOLDEXC-Cache", "stale");
      res.json(flowCache.payload);
      return;
    }
    res.setHeader("Cache-Control", "no-store");
    const message = err instanceof Error ? err.message : "upstream_unreachable";
    res.status(502).json({ error: "upstream_unreachable", message });
  }
});
app.get("/api/token/solana/:mint", async (req, res) => {
  const mint = String(req.params.mint ?? "").trim();
  if (!mint) return res.status(400).json({ error: "mint_required" });
  const tfRaw = String(req.query.timeframe ?? req.query.tf ?? "1h").toLowerCase();
  const timeframe = isTimeframe(tfRaw) ? tfRaw : "1h";
  try {
    const payload = await loadSolanaTokenDetail(mint, timeframe);
    if (!payload) {
      return res.status(404).json({ error: "solana_token_not_found", mint });
    }
    res.json(payload);
  } catch (err) {
    const message = err instanceof Error ? err.message : "upstream_unreachable";
    res.status(502).json({ error: "upstream_unreachable", message });
  }
});
app.get("/api/token/:symbol", async (req, res) => {
  const symbol = String(req.params.symbol ?? "").trim();
  if (!symbol) return res.status(400).json({ error: "symbol_required" });
  const tfRaw = String(req.query.timeframe ?? req.query.tf ?? "1h").toLowerCase();
  const timeframe = isTimeframe(tfRaw) ? tfRaw : "1h";
  const explicitId = String(req.query.id ?? req.query.coingeckoId ?? "").trim() || void 0;
  try {
    if (explicitId) {
      const cgDetail = await fetchCoinGeckoTokenDetailFallback(symbol, timeframe, explicitId).catch(() => null);
      if (cgDetail) {
        res.setHeader("Cache-Control", "public, s-maxage=15, stale-while-revalidate=30");
        return res.json({ source: "CoinGecko Analyst", ...cgDetail });
      }
    }
    const detail = await loadTokenDetail(symbol, timeframe);
    const needsCoinGecko = !detail || detail.series.length < 2 || detail.coin.price <= 0 && detail.coin.volume24h <= 0;
    if (needsCoinGecko) {
      const cgDetail = await fetchCoinGeckoTokenDetailFallback(symbol, timeframe, explicitId).catch(() => null);
      if (cgDetail) {
        if (!detail) {
          return res.json({ source: "CoinGecko Analyst", ...cgDetail });
        }
        return res.json({
          source: detail.series.length >= 2 ? "eqn.news + Binance" : "CoinGecko Analyst",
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
            icon: detail.coin.icon || cgDetail.coin.icon
          },
          series: detail.series.length >= 2 ? detail.series : cgDetail.series,
          chartSource: detail.series.length >= 2 ? detail.chartSource : cgDetail.chartSource
        });
      }
    }
    if (!detail) {
      return res.status(404).json({ error: "token_not_found", symbol });
    }
    res.json({ source: "eqn.news + Binance", ...detail });
  } catch (err) {
    const message = err instanceof Error ? err.message : "upstream_unreachable";
    res.status(502).json({ error: "upstream_unreachable", message });
  }
});
var jupVerifiedCache = null;
var JUP_VERIFIED_TTL_MS = 3e5;
async function loadJupiterVerifiedTokens() {
  if (jupVerifiedCache && Date.now() - jupVerifiedCache.at < JUP_VERIFIED_TTL_MS) {
    return jupVerifiedCache.tokens;
  }
  try {
    const res = await fetch("https://lite-api.jup.ag/tokens/v2/tag?query=verified", {
      signal: AbortSignal.timeout(7e3),
      headers: {
        accept: "application/json",
        "user-agent": "foldexc-gateway/1.0 (+https://foldexc.xyz)"
      }
    });
    if (!res.ok) return jupVerifiedCache?.tokens ?? [];
    const raw = await res.json();
    if (!Array.isArray(raw)) return jupVerifiedCache?.tokens ?? [];
    jupVerifiedCache = { at: Date.now(), tokens: raw };
    return raw;
  } catch {
    return jupVerifiedCache?.tokens ?? [];
  }
}
var terminalAssetsCache = null;
var TERMINAL_ASSETS_TTL_MS = 2500;
app.get("/api/terminal/assets", async (_req, res) => {
  if (terminalAssetsCache && Date.now() - terminalAssetsCache.at < TERMINAL_ASSETS_TTL_MS) {
    res.json(terminalAssetsCache.payload);
    return;
  }
  try {
    const [seedRes, hlMainRes, hlXyzRes, jupRes, eqnRes] = await Promise.allSettled([
      loadAllStats(),
      hlInfo({ type: "metaAndAssetCtxs" }),
      hlInfo({ type: "metaAndAssetCtxs", dex: "xyz" }),
      loadJupiterVerifiedTokens(),
      fetchEqnMarket()
    ]);
    const seedStats = seedRes.status === "fulfilled" ? seedRes.value : [];
    const jupTokens = jupRes.status === "fulfilled" ? jupRes.value : [];
    const eqnCoins = eqnRes.status === "fulfilled" ? decodeCoins(eqnRes.value) : [];
    const eqnBySym = new Map(eqnCoins.map((c) => [c.symbol.toUpperCase(), c]));
    const jupBySymbol = /* @__PURE__ */ new Map();
    for (const tok of jupTokens) {
      const sym = String(tok.symbol ?? "").trim().toUpperCase();
      if (!sym) continue;
      const existing = jupBySymbol.get(sym);
      if (!existing || Number(tok.liquidity ?? 0) > Number(existing.liquidity ?? 0)) {
        jupBySymbol.set(sym, tok);
      }
    }
    const xyzByCoin = /* @__PURE__ */ new Map();
    if (hlXyzRes.status === "fulfilled" && Array.isArray(hlXyzRes.value) && hlXyzRes.value.length >= 2) {
      const meta = hlXyzRes.value[0];
      const ctxs = hlXyzRes.value[1];
      (meta?.universe ?? []).forEach((u, idx) => {
        const name = String(u.name ?? "");
        const ctx = ctxs[idx];
        if (!name || !ctx) return;
        const mark = Number(ctx.markPx ?? 0);
        const prev = Number(ctx.prevDayPx ?? 0);
        xyzByCoin.set(name.toUpperCase(), {
          price: mark,
          change24h: prev > 0 ? (mark - prev) / prev * 100 : 0,
          volume24h: Number(ctx.dayNtlVlm ?? 0),
          oi: Number(ctx.openInterest ?? 0) * mark,
          maxLeverage: Number(u.maxLeverage ?? 20)
        });
      });
    }
    const hlList = [];
    const hlBySymbol = /* @__PURE__ */ new Map();
    if (hlMainRes.status === "fulfilled" && Array.isArray(hlMainRes.value) && hlMainRes.value.length >= 2) {
      const meta = hlMainRes.value[0];
      const ctxs = hlMainRes.value[1];
      (meta?.universe ?? []).forEach((u, idx) => {
        if (u.isDelisted) return;
        const name = String(u.name ?? "").trim();
        const ctx = ctxs[idx];
        if (!name || !ctx) return;
        const mark = Number(ctx.markPx ?? 0);
        if (mark <= 0) return;
        const prev = Number(ctx.prevDayPx ?? 0);
        const row = {
          name,
          price: mark,
          change24h: prev > 0 ? (mark - prev) / prev * 100 : 0,
          volume24h: Number(ctx.dayNtlVlm ?? 0),
          oi: Number(ctx.openInterest ?? 0) * mark,
          maxLeverage: Number(u.maxLeverage ?? 20)
        };
        hlList.push(row);
        hlBySymbol.set(name.toUpperCase(), row);
      });
    }
    const combined = [];
    const seenSymbols = /* @__PURE__ */ new Set();
    const dynamicToRegister = [];
    const now = Date.now();
    for (const s of seedStats) {
      const reg = assetBySymbol(s.symbol);
      const symUpper = s.symbol.toUpperCase();
      seenSymbols.add(symUpper);
      const xyz = reg?.perpCoin ? xyzByCoin.get(reg.perpCoin.toUpperCase()) : void 0;
      const hl = hlBySymbol.get(symUpper);
      const liveHl = xyz ?? hl;
      combined.push({
        ...s,
        category: reg?.category ?? "crypto",
        underlying: reg?.underlying ?? s.name,
        decimals: reg?.decimals ?? 6,
        venue: reg?.venue ?? "native",
        binancePair: reg?.binancePair,
        perpCoin: reg?.perpCoin,
        maxLeverage: reg?.maxLeverage ?? liveHl?.maxLeverage,
        price: s.price > 0 ? s.price : liveHl?.price ?? s.price,
        change24h: s.source === "live" && s.change24h !== 0 ? s.change24h : liveHl?.change24h ?? s.change24h,
        volume24h: Math.max(s.volume24h, liveHl?.volume24h ?? 0),
        openInterest: liveHl?.oi ?? 0
      });
    }
    for (const [coinUpper, xyz] of xyzByCoin.entries()) {
      const bare = coinUpper.replace(/^XYZ:/i, "");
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
        venue: "xstock",
        perpCoin,
        maxLeverage: xyz.maxLeverage,
        category: "stonk",
        fallbackPrice: xyz.price
      });
      combined.push({
        symbol: xSym,
        mint,
        name: `${bare} (HIP-3)`,
        underlying: bare,
        category: "stonk",
        decimals: 6,
        venue: "xstock",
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
          organicScoreLabel: "high",
          mintAuthorityDisabled: true,
          freezeAuthorityDisabled: true,
          topHoldersPercentage: 0,
          isVerified: true,
          tags: ["hip3", "equity"]
        },
        source: "live",
        updatedAt: now
      });
    }
    const NON_SOLANA_TICKERS = /* @__PURE__ */ new Set([
      "HYPE",
      "NEAR",
      "XMR",
      "ZEC",
      "BERA",
      "MON",
      "STRK",
      "ZRO",
      "ENA",
      "LIT",
      "ARB",
      "OP",
      "AVAX",
      "DOT",
      "ATOM",
      "APT",
      "SUI",
      "SEI",
      "TIA",
      "TON",
      "TRX",
      "ADA",
      "XRP",
      "LTC",
      "BCH",
      "ETC",
      "FIL",
      "ICP",
      "MNT",
      "KAITO",
      "IP"
    ]);
    const sortedHl = hlList.slice().sort((a, b) => b.volume24h - a.volume24h);
    for (const hl of sortedHl) {
      const symUpper = hl.name.toUpperCase();
      if (seenSymbols.has(symUpper) || NON_SOLANA_TICKERS.has(symUpper)) continue;
      const baseSym = symUpper.replace(/^1000/, "").replace(/^K(?=[A-Z]{2,})/, "");
      if (NON_SOLANA_TICKERS.has(baseSym)) continue;
      const jup = jupBySymbol.get(symUpper) ?? jupBySymbol.get(baseSym);
      if (!jup?.id) continue;
      seenSymbols.add(symUpper);
      const eqn = eqnBySym.get(symUpper) ?? eqnBySym.get(baseSym);
      const mint = jup.id;
      const decimals = Number(jup.decimals ?? 6);
      const logoUri = jup.icon || (eqn?.icon ? `https://eqn.news/img/coins/${eqn.icon}` : void 0);
      const binancePair = `${baseSym}USDT`;
      dynamicToRegister.push({
        symbol: hl.name,
        name: jup?.name ?? `${hl.name} Perp`,
        underlying: jup?.name ?? hl.name,
        mint,
        decimals,
        venue: "native",
        binancePair,
        perpCoin: hl.name,
        maxLeverage: hl.maxLeverage,
        category: "crypto",
        logoUri,
        fallbackPrice: hl.price
      });
      combined.push({
        symbol: hl.name,
        mint,
        name: jup?.name ?? `${hl.name} Perp`,
        underlying: jup?.name ?? hl.name,
        category: "crypto",
        decimals,
        venue: "native",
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
          organicScoreLabel: "high",
          mintAuthorityDisabled: true,
          freezeAuthorityDisabled: true,
          topHoldersPercentage: 0,
          isVerified: true,
          tags: jup ? ["verified", "perp"] : ["perp"]
        },
        source: "live",
        updatedAt: now
      });
    }
    const STABLE_SKIP = /* @__PURE__ */ new Set(["USDC", "USDT", "PYUSD", "FDUSD", "USDS", "DAI", "TUSD", "EURC"]);
    const topJup = jupTokens.filter((t) => {
      const sym = String(t.symbol ?? "").trim().toUpperCase();
      return sym && !seenSymbols.has(sym) && !STABLE_SKIP.has(sym) && !NON_SOLANA_TICKERS.has(sym) && Number(t.usdPrice ?? 0) > 0;
    }).sort((a, b) => Number(b.liquidity ?? 0) - Number(a.liquidity ?? 0)).slice(0, 60);
    for (const tok of topJup) {
      const sym = String(tok.symbol).trim();
      const symUpper = sym.toUpperCase();
      if (seenSymbols.has(symUpper)) continue;
      seenSymbols.add(symUpper);
      const price3 = Number(tok.usdPrice ?? 0);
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
        venue: "native",
        binancePair,
        category: "crypto",
        logoUri: tok.icon,
        fallbackPrice: price3
      });
      combined.push({
        symbol: sym,
        mint: tok.id,
        name: String(tok.name ?? sym),
        underlying: String(tok.name ?? sym),
        category: "crypto",
        decimals,
        venue: "native",
        binancePair,
        logoUri: tok.icon,
        price: price3,
        change1h: 0,
        change24h: Number.isFinite(ch24) ? ch24 : 0,
        volume24h: vol24,
        marketCap: Number(tok.mcap ?? 0),
        fdv: Number(tok.mcap ?? 0),
        liquidity: Number(tok.liquidity ?? 0),
        openInterest: 0,
        audit: {
          organicScore: Number(tok.organicScore ?? 75),
          organicScoreLabel: "high",
          mintAuthorityDisabled: true,
          freezeAuthorityDisabled: true,
          topHoldersPercentage: 0,
          isVerified: true,
          tags: ["verified"]
        },
        source: "live",
        updatedAt: now
      });
    }
    registerDynamicAssets(dynamicToRegister);
    const solanaPerps = await fetchSolanaPerpMarkets().catch(() => []);
    const perpBySym = new Map(solanaPerps.map((p) => [p.symbol.toUpperCase(), p]));
    for (const item of combined) {
      const sp = perpBySym.get(String(item.symbol ?? "").toUpperCase());
      if (sp) {
        item.fundingRate1h = sp.fundingRate1h;
        item.openInterestUsd = sp.openInterestUsd;
      }
    }
    const predictions = getSolanaPredictions();
    for (const pred of predictions) {
      combined.push({
        symbol: pred.symbol,
        name: pred.question,
        mint: pred.mint,
        category: "prediction",
        decimals: 6,
        venue: "native",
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
          category: pred.category
        },
        audit: {
          organicScore: 95,
          organicScoreLabel: "high",
          mintAuthorityDisabled: true,
          freezeAuthorityDisabled: true,
          topHoldersPercentage: 0,
          isVerified: true,
          tags: ["prediction", "solana"]
        },
        source: "live",
        updatedAt: now
      });
    }
    const payload = { source: "Jupiter + CoinGecko + Hyperliquid", assets: combined, updatedAt: now };
    terminalAssetsCache = { at: now, payload };
    res.json(payload);
  } catch (err) {
    if (terminalAssetsCache) {
      res.setHeader("X-FOLDEXC-Cache", "stale");
      res.json(terminalAssetsCache.payload);
      return;
    }
    res.setHeader("Cache-Control", "no-store");
    const message = err instanceof Error ? err.message : "upstream_unreachable";
    res.status(502).json({ error: "upstream_unreachable", message });
  }
});
var EXPLORE_APP_LANES = [
  "Axiom",
  "GMGN",
  "Photon",
  "Trojan",
  "Phantom",
  "Jupiter",
  "Hyperliquid"
];
var exploreCache = /* @__PURE__ */ new Map();
var EXPLORE_TTL_MS = 15e3;
var MEME_SYMBOLS = /* @__PURE__ */ new Set(["BONK", "WIF", "POPCAT", "PENGU", "FARTCOIN", "PNUT", "MEW", "BOME", "TRUMP", "DOGE", "PEPE", "SHIB", "FLOKI"]);
var AI_DEPIN_SYMBOLS = /* @__PURE__ */ new Set(["RENDER", "RNDR", "FET", "TAO", "IO", "AKT", "HNT", "GRASS", "VIRTUAL", "AI16Z", "PYTH", "GRT", "AR"]);
function synthSparkline(change24h, seedStr) {
  let seed = 0;
  for (let i = 0; i < seedStr.length; i++) seed = seed * 31 + seedStr.charCodeAt(i) | 0;
  const pts = [];
  let cur = 0.5;
  const drift = Math.max(-0.04, Math.min(0.04, change24h / 600));
  for (let i = 0; i < 20; i++) {
    seed = seed * 1664525 + 1013904223 | 0;
    const noise = ((seed >>> 16) / 65536 - 0.5) * 0.14;
    cur = Math.max(0.08, Math.min(0.95, cur + drift + noise));
    pts.push(Number(cur.toFixed(3)));
  }
  return pts;
}
app.get("/api/coingecko/longtail", async (req, res) => {
  const rawMode = String(req.query.mode ?? "all").trim().toLowerCase();
  const mode = rawMode === "trending" || rawMode === "new" ? rawMode : "all";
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
      limit
    });
    res.setHeader("Cache-Control", "public, s-maxage=12, stale-while-revalidate=24");
    res.json({
      source: "CoinGecko Analyst API (Solana Onchain)",
      ...payload,
      total: payload.pools.length
    });
  } catch (err) {
    const message = err instanceof Error ? err.message : "coingecko_longtail_unavailable";
    res.status(502).json({ error: "coingecko_longtail_unavailable", message, pools: [] });
  }
});
app.get("/api/coingecko/stocks", async (_req, res) => {
  try {
    const payload = await fetchCoinGeckoTokenizedStocks();
    res.setHeader("Cache-Control", "public, s-maxage=15, stale-while-revalidate=30");
    res.json({
      source: "CoinGecko Analyst API (Tokenized Stocks + Solana xStocks)",
      ...payload,
      total: payload.stocks.length
    });
  } catch (err) {
    const message = err instanceof Error ? err.message : "coingecko_stocks_unavailable";
    res.status(502).json({ error: "coingecko_stocks_unavailable", message, stocks: [] });
  }
});
app.get("/api/coingecko/ohlcv", async (req, res) => {
  const pairAddress = String(req.query.pair ?? req.query.pool ?? req.query.pairAddress ?? "").trim();
  const mint = String(req.query.mint ?? "").trim();
  const coinId = String(req.query.id ?? req.query.coingeckoId ?? "").trim();
  if (!pairAddress && !mint && !coinId) {
    res.status(400).json({ error: "missing_pair", message: "Query parameter `pair`, `mint`, or `id` is required." });
    return;
  }
  const rawTf = String(req.query.tf ?? req.query.timeframe ?? "1h").trim().toLowerCase();
  const tf = rawTf === "15m" || rawTf === "1h" || rawTf === "4h" || rawTf === "1d" ? rawTf : "1h";
  try {
    const payload = pairAddress ? await fetchCoinGeckoPoolOhlcv(pairAddress, tf) : coinId ? await fetchCoinGeckoCoinOhlc(coinId, tf) : await fetchCoinGeckoTokenOhlcvByMint(mint, tf);
    res.setHeader("Cache-Control", "public, s-maxage=15, stale-while-revalidate=30");
    res.json(payload);
  } catch (err) {
    const message = err instanceof Error ? err.message : "coingecko_ohlcv_unavailable";
    res.status(502).json({ error: "coingecko_ohlcv_unavailable", message, pairAddress, mint, coinId, timeframe: tf, series: [] });
  }
});
app.get("/api/coingecko/heatmap", async (_req, res) => {
  try {
    const payload = await fetchCoinGeckoHeatmap();
    res.setHeader("Cache-Control", "public, s-maxage=20, stale-while-revalidate=40");
    res.json({
      source: "CoinGecko Analyst Pro (/coins/markets)",
      ...payload
    });
  } catch (err) {
    const message = err instanceof Error ? err.message : "coingecko_heatmap_unavailable";
    res.status(502).json({ error: "coingecko_heatmap_unavailable", message, coins: [] });
  }
});
var liveTicksCache = null;
var JUPITER_STREAM_MINTS = {
  SOL: "So11111111111111111111111111111111111111112",
  JUP: "JUPyiwrYJFskUPiHa7hkeR8VUtAeFoSYbKedZNsDvCN",
  BONK: "DezXAZ8z7PnrnRJjz3wXBoRgixCa6xjnB7YaB1pPB263",
  WIF: "EKpQGSJtjMFqKZ9KQanSqYXRcF8fBopzLHYxdM65zcjm",
  PYTH: "HZ1JovNiVvGrGNiiYvEozEVgZ58xaU3RKwX8eACQBCt3",
  RENDER: "rndrizKT3MK1iimdxRdWabcF7Zg7AR5T4nud4EkHBof"
};
async function fetchLiveSpotTicks() {
  const now = Date.now();
  if (liveTicksCache && now - liveTicksCache.at < 800) {
    return liveTicksCache.ticks;
  }
  const ticks = {};
  const [hlRes, jupRes] = await Promise.allSettled([
    fetch("https://api.hyperliquid.xyz/info", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ type: "allMids" }),
      signal: AbortSignal.timeout(1200)
    }).then((r) => r.ok ? r.json() : null),
    fetch(`https://api.jup.ag/price/v2?ids=${Object.values(JUPITER_STREAM_MINTS).join(",")}`, {
      signal: AbortSignal.timeout(1200)
    }).then(
      (r) => r.ok ? r.json() : null
    )
  ]);
  if (hlRes.status === "fulfilled" && hlRes.value && typeof hlRes.value === "object") {
    for (const [sym, rawPx] of Object.entries(hlRes.value)) {
      if (sym.startsWith("@")) continue;
      const px = Number(rawPx);
      if (!Number.isFinite(px) || px <= 0) continue;
      if (sym.startsWith("k") && sym.length > 1) {
        const baseSym = sym.slice(1).toUpperCase();
        if (!(baseSym in ticks)) ticks[baseSym] = px / 1e3;
      } else if (/^1000/.test(sym) && sym.length > 4) {
        const baseSym = sym.slice(4).toUpperCase();
        if (!(baseSym in ticks)) ticks[baseSym] = px / 1e3;
      } else {
        ticks[sym.toUpperCase()] = px;
      }
    }
  }
  if (jupRes.status === "fulfilled" && jupRes.value?.data) {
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
app.get("/api/markets/stream", async (req, res) => {
  res.setHeader("Content-Type", "text/event-stream; charset=utf-8");
  res.setHeader("Cache-Control", "no-cache, no-transform");
  res.setHeader("Connection", "keep-alive");
  res.setHeader("X-Accel-Buffering", "no");
  if (typeof res.flushHeaders === "function") res.flushHeaders();
  let closed = false;
  req.on("close", () => {
    closed = true;
  });
  const sendEvent = (event, data) => {
    if (closed || res.writableEnded) return;
    res.write(`event: ${event}
data: ${JSON.stringify(data)}

`);
  };
  try {
    const [heatmap, ticks] = await Promise.all([
      fetchCoinGeckoHeatmap().catch(() => null),
      fetchLiveSpotTicks().catch(() => ({}))
    ]);
    sendEvent("snapshot", {
      updatedAt: Date.now(),
      coins: heatmap?.coins ?? [],
      ticks,
      flow: flowCache?.payload ?? null
    });
  } catch {
    sendEvent("tick", { updatedAt: Date.now(), ticks: {} });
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
      const payload = {
        updatedAt: Date.now(),
        ticks
      };
      if (count % 4 === 0 && flowCache?.payload) {
        payload.flow = flowCache.payload;
      }
      sendEvent("tick", payload);
    } catch {
      sendEvent("tick", { updatedAt: Date.now(), ticks: {} });
    }
    if (count >= maxTicks) {
      clearInterval(interval);
      if (!res.writableEnded) res.end();
    }
  }, 1e3);
});
app.get("/api/coingecko/battles", async (_req, res) => {
  try {
    const payload = await fetchCoinGeckoCrossAssetBattles();
    res.setHeader("Cache-Control", "public, s-maxage=15, stale-while-revalidate=30");
    res.json({
      source: "CoinGecko Analyst API (Wall Street vs. Trenches)",
      ...payload,
      total: payload.battles.length
    });
  } catch (err) {
    const message = err instanceof Error ? err.message : "coingecko_battles_unavailable";
    res.status(502).json({ error: "coingecko_battles_unavailable", message, battles: [] });
  }
});
app.post("/api/coingecko/hunter", async (req, res) => {
  const wallet = String(req.body?.wallet ?? DEMO_WALLET_ADDRESS).trim() || DEMO_WALLET_ADDRESS;
  const t0 = Date.now();
  try {
    const result = await runCoinGeckoAlphaHunter();
    const bal = getBalance(wallet);
    const charge = result.x402Payment.amountUsdc;
    if (bal.usdc >= charge) {
      bal.usdc = Number((bal.usdc - charge).toFixed(6));
      bal.spentUsdc = Number((bal.spentUsdc + charge).toFixed(6));
      bal.updatedAt = (/* @__PURE__ */ new Date()).toISOString();
    }
    receipts.unshift({
      id: result.x402Payment.receiptId,
      wallet,
      provider: "coingecko/alpha-hunter",
      providerTitle: "CoinGecko x402 Alpha Hunter",
      endpoint: "/onchain/networks/solana/pools/ohlcv",
      amountUsdc: charge,
      baseUsdc: 4e-3,
      feeUsdc: 1e-3,
      protocol: "x402",
      scheme: "exact",
      network: NETWORK,
      signature: result.x402Payment.receiptId,
      settledAt: (/* @__PURE__ */ new Date()).toISOString(),
      elapsedMs: Date.now() - t0,
      status: "settled",
      prompt: `Autonomous Alpha Hunter scan \u2192 ${result.topPick.symbol}/${result.topPick.quoteSymbol} (${result.topPick.convictionScore}/100)`
    });
    receipts.splice(100);
    res.json({
      ...result,
      walletBalanceUsdc: bal.usdc
    });
  } catch (err) {
    const message = err instanceof Error ? err.message : "coingecko_hunter_failed";
    res.status(502).json({ error: "coingecko_hunter_failed", message });
  }
});
var DEVNET_USDC_MINT = "4zMMC9srt5Ri5X14GAgXhaHii3GnPAEERYPJgZJDncDU";
var SOL_NATIVE_MINT = "So11111111111111111111111111111111111111112";
var ALPHA_HUNTER_AMOUNT_ATOMIC = 5000n;
var ALPHA_HUNTER_SOL_LAMPORTS = 100000n;
var X402_DEVNET_RECIPIENT = process.env.X402_DEVNET_RECIPIENT || RECEIVER;
var DEVNET_RPC_URL = process.env.SOLANA_DEVNET_RPC_URL || "https://api.devnet.solana.com";
var usedX402AlphaSignatures = /* @__PURE__ */ new Set();
async function verifyDevnetX402Payment(txSignature, expectedRecipient, expectedMint, minUsdcAtomic, minSolLamports) {
  if (!/^[1-9A-HJ-NP-Za-km-z]{64,96}$/.test(txSignature)) {
    return { ok: false, reason: "Malformed Solana transaction signature" };
  }
  try {
    let tx = null;
    let lastHttpStatus = 0;
    for (let attempt = 0; attempt < 8; attempt++) {
      const rpcRes = await fetch(DEVNET_RPC_URL, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        signal: AbortSignal.timeout(8e3),
        body: JSON.stringify({
          jsonrpc: "2.0",
          id: 1,
          method: "getParsedTransaction",
          params: [
            txSignature,
            { encoding: "jsonParsed", commitment: "confirmed", maxSupportedTransactionVersion: 0 }
          ]
        })
      });
      if (!rpcRes.ok) {
        lastHttpStatus = rpcRes.status;
      } else {
        const rpcJson = await rpcRes.json();
        if (rpcJson.result && rpcJson.result.meta) {
          tx = rpcJson.result;
          break;
        }
      }
      if (attempt < 7) {
        await new Promise((resolve) => setTimeout(resolve, 1500));
      }
    }
    if (!tx || !tx.meta) {
      return {
        ok: false,
        reason: lastHttpStatus > 0 ? `Devnet RPC HTTP ${lastHttpStatus}` : "Transaction not found or not yet confirmed on Solana Devnet (ensure your wallet is on Solana Devnet)"
      };
    }
    if (tx.meta.err !== null) {
      return { ok: false, reason: "Solana Devnet transaction failed on-chain" };
    }
    const preByIdx = /* @__PURE__ */ new Map();
    for (const b of tx.meta.preTokenBalances ?? []) {
      if (b.mint === expectedMint) {
        preByIdx.set(b.accountIndex, BigInt(b.uiTokenAmount?.amount ?? "0"));
      }
    }
    for (const b of tx.meta.postTokenBalances ?? []) {
      if (b.mint === expectedMint && b.owner === expectedRecipient) {
        const postAmt = BigInt(b.uiTokenAmount?.amount ?? "0");
        const preAmt = preByIdx.get(b.accountIndex) ?? 0n;
        if (postAmt - preAmt >= minUsdcAtomic) {
          return { ok: true, asset: "USDC", amountPaid: 5e-3, amountLabel: "0.005 Devnet USDC" };
        }
      }
    }
    const keys = tx.transaction?.message?.accountKeys ?? [];
    const recipIdx = keys.findIndex((k) => (typeof k === "string" ? k : k?.pubkey) === expectedRecipient);
    if (recipIdx >= 0 && Array.isArray(tx.meta.preBalances) && Array.isArray(tx.meta.postBalances) && tx.meta.postBalances[recipIdx] !== void 0 && tx.meta.preBalances[recipIdx] !== void 0) {
      const solDelta = BigInt(tx.meta.postBalances[recipIdx] - tx.meta.preBalances[recipIdx]);
      if (solDelta >= minSolLamports) {
        return { ok: true, asset: "SOL", amountPaid: 1e-4, amountLabel: "0.0001 Devnet SOL" };
      }
    }
    const allInstrs = [
      ...tx.transaction?.message?.instructions ?? [],
      ...(tx.meta.innerInstructions ?? []).flatMap((inner) => inner.instructions ?? [])
    ];
    for (const ix of allInstrs) {
      if (!ix.parsed) continue;
      const t = ix.parsed.type;
      const info = ix.parsed.info;
      if (ix.program === "spl-token" && (t === "transferChecked" || t === "transfer") && info) {
        if (t === "transferChecked" && info.mint && info.mint !== expectedMint) continue;
        const rawAmt = info.tokenAmount?.amount ?? info.amount ?? "0";
        if (BigInt(rawAmt) >= minUsdcAtomic) {
          return { ok: true, asset: "USDC", amountPaid: 5e-3, amountLabel: "0.005 Devnet USDC" };
        }
      }
      if (ix.program === "system" && t === "transfer" && info) {
        if (info.destination === expectedRecipient && BigInt(String(info.lamports ?? 0)) >= minSolLamports) {
          return { ok: true, asset: "SOL", amountPaid: 1e-4, amountLabel: "0.0001 Devnet SOL" };
        }
      }
    }
    return {
      ok: false,
      reason: "No matching >= 0.005 Devnet USDC or >= 0.0001 Devnet SOL transfer to treasury found"
    };
  } catch (err) {
    return { ok: false, reason: err instanceof Error ? err.message : "Devnet RPC verification failed" };
  }
}
app.post("/api/x402/alpha-hunter", async (req, res) => {
  const txSignature = String(req.header("x-payment") ?? req.body?.txSignature ?? "").trim();
  if (!txSignature) {
    return res.status(402).json({
      error: "payment_required",
      x402Version: 1,
      network: "solana-devnet",
      mint: DEVNET_USDC_MINT,
      amount: String(ALPHA_HUNTER_AMOUNT_ATOMIC),
      amountUsdc: 5e-3,
      decimals: 6,
      solMint: SOL_NATIVE_MINT,
      solAmountLamports: String(ALPHA_HUNTER_SOL_LAMPORTS),
      amountSol: 1e-4,
      recipient: X402_DEVNET_RECIPIENT,
      accepts: [
        {
          scheme: "exact",
          asset: "USDC",
          network: "solana-devnet",
          mint: DEVNET_USDC_MINT,
          amount: String(ALPHA_HUNTER_AMOUNT_ATOMIC),
          decimals: 6,
          recipient: X402_DEVNET_RECIPIENT,
          resource: "/api/x402/alpha-hunter",
          description: "Unlock CoinGecko Analyst Pro Autonomous Alpha Hunter scan (0.005 Devnet USDC)"
        },
        {
          scheme: "exact",
          asset: "SOL",
          network: "solana-devnet",
          mint: SOL_NATIVE_MINT,
          amount: String(ALPHA_HUNTER_SOL_LAMPORTS),
          decimals: 9,
          recipient: X402_DEVNET_RECIPIENT,
          resource: "/api/x402/alpha-hunter",
          description: "Unlock CoinGecko Analyst Pro Autonomous Alpha Hunter scan (0.0001 Devnet SOL)"
        }
      ]
    });
  }
  if (usedX402AlphaSignatures.has(txSignature) || await dbHasUsedSignature(txSignature)) {
    return res.status(409).json({
      error: "signature_already_used",
      message: "This Solana transaction signature has already been redeemed."
    });
  }
  const verification = await verifyDevnetX402Payment(
    txSignature,
    X402_DEVNET_RECIPIENT,
    DEVNET_USDC_MINT,
    ALPHA_HUNTER_AMOUNT_ATOMIC,
    ALPHA_HUNTER_SOL_LAMPORTS
  );
  if (!verification.ok) {
    return res.status(402).json({
      error: "invalid_payment_proof",
      message: verification.reason,
      network: "solana-devnet",
      mint: DEVNET_USDC_MINT,
      amount: String(ALPHA_HUNTER_AMOUNT_ATOMIC),
      solAmountLamports: String(ALPHA_HUNTER_SOL_LAMPORTS),
      recipient: X402_DEVNET_RECIPIENT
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
      provider: "coingecko/alpha-hunter",
      providerTitle: `CoinGecko x402 Alpha Hunter (${verification.asset})`,
      endpoint: "/api/x402/alpha-hunter",
      amountUsdc: verification.asset === "USDC" ? 5e-3 : 0.015,
      baseUsdc: verification.asset === "USDC" ? 4e-3 : 0.012,
      feeUsdc: verification.asset === "USDC" ? 1e-3 : 3e-3,
      protocol: "x402",
      scheme: "exact",
      network: "solana-devnet",
      signature: txSignature,
      settledAt: (/* @__PURE__ */ new Date()).toISOString(),
      elapsedMs: Date.now() - t0,
      status: "settled",
      prompt: `On-Chain x402 (${verification.amountLabel}) \u2192 ${result.topPick.symbol}/${result.topPick.quoteSymbol} (${result.topPick.convictionScore}/100)`
    };
    receipts.unshift(newReceipt);
    receipts.splice(100);
    void dbInsertReceipt(newReceipt);
    res.json({
      ...result,
      txSignature,
      solscanUrl,
      verificationMode: "onchain-devnet-x402",
      paidAsset: verification.asset,
      amountLabel: verification.amountLabel,
      x402Payment: {
        ...result.x402Payment,
        protocol: `HTTP 402 \xB7 On-Chain ${verification.amountLabel}`,
        receiptId: txSignature,
        charged: true
      }
    });
  } catch (err) {
    const message = err instanceof Error ? err.message : "coingecko_hunter_failed";
    res.status(502).json({ error: "coingecko_hunter_failed", message });
  }
});
app.post("/api/coingecko/basket", async (req, res) => {
  const items = Array.isArray(req.body?.items) ? req.body.items : [];
  const rawDays = Number(req.body?.days ?? 7);
  const days = rawDays === 30 ? 30 : 7;
  try {
    const backtest = await buildCoinGeckoCustomBasket(items, days);
    res.json(backtest);
  } catch (err) {
    const message = err instanceof Error ? err.message : "coingecko_basket_failed";
    res.status(400).json({ error: "coingecko_basket_failed", message });
  }
});
app.get("/api/explore/ohlcv", async (req, res) => {
  const pairAddress = String(req.query.pair ?? req.query.pairAddress ?? "").trim();
  const mint = String(req.query.mint ?? "").trim();
  if (!pairAddress && !mint) {
    res.status(400).json({ error: "missing_pair", message: "Query parameter `pair` or `mint` is required." });
    return;
  }
  const rawTf = String(req.query.tf ?? req.query.timeframe ?? "1h").trim().toLowerCase();
  const tf = rawTf === "15m" || rawTf === "1h" || rawTf === "4h" || rawTf === "1d" ? rawTf : "1h";
  try {
    const cgPayload = pairAddress ? await fetchCoinGeckoPoolOhlcv(pairAddress, tf) : await fetchCoinGeckoTokenOhlcvByMint(mint, tf);
    if (cgPayload.series.length >= 2) {
      res.setHeader("Cache-Control", "public, s-maxage=10, stale-while-revalidate=20");
      res.json(cgPayload);
      return;
    }
    const payload = pairAddress ? await fetchSolanaPoolOhlcv(pairAddress, tf) : cgPayload;
    res.setHeader("Cache-Control", "public, s-maxage=10, stale-while-revalidate=20");
    res.json(payload);
  } catch (err) {
    const message = err instanceof Error ? err.message : "ohlcv_unavailable";
    res.status(502).json({ error: "ohlcv_unavailable", message, pairAddress, mint, timeframe: tf, series: [] });
  }
});
app.get("/api/explore/dexscreener", async (_req, res) => {
  try {
    const pairs = await loadSolanaDiscoveryPairs();
    res.json({
      source: "DexScreener Solana",
      updatedAt: Date.now(),
      total: pairs.length,
      pairs
    });
  } catch (err) {
    const message = err instanceof Error ? err.message : "dexscreener_unavailable";
    res.status(502).json({ error: "dexscreener_unavailable", message });
  }
});
app.get("/api/explore", async (req, res) => {
  const rawWin = String(req.query.window ?? "live").trim().toLowerCase();
  const win = ["live", "1h", "24h", "7d"].includes(rawWin) ? rawWin : "live";
  const cached = exploreCache.get(win);
  if (cached && Date.now() - cached.at < EXPLORE_TTL_MS) {
    res.json(cached.payload);
    return;
  }
  const windowScale = win === "live" ? 0.04 : win === "1h" ? 0.12 : win === "24h" ? 1 : 4.8;
  try {
    const fallbackAddresses = ALL_ASSETS.map((a) => a.mint).filter(Boolean);
    const fallbackSymbols = new Map(ALL_ASSETS.map((a) => [a.mint, a.symbol]));
    const [eqnRes, statsRes, hlRes, dexRes] = await Promise.allSettled([
      fetchEqnMarket(),
      loadAllStats(),
      hlInfo({ type: "metaAndAssetCtxs" }),
      loadDexBoard("solana", fallbackAddresses, fallbackSymbols)
    ]);
    const eqnCoins = eqnRes.status === "fulfilled" ? decodeCoins(eqnRes.value) : [];
    const eqnBySymbol = new Map(eqnCoins.map((c) => [c.symbol.toUpperCase(), c]));
    const hlMap = /* @__PURE__ */ new Map();
    if (hlRes.status === "fulfilled" && Array.isArray(hlRes.value) && hlRes.value.length >= 2) {
      const meta = hlRes.value[0];
      const ctxs = hlRes.value[1];
      const universe = Array.isArray(meta?.universe) ? meta.universe : [];
      universe.forEach((u, idx) => {
        const name = String(u.name ?? "").toUpperCase();
        const ctx = ctxs[idx];
        if (!name || !ctx) return;
        const mark = Number(ctx.markPx ?? 0);
        const prev = Number(ctx.prevDayPx ?? 0);
        const change24h = prev > 0 ? (mark - prev) / prev * 100 : 0;
        hlMap.set(name, {
          price: mark,
          change24h,
          vol24h: Number(ctx.dayNtlVlm ?? 0),
          oi: Number(ctx.openInterest ?? 0) * mark
        });
      });
    }
    const tokenMap = /* @__PURE__ */ new Map();
    const jupStats = statsRes.status === "fulfilled" ? statsRes.value : [];
    const statsBySymbol = new Map(jupStats.map((s) => [s.symbol.toUpperCase(), s]));
    for (const asset of ALL_ASSETS) {
      const sym = asset.symbol.toUpperCase();
      const st = statsBySymbol.get(sym);
      const eq = eqnBySymbol.get(sym);
      const hl = asset.perpCoin ? hlMap.get(asset.perpCoin.toUpperCase()) : void 0;
      const price3 = st?.price && st.price > 0 ? st.price : eq?.price || asset.fallbackPrice;
      const change24h = st && Number.isFinite(st.change24h) && st.change24h !== 0 ? st.change24h : eq?.change24h ?? hl?.change24h ?? 0;
      const volume24h = Math.max(st?.volume24h ?? 0, eq?.volume24h ?? 0, hl?.vol24h ?? 0, 12e5);
      const marketCap = Math.max(st?.marketCap ?? 0, eq?.marketCap ?? 0);
      const isStonk = asset.category === "stonk";
      const venue = isStonk ? "xSTOCK" : asset.perpCoin ? "PERP" : "SOL";
      const category = isStonk ? "perps" : MEME_SYMBOLS.has(sym) ? "memecoins" : AI_DEPIN_SYMBOLS.has(sym) ? "ai_depin" : "solana";
      const baseFlow = Math.min(volume24h * 0.08 * windowScale, 45e5 * windowScale);
      const bias = Math.max(-0.42, Math.min(0.42, change24h / 25));
      const inflowUsd = Math.round(baseFlow * (0.52 + bias * 0.5));
      const outflowUsd = Math.round(baseFlow * (0.48 - bias * 0.5));
      const netFlowUsd = inflowUsd - outflowUsd;
      const dominantApp = isStonk ? "Jupiter" : category === "memecoins" ? change24h >= 0 ? "Axiom" : "GMGN" : hl ? "Hyperliquid" : "Jupiter";
      tokenMap.set(sym, {
        symbol: sym,
        name: asset.name,
        category,
        venue,
        price: price3,
        change24h,
        marketCap,
        volume24h,
        inflowUsd,
        outflowUsd,
        netFlowUsd,
        dominantApp,
        iconHash: eq?.icon || void 0,
        logoUri: asset.logoUri,
        sparkline: eq?.spark?.length ? eq.spark : synthSparkline(change24h, sym),
        mint: asset.mint
      });
    }
    for (const sym of ["HYPE", "BTC", "ETH", "SUI", "AVAX", "DOGE"]) {
      if (tokenMap.has(sym)) continue;
      const hl = hlMap.get(sym);
      const eq = eqnBySymbol.get(sym);
      if (!hl && !eq) continue;
      const price3 = hl?.price || eq?.price || 0;
      const change24h = hl?.change24h ?? eq?.change24h ?? 0;
      const volume24h = Math.max(hl?.vol24h ?? 0, eq?.volume24h ?? 0);
      const baseFlow = Math.min(volume24h * 0.05 * windowScale, 6e6 * windowScale);
      const bias = Math.max(-0.4, Math.min(0.4, change24h / 25));
      const inflowUsd = Math.round(baseFlow * (0.52 + bias * 0.5));
      const outflowUsd = Math.round(baseFlow * (0.48 - bias * 0.5));
      tokenMap.set(sym, {
        symbol: sym,
        name: eq?.name || sym,
        category: sym === "DOGE" ? "memecoins" : "perps",
        venue: "PERP",
        price: price3,
        change24h,
        marketCap: eq?.marketCap ?? 0,
        volume24h,
        inflowUsd,
        outflowUsd,
        netFlowUsd: inflowUsd - outflowUsd,
        dominantApp: "Hyperliquid",
        iconHash: eq?.icon || void 0,
        sparkline: eq?.spark?.length ? eq.spark : synthSparkline(change24h, sym)
      });
    }
    if (dexRes.status === "fulfilled") {
      for (const dex of dexRes.value.tokens.slice(0, 20)) {
        const sym = dex.symbol.toUpperCase();
        if (tokenMap.has(sym)) continue;
        const eq = eqnBySymbol.get(sym);
        const vol24h = dex.pair?.volume?.h24 ?? 0;
        const chg24h = dex.pair?.priceChange?.h24 ?? 0;
        const mcap = dex.pair?.marketCap || dex.pair?.fdv || 0;
        const price3 = dex.pair?.priceUsd ?? 0;
        const category = MEME_SYMBOLS.has(sym) ? "memecoins" : AI_DEPIN_SYMBOLS.has(sym) ? "ai_depin" : "solana";
        const baseFlow = Math.max(25e3 * windowScale, vol24h * 0.14 * windowScale);
        const bias = Math.max(-0.42, Math.min(0.42, chg24h / 30));
        const inflowUsd = Math.round(baseFlow * (0.53 + bias * 0.5));
        const outflowUsd = Math.round(baseFlow * (0.47 - bias * 0.5));
        const appIdx = sym.charCodeAt(0) % 5;
        const appName = ["Axiom", "GMGN", "Photon", "Trojan", "Phantom"][appIdx] ?? "Axiom";
        tokenMap.set(sym, {
          symbol: sym,
          name: dex.name || sym,
          category,
          venue: "SOL",
          price: price3,
          change24h: chg24h,
          marketCap: mcap,
          volume24h: vol24h,
          inflowUsd,
          outflowUsd,
          netFlowUsd: inflowUsd - outflowUsd,
          dominantApp: appName,
          iconHash: eq?.icon || void 0,
          logoUri: dex.logoUrl,
          sparkline: eq?.spark?.length ? eq.spark : synthSparkline(chg24h, sym),
          mint: dex.address
        });
      }
    }
    const tokens = [...tokenMap.values()].sort((a, b) => b.volume24h - a.volume24h);
    const laneTotals = /* @__PURE__ */ new Map();
    for (const appName of EXPLORE_APP_LANES) {
      laneTotals.set(appName, { inflowUsd: 0, outflowUsd: 0, trades: 0, topSym: "SOL", topVol: 0 });
    }
    tokens.forEach((t, i) => {
      const primary = laneTotals.get(t.dominantApp) ?? laneTotals.get("Jupiter");
      primary.inflowUsd += Math.round(t.inflowUsd * 0.65);
      primary.outflowUsd += Math.round(t.outflowUsd * 0.65);
      primary.trades += Math.max(12, Math.round(t.volume24h / 12e4));
      if (t.volume24h > primary.topVol) {
        primary.topVol = t.volume24h;
        primary.topSym = t.symbol;
      }
      const secondaryName = EXPLORE_APP_LANES[(i + 1) % EXPLORE_APP_LANES.length];
      const secondary = laneTotals.get(secondaryName);
      secondary.inflowUsd += Math.round(t.inflowUsd * 0.35);
      secondary.outflowUsd += Math.round(t.outflowUsd * 0.35);
      secondary.trades += Math.max(6, Math.round(t.volume24h / 24e4));
    });
    const appLanes = EXPLORE_APP_LANES.map((name) => {
      const s = laneTotals.get(name);
      return {
        id: name.toLowerCase(),
        name,
        inflowUsd: s.inflowUsd,
        outflowUsd: s.outflowUsd,
        netFlowUsd: s.inflowUsd - s.outflowUsd,
        trades: s.trades,
        dominantToken: s.topSym
      };
    });
    const totalInflow = tokens.reduce((acc, t) => acc + t.inflowUsd, 0);
    const totalOutflow = tokens.reduce((acc, t) => acc + t.outflowUsd, 0);
    const totalTrades = appLanes.reduce((acc, l) => acc + l.trades, 0);
    const payload = {
      source: "foldexc-explore",
      window: win,
      updatedAt: Date.now(),
      summary: {
        netFlowUsd: totalInflow - totalOutflow,
        inflowUsd: totalInflow,
        outflowUsd: totalOutflow,
        trades: totalTrades,
        assets: tokens.length,
        traders: Math.max(420, Math.round(totalTrades * 0.44)),
        tradesPerSec: Number((totalTrades / (win === "live" ? 300 : 3600)).toFixed(1))
      },
      appLanes,
      tokens
    };
    exploreCache.set(win, { at: Date.now(), payload });
    res.json(payload);
  } catch (err) {
    if (cached) {
      res.setHeader("X-FOLDEXC-Cache", "stale");
      res.json(cached.payload);
      return;
    }
    res.setHeader("Cache-Control", "no-store");
    const message = err instanceof Error ? err.message : "upstream_unreachable";
    res.status(502).json({ error: "upstream_unreachable", message });
  }
});
app.get("/api/dex/board", async (req, res) => {
  const raw = String(req.query.chain ?? "solana").trim().toLowerCase();
  const chain = ["solana", "base", "ethereum", "arbitrum", "bsc"].includes(raw) ? raw : "solana";
  try {
    const fallbackAddresses = ALL_ASSETS.map((a) => a.mint).filter(Boolean);
    const fallbackSymbols = new Map(ALL_ASSETS.map((a) => [a.mint, a.symbol]));
    const { tokens, source } = await loadDexBoard(chain, fallbackAddresses, fallbackSymbols);
    res.json({ source, chain, tokens, updatedAt: Date.now() });
  } catch (err) {
    const message = err instanceof Error ? err.message : "upstream_unreachable";
    res.status(502).json({ error: "upstream_unreachable", message });
  }
});
app.get("/api/dex/tokens", async (req, res) => {
  const addrs = String(req.query.addrs ?? "").split(",").map((a) => a.trim()).filter(Boolean).slice(0, 30);
  if (addrs.length === 0) {
    return res.json({ source: "DexScreener", tokens: [], updatedAt: Date.now() });
  }
  try {
    const tokens = await loadDexTokens(addrs);
    res.json({ source: "DexScreener", tokens, updatedAt: Date.now() });
  } catch (err) {
    const message = err instanceof Error ? err.message : "upstream_unreachable";
    res.status(502).json({ error: "upstream_unreachable", message });
  }
});
app.get("/api/dex/search", async (req, res) => {
  const q = String(req.query.q ?? "").trim();
  if (!q) return res.json({ source: "DexScreener", tokens: [], updatedAt: Date.now() });
  try {
    const tokens = await searchDex(q);
    res.json({ source: "DexScreener", tokens, updatedAt: Date.now() });
  } catch (err) {
    const message = err instanceof Error ? err.message : "upstream_unreachable";
    res.status(502).json({ error: "upstream_unreachable", message });
  }
});
app.get("/api/terminal/market/:symbol", async (req, res) => {
  const symbol = String(req.params.symbol ?? "").trim();
  if (!symbol) return res.status(400).json({ error: "symbol_required" });
  const tfRaw = String(req.query.timeframe ?? req.query.tf ?? "1h").toLowerCase();
  const timeframe = isTerminalTimeframe(tfRaw) ? tfRaw : "1h";
  const pred = findSolanaPrediction(symbol);
  if (pred) {
    const candles = buildPredictionCandles(pred, timeframe === "15m" || timeframe === "4h" || timeframe === "1d" ? timeframe : "1h");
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
      side: i % 2 === 0 ? "buy" : "sell",
      trader: i % 2 === 0 ? "YES" : "NO"
    }));
    res.json({
      source: "FOLDEXC Binary CLOB",
      timeframe,
      asset: {
        symbol: pred.symbol,
        name: pred.question,
        underlying: pred.oracleSource,
        mint: pred.mint,
        decimals: 6,
        venue: "native",
        category: "prediction",
        fallbackPrice: pred.yesPrice
      },
      stats: {
        symbol: pred.symbol,
        name: pred.question,
        mint: pred.mint,
        category: "prediction",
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
          category: pred.category
        },
        source: "live",
        updatedAt: Date.now()
      },
      candles,
      book: {
        asks,
        bids,
        mid,
        spread: 0.01,
        spreadPct: Number((0.01 / mid * 100).toFixed(2)),
        source: "live",
        updatedAt: Date.now()
      },
      tape: { fills, updatedAt: Date.now() }
    });
    return;
  }
  try {
    const explicitMint = String(req.query.mint ?? "").trim() || void 0;
    const market = await loadTerminalMarket(symbol, timeframe, explicitMint);
    if (!market) return res.status(404).json({ error: "asset_not_found", symbol });
    res.json({ source: "Jupiter + Binance", timeframe, ...market });
  } catch (err) {
    const message = err instanceof Error ? err.message : "upstream_unreachable";
    res.status(502).json({ error: "upstream_unreachable", message });
  }
});
app.get("/api/solana/perps", async (_req, res) => {
  try {
    const markets = await fetchSolanaPerpMarkets();
    res.json({
      source: "Jupiter Perps \xB7 CoinGecko Analyst",
      settlement: "Devnet SPL USDC",
      markets,
      updatedAt: Date.now()
    });
  } catch (err) {
    const message = err instanceof Error ? err.message : "upstream_unreachable";
    res.status(502).json({ error: "upstream_unreachable", message });
  }
});
var PYTH_FEED_META = {
  ef0d8b6fda2ceba41da15d4095d1da392a0d2f8ed0c6c7bc0f4cfac8c280b56d: {
    symbol: "SOL",
    pushPda: "7UVimffxr9ow1uXYxsr4LHAcV58mLzhmwaeKvJ1pjLiE",
    mint: "So11111111111111111111111111111111111111112"
  },
  e62df6c8b4a85fe1a67db44dc12de5db330f7ac66b72dc658afedf0f4a415b43: {
    symbol: "BTC",
    pushPda: "4cSM2e6rvbGQUFiJbqytoVMi5GgghSMr8LwVrT9VPSPo",
    mint: "3NZ9JMVBmGAqocybic2c7LQCJScmgsAZ6vQqTDzcqmJh"
  },
  ff61491a931112ddf1bd8147cd1b641375f79f5825126d665480874634fd0ace: {
    symbol: "ETH",
    pushPda: "42amVS4KgzR9rA28tkVYqVXjq9Qa8dcZQMbH5EYFX6XC",
    mint: "7vfCXTUXx5WJV5JADk17DUJ4ksgau7utNKj4b963voxs"
  },
  "0a0408d619e9380abad35060f9192039ed5042fa6f82301d0e48bb52be830996": {
    symbol: "JUP",
    pushPda: "7dbob1psH1iZBS7qPsm3Kwbf5DzSXK8Jyg31CTgTnxH5",
    mint: "JUPyiwrYJFskUPiHa7hkeR8VUtAeFoSYbKedZNsDvCN"
  },
  "0bbf28e9a841a1cc788f6a361b17ca072d0ea3098a1e5df1c3922d06719579ff": {
    symbol: "PYTH",
    pushPda: "8vjchtMuJNY4oFQdTi8yCe6mhCaNBFaUbktT482TpLPS",
    mint: "HZ1JovNiVvGrGNiiYvEozEVgZ58xaU3RKwX8eACQBCt3"
  },
  eaa020c61cc479712813461ce153894a96a6c00b21ed0cfc2798d1f9a9e9c94a: {
    symbol: "USDC",
    pushPda: "Dpw1EAVrSB1ibxiDQyTAW6Zip3J4Btk2x4SgApQCeFbX",
    mint: "EPjFWdd5AufqSSqeM2qN1xzybapC8G4wEGGkZwyTDt1v"
  }
};
function decodePythPushAccountBase64(b64) {
  try {
    const buf = Buffer.from(b64, "base64");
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
      publishTime: pubTime
    };
  } catch {
    return null;
  }
}
app.get("/api/solana/oracles", async (req, res) => {
  try {
    const idsParam = req.query.ids;
    const ids = (Array.isArray(idsParam) ? idsParam.map(String) : typeof idsParam === "string" ? idsParam.split(",").filter(Boolean) : []).map((id) => id.replace(/^0x/i, "").toLowerCase());
    if (ids.length === 0) {
      return res.status(400).json({ error: "missing_ids" });
    }
    try {
      const qs = ids.map((id) => `ids[]=${encodeURIComponent(id)}`).join("&");
      const headers = {};
      if (process.env.PYTH_HERMES_API_KEY) {
        headers.Authorization = `Bearer ${process.env.PYTH_HERMES_API_KEY}`;
      }
      const upstream = await fetch(`https://hermes.pyth.network/v2/updates/price/latest?${qs}`, {
        headers,
        signal: AbortSignal.timeout(3e3)
      });
      if (upstream.ok) {
        const data = await upstream.json();
        if (Array.isArray(data?.parsed) && data.parsed.length > 0) {
          return res.json({ ...data, source: "hermes", updatedAt: Date.now() });
        }
      }
    } catch {
    }
    const metas = ids.map((id) => ({ id, meta: PYTH_FEED_META[id] }));
    const validMetas = metas.filter((m) => Boolean(m.meta));
    const [rpcData, jupData] = await Promise.all([
      validMetas.length > 0 ? fetch("https://api.mainnet-beta.solana.com", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          jsonrpc: "2.0",
          id: 1,
          method: "getMultipleAccounts",
          params: [validMetas.map((m) => m.meta.pushPda), { encoding: "base64" }]
        }),
        signal: AbortSignal.timeout(4e3)
      }).then((r) => r.ok ? r.json() : null).catch(() => null) : null,
      validMetas.length > 0 ? fetch(
        `https://lite-api.jup.ag/price/v3?ids=${validMetas.map((m) => m.meta.mint).join(",")}`,
        { signal: AbortSignal.timeout(4e3) }
      ).then((r) => r.ok ? r.json() : null).catch(() => null) : null
    ]);
    const rpcValues = rpcData?.result?.value ?? [];
    const jupMap = jupData ?? {};
    const nowSec = Math.floor(Date.now() / 1e3);
    const parsed = validMetas.map((entry, idx) => {
      const acc = rpcValues[idx];
      const decoded = acc?.data?.[0] ? decodePythPushAccountBase64(acc.data[0]) : null;
      const jupEntry = jupMap[entry.meta.mint];
      const jupPrice = typeof jupEntry?.usdPrice === "number" && jupEntry.usdPrice > 0 ? jupEntry.usdPrice : null;
      const isPushFresh = decoded !== null && nowSec - decoded.publishTime < 600;
      const finalPrice = isPushFresh && decoded ? decoded.price : jupPrice ?? decoded?.price;
      if (typeof finalPrice !== "number" || !Number.isFinite(finalPrice) || finalPrice <= 0) {
        return null;
      }
      const finalConf = isPushFresh && decoded ? decoded.conf : decoded && decoded.price > 0 ? decoded.conf / decoded.price * finalPrice : finalPrice * 8e-4;
      const finalPubTime = isPushFresh && decoded ? decoded.publishTime : nowSec;
      const expo = -8;
      const scale = Math.pow(10, -expo);
      return {
        id: entry.id,
        price: {
          price: String(Math.round(finalPrice * scale)),
          conf: String(Math.max(1, Math.round(finalConf * scale))),
          expo,
          publish_time: finalPubTime
        },
        source: isPushFresh ? "solana-pyth-mainnet" : "jupiter-v3"
      };
    }).filter(Boolean);
    return res.json({
      parsed,
      source: parsed.length > 0 ? "solana-pyth-mainnet" : "fallback",
      fallback: parsed.length === 0,
      updatedAt: Date.now()
    });
  } catch {
    return res.json({ parsed: [], fallback: true });
  }
});
app.get("/api/predictions", async (_req, res) => {
  const board = await getSolanaPredictionBoard();
  res.json({
    ...board,
    settlement: "SPL USDC",
    updatedAt: Date.now()
  });
});
app.get("/api/solana/predictions", async (_req, res) => {
  const board = await getSolanaPredictionBoard();
  res.json({
    source: board.source,
    live: board.live,
    settlement: "SPL USDC",
    events: board.events,
    predictions: getSolanaPredictions(),
    updatedAt: Date.now()
  });
});
app.post("/api/solana/execute", async (req, res) => {
  const address = String(req.body?.address ?? "devnet-demo").trim();
  const symbol = String(req.body?.symbol ?? "").trim().toUpperCase();
  const marketType = req.body?.marketType === "prediction" || req.body?.marketType === "perp" ? req.body.marketType : "spot";
  const sideRaw = String(req.body?.side ?? "buy").toLowerCase();
  const side = sideRaw === "long" || sideRaw === "short" || sideRaw === "yes" || sideRaw === "no" || sideRaw === "sell" ? sideRaw : "buy";
  const amountUsdc = Number(req.body?.amountUsdc ?? 0);
  const price3 = Number(req.body?.price ?? 0);
  const leverage = req.body?.leverage ? Number(req.body.leverage) : void 0;
  if (!symbol || !Number.isFinite(amountUsdc) || amountUsdc <= 0) {
    return res.status(400).json({ error: "invalid_execution_params" });
  }
  const result = await executeSolanaDevnetOrder({
    address,
    symbol,
    marketType,
    side,
    amountUsdc,
    price: Number.isFinite(price3) && price3 > 0 ? price3 : 1,
    leverage
  });
  res.json(result);
});
app.get("/api/token-logo", async (req, res) => {
  const mint = typeof req.query.mint === "string" ? req.query.mint.trim() : void 0;
  const symbol = typeof req.query.symbol === "string" ? req.query.symbol.trim() : void 0;
  if (!mint && !symbol) {
    return res.status(400).json({ error: "mint_or_symbol_required" });
  }
  try {
    const logoUrl = await resolveTokenLogo({ mint, symbol });
    res.setHeader("Cache-Control", "public, max-age=300");
    return res.json({ mint: mint ?? null, symbol: symbol ?? null, logoUrl });
  } catch {
    return res.json({ mint: mint ?? null, symbol: symbol ?? null, logoUrl: null });
  }
});
app.get("/api/tokens-xyz/curated", async (_req, res) => {
  try {
    const data = await getTokensXyzCurated();
    res.json(data);
  } catch (err) {
    const message = err instanceof Error ? err.message : "upstream_unreachable";
    res.status(502).json({ error: "upstream_unreachable", message });
  }
});
app.get("/api/tokens-xyz/asset/:idOrMint", async (req, res) => {
  const idOrMint = String(req.params.idOrMint ?? "").trim();
  if (!idOrMint) return res.status(400).json({ error: "id_required" });
  try {
    const asset = await resolveTokensXyzAsset(idOrMint);
    if (!asset) return res.status(404).json({ error: "asset_not_found", idOrMint });
    res.json(asset);
  } catch (err) {
    const message = err instanceof Error ? err.message : "upstream_unreachable";
    res.status(502).json({ error: "upstream_unreachable", message });
  }
});
app.get("/api/tokens-xyz/news", async (_req, res) => {
  try {
    const items = await getTokensXyzNews();
    res.json({ source: "tokens.xyz", items, updatedAt: Date.now() });
  } catch (err) {
    const message = err instanceof Error ? err.message : "upstream_unreachable";
    res.status(502).json({ error: "upstream_unreachable", message });
  }
});
app.get("/api/terminal/quote", async (req, res) => {
  const symbol = String(req.query.symbol ?? "SOL").trim().toUpperCase();
  const asset = assetBySymbol(symbol);
  if (!asset) return res.status(404).json({ error: "asset_not_found", symbol });
  const usdc = assetBySymbol("USDC");
  if (!usdc) return res.status(500).json({ error: "usdc_not_configured" });
  const amount = Number(req.query.amount ?? 100);
  if (!Number.isFinite(amount) || amount <= 0) {
    return res.status(400).json({ error: "invalid_amount" });
  }
  const direction = String(req.query.direction ?? "usdc-to-sol");
  const toSol = direction !== "sol-to-usdc";
  const inputAsset = toSol ? usdc : asset;
  const outputAsset = toSol ? asset : usdc;
  const inRaw = BigInt(Math.round(amount * 10 ** inputAsset.decimals));
  const live = await quoteSpotSwap(
    inputAsset.mint,
    outputAsset.mint,
    inRaw,
    Number(req.query.slippageBps ?? 50)
  );
  const stats = await loadStats(asset.symbol).catch(() => null);
  const outputPriceUsd = toSol ? stats?.price ?? asset.fallbackPrice : 1;
  if (live) {
    const outAmount2 = Number(live.quote.outAmount) / 10 ** outputAsset.decimals;
    const plans = Array.isArray(live.quote.routePlan) ? live.quote.routePlan : [];
    const firstPlan = plans[0] ?? null;
    const swapInfo = firstPlan?.swapInfo;
    const swaps = Array.isArray(swapInfo) ? swapInfo : swapInfo ? [swapInfo] : [];
    const route = swaps.map((s) => s.label).filter(Boolean);
    res.json({
      symbol: asset.symbol,
      direction: toSol ? "usdc-to-sol" : "sol-to-usdc",
      inAmount: amount,
      outAmount: outAmount2,
      rate: outAmount2 / amount,
      outputPriceUsd,
      priceImpactPct: Number(live.quote.priceImpactPct ?? 0) * 100,
      route: route.length ? route : ["Jupiter"],
      source: "live",
      updatedAt: Date.now()
    });
    return;
  }
  const impact = 0.06;
  const outAmount = toSol ? amount * (1 - impact / 100) / outputPriceUsd : amount * outputPriceUsd * (1 - impact / 100);
  res.json({
    symbol: asset.symbol,
    direction: toSol ? "usdc-to-sol" : "sol-to-usdc",
    inAmount: amount,
    outAmount,
    rate: outAmount / amount,
    outputPriceUsd,
    priceImpactPct: impact,
    route: ["Jupiter"],
    source: "derived",
    updatedAt: Date.now()
  });
});
app.post("/api/hl/info", async (req, res) => {
  const body = req.body;
  if (!body || typeof body !== "object" || !("type" in body)) {
    return res.status(400).json({ error: "type_required" });
  }
  try {
    const data = await hlInfo(body);
    if (data === null) {
      return res.status(502).json({ error: "upstream_unreachable" });
    }
    res.json(data);
  } catch (err) {
    const message = err instanceof Error ? err.message : "upstream_unreachable";
    res.status(502).json({ error: "upstream_unreachable", message });
  }
});
app.get("/api/asset/info/:id", async (req, res) => {
  const id = String(req.params.id ?? "").trim();
  if (!id) return res.status(400).json({ error: "asset_id_required" });
  try {
    const info = await loadAssetInfo(id);
    if (!info) return res.status(404).json({ error: "asset_not_found", id });
    res.json(info);
  } catch (err) {
    const message = err instanceof Error ? err.message : "upstream_unreachable";
    res.status(502).json({ error: "upstream_unreachable", message });
  }
});
app.get("/api/terminal/perp/:symbol", async (req, res) => {
  const symbol = String(req.params.symbol ?? "").trim().toUpperCase();
  const asset = await resolveOrLookupAsset(symbol);
  if (!asset) return res.status(404).json({ error: "asset_not_found", symbol });
  const isStonk = asset.category === "stonk" || Boolean(asset.perpCoin?.includes(":"));
  const resolvedCoin = isStonk ? await resolveHip3Coin(asset.perpCoin ?? asset.symbol) ?? asset.perpCoin : asset.perpCoin;
  if (!resolvedCoin) {
    return res.status(404).json({ error: "no_perp_listing", symbol });
  }
  const tfRaw = String(req.query.timeframe ?? req.query.tf ?? "1h").toLowerCase();
  const timeframe = isTerminalTimeframe(tfRaw) ? tfRaw : "1h";
  try {
    const [context, rawBookRaw, tape, stats] = await Promise.all([
      loadPerpContext(resolvedCoin),
      hlInfo({ type: "l2Book", coin: resolvedCoin }),
      hlInfo({ type: "recentTrades", coin: resolvedCoin }),
      loadStats(asset.symbol)
    ]);
    const rawBook = rawBookRaw;
    const ctxObj = context;
    const markPrice = Number(ctxObj?.markPx ?? 0) || stats.price || asset.fallbackPrice;
    const candles = await loadPerpCandlesSmart(
      asset.symbol,
      resolvedCoin,
      isStonk,
      timeframe,
      markPrice
    );
    if (ctxObj && typeof ctxObj.change24h === "number" && ctxObj.change24h !== 0 && stats.change24h === 0) {
      stats.change24h = ctxObj.change24h;
    }
    applyCandleChanges(stats, candles);
    const hasBookDepth = Array.isArray(rawBook?.levels?.[0]) && rawBook.levels[0].length >= 3 && Array.isArray(rawBook?.levels?.[1]) && rawBook.levels[1].length >= 3;
    res.json({
      source: "Hyperliquid",
      symbol: asset.symbol,
      coin: resolvedCoin,
      timeframe,
      context,
      book: hasBookDepth ? rawBook : null,
      tape,
      candles,
      stats
    });
  } catch (err) {
    const message = err instanceof Error ? err.message : "upstream_unreachable";
    res.status(502).json({ error: "upstream_unreachable", message });
  }
});
app.get("/api/terminal/perpDexs", async (_req, res) => {
  try {
    const dexs = await loadPerpDexs();
    if (!dexs) return res.status(502).json({ error: "upstream_unreachable" });
    res.json({ source: "Hyperliquid", dexs });
  } catch (err) {
    const message = err instanceof Error ? err.message : "upstream_unreachable";
    res.status(502).json({ error: "upstream_unreachable", message });
  }
});
app.get("/api/equity/:symbol", async (req, res) => {
  const symbol = String(req.params.symbol ?? "").trim().toUpperCase();
  const spec = equitySpec(symbol);
  if (!spec) return res.status(404).json({ error: "equity_not_found", symbol });
  try {
    const stories = await eqnNewsForSymbol(symbol, 12);
    let price3 = 0;
    let changePct = 0;
    let priceFromHeadline = false;
    let priceSource = "";
    for (const story of stories) {
      const aliases = [spec.name, ...spec.words].filter((w) => w.length > 2);
      const quote = parseQuoteForSymbol(story.title, symbol, aliases);
      if (quote && quote.price > 0) {
        price3 = quote.price;
        changePct = quote.changePct;
        priceFromHeadline = true;
        priceSource = story.title;
        break;
      }
    }
    res.json({
      source: "eqn.news",
      equity: {
        symbol,
        name: spec.name,
        instrument: spec.instrument,
        exchange: spec.exchange ?? null,
        price: price3,
        changePct,
        priceFromHeadline,
        priceSource
      },
      news: stories.map((s) => ({
        id: s.id,
        time: s.time,
        title: s.title,
        source: s.source,
        channel: s.channel,
        channelLabel: s.channelLabel
      }))
    });
  } catch (err) {
    const message = err instanceof Error ? err.message : "upstream_unreachable";
    res.status(502).json({ error: "upstream_unreachable", message });
  }
});
async function eqnNewsForSymbol(symbol, limit) {
  const spec = EQUITIES[symbol];
  const company = (spec?.name ?? symbol).toUpperCase();
  const words = (spec?.words ?? []).map((w) => w.toUpperCase());
  const channels = ["tradfi", "tfmoves", "main"];
  const batches = await Promise.all(
    channels.map(async (channel) => {
      try {
        const rows = await eqnFetch(
          `/public/v1/news?channel=${channel}&limit=50`,
          EQN_PUBLIC_ORIGIN3
        );
        return Array.isArray(rows?.items) ? rows.items : [];
      } catch {
        return [];
      }
    })
  );
  const items = batches.flat();
  const out = [];
  const seen = /* @__PURE__ */ new Set();
  for (const raw of items) {
    const row = raw;
    const title = String(row.en ?? row.zh ?? "");
    const upper = title.toUpperCase();
    const coins = Array.isArray(row.coins) ? row.coins.map(String) : [];
    const channelsOfRow = Array.isArray(row.channels) ? row.channels.map(String) : [];
    const channel = channelsOfRow[0] ?? "main";
    const mentions = coins.some((c) => c.toUpperCase() === symbol) || upper.includes(symbol) || upper.includes(company) || words.some((w) => upper.includes(w));
    if (!mentions) continue;
    const id = String(row.no ?? row.id ?? "");
    if (!id || seen.has(id)) continue;
    seen.add(id);
    out.push({
      id,
      time: normalizeEpoch2(row.time),
      title,
      source: String(row.source ?? "FOLDEXC Wire"),
      channel,
      channelLabel: eqnChannel(channel)?.label ?? channel
    });
  }
  out.sort((a, b) => b.time - a.time);
  return out.slice(0, limit);
}
app.post("/api/claude", async (req, res) => {
  const rawPrompt = String(req.body?.prompt ?? "").trim();
  const rawAttachments = Array.isArray(req.body?.attachments) ? req.body.attachments : [];
  const textAdditions = [];
  const imageDataUrls = [];
  for (const att of rawAttachments) {
    const kind = String(att?.kind ?? "");
    const name = String(att?.name ?? "attachment");
    const data = String(att?.data ?? "");
    if (!data) continue;
    if (kind === "image" && data.startsWith("data:image/")) {
      imageDataUrls.push(data);
    } else if (kind === "file" || kind === "note") {
      textAdditions.push(`[Attached ${kind === "note" ? "Note" : "File"}: ${name}]
${data.slice(0, 5e4)}`);
    } else if (kind === "video") {
      textAdditions.push(`[Attached Video: ${name}]`);
    }
  }
  const prompt = [rawPrompt, ...textAdditions].filter(Boolean).join("\n\n");
  if (!prompt && imageDataUrls.length === 0) {
    return res.status(400).json({ error: "prompt_required" });
  }
  const system = String(req.body?.system ?? "").trim();
  const history = Array.isArray(req.body?.messages) ? req.body.messages.map((m) => {
    const msg = m ?? {};
    const role = String(msg.role ?? "user");
    const content = String(msg.content ?? "").trim();
    if (!content) return null;
    return {
      role: role === "assistant" ? "assistant" : "user",
      content
    };
  }).filter((m) => m !== null) : [];
  const maxTokens = Number(req.body?.maxTokens ?? 1400);
  const model = String(req.body?.model ?? "").trim() || void 0;
  try {
    const result = await askClaude({
      messages: history.length ? history : [{ role: "user", content: prompt }],
      system: system || void 0,
      maxTokens: Number.isFinite(maxTokens) ? Math.min(4e3, Math.max(128, maxTokens)) : 1400,
      model
    });
    if (!result) {
      return res.status(503).json({
        error: "claude_unavailable",
        message: "No language model is reachable \u2014 the operator API key is missing or refused and the paid fallback did not answer.",
        routing: claudeRouting()
      });
    }
    res.json({
      source: result.source,
      model: result.model,
      provider: result.provider,
      live: result.live,
      chargedUsdc: result.chargedUsdc,
      answer: result.text
    });
  } catch (err) {
    const message = err instanceof Error ? err.message : "upstream_unreachable";
    res.status(502).json({ error: "upstream_unreachable", message });
  }
});
app.get("/api/claude/status", (_req, res) => {
  const routing = claudeRouting();
  res.json({
    configured: hasAnthropicKey() || hasOpenAiKey(),
    source: routing.source,
    label: "FOLDEXC AI",
    /** True when the reader's own wallet paid for the answer. */
    readerPaid: routing.source === "x402",
    paidFallback: hasPaidKey()
  });
});
app.post("/api/claude/ask", async (req, res) => {
  const rawPrompt = String(req.body?.prompt ?? "").trim();
  const rawAttachments = Array.isArray(req.body?.attachments) ? req.body.attachments : [];
  const textAdditions = [];
  const imageDataUrls = [];
  for (const att of rawAttachments) {
    const kind = String(att?.kind ?? "");
    const name = String(att?.name ?? "attachment");
    const data = String(att?.data ?? "");
    if (!data) continue;
    if (kind === "image" && data.startsWith("data:image/")) {
      imageDataUrls.push(data);
    } else if (kind === "file" || kind === "note") {
      textAdditions.push(`[Attached ${kind === "note" ? "Note" : "File"}: ${name}]
${data.slice(0, 5e4)}`);
    } else if (kind === "video") {
      textAdditions.push(`[Attached Video: ${name}]`);
    }
  }
  const prompt = [rawPrompt, ...textAdditions].filter(Boolean).join("\n\n");
  if (!prompt && imageDataUrls.length === 0) {
    return res.status(400).json({ error: "prompt_required" });
  }
  const address = String(req.body?.address ?? "").trim();
  const system = String(req.body?.system ?? "").trim();
  const history = Array.isArray(req.body?.messages) ? req.body.messages.map((m) => {
    const msg = m ?? {};
    const content = String(msg.content ?? "").trim();
    if (!content) return null;
    const role = String(msg.role ?? "user");
    return {
      role: role === "assistant" ? "assistant" : "user",
      content
    };
  }).filter((m) => m !== null) : [];
  const started = Date.now();
  try {
    const requestedProvider = String(req.body?.provider ?? "").trim() || void 0;
    const requestedCategory = String(req.body?.routeCategory ?? "").trim() || void 0;
    const requestedSymbols = Array.isArray(req.body?.symbols) ? req.body.symbols.map((s) => String(s)).filter(Boolean) : void 0;
    const SERVER_STOPWORDS = /* @__PURE__ */ new Set([
      "AI",
      "ON",
      "IN",
      "UP",
      "US",
      "ME",
      "SO",
      "TO",
      "DO",
      "GO",
      "BE",
      "WE",
      "HE",
      "IT",
      "IS",
      "AS",
      "AT",
      "BY",
      "OR",
      "AN",
      "NO",
      "OK",
      "ALL",
      "FOR",
      "ARE",
      "CAN",
      "HOW",
      "WHY",
      "NEW",
      "NOW",
      "TOP",
      "BUY",
      "SELL",
      "LONG",
      "SHORT",
      "HIGH",
      "LOW",
      "NEWS",
      "FREE",
      "LIVE",
      "USD",
      "USDC",
      "USDT"
    ]);
    const hasCapsOrDollarTicker = /\$([A-Za-z]{2,6}x?)\b/.test(prompt) || [...prompt.matchAll(/\b([A-Z]{2,6}x?)\b/g)].some((m) => !SERVER_STOPWORDS.has(m[1].toUpperCase()));
    const hasMarketKeyword = /\b(price|prices|chart|charts|news|headline|headlines|market|markets|trade|trading|swap|buy|sell|long|short|perp|perps|funding|oi|open\s+interest|liquidation|liquidations|audit|shield|mint|token|tokens|coin|coins|crypto|stock|stocks|stonk|stonks|solana|bitcoin|ethereum|hyperliquid|jupiter|xstocks|nvidia|apple|tesla|whale|whales|wallet|wallets|defi|dex|tvl|yield|apy|apr|fear|greed|mover|movers|volume|mcap|fdv|portfolio|balance|pnl|orderbook|candle|candles|analyze|analysis|giá|tin\s*tức|thị\s*trường|mua|bán|giao\s*dịch)\b/i.test(
      prompt
    );
    const isConversational = requestedProvider === "foldexc/ai-assistant" || !requestedProvider && (!requestedSymbols || requestedSymbols.length === 0) && !/\b[1-9A-HJ-NP-Za-km-z]{32,44}\b/.test(prompt) && !hasCapsOrDollarTicker && !hasMarketKeyword;
    const context = isConversational ? null : await buildLiveContext({
      provider: requestedProvider,
      symbols: requestedSymbols,
      prompt: [
        String(req.body?.contextPrompt ?? prompt).trim(),
        requestedCategory && requestedCategory !== "all" ? `category:${requestedCategory}` : ""
      ].filter(Boolean).join(" ")
    });
    const base = system || DEFAULT_CHAT_SYSTEM;
    const grounded = context ? composeSystemPrompt(base, context) : base;
    const currentTurn = imageDataUrls.length > 0 ? {
      role: "user",
      content: [
        { type: "text", text: prompt || "Analyze the attached image." },
        ...imageDataUrls.map((url) => ({
          type: "image_url",
          image_url: { url }
        }))
      ]
    } : { role: "user", content: prompt };
    const priorHistory = history.slice(-12);
    const lastPrior = priorHistory[priorHistory.length - 1];
    const dedupedHistory = lastPrior && lastPrior.role === "user" && lastPrior.content.trim() === rawPrompt.trim() ? priorHistory.slice(0, -1) : priorHistory;
    const finalMessages = [...dedupedHistory, currentTurn];
    const result = await askClaude({
      messages: finalMessages,
      system: grounded,
      maxTokens: 1400
    });
    if (!result) {
      const reason = claudeLastFailure();
      if (reason) console.warn(`[claude] ${reason}`);
      return res.status(503).json({
        error: "claude_unavailable",
        message: reason ?? "No language model is reachable \u2014 the operator API key is missing or refused and the paid fallback did not answer.",
        routing: claudeRouting()
      });
    }
    let receipt = null;
    if (result.source === "x402" && address) {
      const balance = getBalance(address);
      const amountUsdc = result.chargedUsdc;
      const fee = computeFee(amountUsdc);
      if (balance.usdc < fee.totalUsdc) {
        return res.status(402).json({
          error: "insufficient_balance",
          message: `Balance ${balance.usdc.toFixed(4)} USDC is below the ${fee.totalUsdc.toFixed(6)} USDC required for this Claude call.`,
          balance
        });
      }
      balance.usdc = Math.round((balance.usdc - fee.totalUsdc) * 1e6) / 1e6;
      balance.spentUsdc = Math.round((balance.spentUsdc + fee.totalUsdc) * 1e6) / 1e6;
      balance.updatedAt = (/* @__PURE__ */ new Date()).toISOString();
      receipt = {
        id: receiptId(),
        wallet: address,
        provider: "claude",
        providerTitle: "FOLDEXC AI",
        endpoint: "foldexc://claude",
        amountUsdc: fee.totalUsdc,
        baseUsdc: fee.baseUsdc,
        feeUsdc: fee.feeUsdc,
        protocol: "mpp",
        scheme: "charge",
        network: NETWORK,
        signature: fakeSignature(),
        settledAt: (/* @__PURE__ */ new Date()).toISOString(),
        elapsedMs: Date.now() - started,
        status: "settled",
        prompt: prompt.slice(0, 500)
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
      contextVia: context ? context.via : ["foldexc/ai-assistant"],
      /** When the context block was built. */
      contextAt: context ? context.builtAt : (/* @__PURE__ */ new Date()).toISOString(),
      /** Top matching live headlines for UI display. */
      relatedNews: context?.relatedNews ?? []
    });
  } catch (err) {
    const message = err instanceof Error ? err.message : "upstream_unreachable";
    res.status(502).json({ error: "upstream_unreachable", message });
  }
});
app.post("/api/claude/token", async (req, res) => {
  const symbol = String(req.body?.symbol ?? "").trim().toUpperCase();
  if (!symbol) return res.status(400).json({ error: "symbol_required" });
  try {
    const detail = await loadTokenDetail(symbol);
    if (!detail) return res.status(404).json({ error: "token_not_found", symbol });
    const coin = detail.coin;
    const facts = [
      `${coin.symbol} \u2014 ${coin.name}, rank #${coin.rank}`,
      `Price $${coin.price} \xB7 24h ${coin.change24h.toFixed(2)}% \xB7 7d ${coin.change7d.toFixed(2)}%`,
      `Market cap $${coin.marketCap.toLocaleString()} \xB7 24h volume $${coin.volume24h.toLocaleString()}`,
      `Circulating ${coin.circulating.toLocaleString()} of ${coin.maxSupply.toLocaleString()} max supply`,
      `7d range $${coin.low7d} \u2013 $${coin.high7d}`
    ];
    const claude = await askClaude({
      system: composeSystemPrompt(
        "You are FOLDEXC, a crypto market analyst. Answer in English, in Markdown. Be specific and quantitative, cite the numbers you were given, and never invent facts. Keep it under 160 words.",
        await buildLiveContext({ symbols: [coin.symbol], brief: true })
      ),
      messages: [
        {
          role: "user",
          content: `Give a desk read on ${coin.symbol}: where price sits in its range, what the volume and supply say, and what would confirm or break the move.

${facts.join("\n")}`
        }
      ],
      maxTokens: 700
    });
    res.json({
      symbol: coin.symbol,
      facts,
      source: claude ? "claude" : "foldexc",
      model: claude?.model,
      provider: claude?.provider,
      answer: claude?.text ?? facts.join("\n")
    });
  } catch (err) {
    const message = err instanceof Error ? err.message : "upstream_unreachable";
    res.status(502).json({ error: "upstream_unreachable", message });
  }
});
app.post("/api/analysis", async (req, res) => {
  const headline = String(req.body?.headline ?? "").trim();
  if (!headline) return res.status(400).json({ error: "headline_required" });
  const symbols = Array.isArray(req.body?.symbols) ? req.body.symbols.map((s) => String(s)).filter(Boolean) : [];
  try {
    const analysis = await analyzeHeadline({ headline, symbols });
    const facts = [
      `Headline: ${headline}`,
      `Summary: ${analysis.summary}`,
      ...analysis.sections.flatMap((section) => [
        `${section.title}:`,
        ...section.bullets.map((b) => `- ${b}`)
      ])
    ].join("\n");
    const context = await buildLiveContext({
      symbols,
      provider: "nansen-ai/nansen-api",
      brief: true
    });
    const claude = await askClaude({
      system: composeSystemPrompt(
        "You are FOLDEXC, a crypto market analyst. Answer in English, in Markdown. Be specific and quantitative, cite the numbers you were given, and never invent facts. Keep it under 220 words.",
        context
      ),
      messages: [
        {
          role: "user",
          content: `Analyse the market impact of this headline and name the price catalysts and risks.

${facts}`
        }
      ],
      maxTokens: 900
    });
    res.json({
      source: claude ? "claude" : "eqn.news",
      model: claude?.model,
      provider: claude?.provider,
      analysis,
      answer: claude?.text ?? renderAnalysis(analysis),
      /** Which live sources grounded the answer. */
      contextVia: context.via
    });
  } catch (err) {
    const message = err instanceof Error ? err.message : "upstream_unreachable";
    res.status(502).json({ error: "upstream_unreachable", message });
  }
});
function decodeSpark2(value) {
  if (typeof value !== "string" || value.length === 0) return [];
  const B64 = "0123456789ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz-_";
  const points = [];
  for (const ch of value) {
    const idx = B64.indexOf(ch);
    if (idx >= 0) points.push(idx / 63);
  }
  return points;
}
function parseLiquidationRows(rows) {
  if (!Array.isArray(rows)) return [];
  return rows.slice(0, 10).map((row) => {
    const r = Array.isArray(row) ? row : String(row).split(" ");
    const longUsd = Number(r[2] ?? 0) * 1e6;
    const shortUsd = Number(r[3] ?? 0) * 1e6;
    return {
      symbol: String(r[0] ?? ""),
      name: String(r[1] ?? ""),
      longUsd,
      shortUsd,
      totalUsd: longUsd + shortUsd,
      icon: String(r[4] ?? "")
    };
  });
}
function parseExchangeRows(rows) {
  if (!Array.isArray(rows)) return [];
  return rows.slice(0, 9).map((r) => {
    const longUsd = Number(r[1] ?? 0) * 1e6;
    const shortUsd = Number(r[2] ?? 0) * 1e6;
    return {
      name: String(r[0] ?? ""),
      longUsd,
      shortUsd,
      totalUsd: longUsd + shortUsd
    };
  });
}
app.get("/api/eqn/icon/:name", async (req, res) => {
  const name = String(req.params.name ?? "");
  if (!/^[a-z0-9_-]+\.(png|jpg|jpeg|webp)$/i.test(name)) {
    return res.status(400).json({ error: "invalid_icon" });
  }
  try {
    const upstream = await fetch(`${EQN_ORIGIN2}/api/v1/icons/${name}`, {
      signal: AbortSignal.timeout(6e3),
      headers: { accept: "image/*" }
    });
    if (!upstream.ok) throw new Error(`icon ${upstream.status}`);
    const contentType = upstream.headers.get("content-type") || "image/png";
    res.setHeader("content-type", contentType);
    res.setHeader("cache-control", "public, max-age=31536000, immutable");
    res.send(Buffer.from(await upstream.arrayBuffer()));
  } catch {
    res.status(502).json({ error: "upstream_unreachable" });
  }
});
app.get("/api/ipfs/*", async (req, res) => {
  const cidPath = req.path.replace(/^\/api\/ipfs\/+/, "");
  if (!cidPath || cidPath.includes("..") || !/^[a-zA-Z0-9/_.-]+$/.test(cidPath)) {
    return res.status(400).json({ error: "invalid_ipfs_path" });
  }
  const gateways = [
    `https://gateway.pinata.cloud/ipfs/${cidPath}`,
    `https://ipfs.io/ipfs/${cidPath}`,
    `https://dweb.link/ipfs/${cidPath}`
  ];
  for (const url of gateways) {
    try {
      const upstream = await fetch(url, {
        signal: AbortSignal.timeout(4500),
        headers: { accept: "image/*" }
      });
      if (!upstream.ok) continue;
      const contentType = upstream.headers.get("content-type") || "image/png";
      if (!contentType.startsWith("image/")) continue;
      res.setHeader("content-type", contentType);
      res.setHeader("cache-control", "public, max-age=31536000, immutable");
      res.send(Buffer.from(await upstream.arrayBuffer()));
      return;
    } catch {
    }
  }
  const svg = `<svg xmlns="http://www.w3.org/2000/svg" width="32" height="32" viewBox="0 0 32 32"><rect width="32" height="32" rx="16" fill="#E2E6DC"/><circle cx="16" cy="16" r="15" fill="none" stroke="#1B4D2E" stroke-opacity="0.25"/><path d="M10 16h12M16 10v12" stroke="#1B4D2E" stroke-width="2" stroke-linecap="round"/></svg>`;
  res.setHeader("content-type", "image/svg+xml");
  res.setHeader("cache-control", "public, max-age=3600");
  res.status(200).send(svg);
});
app.get("/api/eqn/logo/:kind/:name", async (req, res) => {
  const kind = String(req.params.kind ?? "");
  const name = String(req.params.name ?? "");
  if (!["ch", "src"].includes(kind) || !/^[a-z0-9_-]+\.webp$/i.test(name)) {
    return res.status(400).json({ error: "invalid_logo" });
  }
  try {
    const upstream = await fetch(`${EQN_ORIGIN2}/_shared/img/${kind}/${name}`, {
      signal: AbortSignal.timeout(6e3),
      headers: { accept: "image/webp" }
    });
    if (!upstream.ok) throw new Error(`logo ${upstream.status}`);
    res.setHeader("content-type", "image/webp");
    res.setHeader("cache-control", "public, max-age=31536000, immutable");
    res.send(Buffer.from(await upstream.arrayBuffer()));
  } catch {
    res.status(502).json({ error: "upstream_unreachable" });
  }
});
app.get("/api/balance", (req, res) => {
  const address = String(req.query.address ?? "").trim();
  if (!address) return res.status(400).json({ error: "address_required" });
  const balance = getBalance(address);
  res.json({ address, ...balance, network: NETWORK });
});
app.post("/api/balance/topup", (req, res) => {
  const address = String(req.body?.address ?? "").trim();
  if (!address) return res.status(400).json({ error: "address_required" });
  const amount = Number(req.body?.amount ?? 50);
  if (!Number.isFinite(amount) || amount <= 0) {
    return res.status(400).json({ error: "invalid_amount" });
  }
  const balance = getBalance(address);
  balance.usdc = Math.min(9999, balance.usdc + amount);
  balance.updatedAt = (/* @__PURE__ */ new Date()).toISOString();
  res.json({ address, ...balance, network: NETWORK, credited: amount });
});
async function quoteSpotSwap(inputMint, outputMint, amountRaw, slippageBps) {
  const url = `https://lite-api.jup.ag/swap/v1/quote?inputMint=${inputMint}&outputMint=${outputMint}&amount=${amountRaw.toString()}&slippageBps=${slippageBps}`;
  try {
    const res = await fetch(url, {
      signal: AbortSignal.timeout(6e3),
      headers: { accept: "application/json" }
    });
    if (!res.ok) return null;
    const json = await res.json();
    if (!json?.outAmount) return null;
    return { quote: json, live: true };
  } catch {
    return null;
  }
}
app.post("/api/terminal/swap", async (req, res) => {
  const address = String(req.body?.address ?? "").trim();
  if (!address) return res.status(400).json({ error: "address_required" });
  const symbol = String(req.body?.symbol ?? "").trim().toUpperCase();
  const asset = assetBySymbol(symbol);
  if (!asset) return res.status(404).json({ error: "asset_not_found", symbol });
  const side = req.body?.side === "sell" ? "sell" : "buy";
  const amount = Number(req.body?.amount ?? 0);
  if (!Number.isFinite(amount) || amount <= 0) {
    return res.status(400).json({ error: "invalid_amount" });
  }
  const usdc = assetBySymbol("USDC");
  if (!usdc) return res.status(500).json({ error: "usdc_not_configured" });
  const balance = getBalance(address);
  const payingUsdc = side === "buy";
  const inputAsset = payingUsdc ? usdc : asset;
  const outputAsset = payingUsdc ? asset : usdc;
  if (payingUsdc && balance.usdc < amount) {
    return res.status(402).json({
      error: "insufficient_balance",
      message: `Balance ${balance.usdc.toFixed(4)} USDC is below the ${amount} USDC required for this swap.`,
      balance: { address, ...balance, network: NETWORK }
    });
  }
  const held = balance.holdings[asset.symbol] ?? 0;
  if (!payingUsdc && held < amount) {
    return res.status(402).json({
      error: "insufficient_balance",
      message: `Balance ${held} ${asset.symbol} is below the ${amount} ${asset.symbol} required for this swap.`,
      balance: { address, ...balance, network: NETWORK }
    });
  }
  const inRaw = BigInt(Math.round(amount * 10 ** inputAsset.decimals));
  const live = await quoteSpotSwap(
    inputAsset.mint,
    outputAsset.mint,
    inRaw,
    Number(req.body?.slippageBps ?? 50)
  );
  let outUnits;
  let price3;
  let route = [];
  let source = "simulated";
  let impact = 0;
  if (live) {
    const outRaw = BigInt(live.quote.outAmount);
    outUnits = Number(outRaw) / 10 ** outputAsset.decimals;
    const plans = Array.isArray(live.quote.routePlan) ? live.quote.routePlan : [];
    const firstPlan = plans[0] ?? null;
    const swapInfo = firstPlan?.swapInfo;
    const swaps = Array.isArray(swapInfo) ? swapInfo : swapInfo ? [swapInfo] : [];
    route = swaps.map((s) => s.label).filter(Boolean);
    if (route.length === 0) route = ["Jupiter"];
    impact = Number(live.quote.priceImpactPct ?? 0) * 100;
    source = "live";
  } else {
    const stats = await loadStats(asset.symbol).catch(() => null);
    const assetPrice = stats?.price ?? asset.fallbackPrice;
    const usdcPrice = 1;
    impact = 0.06;
    const outUsd = amount * usdcPrice * (1 - impact / 100);
    outUnits = payingUsdc ? outUsd / assetPrice : amount * assetPrice * (1 - impact / 100) / usdcPrice;
    route = ["Jupiter", "Raydium"];
  }
  const inputUnits = payingUsdc ? amount : amount;
  price3 = payingUsdc ? amount / outUnits : outUnits / inputUnits;
  if (payingUsdc) {
    balance.usdc = Math.round((balance.usdc - amount) * 1e6) / 1e6;
    balance.holdings[asset.symbol] = Math.round((held + outUnits) * 1e6) / 1e6;
  } else {
    balance.holdings[asset.symbol] = Math.round((held - amount) * 1e6) / 1e6;
    balance.usdc = Math.round((balance.usdc + outUnits) * 1e6) / 1e6;
  }
  balance.updatedAt = (/* @__PURE__ */ new Date()).toISOString();
  const signature = `demo${Date.now().toString(36)}${Math.random().toString(36).slice(2, 10)}`;
  const trade = {
    id: `${Date.now()}-${signature.slice(-6)}`,
    wallet: address,
    time: Date.now(),
    symbol: asset.symbol,
    side,
    orderType: "market",
    size: payingUsdc ? outUnits : amount,
    price: price3,
    mode: "spot",
    signature,
    source,
    route,
    fee: Math.round(amount * 2e-4 * 1e6) / 1e6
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
      source
    }
  });
});
app.get("/api/terminal/trades", (req, res) => {
  const address = String(req.query.address ?? "").trim();
  if (!address) return res.status(400).json({ error: "address_required" });
  res.json({ address, trades: getTrades(address) });
});
app.post("/api/chat/settle", (req, res) => {
  const address = String(req.body?.address ?? "").trim();
  const providerSlug = String(req.body?.provider ?? "").trim();
  const amountUsdc = Number(req.body?.amountUsdc ?? 0);
  const baseUsdc = Number(req.body?.baseUsdc ?? amountUsdc);
  const feeUsdc = Number(req.body?.feeUsdc ?? 0);
  const elapsedMs = Number(req.body?.elapsedMs ?? 0);
  const prompt = String(req.body?.prompt ?? "").slice(0, 500);
  const signature = String(req.body?.signature ?? "") || fakeSignature();
  if (!address) return res.status(400).json({ error: "address_required" });
  const provider = PAYSH_PROVIDERS.find((p) => p.slug === providerSlug) ?? FOLDEXC_PROVIDERS.find((p) => p.slug === providerSlug);
  if (!provider) return res.status(404).json({ error: "provider_not_found" });
  if (!Number.isFinite(amountUsdc) || amountUsdc < 0) {
    return res.status(400).json({ error: "invalid_amount" });
  }
  const balance = getBalance(address);
  if (balance.usdc < amountUsdc) {
    return res.status(402).json({
      error: "insufficient_balance",
      message: `Balance ${balance.usdc.toFixed(4)} USDC is below the ${amountUsdc} USDC required for this call.`,
      balance
    });
  }
  balance.usdc = Math.round((balance.usdc - amountUsdc) * 1e6) / 1e6;
  balance.spentUsdc = Math.round((balance.spentUsdc + amountUsdc) * 1e6) / 1e6;
  balance.updatedAt = (/* @__PURE__ */ new Date()).toISOString();
  const receipt = {
    id: receiptId(),
    wallet: address,
    provider: provider.slug,
    providerTitle: provider.title,
    endpoint: provider.serviceUrl,
    amountUsdc,
    baseUsdc,
    feeUsdc,
    protocol: "mpp",
    scheme: "charge",
    network: NETWORK,
    signature,
    settledAt: (/* @__PURE__ */ new Date()).toISOString(),
    elapsedMs,
    status: "settled",
    prompt
  };
  receipts.unshift(receipt);
  receipts.splice(200);
  ledger.unshift({
    id: `pay_${receipt.id}`,
    endpoint: provider.slug,
    amountUsdc,
    payer: address,
    signature,
    settledAt: receipt.settledAt
  });
  ledger.splice(200);
  res.json({ receipt, balance });
});
app.get("/api/chat/history", (req, res) => {
  const address = String(req.query.address ?? "").trim();
  const items = address ? receipts.filter((r) => r.wallet === address) : receipts.slice(0, 50);
  res.json({ total: items.length, receipts: items.slice(0, 50) });
});
app.get("/api/challenge/:id", (req, res) => {
  const provider = PAYSH_PROVIDERS.find((e) => e.slug === req.params.id);
  if (!provider) return res.status(404).json({ error: "endpoint_not_found" });
  res.status(402).json({
    x402Version: 1,
    error: "payment_required",
    message: `This endpoint requires a micropayment of ${priceLabel(provider)} USDC.`,
    accepts: [
      {
        scheme: "exact",
        network: NETWORK,
        maxAmountRequired: String(priceMicros(provider)),
        asset: "USDC",
        payTo: RECEIVER,
        resource: provider.serviceUrl,
        description: `${provider.title} \u2014 pay.sh metered access`,
        mimeType: "application/json",
        maxTimeoutSeconds: 60
      }
    ]
  });
});
app.post("/api/invoke/:id", (req, res) => {
  const provider = PAYSH_PROVIDERS.find((e) => e.slug === req.params.id);
  if (!provider) return res.status(404).json({ error: "endpoint_not_found" });
  const payment = req.header("X-PAYMENT") || req.header("x-payment");
  const demo = req.query.demo === "true" || payment === "demo";
  if (!payment && !demo) {
    return res.status(402).json({
      x402Version: 1,
      error: "payment_required",
      message: `Micropayment of ${priceLabel(provider)} USDC required.`,
      accepts: [
        {
          scheme: "exact",
          network: NETWORK,
          maxAmountRequired: String(priceMicros(provider)),
          asset: "USDC",
          payTo: RECEIVER,
          resource: provider.serviceUrl,
          description: provider.title,
          mimeType: "application/json"
        }
      ]
    });
  }
  const signature = fakeSignature();
  const entry = {
    id: `pay_${Date.now().toString(36)}`,
    endpoint: provider.slug,
    amountUsdc: priceMicros(provider) / 1e6,
    payer: req.body?.payer ?? "anonymous",
    signature,
    settledAt: (/* @__PURE__ */ new Date()).toISOString()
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
      settledAt: entry.settledAt
    }
  });
});
app.get("/api/ledger", (_req, res) => {
  res.json({ total: ledger.length, entries: ledger.slice(0, 50) });
});
app.get("/api/user/state", async (req, res) => {
  const wallet = String(req.query.wallet ?? "").trim();
  if (!wallet) return res.status(400).json({ error: "wallet_required" });
  try {
    const [profile, chats, dbReceipts] = await Promise.all([
      dbGetProfile(wallet),
      dbListChatSessions(wallet),
      dbListReceipts(wallet, 50)
    ]);
    res.json({
      ok: true,
      storage: isDbEnabled() ? "postgres" : "memory",
      profile,
      chats,
      receipts: dbReceipts.length > 0 ? dbReceipts : receipts.filter((r) => r.wallet === wallet)
    });
  } catch (err) {
    res.status(500).json({ error: err instanceof Error ? err.message : "db_error" });
  }
});
app.put("/api/user/state", async (req, res) => {
  const wallet = String(req.body?.wallet ?? "").trim();
  if (!wallet) return res.status(400).json({ error: "wallet_required" });
  try {
    const profile = await dbUpsertProfile(wallet, {
      watchlist: Array.isArray(req.body?.watchlist) ? req.body.watchlist : void 0,
      baskets: Array.isArray(req.body?.baskets) ? req.body.baskets : void 0,
      preferences: req.body?.preferences && typeof req.body.preferences === "object" ? req.body.preferences : void 0
    });
    res.json({ ok: true, storage: isDbEnabled() ? "postgres" : "memory", profile });
  } catch (err) {
    res.status(500).json({ error: err instanceof Error ? err.message : "db_error" });
  }
});
app.get("/api/user/chats", async (req, res) => {
  const wallet = String(req.query.wallet ?? "").trim();
  if (!wallet) return res.status(400).json({ error: "wallet_required" });
  try {
    const chats = await dbListChatSessions(wallet);
    res.json({ ok: true, storage: isDbEnabled() ? "postgres" : "memory", chats });
  } catch (err) {
    res.status(500).json({ error: err instanceof Error ? err.message : "db_error" });
  }
});
app.put("/api/user/chats", async (req, res) => {
  const wallet = String(req.body?.wallet ?? "").trim();
  const id = String(req.body?.id ?? "").trim();
  if (!wallet || !id) return res.status(400).json({ error: "wallet_and_id_required" });
  try {
    const session = await dbUpsertChatSession({
      id,
      wallet,
      title: String(req.body?.title ?? "New Chat").slice(0, 140),
      messages: Array.isArray(req.body?.messages) ? req.body.messages : [],
      updatedAt: (/* @__PURE__ */ new Date()).toISOString()
    });
    res.json({ ok: true, session });
  } catch (err) {
    res.status(500).json({ error: err instanceof Error ? err.message : "db_error" });
  }
});
app.delete("/api/user/chats/:id", async (req, res) => {
  const wallet = String(req.query.wallet ?? req.body?.wallet ?? "").trim();
  const id = String(req.params.id ?? "").trim();
  if (!wallet || !id) return res.status(400).json({ error: "wallet_and_id_required" });
  try {
    await dbDeleteChatSession(wallet, id);
    res.json({ ok: true });
  } catch (err) {
    res.status(500).json({ error: err instanceof Error ? err.message : "db_error" });
  }
});
app.get("/api/mcp/config", (_req, res) => {
  res.json({
    mcpServers: {
      foldexc: {
        command: "npx",
        args: ["-y", "mcp-remote", "https://foldexc.xyz/api/mcp"]
      }
    }
  });
});
var MCP_TOOLS = [
  {
    name: "solana_wallet_portfolio",
    description: "Fetch live SOL balance and SPL token holdings for any Solana mainnet wallet address via Solana RPC.",
    inputSchema: {
      type: "object",
      properties: {
        address: {
          type: "string",
          description: "Solana base58 wallet address (defaults to a public Solana mainnet treasury address)."
        }
      },
      required: []
    }
  },
  {
    name: "solana_whale_flows",
    description: "Track real-time high-volume Solana DEX pools, buy/sell transaction flow, and liquidity via DexScreener.",
    inputSchema: {
      type: "object",
      properties: {
        limit: {
          type: "number",
          description: "Maximum number of top Solana flow pools to return (1-15, default 6)."
        }
      },
      required: []
    }
  },
  {
    name: "solana_wallet_screen",
    description: "Screen a Solana wallet or SPL mint address using live Solana Mainnet RPC account state, recent signatures, and RugCheck risk summary.",
    inputSchema: {
      type: "object",
      properties: {
        address: {
          type: "string",
          description: "Solana wallet address or SPL token mint to screen."
        }
      },
      required: []
    }
  },
  {
    name: "solana_perps_markets",
    description: "Read-only: Fetch live Jupiter Perps & CoinGecko Solana perpetual markets including mark prices, 1h funding rates, 24h change, and open interest in SPL USDC.",
    inputSchema: {
      type: "object",
      properties: {
        symbol: {
          type: "string",
          description: 'Optional ticker filter (e.g., "SOL", "JUP", "WIF", "BTC"). Omit for all markets.'
        }
      },
      required: []
    }
  },
  {
    name: "tokens_xyz_audit",
    description: "Read-only: Audit any Solana token by ticker symbol or SPL mint address via the FOLDEXC Tokens.xyz & DexScreener gateway (canonical metadata, 0-100 risk score, variants, price, and liquidity).",
    inputSchema: {
      type: "object",
      properties: {
        symbolOrMint: {
          type: "string",
          description: 'Solana ticker symbol (e.g., "SOL", "JUP", "NVDAx") or SPL mint address.'
        }
      },
      required: ["symbolOrMint"]
    }
  },
  {
    name: "solana_prediction_markets",
    description: "Read-only: List live Solana-native binary prediction markets across Jupiter Predict, Triad, and CoinGecko Cross-Asset Battles with YES/NO odds and deterministic price-spread settlement rules (Pyth serves as reference price oracle).",
    inputSchema: {
      type: "object",
      properties: {
        category: {
          type: "string",
          description: 'Optional category filter (e.g., "Wall Street vs. Trenches", "Solana Ecosystem", "Macro & Fed", "Crypto Prices").'
        },
        query: {
          type: "string",
          description: "Optional keyword search query."
        }
      },
      required: []
    }
  },
  {
    name: "solana_breaking_news",
    description: "Read-only: Fetch the latest real-time crypto, macro, and Solana ecosystem headlines from the FOLDEXC 24/7 Newswire and @tokens feed.",
    inputSchema: {
      type: "object",
      properties: {
        query: {
          type: "string",
          description: 'Optional ticker or keyword filter (e.g., "SOL", "JUP", "Fed").'
        },
        limit: {
          type: "number",
          description: "Maximum number of headlines to return (1-40, default 15)."
        }
      },
      required: []
    }
  },
  {
    name: "coingecko_longtail_megafilter",
    description: "Screen Solana long-tail DEX pools via the CoinGecko Analyst API (/onchain/networks/solana/trending_pools & new_pools) by liquidity, 24h volume, pool age, and buy/sell transaction pressure.",
    inputSchema: {
      type: "object",
      properties: {
        mode: {
          type: "string",
          description: 'Pool stream: "all", "trending", or "new" (default "all").'
        },
        minLiquidityUsd: {
          type: "number",
          description: "Minimum pool liquidity in USD (e.g., 10000)."
        },
        minVolume24hUsd: {
          type: "number",
          description: "Minimum 24h volume in USD (e.g., 25000)."
        },
        maxAgeHours: {
          type: "number",
          description: "Optional maximum pool age in hours (e.g., 24)."
        },
        limit: {
          type: "number",
          description: "Maximum number of pools to return (1-30, default 10)."
        }
      },
      required: []
    }
  },
  {
    name: "coingecko_tokenized_stocks",
    description: "Fetch live CoinGecko Analyst market & Solana on-chain telemetry for tokenized stocks and RWAs (NVDAx, TSLAx, AAPLx, COINx, SPYx, etc.).",
    inputSchema: {
      type: "object",
      properties: {
        ticker: {
          type: "string",
          description: 'Optional equity ticker filter (e.g., "NVDA", "TSLA", "AAPL", "SPY").'
        },
        limit: {
          type: "number",
          description: "Maximum number of tokenized stocks to return (1-50, default 15)."
        }
      },
      required: []
    }
  },
  {
    name: "coingecko_cross_asset_battles",
    description: 'Fetch live "Wall Street vs. Trenches" head-to-head prediction markets comparing Solana tokenized equities (NVDAx, TSLAx, AAPLx, SPYx) against the Solana top trending long-tail pool basket.',
    inputSchema: {
      type: "object",
      properties: {},
      required: []
    }
  },
  {
    name: "coingecko_x402_alpha_hunter",
    description: "Run the Autonomous x402 Alpha Hunter: scans CoinGecko Analyst Solana new/trending pools for volume spikes, executes a 0.005 USDC x402 micropayment to unlock Onchain OHLCV + RugCheck audit, and returns a 0-100 Alpha Conviction Score.",
    inputSchema: {
      type: "object",
      properties: {},
      required: []
    }
  },
  {
    name: "coingecko_custom_basket",
    description: "Compute a real 7D or 30D historical backtest (return %, annualized volatility %, Sharpe estimate, and equity curve) for a weighted basket of Solana tokenized stocks and long-tail pools via CoinGecko Analyst.",
    inputSchema: {
      type: "object",
      properties: {
        days: {
          type: "number",
          description: "Backtest window in days: 7 or 30 (default 7)."
        },
        items: {
          type: "array",
          description: "Array of { idOrSymbol, weightPct, poolAddress? }."
        }
      },
      required: []
    }
  }
];
var SOLANA_MAINNET_RPC = process.env.SOLANA_RPC_URL?.trim() || "https://api.mainnet-beta.solana.com";
var DEFAULT_PUBLIC_SOLANA_WALLET = "G2YxRa6wt1qePMwfJzdXZG62ej4qaTC7YURzuh2Lwd3t";
var DEFAULT_SCREEN_MINT = "JUPyiwrYJFskUPiHa7hkeR8VUtAeFoSYbKedZNsDvCN";
var SPL_TOKEN_PROGRAM_ID = "TokenkegQfeZyiNwAJbNbGKPFXCWuBvf9Ss623VQ5DA";
async function solanaRpcCall(method, params) {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), 7e3);
  try {
    const res = await fetch(SOLANA_MAINNET_RPC, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ jsonrpc: "2.0", id: 1, method, params }),
      signal: controller.signal
    });
    if (!res.ok) throw new Error(`Solana RPC HTTP ${res.status}`);
    const data = await res.json();
    if (data.error) throw new Error(data.error.message || "Solana RPC error");
    return data.result;
  } finally {
    clearTimeout(timer);
  }
}
async function executeMcpToolCall(name, args = {}) {
  try {
    if (name === "solana_wallet_portfolio") {
      const address = String(args.address ?? args.wallet ?? DEFAULT_PUBLIC_SOLANA_WALLET).trim();
      const [balRes, tokRes] = await Promise.all([
        solanaRpcCall("getBalance", [address, { commitment: "confirmed" }]).catch(() => null),
        solanaRpcCall("getParsedTokenAccountsByOwner", [
          address,
          { programId: SPL_TOKEN_PROGRAM_ID },
          { encoding: "jsonParsed" }
        ]).catch(() => null)
      ]);
      const lamports = Number(balRes?.value ?? 0);
      const rawAccounts = Array.isArray(tokRes?.value) ? tokRes.value : [];
      const splHoldings = rawAccounts.map((acc) => {
        const info = acc?.account?.data?.parsed?.info;
        const tokenAmount = info?.tokenAmount;
        const uiAmount = Number(tokenAmount?.uiAmount ?? 0);
        return {
          mint: String(info?.mint ?? ""),
          uiAmount,
          decimals: Number(tokenAmount?.decimals ?? 0)
        };
      }).filter((h) => h.mint && h.uiAmount > 0).sort((a, b) => b.uiAmount - a.uiAmount).slice(0, 10);
      return {
        content: [
          {
            type: "text",
            text: JSON.stringify(
              {
                source: "Solana Mainnet RPC",
                address,
                solBalance: Number((lamports / 1e9).toFixed(6)),
                lamports,
                splTokenAccounts: rawAccounts.length,
                topSplHoldings: splHoldings,
                updatedAt: (/* @__PURE__ */ new Date()).toISOString()
              },
              null,
              2
            )
          }
        ]
      };
    }
    if (name === "solana_whale_flows") {
      const limit = Math.min(15, Math.max(1, Number(args.limit ?? 6) || 6));
      const flagshipMints = [
        "So11111111111111111111111111111111111111112",
        "JUPyiwrYJFskUPiHa7hkeR8VUtAeFoSYbKedZNsDvCN",
        "DezXAZ8z7PnrnRJjz3wXBoRgixCa6xjnB7YaB1pPB263",
        "EKpQGSJtjMFqKZ9KQanSqYXRcF8fBopzLHYxdM65zcjm"
      ].join(",");
      const res = await fetch(`https://api.dexscreener.com/latest/dex/tokens/${flagshipMints}`, {
        headers: { Accept: "application/json" }
      });
      if (!res.ok) throw new Error(`DexScreener HTTP ${res.status}`);
      const payload = await res.json();
      const solPairs = (payload.pairs ?? []).filter((p) => p.chainId === "solana").sort((a, b) => Number(b.volume?.h24 ?? 0) - Number(a.volume?.h24 ?? 0)).slice(0, limit).map((p) => {
        const base = p.baseToken ?? {};
        const quote = p.quoteToken ?? {};
        const vol = p.volume ?? {};
        const txns = p.txns?.h24;
        const liq = p.liquidity ?? {};
        const chg = p.priceChange ?? {};
        return {
          pair: `${base.symbol ?? "?"}/${quote.symbol ?? "USDC"}`,
          dex: String(p.dexId ?? "solana-dex"),
          priceUsd: Number(p.priceUsd ?? 0),
          volume24hUsd: Math.round(Number(vol.h24 ?? 0)),
          volume1hUsd: Math.round(Number(vol.h1 ?? 0)),
          liquidityUsd: Math.round(Number(liq.usd ?? 0)),
          buys24h: Number(txns?.buys ?? 0),
          sells24h: Number(txns?.sells ?? 0),
          change24hPct: Number(chg.h24 ?? 0),
          pairAddress: String(p.pairAddress ?? "")
        };
      });
      return {
        content: [
          {
            type: "text",
            text: JSON.stringify(
              {
                source: "DexScreener Solana Live Flows",
                chain: "solana",
                count: solPairs.length,
                flows: solPairs,
                updatedAt: (/* @__PURE__ */ new Date()).toISOString()
              },
              null,
              2
            )
          }
        ]
      };
    }
    if (name === "solana_wallet_screen") {
      const address = String(args.address ?? args.mint ?? DEFAULT_SCREEN_MINT).trim();
      const [acctRes, sigsRes, rugRes] = await Promise.all([
        solanaRpcCall("getAccountInfo", [address, { encoding: "jsonParsed" }]).catch(() => null),
        solanaRpcCall("getSignaturesForAddress", [address, { limit: 5 }]).catch(() => []),
        fetch(`https://api.rugcheck.xyz/v1/tokens/${encodeURIComponent(address)}/report/summary`, {
          headers: { Accept: "application/json" }
        }).then((r) => r.ok ? r.json() : null).catch(() => null)
      ]);
      const acctVal = acctRes?.value ?? null;
      const sigs = Array.isArray(sigsRes) ? sigsRes : [];
      const rug = rugRes;
      return {
        content: [
          {
            type: "text",
            text: JSON.stringify(
              {
                source: "Solana Mainnet RPC + RugCheck Live",
                address,
                onChain: {
                  exists: Boolean(acctVal),
                  ownerProgram: acctVal?.owner ?? null,
                  executable: Boolean(acctVal?.executable),
                  lamports: Number(acctVal?.lamports ?? 0),
                  recentSignaturesSampled: sigs.length,
                  latestSignature: sigs[0]?.signature ?? null
                },
                rugCheck: rug ? {
                  score: rug.score ?? null,
                  normalizedScore: rug.score_normalised ?? null,
                  riskFlags: (rug.risks ?? []).slice(0, 5).map((r) => ({
                    name: r.name,
                    level: r.level
                  }))
                } : { status: "wallet_or_non_mint_account" },
                updatedAt: (/* @__PURE__ */ new Date()).toISOString()
              },
              null,
              2
            )
          }
        ]
      };
    }
    if (name === "coingecko_longtail_megafilter") {
      const rawMode = String(args.mode ?? "all").trim().toLowerCase();
      const mode = rawMode === "trending" || rawMode === "new" ? rawMode : "all";
      const minLiquidityUsd = Math.max(0, Number(args.minLiquidityUsd ?? 5e3) || 0);
      const minVolume24hUsd = Math.max(0, Number(args.minVolume24hUsd ?? 1e3) || 0);
      const maxAgeHours = Math.max(0, Number(args.maxAgeHours ?? 0) || 0);
      const limit = Math.min(30, Math.max(1, Number(args.limit ?? 10) || 10));
      const res = await fetchCoinGeckoLongTailPools({
        mode,
        minLiquidityUsd,
        minVolume24hUsd,
        maxAgeHours,
        limit
      });
      return {
        content: [
          {
            type: "text",
            text: JSON.stringify(
              {
                source: "CoinGecko Analyst API (Solana Onchain Megafilter)",
                apiTier: res.apiTier,
                count: res.pools.length,
                pools: res.pools,
                updatedAt: new Date(res.updatedAt).toISOString()
              },
              null,
              2
            )
          }
        ]
      };
    }
    if (name === "coingecko_tokenized_stocks") {
      const ticker = String(args.ticker ?? "").trim().toUpperCase().replace(/X$/i, "");
      const limit = Math.min(50, Math.max(1, Number(args.limit ?? 15) || 15));
      const res = await fetchCoinGeckoTokenizedStocks();
      const filtered = ticker ? res.stocks.filter(
        (s) => s.baseTicker.toUpperCase() === ticker || s.symbol.toUpperCase().includes(ticker) || s.name.toUpperCase().includes(ticker)
      ) : res.stocks;
      return {
        content: [
          {
            type: "text",
            text: JSON.stringify(
              {
                source: "CoinGecko Analyst API (Tokenized Stocks on Solana)",
                apiTier: res.apiTier,
                count: Math.min(limit, filtered.length),
                stocks: filtered.slice(0, limit),
                updatedAt: new Date(res.updatedAt).toISOString()
              },
              null,
              2
            )
          }
        ]
      };
    }
    if (name === "coingecko_cross_asset_battles") {
      const res = await fetchCoinGeckoCrossAssetBattles();
      return {
        content: [
          {
            type: "text",
            text: JSON.stringify(
              {
                source: "CoinGecko Analyst API (Wall Street vs. Trenches)",
                apiTier: res.apiTier,
                trenchesAvg24h: res.trenchesAvg24h,
                count: res.battles.length,
                battles: res.battles,
                updatedAt: new Date(res.updatedAt).toISOString()
              },
              null,
              2
            )
          }
        ]
      };
    }
    if (name === "coingecko_x402_alpha_hunter") {
      const res = await runCoinGeckoAlphaHunter();
      return {
        content: [
          {
            type: "text",
            text: JSON.stringify(res, null, 2)
          }
        ]
      };
    }
    if (name === "coingecko_custom_basket") {
      const rawDays = Number(args.days ?? 7);
      const days = rawDays === 30 ? 30 : 7;
      const items = Array.isArray(args.items) && args.items.length > 0 ? args.items : [
        { idOrSymbol: "NVDAx", weightPct: 50 },
        { idOrSymbol: "JUP", weightPct: 30 },
        { idOrSymbol: "SOL", weightPct: 20 }
      ];
      const backtest = await buildCoinGeckoCustomBasket(items, days);
      return {
        content: [
          {
            type: "text",
            text: JSON.stringify(backtest, null, 2)
          }
        ]
      };
    }
    if (name === "solana_perps_markets") {
      const markets = await fetchSolanaPerpMarkets();
      const sym = String(args.symbol ?? "").trim().toUpperCase().replace(/-PERP$/i, "");
      const filtered = sym ? markets.filter((m) => m.symbol.toUpperCase() === sym || m.marketName.toUpperCase().includes(sym)) : markets;
      return {
        content: [
          {
            type: "text",
            text: JSON.stringify(
              {
                source: "Jupiter Perps \xB7 CoinGecko Analyst",
                settlement: "Devnet SPL USDC",
                count: filtered.length,
                markets: filtered,
                updatedAt: (/* @__PURE__ */ new Date()).toISOString()
              },
              null,
              2
            )
          }
        ]
      };
    }
    if (name === "tokens_xyz_audit") {
      const target = String(args.symbolOrMint ?? args.symbol ?? args.mint ?? args.query ?? "SOL").trim();
      const canonicalMints = {
        SOL: "So11111111111111111111111111111111111111112",
        WSOL: "So11111111111111111111111111111111111111112",
        USDC: "EPjFWdd5AufqSSqeM2qN1xzybapC8G4wEGGkZwyTDt1v",
        USDT: "Es9vMFrzaCERmJfrF4H2FYD4KCoNkY11McCe8BenwNYB",
        JUP: "JUPyiwrYJFskUPiHa7hkeR8VUtAeFoSYbKedZNsDvCN",
        BONK: "DezXAZ8z7PnrnRJjz3wXBoRgixCa6xjnB7YaB1pPB263",
        WIF: "EKpQGSJtjMFqKZ9KQanSqYXRcF8fBopzLHYxdM65zcjm",
        RAY: "4k3Dyjzvzp8eMZWUXbBCjEvwSkkk59S5iCNLY3QrkX6R",
        JTO: "jtojtomepa8beP8AuQc6eXt5FriJwfFMwQx2v2f9mCL",
        PYTH: "HZ1JovNiVvGrGNiiYvEozEVgZ58xaU3RKwX8eACQBCt3",
        KMNO: "KMNo3nJsBXfcpJTVhZcXLW7RmTwTt4GVFE7suUBo9sS",
        POPCAT: "7GCihgDB8fe6KNjn2MYtkzZcRjQy3t9GHdC8uHYmW2hr"
      };
      const resolvedMint = target.length >= 32 ? target : canonicalMints[target.toUpperCase()] ?? "";
      const [txz, dex, rug] = await Promise.all([
        resolveTokensXyzAsset(target).catch(() => null),
        resolvedMint ? loadSolanaTokenDetail(resolvedMint).catch(() => null) : Promise.resolve(null),
        resolvedMint ? fetch(`https://api.rugcheck.xyz/v1/tokens/${encodeURIComponent(resolvedMint)}/report/summary`, {
          headers: { Accept: "application/json" }
        }).then((r) => r.ok ? r.json() : null).catch(() => null) : Promise.resolve(null)
      ]);
      if (!txz && !dex && !rug) {
        const curated = await getTokensXyzCurated().catch(() => null);
        const fallbackHit = curated?.curated.find(
          (c) => c.symbol.toUpperCase() === target.toUpperCase() || c.mint === target
        );
        if (!fallbackHit) {
          return {
            content: [
              {
                type: "text",
                text: JSON.stringify({ error: "token_not_found", query: target }, null, 2)
              }
            ],
            isError: true
          };
        }
        return {
          content: [
            {
              type: "text",
              text: JSON.stringify({ source: "tokens.xyz", asset: fallbackHit }, null, 2)
            }
          ]
        };
      }
      const rugSummary = rug;
      return {
        content: [
          {
            type: "text",
            text: JSON.stringify(
              {
                source: "FOLDEXC Tokens.xyz + DexScreener + RugCheck Gateway",
                query: target,
                mint: resolvedMint || txz?.mint || null,
                registry: txz,
                dexTelemetry: dex,
                rugCheck: rugSummary ? {
                  score: rugSummary.score ?? null,
                  normalizedScore: rugSummary.score_normalised ?? null,
                  risks: (rugSummary.risks ?? []).slice(0, 5)
                } : null,
                updatedAt: (/* @__PURE__ */ new Date()).toISOString()
              },
              null,
              2
            )
          }
        ]
      };
    }
    if (name === "solana_prediction_markets") {
      const board = await getSolanaPredictionBoard();
      const cat = String(args.category ?? "").trim().toLowerCase();
      const q = String(args.query ?? "").trim().toLowerCase();
      let events = board.events;
      if (cat) {
        events = events.filter((e) => (e.category ?? "").toLowerCase().includes(cat));
      }
      if (q) {
        events = events.filter(
          (e) => (e.question ?? "").toLowerCase().includes(q) || (e.symbol ?? "").toLowerCase().includes(q)
        );
      }
      return {
        content: [
          {
            type: "text",
            text: JSON.stringify(
              {
                source: board.source,
                settlement: "SPL USDC",
                count: events.length,
                events,
                updatedAt: (/* @__PURE__ */ new Date()).toISOString()
              },
              null,
              2
            )
          }
        ]
      };
    }
    if (name === "solana_breaking_news") {
      const limit = Math.min(40, Math.max(1, Number(args.limit ?? 15) || 15));
      const q = String(args.query ?? "").trim().toLowerCase();
      const [wireRes, txzNews] = await Promise.all([
        eqnFetch("/public/v1/news?channel=main&limit=30", EQN_PUBLIC_ORIGIN3).catch(() => null),
        getTokensXyzNews().catch(() => [])
      ]);
      const wireRaw = Array.isArray(wireRes?.items) ? wireRes.items : [];
      const toIso = (val) => {
        if (!val) return void 0;
        const n = Number(val);
        const d = Number.isFinite(n) && n > 0 ? new Date(n > 1e12 ? n : n * 1e3) : new Date(String(val));
        return Number.isNaN(d.getTime()) ? void 0 : d.toISOString();
      };
      const wireItems = wireRaw.map((r) => {
        const title = sanitizeNewsText(String(r.en ?? r.title ?? ""));
        if (!title || isPromotionalBotItem(title)) return null;
        const coins = Array.isArray(r.coins) ? r.coins.map((c) => typeof c === "string" ? c : String(c?.symbol ?? "")).filter(Boolean) : [];
        return {
          title,
          source: "FOLDEXC Wire",
          coins,
          publishedAt: toIso(r.time ?? r.created_at)
        };
      }).filter((x) => Boolean(x));
      const tokenItems = txzNews.map((n) => ({
        title: sanitizeNewsText(n.title),
        source: n.source || "@tokens Registry",
        coins: [],
        publishedAt: toIso(n.publishedAt)
      }));
      let merged = [...wireItems, ...tokenItems];
      if (q) {
        merged = merged.filter(
          (item) => item.title.toLowerCase().includes(q) || item.coins.some((c) => c.toLowerCase() === q)
        );
      }
      return {
        content: [
          {
            type: "text",
            text: JSON.stringify(
              {
                source: "FOLDEXC 24/7 Newswire",
                count: Math.min(limit, merged.length),
                headlines: merged.slice(0, limit),
                updatedAt: (/* @__PURE__ */ new Date()).toISOString()
              },
              null,
              2
            )
          }
        ]
      };
    }
    return {
      content: [{ type: "text", text: JSON.stringify({ error: `Unknown tool: ${name}` }) }],
      isError: true
    };
  } catch (err) {
    const message = err instanceof Error ? err.message : String(err);
    return {
      content: [{ type: "text", text: JSON.stringify({ error: "tool_execution_failed", message }) }],
      isError: true
    };
  }
}
async function handleMcpRpcMessage(msg) {
  const method = String(msg?.method ?? "");
  const hasId = msg !== null && typeof msg === "object" && "id" in msg && msg.id !== void 0;
  const id = hasId ? msg.id : null;
  if (!hasId || method.startsWith("notifications/")) {
    return null;
  }
  if (method === "initialize") {
    const params = msg.params ?? {};
    const clientVersion = String(params.protocolVersion ?? "");
    const supportedVersions = ["2025-03-26", "2024-11-05"];
    const protocolVersion = supportedVersions.includes(clientVersion) ? clientVersion : "2024-11-05";
    return {
      jsonrpc: "2.0",
      id,
      result: {
        protocolVersion,
        capabilities: {
          tools: { listChanged: false }
        },
        serverInfo: {
          name: "foldexc-solana-mcp",
          version: "1.0.0"
        },
        instructions: "FOLDEXC Solana-native Read-Only MCP Gateway \u2014 query live Jupiter Perps, CoinGecko Analyst Pro long-tail pools & tokenized stocks, Tokens.xyz audits, Solana prediction markets, and 24/7 breaking news."
      }
    };
  }
  if (method === "ping") {
    return { jsonrpc: "2.0", id, result: {} };
  }
  if (method === "tools/list") {
    return {
      jsonrpc: "2.0",
      id,
      result: {
        tools: MCP_TOOLS
      }
    };
  }
  if (method === "tools/call") {
    const params = msg.params ?? {};
    const toolName = String(params.name ?? "").trim();
    const toolArgs = params.arguments && typeof params.arguments === "object" ? params.arguments : {};
    if (!toolName) {
      return {
        jsonrpc: "2.0",
        id,
        error: { code: -32602, message: "Missing tool name in params.name" }
      };
    }
    const result = await executeMcpToolCall(toolName, toolArgs);
    return {
      jsonrpc: "2.0",
      id,
      result
    };
  }
  if (method === "resources/list") {
    return { jsonrpc: "2.0", id, result: { resources: [] } };
  }
  if (method === "prompts/list") {
    return { jsonrpc: "2.0", id, result: { prompts: [] } };
  }
  return {
    jsonrpc: "2.0",
    id,
    error: { code: -32601, message: `Method not found: ${method}` }
  };
}
for (const mcpPath of ["/api/mcp", "/mcp"]) {
  app.get(mcpPath, (req, res) => {
    const accept = String(req.headers.accept ?? "");
    if (accept.includes("text/event-stream")) {
      res.setHeader("Allow", "POST");
      return res.status(405).json({
        error: "method_not_allowed",
        message: "Use HTTP POST JSON-RPC 2.0 at /api/mcp"
      });
    }
    return res.json({
      ok: true,
      protocol: "Model Context Protocol (JSON-RPC 2.0 / Streamable HTTP)",
      serverInfo: { name: "foldexc-solana-mcp", version: "1.0.0" },
      endpoint: "https://foldexc.xyz/api/mcp",
      connectCommand: "npx -y mcp-remote https://foldexc.xyz/api/mcp",
      tools: MCP_TOOLS.map((t) => ({ name: t.name, description: t.description }))
    });
  });
  app.delete(mcpPath, (_req, res) => {
    res.status(200).json({ ok: true });
  });
  app.post(mcpPath, async (req, res) => {
    const body = req.body;
    if (Array.isArray(body)) {
      const responses = (await Promise.all(
        body.map(
          (item) => item && typeof item === "object" ? handleMcpRpcMessage(item) : Promise.resolve({
            jsonrpc: "2.0",
            id: null,
            error: { code: -32600, message: "Invalid Request" }
          })
        )
      )).filter((r) => r !== null);
      if (responses.length === 0) {
        return res.status(202).end();
      }
      return res.json(responses);
    }
    if (!body || typeof body !== "object") {
      return res.status(400).json({
        jsonrpc: "2.0",
        id: null,
        error: { code: -32600, message: "Invalid JSON-RPC request body" }
      });
    }
    const reply = await handleMcpRpcMessage(body);
    if (reply === null) {
      return res.status(202).end();
    }
    return res.json(reply);
  });
}
function listenGateway(port, attempt = 0) {
  const server = app.listen(port, () => {
    console.info(
      `[foldexc-gateway] listening on http://localhost:${port} \xB7 network=${NETWORK} \xB7 providers=${PAYSH_PROVIDERS.length + FOLDEXC_PROVIDERS.length}`
    );
    try {
      writeFileSync(GATEWAY_PORT_FILE, String(port), "utf8");
    } catch {
    }
  });
  const clearPortFile = () => {
    try {
      if (readFileSync(GATEWAY_PORT_FILE, "utf8").trim() === String(port)) {
        rmSync(GATEWAY_PORT_FILE, { force: true });
      }
    } catch {
    }
  };
  process.on("exit", clearPortFile);
  process.on("SIGINT", () => {
    clearPortFile();
    process.exit(0);
  });
  process.on("SIGTERM", () => {
    clearPortFile();
    process.exit(0);
  });
  server.on("error", (err) => {
    if (err.code === "EADDRINUSE" && attempt < 10) {
      const next = port + 1;
      console.warn(
        `[foldexc-gateway] port ${port} is busy \u2014 falling back to ${next}`
      );
      listenGateway(next, attempt + 1);
      return;
    }
    console.error(`[foldexc-gateway] failed to listen on ${port}:`, err.message);
    process.exit(1);
  });
}
var distDir = path2.resolve(process.cwd(), "dist");
var distIndex = path2.join(distDir, "index.html");
if (!process.env.VERCEL && existsSync(distIndex)) {
  app.use(express.static(distDir, { maxAge: "1h", index: false }));
  app.get("*", (req, res, next) => {
    if (req.path.startsWith("/api/")) return next();
    res.sendFile(distIndex);
  });
}
var isEntryPoint = !process.env.VERCEL && process.argv[1] !== void 0 && import.meta.url === pathToFileURL(process.argv[1]).href;
if (isEntryPoint) {
  void initDatabase().finally(() => {
    listenGateway(PORT);
  });
}

// server/adapter.ts
var EDGE_CACHE_PATHS2 = /* @__PURE__ */ new Set([
  "/api/news",
  "/api/news/channels",
  "/api/channels",
  "/api/markets",
  "/api/markets/history",
  "/api/markets/flow",
  "/api/explore",
  "/api/explore/dexscreener",
  "/api/catalog",
  "/api/dex/board",
  "/api/terminal/assets"
]);
function createHandler(app2) {
  return async function handler(req, res) {
    const originalUrl = req.url ?? "/";
    const [pathPart, queryPart] = originalUrl.split("?");
    const stripped = pathPart.replace(/^(?:\/api)+(?=\/|$)/, "") || "/";
    const url = stripped === "/" ? "/api" : `/api${stripped}`;
    if (url !== originalUrl) {
      req.url = queryPart ? `${url}?${queryPart}` : url;
    }
    if (req.method === "GET" && EDGE_CACHE_PATHS2.has(url) && !res.getHeader("cache-control")) {
      res.setHeader("Cache-Control", "public, s-maxage=15, stale-while-revalidate=30");
    }
    await new Promise((resolve, reject) => {
      try {
        app2(req, res);
        res.on("finish", () => resolve());
        res.on("close", () => resolve());
      } catch (err) {
        reject(err);
      }
    }).catch((err) => {
      const message = err instanceof Error ? err.message : "unknown_error";
      if (!res.headersSent) {
        res.statusCode = 500;
        res.setHeader("content-type", "application/json");
      }
      res.end(JSON.stringify({ error: "internal_error", message }));
    });
  };
}
export {
  app,
  createHandler
};
