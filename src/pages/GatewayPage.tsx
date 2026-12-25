import { useEffect, useState } from 'react';
import { Activity, Play, Server } from 'lucide-react';
import { StandalonePageShell } from '../components/StandalonePageShell';
import { ProviderLogo } from '../components/ProviderLogo';

interface CatalogEndpoint {
  id?: string;
  provider?: string;
  title?: string;
  name?: string;
  serviceUrl?: string;
  priceUsd?: number;
  price?: string;
  category?: string;
}

const TESTABLE_ENDPOINTS = [
  { label: 'POST /api/mcp · tools/list', path: '/api/mcp', method: 'POST' as const, body: { jsonrpc: '2.0', id: 1, method: 'tools/list' } },
  { label: 'GET /api/coingecko/longtail', path: '/api/coingecko/longtail', method: 'GET' as const },
  { label: 'GET /api/coingecko/stocks', path: '/api/coingecko/stocks', method: 'GET' as const },
  { label: 'GET /api/solana/perps', path: '/api/solana/perps', method: 'GET' as const },
  { label: 'GET /api/solana/predictions', path: '/api/solana/predictions', method: 'GET' as const },
  { label: 'GET /api/tokens-xyz/curated', path: '/api/tokens-xyz/curated', method: 'GET' as const },
  { label: 'GET /api/health', path: '/api/health', method: 'GET' as const },
  { label: 'GET /api/catalog', path: '/api/catalog', method: 'GET' as const },
];

const MCP_TOOLS = [
  { name: 'coingecko_longtail_megafilter', provider: 'CoinGecko', desc: 'Screen Solana long-tail trending & new DEX pools via CoinGecko Analyst API.', args: { mode: 'all', minLiquidityUsd: 10000, limit: 6 } },
  { name: 'coingecko_tokenized_stocks', provider: 'CoinGecko', desc: 'Live CoinGecko Analyst market & Solana xStocks telemetry (NVDAx, TSLAx, AAPLx, SPYx).', args: { limit: 10 } },
  { name: 'coingecko_cross_asset_battles', provider: 'CoinGecko', desc: 'Wall Street vs. Trenches head-to-head 24h performance battles (NVDAx/TSLAx vs Solana long-tail).', args: {} },
  { name: 'coingecko_x402_alpha_hunter', provider: 'CoinGecko', desc: 'Autonomous x402 Alpha Hunter: pool spike scan + OHLCV + RugCheck conviction score.', args: {} },
  { name: 'coingecko_custom_basket', provider: 'CoinGecko', desc: '7D/30D CoinGecko Analyst historical backtest for weighted tokenized stock + Solana baskets.', args: { days: 7 } },
  { name: 'solana_perps_markets', provider: 'Jupiter Perps', desc: 'Live Jupiter Perps & CoinGecko mark prices, funding rates & open interest (read-only).', args: {} },
  { name: 'tokens_xyz_audit', provider: 'Tokens.xyz', desc: 'Solana token metadata, 0-100 risk score, and canonical SPL mints.', args: { symbolOrMint: 'SOL' } },
  { name: 'solana_prediction_markets', provider: 'Jupiter Predict', desc: 'Live Solana binary event markets, Yes/No odds & volume.', args: {} },
  { name: 'solana_breaking_news', provider: 'FOLDEXC Wire', desc: 'Latest 24/7 Solana & macro breaking headlines.', args: { limit: 5 } },
  { name: 'solana_wallet_portfolio', provider: 'Solana RPC', desc: 'Live Solana RPC SOL balance & SPL token account holdings.', args: { address: 'G2YxRa6wt1qePMwfJzdXZG62ej4qaTC7YURzuh2Lwd3t' } },
  { name: 'solana_whale_flows', provider: 'DexScreener', desc: 'Real-time high-volume Solana DEX pool flows, buys/sells & liquidity.', args: { limit: 5 } },
  { name: 'solana_wallet_screen', provider: 'RugCheck', desc: 'Live Solana RPC account state, recent signatures & RugCheck risk summary.', args: { address: 'JUPyiwrYJFskUPiHa7hkeR8VUtAeFoSYbKedZNsDvCN' } },
];

export default function GatewayPage() {
  const [endpoints, setEndpoints] = useState<CatalogEndpoint[]>([]);
  const [totalCount, setTotalCount] = useState<number>(12);
  const [selectedTest, setSelectedTest] = useState(TESTABLE_ENDPOINTS[0].label);
  const [testResult, setTestResult] = useState<string>('');
  const [testMeta, setTestMeta] = useState<{ status: number; ms: number } | null>(null);
  const [testing, setTesting] = useState(false);

  const [toolResults, setToolResults] = useState<Record<string, { status: number; ms: number; body: string }>>({});
  const [testingTool, setTestingTool] = useState<string | null>(null);

  useEffect(() => {
    document.title = 'x402 Gateway Explorer · FOLDEXC';
    fetch('/api/catalog')
      .then((r) => r.json())
      .then((j: { total?: number; endpoints?: CatalogEndpoint[]; items?: CatalogEndpoint[] }) => {
        const list = j.endpoints ?? j.items ?? [];
        setTotalCount(j.total ?? (list.length || 12));
        setEndpoints(list.slice(0, 14));
      })
      .catch(() => {});
  }, []);

  const runLiveTest = async () => {
    const spec = TESTABLE_ENDPOINTS.find((e) => e.label === selectedTest) ?? TESTABLE_ENDPOINTS[0];
    setTesting(true);
    const t0 = performance.now();
    try {
      const res = await fetch(spec.path, {
        method: spec.method,
        headers: spec.method === 'POST' ? { 'Content-Type': 'application/json' } : undefined,
        body: spec.method === 'POST' ? JSON.stringify(spec.body) : undefined,
      });
      const ms = Math.round(performance.now() - t0);
      const txt = await res.text();
      setTestMeta({ status: res.status, ms });
      try {
        setTestResult(JSON.stringify(JSON.parse(txt), null, 2).slice(0, 1800));
      } catch {
        setTestResult(txt.slice(0, 1800));
      }
    } catch (err) {
      setTestMeta({ status: 0, ms: Math.round(performance.now() - t0) });
      setTestResult(err instanceof Error ? err.message : 'Request failed');
    } finally {
      setTesting(false);
    }
  };

  const runMcpToolTest = async (toolName: string, args: Record<string, unknown>) => {
    setTestingTool(toolName);
    const t0 = performance.now();
    try {
      const res = await fetch('/api/mcp', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          jsonrpc: '2.0',
          id: Date.now(),
          method: 'tools/call',
          params: { name: toolName, arguments: args },
        }),
      });
      const ms = Math.round(performance.now() - t0);
      const txt = await res.text();
      let formatted = txt;
      try {
        formatted = JSON.stringify(JSON.parse(txt), null, 2);
      } catch {
        // raw text
      }
      setToolResults((prev) => ({
        ...prev,
        [toolName]: { status: res.status, ms, body: formatted.slice(0, 1400) },
      }));
    } catch (err) {
      setToolResults((prev) => ({
        ...prev,
        [toolName]: {
          status: 0,
          ms: Math.round(performance.now() - t0),
          body: err instanceof Error ? err.message : 'MCP call failed',
        },
      }));
    } finally {
      setTestingTool(null);
    }
  };

  return (
    <StandalonePageShell activeNav="gateway">
      <div className="flex flex-col justify-between gap-4 sm:flex-row sm:items-end">
        <div>
          <div className="inline-flex items-center gap-1.5 font-mono text-[11px] uppercase tracking-widest text-[#1B4D2E] dark:text-[#4ADE80]">
            <Server className="h-3.5 w-3.5" />
            <span>HTTP 402 · SPL USDC Settlement</span>
          </div>
          <h1 className="font-editorial mt-2 text-3xl font-normal sm:text-4xl">
            x402 Gateway Explorer
          </h1>
          <p className="mt-1 text-[14px] text-[#5C5951] dark:text-[#A39E93]">
            Live status, x402 per-call pricing, and interactive read-only MCP JSON-RPC tester for Solana &amp; CoinGecko tools.
          </p>
        </div>
        <div className="inline-flex items-center gap-2 rounded-full border border-[#DCD6C8] bg-[#EBE6DA] px-3.5 py-1.5 font-mono text-[12px] dark:border-[#2A2926] dark:bg-[#1E1D1A]">
          <Activity className="h-3.5 w-3.5 text-[#1B4D2E] dark:text-[#4ADE80]" />
          <span>{MCP_TOOLS.length} live MCP tools online</span>
        </div>
      </div>

      {/* Interactive Live MCP Tool Cards */}
      <div className="mt-7 grid grid-cols-1 gap-4 md:grid-cols-2">
        {MCP_TOOLS.map((tool) => {
          const result = toolResults[tool.name];
          const isRunning = testingTool === tool.name;
          return (
            <div
              key={tool.name}
              className="flex flex-col justify-between rounded-2xl border border-[#DCD6C8] bg-[#EBE6DA] p-5 dark:border-[#2A2926] dark:bg-[#1E1D1A]"
            >
              <div>
                <div className="flex items-center justify-between gap-3">
                  <div className="flex items-center gap-2.5">
                    <ProviderLogo provider={tool.provider} size={22} />
                    <code className="font-mono text-[13px] font-bold text-[#161513] dark:text-[#F2EFE9]">
                      {tool.name}
                    </code>
                  </div>
                  <button
                    type="button"
                    disabled={isRunning}
                    onClick={() => void runMcpToolTest(tool.name, tool.args)}
                    className="inline-flex shrink-0 items-center gap-1.5 rounded-lg bg-[#1B4D2E] px-3 py-1.5 font-mono text-[11px] font-semibold text-[#F3EFE6] hover:opacity-90 disabled:opacity-50 dark:bg-[#4ADE80] dark:text-[#161513]"
                  >
                    <Play className="h-3 w-3" />
                    <span>{isRunning ? 'Calling...' : 'Test Live Endpoint'}</span>
                  </button>
                </div>
                <p className="mt-2 text-[13px] text-[#5C5951] dark:text-[#A39E93]">{tool.desc}</p>
              </div>

              {result && (
                <div className="mt-3">
                  <div className="mb-1 flex items-center gap-2.5 font-mono text-[11px]">
                    <span className="font-semibold text-[#1B4D2E] dark:text-[#4ADE80]">
                      HTTP {result.status}
                    </span>
                    <span className="text-[#6E6A61] dark:text-[#A39E93]">{result.ms}ms</span>
                  </div>
                  <pre className="max-h-44 overflow-auto rounded-xl border border-[#DCD6C8] bg-[#F3EFE6] p-3 font-mono text-[11px] text-[#161513] dark:border-[#2A2926] dark:bg-[#161513] dark:text-[#86EFAC]">
                    {result.body}
                  </pre>
                </div>
              )}
            </div>
          );
        })}
      </div>

      {/* Live Request Tester */}
      <div className="mt-6 rounded-2xl border border-[#DCD6C8] bg-[#EBE6DA] p-5 dark:border-[#2A2926] dark:bg-[#1E1D1A]">
        <div className="font-mono text-[11.5px] font-semibold uppercase tracking-wider text-[#1B4D2E] dark:text-[#4ADE80]">
          Live Gateway Request Tester
        </div>
        <div className="mt-3 flex flex-col gap-2.5 sm:flex-row">
          <select
            value={selectedTest}
            onChange={(e) => setSelectedTest(e.target.value)}
            className="h-10 flex-1 rounded-lg border border-[#DCD6C8] bg-[#F3EFE6] px-3 font-mono text-[12.5px] dark:border-[#2A2926] dark:bg-[#161513]"
          >
            {TESTABLE_ENDPOINTS.map((ep) => (
              <option key={ep.label} value={ep.label}>
                {ep.label}
              </option>
            ))}
          </select>
          <button
            type="button"
            disabled={testing}
            onClick={() => void runLiveTest()}
            className="inline-flex h-10 items-center justify-center gap-1.5 rounded-lg bg-[#1B4D2E] px-5 font-mono text-[12px] font-semibold text-[#F3EFE6] hover:opacity-90 disabled:opacity-50 dark:bg-[#4ADE80] dark:text-[#161513]"
          >
            <Play className="h-3.5 w-3.5" />
            <span>{testing ? 'Sending...' : 'Send Test Request'}</span>
          </button>
        </div>

        {testMeta && (
          <div className="mt-4">
            <div className="mb-1.5 flex items-center gap-3 font-mono text-[11.5px]">
              <span className="font-semibold text-[#1B4D2E] dark:text-[#4ADE80]">
                HTTP {testMeta.status}
              </span>
              <span className="text-[#6E6A61] dark:text-[#A39E93]">{testMeta.ms}ms</span>
            </div>
            <pre className="max-h-64 overflow-auto rounded-xl border border-[#2A2926] bg-[#161513] p-3.5 font-mono text-[11.5px] text-[#F2EFE9]">
              {testResult}
            </pre>
          </div>
        )}
      </div>

      {/* Live Endpoint Directory Sample */}
      {endpoints.length > 0 && (
        <div className="mt-6 overflow-hidden rounded-2xl border border-[#DCD6C8] bg-[#EBE6DA] dark:border-[#2A2926] dark:bg-[#1E1D1A]">
          <div className="border-b border-[#DCD6C8] px-5 py-3 font-mono text-[11.5px] font-semibold uppercase tracking-wider dark:border-[#2A2926]">
            Active x402 Catalog Endpoints
          </div>
          <div className="divide-y divide-[#DCD6C8]/60 font-mono text-[12px] dark:divide-[#2A2926]/60">
            {endpoints.map((ep, i) => (
              <div key={ep.id ?? i} className="flex items-center justify-between gap-4 px-5 py-2.5">
                <div className="flex min-w-0 items-center gap-2.5">
                  <ProviderLogo
                    provider={ep.provider ?? ep.name ?? ep.id ?? ''}
                    serviceUrl={ep.serviceUrl}
                    size={24}
                  />
                  <span className="truncate font-semibold">{ep.name ?? ep.title ?? ep.id}</span>
                  {ep.provider && (
                    <span className="shrink-0 text-[11px] text-[#6E6A61] dark:text-[#A39E93]">
                      · {ep.provider}
                    </span>
                  )}
                </div>
                <span className="shrink-0 text-[#1B4D2E] dark:text-[#4ADE80]">
                  {ep.price ?? (ep.priceUsd ? `$${ep.priceUsd}` : '$0.001 / call')}
                </span>
              </div>
            ))}
          </div>
        </div>
      )}
    </StandalonePageShell>
  );
}
