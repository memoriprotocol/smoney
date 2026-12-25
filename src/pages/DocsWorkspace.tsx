import { useEffect, useMemo, useRef, useState } from 'react';
import {
  ArrowLeft,
  ArrowRight,
  BookOpen,
  Check,
  Copy,
  Menu,
  Moon,
  Search,
  Sun,
  Terminal,
  X,
} from 'lucide-react';
import { FoldexcMark } from '../components/FoldexcMark';
import { ProviderLogo } from '../components/ProviderLogo';
import { getAppUrl, getMarketingUrl } from '../utils/domains';
import { useTheme } from '../hooks/useTheme';

interface DocSection {
  id: string;
  heading: string;
  paragraphs: string[];
  providers?: Array<{ name: string; role?: string }>;
  callout?: {
    title: string;
    body: string;
  };
  table?: {
    headers: string[];
    rows: string[][];
  };
  code?: {
    label: string;
    language: string;
    snippet: string;
  };
}

interface DocPage {
  id: string;
  category: 'GETTING STARTED' | 'CORE WORKSPACES' | 'PROTOCOL & API';
  title: string;
  lead: string;
  stackBadges?: string[];
  sections: DocSection[];
}

const DOC_PAGES: DocPage[] = [
  {
    id: 'overview',
    category: 'GETTING STARTED',
    title: 'Overview',
    lead: 'FOLDEXC is a non-custodial Solana-Native Perps & Prediction Markets terminal, AI research desk, and x402 micropayment gateway built for sub-second market execution.',
    stackBadges: ['Solana', 'Jupiter', 'CoinGecko', 'Pyth', 'Tokens.xyz', 'Helius', 'Claude Code', 'Cursor'],
    sections: [
      {
        id: 'what-is-foldexc',
        heading: 'What is FOLDEXC',
        paragraphs: [
          'FOLDEXC unifies Solana-native perpetual futures (Jupiter Perps), on-chain Binary Prediction Markets (YES/NO CLOB), 152 tokenized equities, and AI-powered x402 intelligence into one monochromatic Warm Paper workspace.',
          'All x402 micropayments and binary outcome settlements clear in SPL USDC on Solana with verifiable Solscan transaction signatures. All MCP tools are strictly read-only.',
          'Risk Disclosure: FOLDEXC is experimental software for Solana market intelligence and trading. Nothing in this terminal or AI output constitutes financial advice.',
        ],
        providers: [
          { name: 'Solana', role: 'L1 & SPL USDC' },
          { name: 'CoinGecko', role: 'Analyst Pro & OHLCV' },
          { name: 'Jupiter', role: 'Ultra Swap & Perps' },
          { name: 'Pyth', role: 'Hermes Price Oracles' },
          { name: 'Tokens.xyz', role: 'Risk & Registry' },
          { name: 'Helius', role: 'DAS & RPC' },
          { name: 'Claude Code', role: 'MCP Agent' },
          { name: 'Cursor', role: 'MCP IDE' },
        ],
        callout: {
          title: 'Solana Perps + Binary Predictions + x402',
          body: 'Private keys never leave your browser wallet. Every perp position, prediction share fill, and x402 micropayment produces a verifiable Solscan or gateway receipt.',
        },
      },
      {
        id: 'surface-summary',
        heading: 'Workspace Surfaces',
        paragraphs: [
          'Each route is purpose-built for a distinct stage of the research-to-execution loop:',
        ],
        table: {
          headers: ['Route', 'Surface', 'Primary Capability'],
          rows: [
            ['/chat', 'AI Chat', 'Natural-language research routed across 12 read-only MCP tools'],
            ['/news', 'Newswire', 'Real-time multi-channel macro & crypto catalyst stream'],
            ['/markets', 'Markets', 'Global crypto, equity, and tokenized asset heatmaps'],
            ['/explore', 'Explore', 'Live Solana DEX screener with RugCheck safety scoring'],
            ['/trade', 'Pro Terminal', 'Sub-second WebSocket order books, charts, and Smart Fill Guard'],
          ],
        },
      },
    ],
  },
  {
    id: 'quickstart',
    category: 'GETTING STARTED',
    title: 'Quickstart',
    lead: 'Connect your Solana wallet, inspect live pairs on /trade, and execute your first AI-assisted x402 query in under sixty seconds.',
    stackBadges: ['Phantom', 'Solflare', 'Claude Code', 'Cursor', 'Codex', 'OpenCode'],
    sections: [
      {
        id: 'connect-wallet',
        heading: '1. Connect a Solana Wallet',
        paragraphs: [
          'Click the wallet pill in the top-right navigation bar to connect Phantom, Solflare, or any Wallet Standard signer. FOLDEXC automatically reads your devnet/mainnet USDC and SOL balances without requesting private keys.',
        ],
      },
      {
        id: 'launch-terminal',
        heading: '2. Open the Solana Pro Terminal & MCP',
        paragraphs: [
          'Navigate to /trade for Solana Perps (SOL-PERP, JUP-PERP, JTO-PERP, PYTH-PERP, WIF-PERP, BONK-PERP, RAY-PERP) via Jupiter Perps, plus Jupiter Ultra spot swaps and CoinGecko Analyst Pro tokenized stocks. Paste any SPL mint address into the search bar to load its candlestick chart, order book depth, and Tokens.xyz / RugCheck safety flags.',
        ],
        code: {
          label: 'Connect FOLDEXC MCP & Query Solana Intelligence',
          language: 'bash',
          snippet: `# Connect Claude Code, Cursor, Codex, or OpenCode to live Solana tools
npx -y mcp-remote https://foldexc.xyz/api/mcp

# Or query the MCP JSON-RPC 2.0 endpoint directly
curl -X POST https://foldexc.xyz/api/mcp \\
  -H "Content-Type: application/json" \\
  -d '{"jsonrpc":"2.0","id":1,"method":"tools/list"}'`,
        },
      },
      {
        id: 'mcp-client-config',
        heading: '3. Configure Claude Desktop, Claude Code & Cursor',
        paragraphs: [
          'Add FOLDEXC to your MCP client configuration file (claude_desktop_config.json, .cursor/mcp.json, or ~/.claude.json) to expose live Solana Perps (`solana_perps_markets`), Tokens.xyz risk audits (`tokens_xyz_audit`), Solana prediction markets (`solana_prediction_markets`), and 24/7 breaking news (`solana_breaking_news`).',
        ],
        code: {
          label: 'mcp.json — Claude Desktop / Claude Code / Cursor',
          language: 'json',
          snippet: `{
  "mcpServers": {
    "foldexc": {
      "command": "npx",
      "args": ["-y", "mcp-remote", "https://foldexc.xyz/api/mcp"]
    }
  }
}`,
        },
      },
    ],
  },
  {
    id: 'non-custodial-architecture',
    category: 'GETTING STARTED',
    title: 'Non-Custodial Architecture',
    lead: 'How FOLDEXC separates stateless server telemetry from client-side signing and local session persistence.',
    stackBadges: ['Solana', 'Phantom', 'Helius', 'Pyth', 'x402 MCP'],
    sections: [
      {
        id: 'signing-boundary',
        heading: 'Client-Side Signing Boundary',
        paragraphs: [
          'All transaction construction and signature approvals happen inside your browser extension wallet. The FOLDEXC Express/Vercel gateway acts strictly as an unprivileged aggregator for market data, candle history, and x402 HTTP 402 payment negotiation.',
        ],
        callout: {
          title: 'Local Session Storage',
          body: 'Watchlists, starred tickers, recent searches, theme preferences, and AI chat threads are stored locally in browser localStorage—never sold or tracked via third-party cookies.',
        },
      },
      {
        id: 'data-flow',
        heading: 'Execution & Telemetry Separation',
        paragraphs: [
          'Market feeds stream directly to your browser over WebSockets while risk audits and token metadata resolve through stateless REST endpoints.',
        ],
        table: {
          headers: ['Layer', 'Location', 'Responsibility'],
          rows: [
            ['Wallet Signer', 'Browser Extension', 'Transaction signing & key custody'],
            ['WebSocket Streams', 'Browser Client', 'Sub-second L2 depth, trade tape, and mid-price ticks'],
            ['Gateway API', 'Stateless Node/Vercel', 'Candle aggregation, RugCheck proxy, and x402 routing'],
          ],
        },
      },
    ],
  },
  {
    id: 'ai-chat-x402',
    category: 'CORE WORKSPACES',
    title: 'AI Chat & x402 Routing',
    lead: 'Query 81 specialized financial, on-chain, and macro endpoints using natural language with automatic HTTP 402 micropayment settlement.',
    sections: [
      {
        id: 'intelligent-routing',
        heading: 'Automatic Endpoint Discovery',
        paragraphs: [
          'When you submit a prompt in AI Chat, FOLDEXC inspects the intent—token price, SEC filings, DEX liquidity, funding rates, or breaking news—and selects the matching providers from the live MCP & x402 catalog.',
        ],
        code: {
          label: 'POST /api/claude/ask',
          language: 'json',
          snippet: `{
  "prompt": "Audit BONK liquidity and top holders",
  "sessionId": "session_01",
  "autoPay": true
}`,
        },
      },
      {
        id: 'receipt-ledger',
        heading: 'Receipt & Ledger Transparency',
        paragraphs: [
          'Every paid endpoint call records an itemized receipt in the gateway ledger showing the provider, USDC micropayment amount, and timestamp so you can audit exact spend per research thread.',
        ],
      },
    ],
  },
  {
    id: 'pro-terminal',
    category: 'CORE WORKSPACES',
    title: 'Solana Perps Terminal & Predictions',
    lead: 'A 4-zone Solana Perps & Spot terminal (/trade) paired with standalone Solana Prediction Markets (/predictions) across Jupiter Predict, Triad, CoinGecko Analyst Pro, and Pyth price oracles.',
    stackBadges: ['Jupiter', 'CoinGecko', 'Pyth', 'Triad', 'Solscan'],
    sections: [
      {
        id: 'four-zone-grid',
        heading: 'Solana Perps, Spot Swaps & Prediction Markets',
        paragraphs: [
          'In /trade, Zone 1 filters Solana Perps (SOL-PERP, JUP-PERP, JTO-PERP, PYTH-PERP, WIF-PERP, BONK-PERP, RAY-PERP) and Solana DEX tokens. Zone 2 renders TradingView Lightweight Charts above the POSITIONS & OPEN ORDERS dock with TP/SL controls and partial Close (25%/50%/100%).',
          'In /predictions, inspect live binary event markets from Jupiter Predict, Triad · Solana, and CoinGecko Wall Street vs. Trenches battles with interactive Yes/No probability charts, dual-sided orderbooks, recent Solana tape, and SPL USDC settlement. Pyth/Switchboard act strictly as reference price oracles; binary markets use deterministic price-spread settlement rules.',
        ],
      },
      {
        id: 'websocket-streams',
        heading: 'Solana & Gateway Endpoints',
        paragraphs: [
          'The terminal and prediction board connect to Solana-native market feeds and the FOLDEXC x402 gateway with sub-second Pyth price oracle ticks and Solscan-verified Devnet receipts.',
        ],
        code: {
          label: 'Core Solana API & Oracle Feeds',
          language: 'text',
          snippet: `GET  /api/solana/perps           # Jupiter Perps & CoinGecko market funding + OI
GET  /api/solana/predictions     # Jupiter Predict, Triad & Cross-Asset Battles
GET  /api/tokens-xyz/curated     # Tokens.xyz v1 verified Solana token registry
GET  https://hermes.pyth.network # Pyth Network sub-second Solana price feeds
GET  /api/coingecko/longtail     # CoinGecko Analyst Pro Solana long-tail pools`,
        },
      },
    ],
  },
  {
    id: 'explore-rugcheck',
    category: 'CORE WORKSPACES',
    title: 'Explore & RugCheck Audit',
    lead: 'Screen trending Solana pairs and inspect mint authority, freeze authority, top-holder concentration, and LP locks before trading.',
    sections: [
      {
        id: 'asset-info-inspector',
        heading: 'On-Chain Safety Inspector',
        paragraphs: [
          'Clicking any token in Explore or the (i) info button in the Terminal Header opens the full on-chain profile: circulating supply, 24h buy/sell volume, mint/freeze authority status, and holder distribution breakdown.',
        ],
        code: {
          label: 'GET /api/asset/info/:id',
          language: 'bash',
          snippet: `curl https://foldexc.xyz/api/asset/info/So11111111111111111111111111111111111111112`,
        },
      },
    ],
  },
  {
    id: 'newswire-markets',
    category: 'CORE WORKSPACES',
    title: '24/7 Newswire & Markets',
    lead: 'Follow breaking macro, TradFi, and crypto catalysts alongside global market cap heatmaps and one-click AI analysis.',
    sections: [
      {
        id: 'channel-feeds',
        heading: 'Multi-Channel Catalyst Stream',
        paragraphs: [
          'The Newswire aggregates real-time headlines across TradFi, Binance listings, Korean exchange flows, and tier-1 crypto desks. Click any headline to send it straight to AI Chat or jump to the affected ticker on /trade.',
        ],
      },
    ],
  },
  {
    id: 'x402-micropayment-flow',
    category: 'PROTOCOL & API',
    title: 'x402 Micropayment Flow',
    lead: 'How FOLDEXC negotiates HTTP 402 Payment Required challenges for pay-per-call market intelligence.',
    sections: [
      {
        id: 'http-402-handshake',
        heading: 'HTTP 402 Challenge & Settlement',
        paragraphs: [
          'Protected endpoints return HTTP 402 with an `accepts` payload specifying the USDC amount, Solana network, and receiver address. Once the client attaches a valid payment proof header, the gateway immediately fulfills the request.',
        ],
        code: {
          label: '402 Payment Challenge Response',
          language: 'json',
          snippet: `{
  "accepts": [
    {
      "amount": "10000",
      "currency": "USDC",
      "network": "solana:5eykt4UsFv8P8NJdTREpY1vzqKqZKvdp"
    }
  ]
}`,
        },
      },
    ],
  },
  {
    id: 'smart-fill-guard',
    category: 'PROTOCOL & API',
    title: 'Smart Fill Guard',
    lead: 'Automated pre-trade risk gating and split-execution protection against thin liquidity and unsafe token authorities.',
    sections: [
      {
        id: 'pre-trade-checks',
        heading: 'Pre-Trade Safety Scoring',
        paragraphs: [
          'Before submitting a spot swap or limit order, Smart Fill Guard evaluates Mint Authority, Freeze Authority, Top-10 Holder Concentration, and Organic Liquidity Score. Critical risk flags disable one-click execution until acknowledged.',
        ],
        callout: {
          title: 'Smart Fill Splitting',
          body: 'Toggle Smart Fill in the Execution Panel to route orders as adaptive limit tranches around the live mid-price rather than sweeping thin book levels.',
        },
      },
    ],
  },
  {
    id: 'tokens-xyz-registry',
    category: 'PROTOCOL & API',
    title: 'Tokens.xyz Registry & Risk',
    lead: 'Canonical Solana token resolution, multi-variant SPL mint mapping, and 0-100 risk scoring powered by the Solana Foundation Tokens.xyz API (v1/v2).',
    stackBadges: ['Tokens.xyz', 'Solana', 'RugCheck', 'Helius'],
    sections: [
      {
        id: 'canonical-resolution',
        heading: 'Canonical Asset & Variant Resolution',
        paragraphs: [
          'FOLDEXC integrates https://api.tokens.xyz/v1 to resolve any Solana symbol or SPL mint into its canonical assetId, issuer variants (Native, Backed xStock, Ondo Global Markets, Wrapped), and live risk summary (0-100 Market Score & Grade).',
          'Curated lists (Trending, Stocks, RWAs, LSTs, ETFs, Metals) power /explore, live @tokens announcements stream into /news, and canonical registry metadata enriches AI Chat and AssetInfoModal.',
        ],
        code: {
          label: 'GET /api/tokens-xyz/asset/SOL',
          language: 'bash',
          snippet: `curl https://foldexc.xyz/api/tokens-xyz/asset/SOL`,
        },
      },
    ],
  },
  {
    id: 'api-reference',
    category: 'PROTOCOL & API',
    title: 'API Reference',
    lead: 'Core FOLDEXC Gateway REST and WebSocket endpoints used by the terminal and MCP server.',
    sections: [
      {
        id: 'core-endpoints',
        heading: 'Core Gateway Endpoints',
        paragraphs: [
          'All REST endpoints are served under `/api/*` with CORS enabled and JSON responses.',
        ],
        table: {
          headers: ['Method', 'Endpoint', 'Description'],
          rows: [
            ['GET', '/api/tokens-xyz/curated', 'Tokens.xyz curated lists (Stocks, RWAs, LSTs, ETFs)'],
            ['GET', '/api/tokens-xyz/asset/:idOrMint', 'Canonical assetId, SPL variants & 0-100 risk score'],
            ['GET', '/api/tokens-xyz/news', 'Live Tokens.xyz @tokens registry news feed'],
            ['GET', '/api/solana/perps', 'Live Jupiter Perps / CoinGecko funding & OI'],
            ['GET', '/api/solana/predictions', 'Live Solana on-chain binary prediction markets'],
            ['POST', '/api/solana/execute', 'Execute Perp or Prediction order on Solana'],
            ['GET', '/api/terminal/assets', 'Live Crypto, Stonks & Predictions snapshot'],
            ['GET', '/api/terminal/market/:symbol', 'Candles, stats, and audit flags for a symbol'],
            ['POST', '/api/claude/ask', 'Execute AI Chat query with x402 routing'],
          ],
        },
      },
      {
        id: 'sample-response',
        heading: 'Sample Asset Info Response',
        paragraphs: [
          'Querying `/api/asset/info/:id` returns normalized market data and on-chain safety flags across L1s, SPL tokens, and HIP-3 tokenized equities:',
        ],
        code: {
          label: 'GET /api/asset/info/SOL Response',
          language: 'json',
          snippet: `{
  "symbol": "SOL",
  "name": "Solana",
  "assetClass": "L1",
  "marketData": {
    "circulating": 592200000,
    "volume24hUsd": 3420000000
  },
  "onChain": {
    "freezeAuthority": "Renounced",
    "mintAuthority": "Renounced"
  }
}`,
        },
      },
    ],
  },
  {
    id: 'coingecko-longtail',
    category: 'PROTOCOL & API',
    title: 'CoinGecko Long-Tail & Stocks',
    lead: 'CoinGecko × Superteam Long Tail Hackathon Submission (Built Dec 1–15, 2026): Solana trending/new DEX pools, sub-500ms on-chain OHLCV, and tokenized stocks via CoinGecko Analyst API.',
    stackBadges: ['CoinGecko Analyst', 'Solana Onchain', 'Tokenized Stocks', 'MCP JSON-RPC', 'x402'],
    sections: [
      {
        id: 'coingecko-hackathon-submission',
        heading: 'CoinGecko × Superteam Long Tail Hackathon Submission (Built Dec 1–15, 2026)',
        paragraphs: [
          'FOLDEXC integrates a clearly separated CoinGecko Analyst API suite (server/coingeckoService.ts) routed through https://pro-api.coingecko.com/api/v3 with server-only x-cg-pro-api-key authentication (process.env.COINGECKO_API_KEY). The key is never bundled into frontend assets.',
          'The integration powers two dedicated views in /explore (Long-Tail Pools and Tokenized Stocks), a Tokenized Stocks lens in /markets, sub-500ms on-chain candlestick charts, and two new MCP JSON-RPC 2.0 tools callable in /chat, /skills, and /gateway.',
        ],
        table: {
          headers: ['Feature / Tool', 'pro-api.coingecko.com/api/v3 Endpoint', 'Capability'],
          rows: [
            ['Wall Street vs. Trenches (/predictions)', '/coins/markets?category=tokenized-stock + /onchain/networks/solana/trending_pools', 'Live NVDAx/TSLAx/AAPLx/SPYx vs. Solana trending basket 24h battles'],
            ['Autonomous x402 Alpha Hunter (/chat, /hunter)', '/onchain/networks/solana/new_pools + pools/{pool}/ohlcv/hour', '0.005 USDC x402 micropayment unlocks OHLCV + RugCheck conviction score'],
            ['1-Click Custom Basket (/trade, /explore, /basket)', '/coins/{id}/market_chart + pools/{pool}/ohlcv/{tf}', '3-5 asset 7D/30D backtest return/volatility + batched Devnet execution'],
            ['Long-Tail Pools & OHLCV (/explore)', '/onchain/networks/solana/trending_pools & new_pools', '5m/1h/24h volume, liquidity, buy/sell txns & sub-500ms candlesticks'],
            ['MCP Gateway (POST /api/mcp)', '5 CoinGecko JSON-RPC 2.0 Tools', 'megafilter, tokenized_stocks, cross_asset_battles, x402_alpha_hunter, custom_basket'],
          ],
        },
        code: {
          label: 'Call CoinGecko Long-Tail Megafilter via MCP JSON-RPC',
          language: 'bash',
          snippet: `curl -sS -X POST https://app.foldexc.xyz/api/mcp \\
  -H "Content-Type: application/json" \\
  -d '{"jsonrpc":"2.0","id":1,"method":"tools/call","params":{"name":"coingecko_longtail_megafilter","arguments":{"mode":"all","minLiquidityUsd":10000,"limit":6}}}'`,
        },
      },
    ],
  },
];

const CATEGORIES: DocPage['category'][] = [
  'GETTING STARTED',
  'CORE WORKSPACES',
  'PROTOCOL & API',
];

function CopyCodeButton({ text }: { text: string }) {
  const [copied, setCopied] = useState(false);

  const handleCopy = () => {
    void navigator.clipboard.writeText(text);
    setCopied(true);
    window.setTimeout(() => setCopied(false), 1600);
  };

  return (
    <button
      type="button"
      onClick={handleCopy}
      className="inline-flex items-center gap-1 rounded-md border border-[#DCD6C8] bg-[#F3EFE6] px-2 py-1 text-[11px] font-medium text-[#4A4842] transition-colors hover:text-[#181816] dark:border-[#2A2926] dark:bg-[#161513] dark:text-[#B8B4AC] dark:hover:text-[#F2EFE9]"
    >
      {copied ? (
        <>
          <Check className="h-3 w-3 text-[#1B4D2E] dark:text-[#4ADE80]" />
          <span>Copied</span>
        </>
      ) : (
        <>
          <Copy className="h-3 w-3" />
          <span>Copy</span>
        </>
      )}
    </button>
  );
}

export default function DocsWorkspace() {
  const { theme, toggleTheme } = useTheme();
  const [activePageId, setActivePageId] = useState<string>('overview');
  const [searchQuery, setSearchQuery] = useState('');
  const [activeSectionId, setActiveSectionId] = useState<string>('');
  const [mobileNavOpen, setMobileNavOpen] = useState(false);
  const searchInputRef = useRef<HTMLInputElement>(null);

  const activeIndex = DOC_PAGES.findIndex((p) => p.id === activePageId);
  const activePage = DOC_PAGES[activeIndex] ?? DOC_PAGES[0];
  const prevPage = activeIndex > 0 ? DOC_PAGES[activeIndex - 1] : null;
  const nextPage = activeIndex < DOC_PAGES.length - 1 ? DOC_PAGES[activeIndex + 1] : null;

  const filteredPages = useMemo(() => {
    const q = searchQuery.trim().toLowerCase();
    if (!q) return DOC_PAGES;
    return DOC_PAGES.filter(
      (p) =>
        p.title.toLowerCase().includes(q) ||
        p.lead.toLowerCase().includes(q) ||
        p.sections.some(
          (s) =>
            s.heading.toLowerCase().includes(q) ||
            s.paragraphs.some((para) => para.toLowerCase().includes(q)),
        ),
    );
  }, [searchQuery]);

  // Keyboard shortcut: Cmd/Ctrl+K or '/' focuses search
  useEffect(() => {
    const onKeyDown = (e: KeyboardEvent) => {
      if ((e.metaKey || e.ctrlKey) && e.key.toLowerCase() === 'k') {
        e.preventDefault();
        searchInputRef.current?.focus();
      } else if (
        e.key === '/' &&
        document.activeElement?.tagName !== 'INPUT' &&
        document.activeElement?.tagName !== 'TEXTAREA'
      ) {
        e.preventDefault();
        searchInputRef.current?.focus();
      }
    };
    window.addEventListener('keydown', onKeyDown);
    return () => window.removeEventListener('keydown', onKeyDown);
  }, []);

  // Reset active section and scroll to top on page change
  useEffect(() => {
    document.title = `${activePage.title} · Docs · FOLDEXC`;
    setActiveSectionId(activePage.sections[0]?.id ?? '');
    window.scrollTo({ top: 0, behavior: 'smooth' });
  }, [activePage]);

  // Auto-highlight active TOC heading on scroll
  useEffect(() => {
    const ids = activePage.sections.map((s) => s.id);
    const elements = ids
      .map((id) => document.getElementById(id))
      .filter((el): el is HTMLElement => el !== null);
    if (elements.length === 0) return;

    const observer = new IntersectionObserver(
      (entries) => {
        const visible = entries.find((entry) => entry.isIntersecting);
        if (visible?.target.id) {
          setActiveSectionId(visible.target.id);
        }
      },
      { rootMargin: '-96px 0px -65% 0px', threshold: 0.1 },
    );

    elements.forEach((el) => observer.observe(el));
    return () => observer.disconnect();
  }, [activePage]);

  const selectPage = (id: string) => {
    setActivePageId(id);
    setMobileNavOpen(false);
  };

  return (
    <div className="min-h-screen bg-[#F3EFE6] text-[#181816] dark:bg-[#161513] dark:text-[#F2EFE9]">
      {/* Top Docs Header */}
      <header className="sticky top-0 z-30 border-b border-[#DCD6C8] bg-[#F3EFE6]/95 backdrop-blur-sm dark:border-[#2A2926] dark:bg-[#161513]/95">
        <div className="mx-auto flex h-14 max-w-[1360px] items-center justify-between gap-4 px-4 sm:px-6">
          <div className="flex items-center gap-3">
            <button
              type="button"
              onClick={() => setMobileNavOpen((v) => !v)}
              aria-label="Toggle docs navigation"
              className="rounded-lg border border-[#DCD6C8] p-1.5 text-[#4A4842] hover:bg-[#EBE6DA] lg:hidden dark:border-[#2A2926] dark:text-[#B8B4AC] dark:hover:bg-[#1E1D1A]"
            >
              {mobileNavOpen ? <X className="h-4 w-4" /> : <Menu className="h-4 w-4" />}
            </button>

            <a href={getMarketingUrl()} className="flex items-center gap-2">
              <FoldexcMark size={20} />
              <span className="font-semibold tracking-tight">FOLDEXC</span>
              <span className="inline-flex items-center gap-1 rounded-full border border-[#1B4D2E]/25 bg-[#1B4D2E]/10 px-2 py-0.5 text-[11px] font-semibold text-[#1B4D2E] dark:border-[#4ADE80]/30 dark:bg-[#4ADE80]/10 dark:text-[#4ADE80]">
                <BookOpen className="h-3 w-3" />
                Docs
              </span>
            </a>

            <a
              href={getAppUrl('/app')}
              className="hidden items-center gap-1.5 rounded-full border border-[#DCD6C8] bg-[#EBE6DA] px-3 py-1 text-[12px] font-medium text-[#4A4842] transition-colors hover:border-[#1B4D2E]/40 hover:text-[#181816] sm:inline-flex dark:border-[#2A2926] dark:bg-[#1E1D1A] dark:text-[#B8B4AC] dark:hover:text-[#F2EFE9]"
            >
              <ArrowLeft className="h-3.5 w-3.5" />
              Open App
            </a>
          </div>

          <div className="flex items-center gap-2.5">
            <div className="relative w-48 sm:w-72">
              <Search className="pointer-events-none absolute left-3 top-1/2 h-3.5 w-3.5 -translate-y-1/2 text-[#6E6B63] dark:text-[#9A968E]" />
              <input
                ref={searchInputRef}
                type="text"
                value={searchQuery}
                onChange={(e) => setSearchQuery(e.target.value)}
                placeholder="Search docs..."
                aria-label="Search documentation"
                className="w-full rounded-xl border border-[#DCD6C8] bg-[#EBE6DA] py-1.5 pl-8 pr-12 text-[13px] text-[#181816] placeholder-[#6E6B63] outline-none transition-colors focus:border-[#1B4D2E] dark:border-[#2A2926] dark:bg-[#1E1D1A] dark:text-[#F2EFE9] dark:placeholder-[#9A968E] dark:focus:border-[#4ADE80]"
              />
              <kbd className="pointer-events-none absolute right-2.5 top-1/2 -translate-y-1/2 rounded border border-[#DCD6C8] bg-[#F3EFE6] px-1.5 py-0.5 font-mono text-[10px] text-[#6E6B63] dark:border-[#2A2926] dark:bg-[#161513] dark:text-[#9A968E]">
                ⌘K
              </kbd>
            </div>

            <a
              href="https://github.com/foldexc/foldexc-labs"
              target="_blank"
              rel="noopener noreferrer"
              className="hidden items-center gap-1.5 rounded-xl border border-[#DCD6C8] bg-[#EBE6DA] px-3 py-1.5 text-[12px] font-medium text-[#4A4842] transition-colors hover:text-[#181816] md:inline-flex dark:border-[#2A2926] dark:bg-[#1E1D1A] dark:text-[#B8B4AC] dark:hover:text-[#F2EFE9]"
            >
              <svg viewBox="0 0 16 16" width="14" height="14" fill="currentColor" aria-hidden="true">
                <path d="M8 0C3.58 0 0 3.58 0 8c0 3.54 2.29 6.53 5.47 7.59.4.07.55-.17.55-.38 0-.19-.01-.82-.01-1.49-2.01.37-2.53-.49-2.69-.94-.09-.23-.48-.94-.82-1.13-.28-.15-.68-.52-.01-.53.63-.01 1.08.58 1.23.82.72 1.21 1.87.87 2.33.66.07-.52.28-.87.51-1.07-1.78-.2-3.64-.89-3.64-3.95 0-.87.31-1.59.82-2.15-.08-.2-.36-1.02.08-2.12 0 0 .67-.21 2.2.82.64-.18 1.32-.27 2-.27s1.36.09 2 .27c1.53-1.04 2.2-.82 2.2-.82.44 1.1.16 1.92.08 2.12.51.56.82 1.27.82 2.15 0 3.07-1.87 3.75-3.65 3.95.29.25.54.73.54 1.48 0 1.07-.01 1.93-.01 2.2 0 .21.15.46.55.38A8.01 8.01 0 0 0 16 8c0-4.42-3.58-8-8-8z" />
              </svg>
              <span>GitHub</span>
            </a>

            <button
              type="button"
              onClick={toggleTheme}
              aria-label={theme === 'dark' ? 'Switch to light theme' : 'Switch to dark theme'}
              className="rounded-xl border border-[#DCD6C8] bg-[#EBE6DA] p-2 text-[#4A4842] transition-colors hover:text-[#181816] dark:border-[#2A2926] dark:bg-[#1E1D1A] dark:text-[#B8B4AC] dark:hover:text-[#F2EFE9]"
            >
              {theme === 'dark' ? <Sun className="h-4 w-4" /> : <Moon className="h-4 w-4" />}
            </button>
          </div>
        </div>
      </header>

      {/* 3-Column Documentation Layout */}
      <div className="mx-auto flex max-w-[1360px] gap-8 px-4 py-8 sm:px-6">
        {/* Left Navigation Sidebar */}
        <aside
          className={`${
            mobileNavOpen ? 'fixed inset-x-0 top-14 z-20 block h-[calc(100vh-3.5rem)] overflow-y-auto bg-[#F3EFE6] p-6 dark:bg-[#161513]' : 'hidden'
          } w-full shrink-0 lg:sticky lg:top-20 lg:block lg:h-[calc(100vh-6rem)] lg:w-[250px] lg:overflow-y-auto lg:p-0`}
        >
          <nav aria-label="Documentation navigation" className="space-y-6">
            {CATEGORIES.map((category) => {
              const items = filteredPages.filter((p) => p.category === category);
              if (items.length === 0) return null;
              return (
                <div key={category}>
                  <h3 className="mb-2 px-2.5 text-[11px] font-semibold uppercase tracking-[0.1em] text-[#6E6B63] dark:text-[#9A968E]">
                    {category}
                  </h3>
                  <ul className="space-y-0.5">
                    {items.map((item) => {
                      const active = item.id === activePage.id;
                      return (
                        <li key={item.id}>
                          <button
                            type="button"
                            onClick={() => selectPage(item.id)}
                            className={`flex w-full items-center justify-between rounded-lg border-l-2 px-3 py-1.5 text-left text-[13.5px] transition-colors ${
                              active
                                ? 'border-[#1B4D2E] bg-[#F3EFE6] font-semibold text-[#1B4D2E] dark:border-[#4ADE80] dark:bg-[#161513] dark:text-[#4ADE80]'
                                : 'border-transparent text-[#4A4842] hover:bg-[#EAE4D7] hover:text-[#181816] dark:text-[#B8B4AC] dark:hover:bg-[#161513]/60 dark:hover:text-[#F2EFE9]'
                            }`}
                          >
                            <span>{item.title}</span>
                          </button>
                        </li>
                      );
                    })}
                  </ul>
                </div>
              );
            })}

            {filteredPages.length === 0 && (
              <p className="px-2.5 text-[13px] text-[#6E6B63] dark:text-[#9A968E]">
                No matching docs for &ldquo;{searchQuery}&rdquo;.
              </p>
            )}
          </nav>
        </aside>

        {/* Center Editorial Content Column */}
        <main className="min-w-0 max-w-3xl flex-1 pb-16">
          <div className="mb-2 text-[11px] font-semibold uppercase tracking-[0.12em] text-[#1B4D2E] dark:text-[#4ADE80]">
            {activePage.category}
          </div>
          <h1 className="font-editorial text-[36px] font-semibold leading-tight tracking-tight sm:text-[42px]">
            {activePage.title}
          </h1>
          <p className="mt-3 text-[16px] leading-relaxed text-[#4A4842] dark:text-[#B8B4AC]">
            {activePage.lead}
          </p>

          {activePage.stackBadges && activePage.stackBadges.length > 0 && (
            <div className="mt-4 flex flex-wrap items-center gap-2">
              {activePage.stackBadges.map((badge) => (
                <span
                  key={badge}
                  className="inline-flex items-center gap-1.5 rounded-full border border-[#DCD6C8] bg-[#EBE6DA] px-2.5 py-1 font-mono text-[11.5px] font-medium text-[#161513] dark:border-[#2A2926] dark:bg-[#1E1D1A] dark:text-[#F2EFE9]"
                >
                  <ProviderLogo provider={badge} size={15} />
                  <span>{badge}</span>
                </span>
              ))}
            </div>
          )}

          <hr className="my-7 border-[#DCD6C8] dark:border-[#2A2926]" />

          <div className="space-y-10">
            {activePage.sections.map((section) => (
              <section key={section.id} id={section.id} className="scroll-mt-20 space-y-4">
                <h2 className="font-editorial text-[24px] font-semibold tracking-tight">
                  {section.heading}
                </h2>

                {section.paragraphs.map((para, idx) => (
                  <p
                    key={idx}
                    className="text-[14.5px] leading-relaxed text-[#2D2C28] dark:text-[#D5D1C8]"
                  >
                    {para}
                  </p>
                ))}

                {section.providers && section.providers.length > 0 && (
                  <div className="grid grid-cols-2 gap-2.5 sm:grid-cols-4">
                    {section.providers.map((p) => (
                      <div
                        key={p.name}
                        className="flex items-center gap-2.5 rounded-xl border border-[#DCD6C8] bg-[#EBE6DA] px-3 py-2.5 dark:border-[#2A2926] dark:bg-[#1E1D1A]"
                      >
                        <ProviderLogo provider={p.name} size={22} />
                        <div className="min-w-0">
                          <div className="truncate text-[12.5px] font-semibold text-[#161513] dark:text-[#F2EFE9]">
                            {p.name}
                          </div>
                          {p.role && (
                            <div className="truncate font-mono text-[10px] text-[#6E6B63] dark:text-[#9A968E]">
                              {p.role}
                            </div>
                          )}
                        </div>
                      </div>
                    ))}
                  </div>
                )}

                {section.callout && (
                  <div className="rounded-xl border border-[#DCD6C8] bg-[#EBE6DA] p-4 dark:border-[#2A2926] dark:bg-[#1E1D1A]">
                    <div className="text-[12px] font-semibold uppercase tracking-wider text-[#1B4D2E] dark:text-[#4ADE80]">
                      {section.callout.title}
                    </div>
                    <p className="mt-1 text-[13.5px] leading-relaxed text-[#4A4842] dark:text-[#B8B4AC]">
                      {section.callout.body}
                    </p>
                  </div>
                )}

                {section.table && (
                  <div className="overflow-x-auto rounded-xl border border-[#DCD6C8] bg-[#EBE6DA] dark:border-[#2A2926] dark:bg-[#1E1D1A]">
                    <table className="w-full border-collapse text-left text-[13px]">
                      <thead>
                        <tr className="border-b border-[#DCD6C8] bg-[#EBE6DA] dark:border-[#2A2926] dark:bg-[#1E1D1A]">
                          {section.table.headers.map((h) => (
                            <th
                              key={h}
                              className="px-4 py-2.5 text-[11px] font-semibold uppercase tracking-wider text-[#6E6B63] dark:text-[#9A968E]"
                            >
                              {h}
                            </th>
                          ))}
                        </tr>
                      </thead>
                      <tbody className="divide-y divide-[#DCD6C8] dark:divide-[#2A2926]">
                        {section.table.rows.map((row, rIdx) => (
                          <tr key={rIdx}>
                            {row.map((cell, cIdx) => (
                              <td
                                key={cIdx}
                                className={`px-4 py-2.5 ${
                                  cIdx === 0
                                    ? 'font-mono text-[12.5px] font-medium text-[#1B4D2E] dark:text-[#4ADE80]'
                                    : 'text-[#2D2C28] dark:text-[#D5D1C8]'
                                }`}
                              >
                                {cell}
                              </td>
                            ))}
                          </tr>
                        ))}
                      </tbody>
                    </table>
                  </div>
                )}

                {section.code && (
                  <div className="overflow-hidden rounded-xl border border-[#DCD6C8] bg-[#EBE6DA] dark:border-[#2A2926] dark:bg-[#1E1D1A]">
                    <div className="flex items-center justify-between border-b border-[#DCD6C8] bg-[#EBE6DA] px-4 py-2 dark:border-[#2A2926] dark:bg-[#1E1D1A]">
                      <span className="inline-flex items-center gap-1.5 text-[12px] font-medium text-[#4A4842] dark:text-[#B8B4AC]">
                        <Terminal className="h-3.5 w-3.5" />
                        {section.code.label}
                      </span>
                      <CopyCodeButton text={section.code.snippet} />
                    </div>
                    <pre className="overflow-x-auto p-4 font-mono text-[12.5px] leading-relaxed text-[#181816] dark:text-[#F2EFE9]">
                      <code>{section.code.snippet}</code>
                    </pre>
                  </div>
                )}
              </section>
            ))}
          </div>

          {/* Previous / Next Page Navigation Cards */}
          <div className="mt-12 grid grid-cols-1 gap-4 border-t border-[#DCD6C8] pt-6 sm:grid-cols-2 dark:border-[#2A2926]">
            {prevPage ? (
              <button
                type="button"
                onClick={() => selectPage(prevPage.id)}
                className="group flex flex-col items-start rounded-xl border border-[#DCD6C8] bg-[#EBE6DA] p-4 text-left transition-colors hover:border-[#1B4D2E]/50 dark:border-[#2A2926] dark:bg-[#1E1D1A] dark:hover:border-[#4ADE80]/50"
              >
                <span className="inline-flex items-center gap-1 text-[11px] font-medium text-[#6E6B63] dark:text-[#9A968E]">
                  <ArrowLeft className="h-3 w-3" />
                  Previous
                </span>
                <span className="mt-1 font-semibold text-[#181816] group-hover:text-[#1B4D2E] dark:text-[#F2EFE9] dark:group-hover:text-[#4ADE80]">
                  {prevPage.title}
                </span>
              </button>
            ) : (
              <div />
            )}

            {nextPage ? (
              <button
                type="button"
                onClick={() => selectPage(nextPage.id)}
                className="group flex flex-col items-end rounded-xl border border-[#DCD6C8] bg-[#EBE6DA] p-4 text-right transition-colors hover:border-[#1B4D2E]/50 dark:border-[#2A2926] dark:bg-[#1E1D1A] dark:hover:border-[#4ADE80]/50"
              >
                <span className="inline-flex items-center gap-1 text-[11px] font-medium text-[#6E6B63] dark:text-[#9A968E]">
                  Next
                  <ArrowRight className="h-3 w-3" />
                </span>
                <span className="mt-1 font-semibold text-[#181816] group-hover:text-[#1B4D2E] dark:text-[#F2EFE9] dark:group-hover:text-[#4ADE80]">
                  {nextPage.title}
                </span>
              </button>
            ) : (
              <div />
            )}
          </div>
        </main>

        {/* Right Table of Contents */}
        <aside className="hidden w-[200px] shrink-0 xl:sticky xl:top-20 xl:block xl:self-start">
          <div className="border-l border-[#DCD6C8] pl-4 dark:border-[#2A2926]">
            <h4 className="mb-2.5 text-[11px] font-semibold uppercase tracking-[0.1em] text-[#6E6B63] dark:text-[#9A968E]">
              On this page
            </h4>
            <ul className="space-y-1.5">
              {activePage.sections.map((section) => {
                const isActive = activeSectionId === section.id;
                return (
                  <li key={section.id}>
                    <a
                      href={`#${section.id}`}
                      onClick={(e) => {
                        e.preventDefault();
                        setActiveSectionId(section.id);
                        document
                          .getElementById(section.id)
                          ?.scrollIntoView({ behavior: 'smooth', block: 'start' });
                      }}
                      className={`block text-[12.5px] leading-snug transition-colors ${
                        isActive
                          ? 'font-semibold text-[#1B4D2E] dark:text-[#4ADE80]'
                          : 'text-[#6E6B63] hover:text-[#181816] dark:text-[#9A968E] dark:hover:text-[#F2EFE9]'
                      }`}
                    >
                      {section.heading}
                    </a>
                  </li>
                );
              })}
            </ul>
          </div>
        </aside>
      </div>
    </div>
  );
}
