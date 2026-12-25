/**
 * AI Router — maps a natural-language prompt (or an explicit slash
 * command) onto one of the 76 metered pay.sh providers and prices the
 * call before it runs.
 *
 * The router is intentionally deterministic and explainable: it scores
 * candidate providers by keyword overlap with the prompt, applies a
 * category-intent bonus, and returns the winner plus a short rationale
 * the UI shows in the quote card.
 */

import {
  PAYSH_PROVIDERS,
  type PayShProvider,
  formatUsd,
} from '../data/payshCatalog';
import {
  FOLDEXC_PROVIDERS,
  FOLDEXC_PROVIDER_SLUGS,
  HYPERLIQUID_PROVIDER,
  JUPITER_PROVIDER,
  JUPITER_SHIELD_PROVIDER,
  FOLDEXC_WIRE_PROVIDER,
  FOLDEXC_ASSISTANT_PROVIDER,
} from '../data/foldexcProviders';
import { ALL_ASSETS } from '../data/terminalAssets';
import { providerModeOf, type ProviderRouteMode } from '../data/providerRoutes';

/**
 * Every provider the router can pick.
 *
 * The 76 pay.sh catalog entries plus the three FOLDEXC-operated desks
 * (the Hyperliquid perps desk, the Jupiter spot desk and the FOLDEXC
 * wire). They are one pool: the routing rules below address them by
 * slug and the badge names whichever one won.
 */
const ALL_PROVIDERS: PayShProvider[] = [...PAYSH_PROVIDERS, ...FOLDEXC_PROVIDERS];

/** A routed provider plus the reasoning behind the choice. */
export interface RouteResult {
  provider: PayShProvider;
  /** Estimated cost of one call, in USDC. */
  estimatedUsdc: number;
  /** Human-readable reason the provider was picked. */
  rationale: string;
  /** Confidence of the routing decision (0–1). */
  confidence: number;
  /** Slash command that explicitly selected the provider, if any. */
  explicit?: string;
  /** Whether the provider uses FOLDEXC direct live data or Mainnet x402 gating. */
  mode?: ProviderRouteMode;
}

/* ────────────────────────────────────────────────────────────────────
   Slash commands

   Each entry maps a short command (`/arkham`) to a provider slug and a
   short hint shown in the command menu.
   ──────────────────────────────────────────────────────────────────── */

export interface SlashCommand {
  /** Command name without the leading slash. */
  name: string;
  /** Provider slug in the pay.sh catalog. */
  provider: string;
  /** One-line description shown in the command menu. */
  hint: string;
  /** Aliases that also resolve to this command. */
  aliases?: string[];
}

export const SLASH_COMMANDS: SlashCommand[] = [
  { name: 'arkham', provider: 'arkham/api', hint: 'On-chain entity intelligence & whale alerts', aliases: ['arkham-intel'] },
  { name: 'nansen', provider: 'nansen-ai/nansen-api', hint: 'Wallet labels, smart money flows & token screens', aliases: ['nansen-api'] },
  { name: 'birdeye', provider: 'birdeye/data', hint: 'SOL price, liquidity & token market data', aliases: ['birdeye-data'] },
  { name: 'quicknode', provider: 'quicknode/rpc', hint: 'Raw Solana RPC — accounts, slots, transactions', aliases: ['rpc'] },
  { name: 'exa', provider: 'exa/search', hint: 'Neural web search with clean extracted content', aliases: ['search'] },
  { name: 'vybe', provider: 'vybenetwork/solana-analytics', hint: 'Solana wallet analytics & behavioural graphs' },
  { name: 'gemini', provider: 'solana-foundation/google/generativelanguage', hint: 'Google Gemini generative inference', aliases: ['google'] },
  { name: 'qwen', provider: 'solana-foundation/alibaba/modelstudio', hint: 'Alibaba Qwen-Max model studio', aliases: ['alibaba', 'qwen-max'] },
  { name: 'perplexity', provider: 'paysponge/perplexity', hint: 'Perplexity answer engine with citations' },
  { name: 'venice', provider: 'venice/ai', hint: 'Private uncensored AI inference' },
  { name: 'blockrun', provider: 'blockrun/blockrun', hint: 'Stablecoin-gated LLM inference' },
  { name: 'bigquery', provider: 'solana-foundation/google/bigquery', hint: 'Google BigQuery analytics warehouse' },
  { name: 'apify', provider: 'apify/web-data', hint: 'Web scraping & structured data extraction' },
  { name: 'coingecko', provider: 'paysponge/coingecko', hint: 'On-chain DEX prices & market data', aliases: ['dex'] },
  { name: 'blocksize', provider: 'blocksize/market-data', hint: 'Bitcoin & Solana market data feeds' },
  { name: 'agentmail', provider: 'agentmail/email', hint: 'Agent email inboxes, drafts & threads', aliases: ['email'] },
  { name: 'fal', provider: 'paysponge/fal', hint: 'fal.ai image & video generation' },
  { name: 'places', provider: 'solana-foundation/google/places', hint: 'Google Places — POI & geo search' },
  { name: 'wolfram', provider: 'paysponge/wolframalpha', hint: 'Computational knowledge engine' },
  { name: 'web3scraper', provider: 'mohit07062003/ai-scraper', hint: 'Autonomous Web3 data scraper' },
];

/**
 * Task-oriented slash commands.
 *
 * These sit above the raw provider commands: instead of naming a
 * vendor, the user names the analysis they want. Each one still maps to
 * a concrete metered provider, so the payment path stays honest — the
 * badge tells the user which vendor actually answered.
 */
export interface TaskCommand {
  /** Command name without the leading slash. */
  name: string;
  /** Provider slug the task routes to. */
  provider: string;
  /** One-line description shown in the command menu. */
  hint: string;
  /** Optional template that fills the input when the command is picked. */
  template?: string;
  aliases?: string[];
}

export const TASK_COMMANDS: TaskCommand[] = [
  {
    name: 'wallet',
    provider: 'helius/das',
    hint: 'Quickly scan the portfolio & whale flows of a Solana wallet',
    template: 'Scan the SPL asset portfolio and whale flows of Solana wallet ',
    aliases: ['scan', 'portfolio'],
  },
  {
    name: 'whales',
    provider: 'helius/webhooks',
    hint: 'Track Solana whale flows & smart money attribution',
    template: 'Track recent whale flows on Solana via Helius & Solscan: ',
    aliases: ['whale', 'flow'],
  },
  {
    name: 'screen',
    provider: 'rugcheck/api',
    hint: 'Screen a Solana wallet — risk, labels, interactions',
    template: 'Screen the Solana wallet address for risk, labels, and recent interactions: ',
    aliases: ['soi-keo', 'risk'],
  },
  {
    name: 'token',
    provider: 'rugcheck/api',
    hint: 'Check a Solana token contract & liquidity before swapping',
    template: 'Check the Solana token mint, RugCheck score, and Jupiter liquidity: ',
    aliases: ['hop-dong', 'contract', 'risk-token'],
  },
  {
    name: 'perps',
    provider: 'jupiter/perps',
    hint: 'Check Jupiter Perps funding, OI, and SOL-PERP setup',
    template: 'Analyze Jupiter Perps & CoinGecko market funding & OI for SOL-PERP: ',
    aliases: ['funding', 'tin-tuc', 'news'],
  },
  {
    name: 'price',
    provider: 'birdeye/data',
    hint: 'Price, liquidity & volatility of a Solana token',
    template: 'Check the Pyth & Birdeye price volatility and liquidity of ',
    aliases: ['gia', 'liquidity'],
  },
];

/** Look up a slash command by name or alias. */
export function findSlashCommand(token: string): SlashCommand | undefined {
  const key = token.replace(/^\//, '').trim().toLowerCase();
  if (!key) return undefined;
  return SLASH_COMMANDS.find(
    (c) => c.name === key || (c.aliases ?? []).includes(key),
  );
}

/** Look up a task command by name or alias. */
export function findTaskCommand(token: string): TaskCommand | undefined {
  const key = token.replace(/^\//, '').trim().toLowerCase();
  if (!key) return undefined;
  return TASK_COMMANDS.find((c) => c.name === key || (c.aliases ?? []).includes(key));
}

/* ────────────────────────────────────────────────────────────────────
   Intent keywords
   ──────────────────────────────────────────────────────────────────── */

/* ────────────────────────────────────────────────────────────────────
   Domain intent rules

   These sit *above* the generic keyword buckets. A generic bucket
   answers "what kind of thing is this?", while a domain rule answers
   "which desk of the market does this belong to?" — and the second
   question is the one a reader actually asked.

   The rules are matched in English and in Vietnamese, because the
   FOLDEXC audience reads both. They carry a much higher weight than
   the generic buckets, so a question like

     "hiển thị 10 lệnh long short vol to nhất"

   lands on the Hyperliquid perps desk instead of on whichever
   provider happened to share a word with it.
   ──────────────────────────────────────────────────────────────────── */

const HYPERLIQUID_SLUG = HYPERLIQUID_PROVIDER.slug;
const JUPITER_SLUG = JUPITER_PROVIDER.slug;
const JUPITER_SHIELD_SLUG = JUPITER_SHIELD_PROVIDER.slug;
const WIRE_SLUG = FOLDEXC_WIRE_PROVIDER.slug;

/**
 * A domain rule.
 *
 * `providers` is ordered by preference: the first entry is the desk
 * the question really belongs to, the rest are acceptable fallbacks.
 */
interface DomainRule {
  pattern: RegExp;
  providers: string[];
  label: string;
  /**
   * How strongly the rule asserts itself.
   *
   * A domain rule outranks every generic bucket, so the weight only
   * matters between two domain rules.
   */
  weight: number;
}

const DOMAIN_RULES: DomainRule[] = [
  /* ── Perps · long/short · liquidations · funding ───────────── */
  {
    pattern:
      /\b(hyperliquid|hype|hyper liquid|hl)\b|\bperps?\b|\bperpetuals?\b|\bfutures?\b|hợp đồng tương lai|hợp đồng kỳ hạn|\b(long|short)\s*[-/&]?\s*(short|long)\b|open interest|\boi\b|funding rate|rate funding|\bliquidat\w*|thanh lý|đóng lệnh bị lỗ|vị thế|long\s*short|vào lệnh|lệnh vào|lệnh ra/i,
    providers: [HYPERLIQUID_SLUG, 'nansen-ai/nansen-api', 'blocksize/market-data'],
    label: 'derivatives intelligence',
    weight: 80,
  },
  {
    // The tape: largest orders, biggest fills, top trades.
    pattern:
      /(largest|biggest|top\s+\d+|lệnh\s*(long|short)?\s*(lớn|to|lớn nhất|nhất)|volume cao|giao dịch lớn|đường băng|danh sách lệnh|lệnh nào|lệnh đang|lệnh gần đây)/i,
    providers: [HYPERLIQUID_SLUG, 'blocksize/market-data', 'nansen-ai/nansen-api'],
    label: 'live trade tape',
    weight: 70,
  },

  /* ── Jupiter Shield & Token/xStocks Safety Audit ───────────── */
  {
    pattern:
      /\b(jupiter|jup|shield|xstocks?|pre-trade|token\s+(safety|audit|risk)|safety\s+(check|audit|score)|mint\s+authority|freeze\s+authority)\b|\b(jupiter\s+audit|scan\s+.*(sol|btc|eth|hype|nvdax|aapl|tsla|token|mint)|audit\s+.*(sol|nvdax|token|mint|xstocks?))\b/i,
    providers: [JUPITER_SHIELD_SLUG, JUPITER_SLUG, 'birdeye/data'],
    label: 'token & xStocks safety audit',
    weight: 95,
  },

  /* ── Whales · wallets · entity attribution ─────────────────── */
  {
    pattern:
      /\b(whales?|whale\s+flow|cá\s*voi|cá voi)\b|\bwallets?\b|\b(ví|vì)\s*(của\s*)?(tôi|địa chỉ|wallet)|\b(rug|honeypot|scam|hack|exploit|phish|malicious)\b|\b(security\s+audit|risk\s+check|kiểm tra ví)\b|attribute|attribution|\blabel(s|ling)?\b|smart money|dòng tiền/i,
    providers: ['arkham/api', 'nansen-ai/nansen-api', 'vybenetwork/solana-analytics'],
    label: 'on-chain entity intelligence',
    weight: 80,
  },

  /* ── Spot prices · swaps · stonks ──────────────────────────── */
  {
    pattern:
      /\b(swap|swaps|hoán đổi)\b|\b(price|prices|giá|giá bao nhiêu|bao nhiêu)\b|\b(buy|sell|mua|bán)\b|\b(liquidity|thanh khoản|volume 24h)\b|\b(market cap|vốn hóa)\b|\b(spot|spot price)\b|\b(stonks?|stocks?|cổ phiếu|cổ phiếu tokenized|tokenized)\b|\b(nvda|aapl|tsla|msft|googl|amzn|meta|spy|qqq)\b/i,
    providers: [JUPITER_SLUG, 'birdeye/data', 'paysponge/coingecko', 'blocksize/market-data'],
    label: 'spot market data',
    weight: 60,
  },

  /* ── Breaking news · headlines ─────────────────────────────── */
  {
    pattern:
      /\b(news|headlines?|tin tức|tin tuc|breaking)\b|\b(listing|listed|niêm yết)\b|\b(binance|binance alpha)\b|\b(cz|elon)\b|\b(announcement|thông báo)\b|\b(what'?s\s+happening|đang xảy ra|latest)\b/i,
    providers: [WIRE_SLUG, 'exa/search', 'paysponge/perplexity'],
    label: 'breaking news',
    weight: 60,
  },
];

/**
 * Keyword buckets that signal which kind of provider a prompt needs.
 * Each bucket maps to a set of provider slugs it prefers.
 */
const INTENT_RULES: Array<{ pattern: RegExp; providers: string[]; label: string }> = [
  {
    pattern: /\b(whale|arkham|entity|label|alert|scam|hack|exploit|phish)\b/i,
    providers: ['arkham/api', 'nansen-ai/nansen-api', 'vybenetwork/solana-analytics'],
    label: 'on-chain entity intelligence',
  },
  {
    pattern: /\b(nansen|smart money|insider|smart_money|label)\b/i,
    providers: ['nansen-ai/nansen-api', 'arkham/api'],
    label: 'wallet attribution',
  },
  {
    pattern: /\b(price|volatility|liquidity|ohlcv|chart|token|slp|sol\/usd|pump|volume|market)\b/i,
    providers: ['birdeye/data', 'paysponge/coingecko', 'blocksize/market-data', 'smartmoney-market/market-data'],
    label: 'market data',
  },
  {
    pattern: /\b(wallet|balance|account|slot|blockhash|transaction|tx|signature|epoch|rpc)\b/i,
    providers: ['quicknode/rpc', 'vybenetwork/solana-analytics'],
    label: 'Solana RPC',
  },
  {
    pattern: /\b(search|find|research|news|crawl|scrape|web|url|source|cite)\b/i,
    providers: ['exa/search', 'paysponge/perplexity', 'apify/web-data', 'solana-foundation/google/kgsearch'],
    label: 'web research',
  },
  {
    pattern: /\b(compare|versus|vs\.?|model|llm|inference|claude|gpt|qwen|gemini|deepseek|grok|reason)\b/i,
    providers: ['blockrun/blockrun', 'solana-foundation/alibaba/modelstudio', 'solana-foundation/google/generativelanguage', 'paysponge/perplexity', 'venice/ai'],
    label: 'LLM comparison',
  },
  {
    pattern: /\b(risk|safe|swap|token contract|rug|honeypot|compliance|screen)\b/i,
    providers: ['nansen-ai/nansen-api', 'arkham/api', 'solana-foundation/google/addressvalidation', 'solana-foundation/alibaba/saf'],
    label: 'risk screening',
  },
  {
    pattern: /\b(email|inbox|message|reply|thread|draft)\b/i,
    providers: ['agentmail/email', 'paysponge/textbelt'],
    label: 'messaging',
  },
  {
    pattern: /\b(warehouse|sql|analytics|bigquery|table|dataset|query)\b/i,
    providers: ['solana-foundation/google/bigquery', 'glim/data'],
    label: 'data warehouse',
  },
  {
    pattern: /\b(image|video|generate|render|photo)\b/i,
    providers: ['paysponge/fal', 'solana-foundation/google/videointelligence'],
    label: 'generative media',
  },
  {
    pattern: /\b(compute|math|calculate|formula|solve)\b/i,
    providers: ['paysponge/wolframalpha'],
    label: 'computation',
  },
  {
    pattern: /\b(map|nearby|location|place|address|geo|city)\b/i,
    providers: ['solana-foundation/google/places', 'solana-foundation/google/addressvalidation'],
    label: 'geo data',
  },
];

/** Provider slugs that never make sense as an auto-route target. */
const EXCLUDE_FROM_AUTO = new Set([
  'solana-foundation/alibaba/agentexplorer',
  'solana-foundation/alibaba/anytrans',
  'solana-foundation/alibaba/captcha',
  'solana-foundation/alibaba/contactcenterai',
  'solana-foundation/alibaba/edututor',
  'solana-foundation/alibaba/facebody',
  'solana-foundation/alibaba/farui',
  'solana-foundation/alibaba/green',
  'solana-foundation/alibaba/imagerecog',
  'solana-foundation/alibaba/imageseg',
  'solana-foundation/alibaba/ivpd',
  'solana-foundation/alibaba/machinetranslation',
  'solana-foundation/alibaba/ocr',
  'solana-foundation/alibaba/paimodelgallery',
  'solana-foundation/alibaba/speech',
  'solana-foundation/alibaba/texttospeech',
  'solana-foundation/alibaba/translate',
  'solana-foundation/google/airquality',
  'solana-foundation/google/civicinfo',
  'solana-foundation/google/documentai',
  'solana-foundation/google/factchecktools',
  'solana-foundation/google/kgsearch',
  'solana-foundation/google/language',
  'solana-foundation/google/speech',
  'solana-foundation/google/texttospeech',
  'solana-foundation/google/translate',
  'solana-foundation/google/videointelligence',
  'solana-foundation/google/vision',
  'solana-foundation/google/embeddings',
  'solana-foundation/alibaba/embeddings',
  'solana-foundation/alibaba/intelligentspeechinteraction',
  'solana-foundation/alibaba/iqs',
]);

/**
 * Task-phrase intent rules.
 *
 * The task commands above expand into ready-to-run English prompts. Those
 * prompts carry the task's intent in wording that the generic keyword rules
 * below cannot see — so each task template gets its own matcher here.
 */
const TASK_PHRASE_RULES: Array<{ pattern: RegExp; provider: string; label: string }> = [
  {
    pattern: /\b(whale\s+flows?|money\s+flows?|scan\s+(the\s+)?whale)/i,
    provider: 'arkham/api',
    label: 'whale flow tracking',
  },
  {
    pattern: /\b(asset\s+portfolio|portfolio\s+scan|scan\s+(the\s+)?(asset\s+)?portfolio)/i,
    provider: 'nansen-ai/nansen-api',
    label: 'portfolio scanning',
  },
  {
    pattern: /\b(screen|trace|inspect)\s+(the\s+)?wallet/i,
    provider: 'arkham/api',
    label: 'wallet screening',
  },
  {
    pattern: /\b(summari[sz]e\s+the\s+(latest\s+)?news|price\s+impact|news\s+impact|analy[sz]e\s+the\s+market\s+impact)/i,
    provider: 'exa/search',
    label: 'news summary',
  },
  {
    pattern: /\b(smart\s+contract\s+risk|contract\s+risk|token\s+contract\s+screening|check\s+(the\s+)?(smart\s+)?contract)/i,
    provider: 'nansen-ai/nansen-api',
    label: 'token contract screening',
  },
  {
    pattern: /\b(price\s+volatility|liquidity|price\s+and\s+liquidity|check\s+the\s+price)/i,
    provider: 'birdeye/data',
    label: 'price & liquidity',
  },
];

/**
 * Estimate the USDC cost of one call against a provider.
 *
 * The pay.sh catalog publishes a per-call price range. We take the lower
 * bound for the estimate (the cheapest documented call) so the quote shown
 * before sending is never an over-charge.
 */
export function estimateCost(provider: PayShProvider): number {
  if (!provider.metered || provider.freeTier) return 0;
  if (provider.maxPriceUsd <= 0) return 0;
  return Math.max(0.001, provider.minPriceUsd);
}

/** Format a cost the way the chat composer shows it. */
export function formatCost(usdc: number): string {
  if (usdc === 0) return 'FREE';
  if (usdc >= 0.01) return `$${usdc.toFixed(3)}`;
  return `$${usdc.toFixed(4)}`;
}

/**
 * Route a prompt to the best-matching provider.
 *
 * @param prompt  The user's message (may start with a slash command).
 * @param preferredSlug  Optional explicit provider (from the Auto-Route dropdown).
 */
const KNOWN_ASSET_SYMBOLS = new Set(ALL_ASSETS.map((a) => a.symbol.toUpperCase()));
const STOPWORD_TICKERS = new Set([
  'AI', 'ON', 'IN', 'UP', 'US', 'ME', 'SO', 'TO', 'DO', 'GO', 'BE', 'WE', 'HE',
  'IT', 'IS', 'AS', 'AT', 'BY', 'OR', 'AN', 'NO', 'OK', 'ALL', 'FOR', 'ARE',
  'CAN', 'HOW', 'WHY', 'NEW', 'NOW', 'TOP', 'BUY', 'SELL', 'LONG', 'SHORT',
  'HIGH', 'LOW', 'NEWS', 'FREE', 'LIVE', 'USD', 'USDC', 'USDT',
]);
const CANONICAL_ASSET_RE =
  /\b(bitcoin|ethereum|solana|hyperliquid|nvidia|apple|tesla|microsoft|coinbase|microstrategy|palantir|robinhood|jupiter|chainlink|avalanche|dogecoin|cardano|ripple|xstocks)\b/i;
const MARKET_FINANCE_RE =
  /\b(price|prices|chart|charts|news|headline|headlines|market|markets|trade|trading|swap|buy|sell|long|short|perp|perps|funding|oi|open\s+interest|liquidation|liquidations|audit|shield|mint|token|tokens|coin|coins|crypto|stock|stocks|stonk|stonks|whale|whales|wallet|wallets|tx|transaction|defi|dex|tvl|yield|apy|apr|fear|greed|mover|movers|gainer|gainers|loser|losers|volume|mcap|market\s+cap|fdv|portfolio|balance|pnl|orderbook|candle|candles|analyze|analysis|breakdown|alpha|catalyst|etf|sec|fed|fomc|cpi|gdp|giá|tin\s*tức|thị\s*trường|mua|bán|giao\s*dịch|phân\s*tích)\b/i;

/**
 * True when the prompt has no verified market/crypto/stock tickers,
 * Solana mints, canonical asset names, or market/news/trade keywords.
 */
export function isGeneralConversationalPrompt(prompt: string): boolean {
  const text = prompt.trim();
  if (!text || text.startsWith('/')) return false;
  if (/\b[1-9A-HJ-NP-Za-km-z]{32,44}\b/.test(text)) return false;

  for (const m of text.matchAll(/\$([A-Za-z]{2,6}x?)\b/g)) {
    if (KNOWN_ASSET_SYMBOLS.has(m[1].toUpperCase())) return false;
  }
  for (const m of text.matchAll(/\b([A-Z]{2,6}x?)\b/g)) {
    const sym = m[1].toUpperCase();
    if (!STOPWORD_TICKERS.has(sym) && KNOWN_ASSET_SYMBOLS.has(sym)) return false;
  }
  if (CANONICAL_ASSET_RE.test(text)) return false;
  if (MARKET_FINANCE_RE.test(text)) return false;
  return true;
}

export function matchesRouteCategory(provider: PayShProvider, categoryKey: string): boolean {
  if (!categoryKey || categoryKey === 'all') return true;
  const cat = provider.category.toLowerCase();
  if (categoryKey === 'ai_ml') return cat === 'ai_ml' || cat === 'ai';
  if (categoryKey === 'other') {
    return !['ai_ml', 'ai', 'finance', 'data', 'search', 'maps', 'messaging', 'media', 'compute', 'productivity'].includes(cat);
  }
  return cat === categoryKey;
}

export function routePrompt(
  prompt: string,
  preferredSlug?: string,
  routeCategory?: string,
): RouteResult {
  const text = prompt.trim();

  // 1. An explicit slash command always wins.
  const token = text.startsWith('/') ? text.split(/\s+/)[0] : undefined;
  if (token) {
    const task = findTaskCommand(token);
    if (task) {
      const provider = ALL_PROVIDERS.find((p) => p.slug === task.provider);
      if (provider) {
        return {
          provider,
          estimatedUsdc: estimateCost(provider),
          rationale: `Task /${task.name} runs on ${provider.title}.`,
          confidence: 1,
          explicit: task.name,
        };
      }
    }

    const slash = findSlashCommand(token);
    if (slash) {
      const provider = ALL_PROVIDERS.find((p) => p.slug === slash.provider);
      if (provider) {
        return {
          provider,
          estimatedUsdc: estimateCost(provider),
          rationale: `Slash command /${slash.name} pins the call to ${provider.title}.`,
          confidence: 1,
          explicit: slash.name,
        };
      }
    }
  }

  // 2. An explicit provider from the dropdown wins next.
  if (preferredSlug) {
    const provider = ALL_PROVIDERS.find((p) => p.slug === preferredSlug);
    if (provider) {
      return {
        provider,
        estimatedUsdc: estimateCost(provider),
        rationale: `Auto-Route is pinned to ${provider.title}.`,
        confidence: 1,
        explicit: provider.slug,
      };
    }
  }

  // 2.5 General / conversational greetings & non-market questions
  // (unless the user explicitly pinned a category other than 'all').
  if ((!routeCategory || routeCategory === 'all') && isGeneralConversationalPrompt(text)) {
    return {
      provider: FOLDEXC_ASSISTANT_PROVIDER,
      estimatedUsdc: 0,
      rationale:
        'General conversation — routed directly to FOLDEXC AI Assistant without market or news lookups.',
      confidence: 0.98,
    };
  }

  const scored = new Map<string, { score: number; labels: Set<string> }>();

  const add = (slug: string, score: number, label: string) => {
    const entry = scored.get(slug) ?? { score: 0, labels: new Set<string>() };
    entry.score += score;
    entry.labels.add(label);
    scored.set(slug, entry);
  };

  // 3. The domain rules come first and carry the most weight: they
  // decide *which desk of the market* the question belongs to, in
  // English and in Vietnamese alike.
  for (const rule of DOMAIN_RULES) {
    if (!rule.pattern.test(text)) continue;
    // The first provider in the list is the desk the question really
    // belongs to, so it takes the full weight; the fallbacks take a
    // fraction of it.
    rule.providers.forEach((slug, i) => {
      add(slug, rule.weight * (i === 0 ? 1 : 0.25), rule.label);
    });
  }

  // 4. The generic keyword buckets — what kind of thing is this?
  for (const rule of INTENT_RULES) {
    if (!rule.pattern.test(text)) continue;
    for (const slug of rule.providers) {
      add(slug, 10, rule.label);
    }
  }

  // 5. Vietnamese task phrases carry the strongest signal — they come
  // straight from the task-command templates.
  for (const rule of TASK_PHRASE_RULES) {
    if (!rule.pattern.test(text)) continue;
    add(rule.provider, 40, rule.label);
  }

  // Keyword overlap with provider titles + use cases.
  const words = text
    .toLowerCase()
    .split(/[^a-z0-9]+/)
    .filter((w) => w.length > 2);

  for (const provider of ALL_PROVIDERS) {
    if (EXCLUDE_FROM_AUTO.has(provider.slug)) continue;
    const haystack = `${provider.title} ${provider.description} ${provider.useCase} ${provider.category}`.toLowerCase();
    let hits = 0;
    for (const w of words) {
      if (haystack.includes(w)) hits += 1;
    }
    if (hits > 0) add(provider.slug, hits * 2, provider.category);
  }

  if (scored.size === 0) {
    // Nothing matched — fall back to the FOLDEXC wire, which can answer
    // a general question with live headlines rather than a stale
    // recollection.
    const fallback = FOLDEXC_WIRE_PROVIDER;
    return {
      provider: fallback,
      estimatedUsdc: estimateCost(fallback),
      rationale:
        'No provider matched the prompt, so the router fell back to the FOLDEXC wire for live headlines.',
      confidence: 0.2,
    };
  }

  // Prefer cheaper providers when scores tie, so the estimate stays low.
  const catFiltered =
    routeCategory && routeCategory !== 'all'
      ? [...scored.entries()].filter(([slug]) => {
          const p = ALL_PROVIDERS.find((x) => x.slug === slug);
          return p ? matchesRouteCategory(p, routeCategory) : false;
        })
      : [];

  if (routeCategory && routeCategory !== 'all' && catFiltered.length === 0) {
    const inCat = ALL_PROVIDERS.filter((p) => matchesRouteCategory(p, routeCategory));
    if (inCat.length > 0) {
      const winner = inCat[0];
      return {
        provider: winner,
        estimatedUsdc: estimateCost(winner),
        rationale: `Routed to ${winner.title} in ${winner.categoryLabel}.`,
        confidence: 0.85,
      };
    }
  }

  const pool = catFiltered.length > 0 ? catFiltered : [...scored.entries()];
  const ranked = pool.sort((a, b) => {
    if (b[1].score !== a[1].score) return b[1].score - a[1].score;
    const pa = ALL_PROVIDERS.find((p) => p.slug === a[0]);
    const pb = ALL_PROVIDERS.find((p) => p.slug === b[0]);
    return (pa?.minPriceUsd ?? 1) - (pb?.minPriceUsd ?? 1);
  });

  const [slug, detail] = ranked[0];
  const provider = ALL_PROVIDERS.find((p) => p.slug === slug)!;
  const runnerUp = ranked[1]?.[1].score ?? 0;
  const confidence = Math.min(0.98, 0.45 + (detail.score - runnerUp) / 40);

  return {
    provider,
    estimatedUsdc: estimateCost(provider),
    rationale: `Prompt matches ${[...detail.labels].join(' + ') || provider.category} — ${provider.title} is the closest fit.`,
    confidence,
  };
}

/** Providers surfaced in the Auto-Route dropdown, cheapest first. */
export function routeableProviders(): PayShProvider[] {
  return ALL_PROVIDERS.filter(
    (p) => !EXCLUDE_FROM_AUTO.has(p.slug) && p.slug !== 'solana-foundation/alibaba/agentexplorer',
  ).sort((a, b) => {
    const aFree = a.freeTier ? 0 : a.minPriceUsd;
    const bFree = b.freeTier ? 0 : b.minPriceUsd;
    if (aFree !== bFree) return aFree - bFree;
    return a.title.localeCompare(b.title);
  });
}

/** Price label used in the composer estimate. */
export function estimateLabel(result: RouteResult): string {
  if (providerModeOf(result.provider.slug) === 'live') {
    return 'LIVE · FOLDEXC Real-Time';
  }
  return result.estimatedUsdc === 0
    ? 'x402 · FREE tier'
    : `x402 · ~${formatCost(result.estimatedUsdc)} USDC`;
}

export { formatUsd, FOLDEXC_PROVIDER_SLUGS };
