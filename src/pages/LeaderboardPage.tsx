import { useCallback, useEffect, useMemo, useState } from 'react';
import { Activity, RefreshCw, Trophy } from 'lucide-react';
import { CoinLogo } from '../components/CoinLogo';
import { ProviderLogo } from '../components/ProviderLogo';
import { StandalonePageShell } from '../components/StandalonePageShell';
import { getAppUrl } from '../utils/domains';

type BoardTab = 'perps' | 'predictions' | 'endpoints';
type PerpsSort = 'volume' | 'oi' | 'funding';

interface PerpRow {
  symbol: string;
  marketName: string;
  venue: string;
  markPrice: number;
  fundingRate1h: number;
  openInterestUsd: number;
  volume24hUsd: number;
  change24hPct: number;
}

interface PredictionRow {
  id: string;
  symbol: string;
  question: string;
  source: string;
  yesPrice: number;
  volumeUsd: number;
  liquidityUsd: number;
}

interface McpToolRow {
  name: string;
  description: string;
  provider: string;
  price: string;
}

function formatUsdCompact(n: number) {
  if (!Number.isFinite(n) || n <= 0) return '$0';
  if (n >= 1e9) return `$${(n / 1e9).toFixed(2)}B`;
  if (n >= 1e6) return `$${(n / 1e6).toFixed(1)}M`;
  if (n >= 1e3) return `$${(n / 1e3).toFixed(1)}K`;
  return `$${n.toFixed(0)}`;
}

function formatPrice(n: number) {
  if (n >= 1000) return `$${n.toLocaleString('en-US', { minimumFractionDigits: 2, maximumFractionDigits: 2 })}`;
  if (n >= 1) return `$${n.toFixed(3)}`;
  if (n >= 0.01) return `$${n.toFixed(4)}`;
  return `$${n.toFixed(7)}`;
}

function inferToolProvider(name: string): string {
  if (name.includes('coingecko')) return 'CoinGecko';
  if (name.includes('perp')) return 'Jupiter Perps';
  if (name.includes('token')) return 'Tokens.xyz';
  if (name.includes('prediction')) return 'Jupiter Predict';
  if (name.includes('portfolio')) return 'Solana RPC';
  if (name.includes('whale')) return 'DexScreener';
  if (name.includes('screen')) return 'RugCheck';
  return 'FOLDEXC Wire';
}

export default function LeaderboardPage() {
  const [tab, setTab] = useState<BoardTab>('perps');
  const [sortBy, setSortBy] = useState<PerpsSort>('volume');
  const [perps, setPerps] = useState<PerpRow[]>([]);
  const [predictions, setPredictions] = useState<PredictionRow[]>([]);
  const [tools, setTools] = useState<McpToolRow[]>([]);
  const [loading, setLoading] = useState(true);
  const [lastUpdated, setLastUpdated] = useState('');

  const loadLiveBoard = useCallback(async () => {
    setLoading(true);
    try {
      const [perpsRes, predRes, mcpRes] = await Promise.all([
        fetch('/api/solana/perps').then((r) => (r.ok ? r.json() : null)).catch(() => null),
        fetch('/api/solana/predictions').then((r) => (r.ok ? r.json() : null)).catch(() => null),
        fetch('/api/mcp', {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'tools/list' }),
        })
          .then((r) => (r.ok ? r.json() : null))
          .catch(() => null),
      ]);

      if (Array.isArray(perpsRes?.markets)) setPerps(perpsRes.markets);
      if (Array.isArray(predRes?.events)) setPredictions(predRes.events);
      const rawTools = mcpRes?.result?.tools;
      if (Array.isArray(rawTools)) {
        setTools(
          rawTools.map((t: { name?: string; description?: string }) => ({
            name: t.name ?? 'tool',
            description: t.description ?? '',
            provider: inferToolProvider(t.name ?? ''),
            price: 'Free · SPL USDC',
          })),
        );
      }
      setLastUpdated(new Date().toLocaleTimeString('en-US', { hour12: false }));
    } finally {
      setLoading(false);
    }
  }, []);

  useEffect(() => {
    document.title = 'Live Solana Markets & Perps Leaderboard · FOLDEXC';
    void loadLiveBoard();
    const id = window.setInterval(() => void loadLiveBoard(), 15000);
    return () => window.clearInterval(id);
  }, [loadLiveBoard]);

  const sortedPerps = useMemo(() => {
    return [...perps].sort((a, b) => {
      if (sortBy === 'oi') return b.openInterestUsd - a.openInterestUsd;
      if (sortBy === 'funding') return Math.abs(b.fundingRate1h) - Math.abs(a.fundingRate1h);
      return b.volume24hUsd - a.volume24hUsd;
    });
  }, [perps, sortBy]);

  const sortedPredictions = useMemo(() => {
    return [...predictions].sort((a, b) => b.volumeUsd - a.volumeUsd);
  }, [predictions]);

  return (
    <StandalonePageShell activeNav="leaderboard">
      <div className="flex flex-col justify-between gap-4 sm:flex-row sm:items-end">
        <div>
          <div className="inline-flex items-center gap-1.5 font-mono text-[11px] uppercase tracking-widest text-[#1B4D2E] dark:text-[#4ADE80]">
            <Trophy className="h-3.5 w-3.5" />
            <span>Live Solana &amp; x402 Telemetry</span>
          </div>
          <h1 className="font-editorial mt-2 text-3xl font-normal tracking-tight text-[#161513] sm:text-4xl dark:text-[#F2EFE9]">
            Live Solana Markets Leaderboard
          </h1>
          <p className="mt-1.5 text-[14.5px] leading-relaxed text-[#5C5951] dark:text-[#A39E93]">
            Real-time Solana Perps ranked by 24h Volume, Open Interest, and 1h Funding alongside live Prediction Markets and x402 MCP tools.
          </p>
        </div>

        <div className="flex shrink-0 items-center gap-2 font-mono text-[11.5px]">
          <span className="inline-flex items-center gap-1.5 rounded-full border border-[#1B4D2E]/30 bg-[#1B4D2E]/10 px-3 py-1 font-semibold text-[#1B4D2E] dark:border-[#4ADE80]/30 dark:bg-[#4ADE80]/15 dark:text-[#4ADE80]">
            <Activity className="h-3 w-3" />
            LIVE {lastUpdated ? `· ${lastUpdated}` : ''}
          </span>
          <button
            type="button"
            onClick={() => void loadLiveBoard()}
            className="inline-flex items-center gap-1.5 rounded-lg border border-[#DCD6C8] bg-[#EBE6DA] px-3 py-1.5 font-semibold text-[#5C5951] hover:text-[#161513] dark:border-[#2A2926] dark:bg-[#1E1D1A] dark:text-[#A39E93] dark:hover:text-[#F2EFE9]"
          >
            <RefreshCw className={`h-3.5 w-3.5 ${loading ? 'animate-spin' : ''}`} />
            Sync
          </button>
        </div>
      </div>

      {/* Category Tabs + Perps Sort Controls */}
      <div className="mt-6 flex flex-wrap items-center justify-between gap-3">
        <div className="flex flex-wrap gap-2">
          {[
            { id: 'perps', label: 'Solana Perps (Live)' },
            { id: 'predictions', label: 'Prediction Markets (Live)' },
            { id: 'endpoints', label: 'x402 MCP Tools' },
          ].map((item) => (
            <button
              key={item.id}
              type="button"
              onClick={() => setTab(item.id as BoardTab)}
              className={`rounded-full border px-4 py-1.5 text-[12.5px] transition-colors ${
                tab === item.id
                  ? 'border-[#1B4D2E] bg-[#E2E6DC] font-semibold text-[#1B4D2E] dark:border-[#4ADE80]/60 dark:bg-[#1D2620] dark:text-[#86EFAC]'
                  : 'border-[#DCD6C8] bg-transparent font-medium text-[#5C5951] hover:text-[#161513] dark:border-[#2A2926] dark:text-[#A39E93] dark:hover:text-[#F2EFE9]'
              }`}
            >
              {item.label}
            </button>
          ))}
        </div>

        {tab === 'perps' && (
          <div className="flex items-center gap-1.5 font-mono text-[11px]">
            <span className="text-[#6E6A61] dark:text-[#A39E93]">Rank by:</span>
            {([
              { id: 'volume', label: '24h Vol' },
              { id: 'oi', label: 'Open Interest' },
              { id: 'funding', label: '1h Funding' },
            ] as const).map((s) => (
              <button
                key={s.id}
                type="button"
                onClick={() => setSortBy(s.id)}
                className={`rounded-lg border px-2.5 py-1 font-semibold transition-colors ${
                  sortBy === s.id
                    ? 'border-[#1B4D2E] bg-[#E2E6DC] text-[#1B4D2E] dark:border-[#4ADE80]/60 dark:bg-[#1D2620] dark:text-[#86EFAC]'
                    : 'border-[#DCD6C8] bg-transparent text-[#5C5951] dark:border-[#2A2926] dark:text-[#A39E93]'
                }`}
              >
                {s.label}
              </button>
            ))}
          </div>
        )}
      </div>

      {/* Responsive Table Card (#EBE6DA Light / #1E1D1A Dark) */}
      <div className="mt-6 w-full overflow-hidden rounded-2xl border border-[#DCD6C8] bg-[#EBE6DA] dark:border-[#2A2926] dark:bg-[#1E1D1A]">
        <div className="w-full overflow-x-auto">
          {tab === 'perps' && (
            <table className="w-full min-w-[700px] border-collapse text-left font-mono text-[12.5px] tabular-nums">
              <thead>
                <tr className="border-b border-[#DCD6C8] text-[11px] uppercase tracking-wider text-[#6E6A61] dark:border-[#2A2926] dark:text-[#A39E93]">
                  <th className="w-[8%] whitespace-nowrap px-4 py-3.5 sm:px-5">Rank</th>
                  <th className="w-[22%] whitespace-nowrap px-4 py-3.5 sm:px-5">Market</th>
                  <th className="w-[18%] whitespace-nowrap px-4 py-3.5 sm:px-5">Venue</th>
                  <th className="w-[14%] whitespace-nowrap px-4 py-3.5 text-right sm:px-5">Mark Price</th>
                  <th className="w-[13%] whitespace-nowrap px-4 py-3.5 text-right sm:px-5">1h Funding</th>
                  <th className="w-[13%] whitespace-nowrap px-4 py-3.5 text-right sm:px-5">Open Interest</th>
                  <th className="w-[12%] whitespace-nowrap px-4 py-3.5 text-right sm:px-5">24h Vol</th>
                </tr>
              </thead>
              <tbody>
                {sortedPerps.map((r, idx) => (
                  <tr
                    key={r.marketName}
                    className="border-b border-[#DCD6C8]/70 last:border-0 transition-colors hover:bg-[#F3EFE6]/50 dark:border-[#2A2926]/70 dark:hover:bg-[#161513]/40"
                  >
                    <td className="whitespace-nowrap px-4 py-3.5 font-bold sm:px-5">#{idx + 1}</td>
                    <td className="whitespace-nowrap px-4 py-3.5 sm:px-5">
                      <a
                        href={getAppUrl(`/trade?symbol=${r.symbol}`)}
                        className="inline-flex items-center gap-2 font-semibold text-[#1B4D2E] hover:underline dark:text-[#4ADE80]"
                      >
                        <CoinLogo symbol={r.symbol} size={20} />
                        <span>{r.marketName}</span>
                      </a>
                    </td>
                    <td className="whitespace-nowrap px-4 py-3.5 sm:px-5">
                      <span className="inline-flex items-center gap-1.5 rounded border border-[#DCD6C8] bg-[#F3EFE6] px-2 py-0.5 text-[11px] text-[#5C5951] dark:border-[#2A2926] dark:bg-[#161513] dark:text-[#A39E93]">
                        <ProviderLogo provider={r.venue} size={13} />
                        <span>{r.venue.split('/')[0].trim()}</span>
                      </span>
                    </td>
                    <td className="whitespace-nowrap px-4 py-3.5 text-right sm:px-5">
                      <div>{formatPrice(r.markPrice)}</div>
                      <div
                        className={`text-[10.5px] ${
                          r.change24hPct >= 0 ? 'text-[#1B4D2E] dark:text-[#4ADE80]' : 'text-[#B91C1C] dark:text-[#F87171]'
                        }`}
                      >
                        {r.change24hPct >= 0 ? '+' : ''}
                        {r.change24hPct.toFixed(2)}%
                      </div>
                    </td>
                    <td className="whitespace-nowrap px-4 py-3.5 text-right font-semibold text-[#1B4D2E] sm:px-5 dark:text-[#4ADE80]">
                      {r.fundingRate1h >= 0 ? '+' : ''}
                      {(r.fundingRate1h * 100).toFixed(4)}%
                    </td>
                    <td className="whitespace-nowrap px-4 py-3.5 text-right sm:px-5">
                      {formatUsdCompact(r.openInterestUsd)}
                    </td>
                    <td className="whitespace-nowrap px-4 py-3.5 text-right font-semibold sm:px-5">
                      {formatUsdCompact(r.volume24hUsd)}
                    </td>
                  </tr>
                ))}
                {sortedPerps.length === 0 && (
                  <tr>
                    <td colSpan={7} className="px-4 py-8 text-center text-[#6E6A61] dark:text-[#A39E93]">
                      {loading ? 'Loading live Solana Perps leaderboard...' : 'No perp markets available.'}
                    </td>
                  </tr>
                )}
              </tbody>
            </table>
          )}

          {tab === 'predictions' && (
            <table className="w-full min-w-[680px] border-collapse text-left font-mono text-[12.5px] tabular-nums">
              <thead>
                <tr className="border-b border-[#DCD6C8] text-[11px] uppercase tracking-wider text-[#6E6A61] dark:border-[#2A2926] dark:text-[#A39E93]">
                  <th className="w-[8%] whitespace-nowrap px-4 py-3.5 sm:px-5">Rank</th>
                  <th className="w-[38%] whitespace-nowrap px-4 py-3.5 sm:px-5">Prediction Market</th>
                  <th className="w-[18%] whitespace-nowrap px-4 py-3.5 sm:px-5">Venue</th>
                  <th className="w-[12%] whitespace-nowrap px-4 py-3.5 text-right sm:px-5">Yes Odds</th>
                  <th className="w-[12%] whitespace-nowrap px-4 py-3.5 text-right sm:px-5">Liquidity</th>
                  <th className="w-[12%] whitespace-nowrap px-4 py-3.5 text-right sm:px-5">Volume</th>
                </tr>
              </thead>
              <tbody>
                {sortedPredictions.map((r, idx) => (
                  <tr
                    key={r.id}
                    className="border-b border-[#DCD6C8]/70 last:border-0 transition-colors hover:bg-[#F3EFE6]/50 dark:border-[#2A2926]/70 dark:hover:bg-[#161513]/40"
                  >
                    <td className="whitespace-nowrap px-4 py-3.5 font-bold sm:px-5">#{idx + 1}</td>
                    <td className="px-4 py-3.5 sm:px-5">
                      <a
                        href={getAppUrl('/predictions')}
                        className="inline-flex items-center gap-2 font-sans font-semibold text-[#161513] hover:text-[#1B4D2E] dark:text-[#F2EFE9] dark:hover:text-[#4ADE80]"
                      >
                        <CoinLogo symbol={r.symbol} size={18} />
                        <span className="line-clamp-1">{r.question}</span>
                      </a>
                    </td>
                    <td className="whitespace-nowrap px-4 py-3.5 sm:px-5">
                      <span className="inline-flex items-center gap-1.5 rounded border border-[#DCD6C8] bg-[#F3EFE6] px-2 py-0.5 text-[11px] text-[#5C5951] dark:border-[#2A2926] dark:bg-[#161513] dark:text-[#A39E93]">
                        <ProviderLogo provider={r.source} size={13} />
                        <span>{r.source}</span>
                      </span>
                    </td>
                    <td className="whitespace-nowrap px-4 py-3.5 text-right font-semibold text-[#1B4D2E] sm:px-5 dark:text-[#4ADE80]">
                      {Math.round(r.yesPrice * 100)}¢
                    </td>
                    <td className="whitespace-nowrap px-4 py-3.5 text-right sm:px-5">
                      {formatUsdCompact(r.liquidityUsd)}
                    </td>
                    <td className="whitespace-nowrap px-4 py-3.5 text-right font-semibold sm:px-5">
                      {formatUsdCompact(r.volumeUsd)}
                    </td>
                  </tr>
                ))}
              </tbody>
            </table>
          )}

          {tab === 'endpoints' && (
            <table className="w-full min-w-[680px] border-collapse text-left font-mono text-[12.5px] tabular-nums">
              <thead>
                <tr className="border-b border-[#DCD6C8] text-[11px] uppercase tracking-wider text-[#6E6A61] dark:border-[#2A2926] dark:text-[#A39E93]">
                  <th className="w-[8%] whitespace-nowrap px-4 py-3.5 sm:px-5">Rank</th>
                  <th className="w-[26%] whitespace-nowrap px-4 py-3.5 sm:px-5">MCP Tool</th>
                  <th className="w-[20%] whitespace-nowrap px-4 py-3.5 sm:px-5">Provider</th>
                  <th className="w-[32%] whitespace-nowrap px-4 py-3.5 sm:px-5">Capability</th>
                  <th className="w-[14%] whitespace-nowrap px-4 py-3.5 text-right sm:px-5">Settlement</th>
                </tr>
              </thead>
              <tbody>
                {tools.map((r, idx) => (
                  <tr
                    key={r.name}
                    className="border-b border-[#DCD6C8]/70 last:border-0 transition-colors hover:bg-[#F3EFE6]/50 dark:border-[#2A2926]/70 dark:hover:bg-[#161513]/40"
                  >
                    <td className="whitespace-nowrap px-4 py-3.5 font-bold sm:px-5">#{idx + 1}</td>
                    <td className="whitespace-nowrap px-4 py-3.5 font-semibold sm:px-5">{r.name}</td>
                    <td className="whitespace-nowrap px-4 py-3.5 sm:px-5">
                      <span className="inline-flex items-center gap-2">
                        <ProviderLogo provider={r.provider} size={18} />
                        <span>{r.provider}</span>
                      </span>
                    </td>
                    <td className="px-4 py-3.5 font-sans text-[12.5px] text-[#5C5951] sm:px-5 dark:text-[#A39E93]">
                      {r.description}
                    </td>
                    <td className="whitespace-nowrap px-4 py-3.5 text-right font-semibold text-[#1B4D2E] sm:px-5 dark:text-[#4ADE80]">
                      {r.price}
                    </td>
                  </tr>
                ))}
              </tbody>
            </table>
          )}
        </div>
      </div>
    </StandalonePageShell>
  );
}
