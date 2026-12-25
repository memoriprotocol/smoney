import { useCallback, useEffect, useState } from 'react';
import { Link } from 'react-router-dom';
import { Activity, ArrowRight, Layers, RefreshCw, ShieldCheck, Zap } from 'lucide-react';
import { StandalonePageShell } from '../components/StandalonePageShell';
import { CoinLogo } from '../components/CoinLogo';
import { ProviderLogo } from '../components/ProviderLogo';

interface PerpMarket {
  symbol: string;
  marketName: string;
  venue: string;
  markPrice: number;
  oraclePrice: number;
  fundingRate1h: number;
  openInterestUsd: number;
  volume24hUsd: number;
  change24hPct: number;
  maxLeverage: number;
}

function formatUsdCompact(n: number) {
  if (n >= 1e9) return `$${(n / 1e9).toFixed(2)}B`;
  if (n >= 1e6) return `$${(n / 1e6).toFixed(1)}M`;
  if (n >= 1e3) return `$${(n / 1e3).toFixed(1)}K`;
  return `$${n.toFixed(2)}`;
}

function formatPrice(n: number) {
  if (n >= 1000) return `$${n.toLocaleString('en-US', { minimumFractionDigits: 2, maximumFractionDigits: 2 })}`;
  if (n >= 1) return `$${n.toFixed(3)}`;
  if (n >= 0.01) return `$${n.toFixed(4)}`;
  return `$${n.toFixed(7)}`;
}

export function PerpsProtocolPage() {
  const [markets, setMarkets] = useState<PerpMarket[]>([]);
  const [venueFilter, setVenueFilter] = useState<'ALL' | 'Jupiter Perps' | 'CoinGecko'>('ALL');
  const [loading, setLoading] = useState(true);
  const [isLive, setIsLive] = useState(false);
  const [lastUpdated, setLastUpdated] = useState<string>('');

  const fetchMarkets = useCallback(async () => {
    setLoading(true);
    try {
      const res = await fetch('/api/solana/perps');
      if (res.ok) {
        const data = (await res.json()) as { markets?: PerpMarket[] };
        if (Array.isArray(data?.markets) && data.markets.length > 0) {
          setMarkets(data.markets);
          setIsLive(true);
          setLastUpdated(new Date().toLocaleTimeString('en-US', { hour12: false }));
        }
      }
    } catch {
      // Keep existing markets on transient error
    } finally {
      setLoading(false);
    }
  }, []);

  useEffect(() => {
    document.title = 'Solana Native Perpetuals · FOLDEXC';
    void fetchMarkets();
    const id = window.setInterval(() => void fetchMarkets(), 10000);
    return () => window.clearInterval(id);
  }, [fetchMarkets]);

  const filtered =
    venueFilter === 'ALL'
      ? markets
      : markets.filter((m) => m.venue.toLowerCase().includes(venueFilter.toLowerCase()));
  const totalOi = markets.reduce((acc, m) => acc + (m.openInterestUsd || 0), 0);
  const totalVol = markets.reduce((acc, m) => acc + (m.volume24hUsd || 0), 0);

  return (
    <StandalonePageShell activeNav="perps">
      <div className="text-[#161513] dark:text-[#F2EFE9]">
        <div className="mb-8 flex flex-col justify-between gap-6 md:flex-row md:items-end">
          <div className="max-w-2xl">
            <div className="inline-flex items-center gap-2 font-mono text-[11px] uppercase tracking-widest text-[#1B4D2E] dark:text-[#4ADE80]">
              <ProviderLogo provider="Jupiter" size={14} />
              <span>Jupiter Perps · CoinGecko Analyst · Live Feed</span>
            </div>
            <h1 className="font-editorial mt-2 text-3xl font-normal tracking-tight sm:text-4xl">
              Solana Native Perpetuals
            </h1>
            <p className="mt-2 text-[14.5px] leading-relaxed text-[#5C5951] dark:text-[#B6B0A4]">
              Unified market telemetry across Jupiter Perps and CoinGecko Analyst Pro on Solana.
              Non-custodial SPL USDC execution, sub-second slot confirmation, and Pyth price oracle feeds.
            </p>
          </div>
          <div className="flex shrink-0 items-center gap-2.5">
            {isLive && (
              <span className="inline-flex items-center gap-1.5 rounded-full border border-[#1B4D2E]/30 bg-[#1B4D2E]/10 px-3 py-1 font-mono text-[11px] font-semibold text-[#1B4D2E] dark:border-[#4ADE80]/30 dark:bg-[#4ADE80]/15 dark:text-[#4ADE80]">
                <Activity className="h-3 w-3" />
                LIVE
              </span>
            )}
            <Link
              to="/trade"
              className="inline-flex shrink-0 items-center gap-2 rounded-lg bg-[#1B4D2E] px-4 py-2.5 text-[13px] font-semibold text-[#F3EFE6] transition-opacity hover:opacity-90 dark:bg-[#4ADE80] dark:text-[#161513]"
            >
              Open Perps Terminal
              <ArrowRight className="h-4 w-4" />
            </Link>
          </div>
        </div>

        <div className="mb-8 grid gap-4 sm:grid-cols-3">
          <div className="rounded-2xl border border-[#DCD6C8] bg-[#EBE6DA] p-5 dark:border-[#2A2926] dark:bg-[#1E1D1A]">
            <div className="flex items-center gap-2 font-mono text-[11px] uppercase tracking-wider text-[#6E6A61] dark:text-[#A39E93]">
              <Layers className="h-3.5 w-3.5 text-[#1B4D2E] dark:text-[#4ADE80]" />
              Aggregate Open Interest
            </div>
            <div className="mt-2 font-mono text-2xl font-bold tabular-nums">
              {totalOi > 0 ? formatUsdCompact(totalOi) : '—'}
            </div>
            <div className="mt-1 text-[12px] text-[#5C5951] dark:text-[#B6B0A4]">Across Jupiter Perps &amp; Solana Markets</div>
          </div>

          <div className="rounded-2xl border border-[#DCD6C8] bg-[#EBE6DA] p-5 dark:border-[#2A2926] dark:bg-[#1E1D1A]">
            <div className="flex items-center gap-2 font-mono text-[11px] uppercase tracking-wider text-[#6E6A61] dark:text-[#A39E93]">
              <Zap className="h-3.5 w-3.5 text-[#1B4D2E] dark:text-[#4ADE80]" />
              24h Perps Volume
            </div>
            <div className="mt-2 font-mono text-2xl font-bold tabular-nums">
              {totalVol > 0 ? formatUsdCompact(totalVol) : '—'}
            </div>
            <div className="mt-1 text-[12px] text-[#5C5951] dark:text-[#B6B0A4]">Settled on Solana L1 (~400ms slots)</div>
          </div>

          <div className="rounded-2xl border border-[#DCD6C8] bg-[#EBE6DA] p-5 dark:border-[#2A2926] dark:bg-[#1E1D1A]">
            <div className="flex items-center gap-2 font-mono text-[11px] uppercase tracking-wider text-[#6E6A61] dark:text-[#A39E93]">
              <ShieldCheck className="h-3.5 w-3.5 text-[#1B4D2E] dark:text-[#4ADE80]" />
              Collateral &amp; Custody
            </div>
            <div className="mt-2 font-mono text-2xl font-bold">100% Self-Custody</div>
            <div className="mt-1 text-[12px] text-[#5C5951] dark:text-[#B6B0A4]">Phantom / Solflare SPL USDC margin</div>
          </div>
        </div>

        <div className="mb-4 flex flex-wrap items-center justify-between gap-3">
          <div className="flex items-center gap-2">
            {(['ALL', 'Jupiter Perps', 'CoinGecko'] as const).map((v) => (
              <button
                key={v}
                type="button"
                onClick={() => setVenueFilter(v)}
                className={`rounded-full border px-3.5 py-1.5 font-mono text-[12px] transition-colors ${
                  venueFilter === v
                    ? 'border-[#1B4D2E] bg-[#E2E6DC] font-semibold text-[#1B4D2E] dark:border-[#4ADE80]/60 dark:bg-[#1D2620] dark:text-[#86EFAC]'
                    : 'border-[#DCD6C8] bg-transparent text-[#5C5951] hover:text-[#161513] dark:border-[#2A2926] dark:text-[#B6B0A4] dark:hover:text-[#F2EFE9]'
                }`}
              >
                {v === 'ALL' ? 'All Venues' : v}
              </button>
            ))}
          </div>

          <button
            type="button"
            onClick={() => void fetchMarkets()}
            className="inline-flex items-center gap-1.5 rounded-lg border border-[#DCD6C8] bg-[#EBE6DA] px-3 py-1.5 font-mono text-[11.5px] text-[#5C5951] hover:text-[#161513] dark:border-[#2A2926] dark:bg-[#1E1D1A] dark:text-[#B6B0A4] dark:hover:text-[#F2EFE9]"
          >
            <RefreshCw className={`h-3.5 w-3.5 ${loading ? 'animate-spin' : ''}`} />
            {lastUpdated ? `Live · ${lastUpdated}` : 'Syncing...'}
          </button>
        </div>

        <div className="overflow-x-auto rounded-2xl border border-[#DCD6C8] bg-[#EBE6DA] dark:border-[#2A2926] dark:bg-[#1E1D1A]">
          <table className="w-full min-w-[780px] border-collapse text-left">
            <thead>
              <tr className="border-b border-[#DCD6C8] font-mono text-[11px] uppercase tracking-wider text-[#6E6A61] dark:border-[#2A2926] dark:text-[#A39E93]">
                <th className="px-4 py-3.5">Market</th>
                <th className="px-4 py-3.5">Venue</th>
                <th className="px-4 py-3.5 text-right">Mark Price</th>
                <th className="px-4 py-3.5 text-right">24h Change</th>
                <th className="px-4 py-3.5 text-right">1h Funding</th>
                <th className="px-4 py-3.5 text-right">Open Interest</th>
                <th className="px-4 py-3.5 text-right">Max Lev</th>
                <th className="px-4 py-3.5 text-right">Action</th>
              </tr>
            </thead>
            <tbody className="divide-y divide-[#DCD6C8]/70 text-[13px] tabular-nums dark:divide-[#2A2926]/70">
              {filtered.map((m) => (
                <tr key={m.marketName} className="hover:bg-[#F3EFE6]/60 dark:hover:bg-[#161513]/50">
                  <td className="px-4 py-3.5">
                    <div className="flex items-center gap-2.5">
                      <CoinLogo symbol={m.symbol} size={22} />
                      <div>
                        <div className="font-mono font-semibold">{m.marketName}</div>
                        <div className="text-[11px] text-[#6E6A61] dark:text-[#A39E93]">{m.symbol}</div>
                      </div>
                    </div>
                  </td>
                  <td className="px-4 py-3.5">
                    <span className="inline-flex items-center gap-1.5 rounded border border-[#DCD6C8] bg-[#F3EFE6] px-2 py-0.5 font-mono text-[11px] dark:border-[#2A2926] dark:bg-[#161513]">
                      <ProviderLogo provider={m.venue} size={14} />
                      {m.venue}
                    </span>
                  </td>
                  <td className="px-4 py-3.5 text-right font-mono">{formatPrice(m.markPrice)}</td>
                  <td
                    className={`px-4 py-3.5 text-right font-mono ${
                      m.change24hPct >= 0
                        ? 'text-[#1B4D2E] dark:text-[#4ADE80]'
                        : 'text-[#B91C1C] dark:text-[#F87171]'
                    }`}
                  >
                    {m.change24hPct >= 0 ? '+' : ''}
                    {m.change24hPct.toFixed(2)}%
                  </td>
                  <td className="px-4 py-3.5 text-right font-mono">
                    {m.fundingRate1h >= 0 ? '+' : ''}
                    {(m.fundingRate1h * 100).toFixed(4)}%
                  </td>
                  <td className="px-4 py-3.5 text-right font-mono">{formatUsdCompact(m.openInterestUsd)}</td>
                  <td className="px-4 py-3.5 text-right font-mono">{m.maxLeverage}x</td>
                  <td className="px-4 py-3.5 text-right">
                    <Link
                      to={`/trade?symbol=${encodeURIComponent(m.symbol)}`}
                      className="inline-flex items-center gap-1 rounded-md border border-[#1B4D2E]/30 bg-[#1B4D2E]/10 px-2.5 py-1 font-mono text-[11.5px] font-semibold text-[#1B4D2E] hover:bg-[#1B4D2E]/20 dark:border-[#4ADE80]/30 dark:bg-[#4ADE80]/10 dark:text-[#4ADE80]"
                    >
                      Trade
                      <ArrowRight className="h-3 w-3" />
                    </Link>
                  </td>
                </tr>
              ))}
              {filtered.length === 0 && (
                <tr>
                  <td colSpan={8} className="px-4 py-8 text-center font-mono text-[12.5px] text-[#6E6A61] dark:text-[#A39E93]">
                    {loading ? 'Loading live Solana Perps markets...' : 'No markets match this venue filter.'}
                  </td>
                </tr>
              )}
            </tbody>
          </table>
        </div>
      </div>
    </StandalonePageShell>
  );
}
