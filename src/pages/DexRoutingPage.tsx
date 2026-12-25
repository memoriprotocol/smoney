import { useCallback, useEffect, useState } from 'react';
import { Link } from 'react-router-dom';
import { Activity, ArrowLeftRight, ArrowRight, CheckCircle2, RefreshCw, Route, Shield, Sparkles } from 'lucide-react';
import { StandalonePageShell } from '../components/StandalonePageShell';
import { CoinLogo } from '../components/CoinLogo';
import { ProviderLogo } from '../components/ProviderLogo';

interface RouteToken {
  symbol: string;
  mint: string;
  decimals: number;
}

const ROUTE_TOKENS: RouteToken[] = [
  { symbol: 'USDC', mint: 'EPjFWdd5AufqSSqeM2qN1xzybapC8G4wEGGkZwyTDt1v', decimals: 6 },
  { symbol: 'SOL', mint: 'So11111111111111111111111111111111111111112', decimals: 9 },
  { symbol: 'JUP', mint: 'JUPyiwrYJFskUPiHa7hkeR8VUtAeFoSYbKedZNsDvCN', decimals: 6 },
  { symbol: 'BONK', mint: 'DezXAZ8z7PnrnRJjz3wXBoRgixCa6xjnB7YaB1pPB263', decimals: 5 },
  { symbol: 'PYTH', mint: 'HZ1JovNiVvGrGNiiYvEozEVgZ58xaU3RKwX8eACQBCt3', decimals: 6 },
  { symbol: 'WIF', mint: 'EKpQGSJtjMFqKZ9KQanSqYXRcF8fBopzLHYxdM65zcjm', decimals: 6 },
  { symbol: 'RAY', mint: '4k3Dyjzvzp8eMZWUXbBCjEvwSkkk59S5iCNLY3QrkX6R', decimals: 6 },
  { symbol: 'JTO', mint: 'jtojtomepa8beP8AuQc6eXt5FriJwfFMwQx2v2f9mCL', decimals: 9 },
];

interface JupiterHop {
  label: string;
  percent: number;
  ammKey: string;
}

interface LiveQuoteState {
  outAmount: number;
  priceImpactPct: number;
  hops: JupiterHop[];
  latencyMs: number;
  error?: string;
}

export function DexRoutingPage() {
  const [fromSymbol, setFromSymbol] = useState('USDC');
  const [toSymbol, setToSymbol] = useState('SOL');
  const [amountInput, setAmountInput] = useState('1000');
  const [loading, setLoading] = useState(false);
  const [quote, setQuote] = useState<LiveQuoteState | null>(null);

  const fromToken = ROUTE_TOKENS.find((t) => t.symbol === fromSymbol) ?? ROUTE_TOKENS[0];
  const toToken = ROUTE_TOKENS.find((t) => t.symbol === toSymbol) ?? ROUTE_TOKENS[1];
  const amountNum = Math.max(0, Number(amountInput) || 0);

  const fetchLiveQuote = useCallback(async () => {
    if (amountNum <= 0 || fromToken.mint === toToken.mint) return;
    setLoading(true);
    const t0 = performance.now();
    try {
      const atomicIn = Math.max(1, Math.round(amountNum * Math.pow(10, fromToken.decimals)));
      const url = `/api/jupiter/swap/v1/quote?inputMint=${encodeURIComponent(fromToken.mint)}&outputMint=${encodeURIComponent(toToken.mint)}&amount=${atomicIn}&slippageBps=50`;
      const res = await fetch(url);
      const ms = Math.round(performance.now() - t0);
      if (!res.ok) {
        throw new Error(`Jupiter Quote HTTP ${res.status}`);
      }
      const data = (await res.json()) as {
        outAmount?: string;
        priceImpactPct?: string | number;
        routePlan?: Array<{
          percent?: number;
          swapInfo?: { label?: string; ammKey?: string };
        }>;
      };
      const rawOut = Number(data.outAmount ?? 0);
      const outAmount = rawOut / Math.pow(10, toToken.decimals);
      const priceImpactPct = Math.abs(Number(data.priceImpactPct ?? 0)) * 100;
      const hops: JupiterHop[] = (data.routePlan ?? []).map((step) => ({
        label: step.swapInfo?.label ?? 'Jupiter Split',
        percent: Number(step.percent ?? 100),
        ammKey: step.swapInfo?.ammKey ?? '',
      }));
      setQuote({ outAmount, priceImpactPct, hops, latencyMs: ms });
    } catch (err) {
      setQuote({
        outAmount: 0,
        priceImpactPct: 0,
        hops: [],
        latencyMs: Math.round(performance.now() - t0),
        error: err instanceof Error ? err.message : 'Unable to fetch live Jupiter quote',
      });
    } finally {
      setLoading(false);
    }
  }, [amountNum, fromToken.decimals, fromToken.mint, toToken.decimals, toToken.mint]);

  useEffect(() => {
    document.title = 'Solana DEX Routing & Jito MEV · FOLDEXC';
  }, []);

  useEffect(() => {
    const timer = window.setTimeout(() => {
      void fetchLiveQuote();
    }, 250);
    return () => window.clearTimeout(timer);
  }, [fetchLiveQuote]);

  const swapDirection = () => {
    setFromSymbol(toSymbol);
    setToSymbol(fromSymbol);
  };

  return (
    <StandalonePageShell activeNav="routing">
      <div className="text-[#161513] dark:text-[#F2EFE9]">
        <div className="mb-8 flex flex-col justify-between gap-6 md:flex-row md:items-end">
          <div className="max-w-2xl">
            <div className="inline-flex items-center gap-2 font-mono text-[11px] uppercase tracking-widest text-[#1B4D2E] dark:text-[#4ADE80]">
              <ProviderLogo provider="Jupiter" size={14} />
              <span>Jupiter Ultra · Raydium · Orca · Meteora · Live Quotes</span>
            </div>
            <h1 className="font-editorial mt-2 text-3xl font-normal tracking-tight sm:text-4xl">
              Solana DEX Routing &amp; Jito MEV Guard
            </h1>
            <p className="mt-2 text-[14.5px] leading-relaxed text-[#5C5951] dark:text-[#B6B0A4]">
              Every spot swap inside FOLDEXC queries live Solana liquidity via Jupiter Ultra
              across Raydium CLMM, Orca Whirlpools, Meteora DLMM, and Phoenix with Jito MEV protection.
            </p>
          </div>
          <Link
            to="/trade"
            className="inline-flex shrink-0 items-center gap-2 rounded-lg bg-[#1B4D2E] px-4 py-2.5 text-[13px] font-semibold text-[#F3EFE6] transition-opacity hover:opacity-90 dark:bg-[#4ADE80] dark:text-[#161513]"
          >
            Swap in Terminal
            <ArrowRight className="h-4 w-4" />
          </Link>
        </div>

        <div className="mb-8 grid gap-4 sm:grid-cols-3">
          <div className="rounded-2xl border border-[#DCD6C8] bg-[#EBE6DA] p-5 dark:border-[#2A2926] dark:bg-[#1E1D1A]">
            <div className="flex items-center gap-2 font-mono text-[11px] uppercase tracking-wider text-[#6E6A61] dark:text-[#A39E93]">
              <Route className="h-3.5 w-3.5 text-[#1B4D2E] dark:text-[#4ADE80]" />
              Zero Protocol Markup
            </div>
            <div className="mt-2 font-mono text-2xl font-bold">0.00%</div>
            <div className="mt-1 text-[12px] text-[#5C5951] dark:text-[#B6B0A4]">Direct Jupiter Ultra &amp; DEX pool quotes</div>
          </div>

          <div className="rounded-2xl border border-[#DCD6C8] bg-[#EBE6DA] p-5 dark:border-[#2A2926] dark:bg-[#1E1D1A]">
            <div className="flex items-center gap-2 font-mono text-[11px] uppercase tracking-wider text-[#6E6A61] dark:text-[#A39E93]">
              <Shield className="h-3.5 w-3.5 text-[#1B4D2E] dark:text-[#4ADE80]" />
              Sandwich Protection
            </div>
            <div className="mt-2 font-mono text-2xl font-bold">Jito Bundles</div>
            <div className="mt-1 text-[12px] text-[#5C5951] dark:text-[#B6B0A4]">Private RPC submission via Helius</div>
          </div>

          <div className="rounded-2xl border border-[#DCD6C8] bg-[#EBE6DA] p-5 dark:border-[#2A2926] dark:bg-[#1E1D1A]">
            <div className="flex items-center gap-2 font-mono text-[11px] uppercase tracking-wider text-[#6E6A61] dark:text-[#A39E93]">
              <Sparkles className="h-3.5 w-3.5 text-[#1B4D2E] dark:text-[#4ADE80]" />
              Liquidity Venues
            </div>
            <div className="mt-2 font-mono text-2xl font-bold">30+ Solana AMMs</div>
            <div className="mt-1 text-[12px] text-[#5C5951] dark:text-[#B6B0A4]">Raydium, Orca, Meteora, Pump.fun</div>
          </div>
        </div>

        <div className="rounded-2xl border border-[#DCD6C8] bg-[#EBE6DA] p-6 dark:border-[#2A2926] dark:bg-[#1E1D1A]">
          <div className="mb-6 flex flex-wrap items-end justify-between gap-4">
            <div>
              <div className="flex items-center gap-2">
                <h2 className="text-lg font-bold">Live Solana Route Quote Simulator</h2>
                {quote && !quote.error && (
                  <span className="inline-flex items-center gap-1 rounded bg-[#1B4D2E]/12 px-2 py-0.5 font-mono text-[10.5px] font-semibold text-[#1B4D2E] dark:bg-[#4ADE80]/15 dark:text-[#4ADE80]">
                    <Activity className="h-3 w-3" />
                    LIVE · {quote.latencyMs}ms
                  </span>
                )}
              </div>
              <p className="text-[13px] text-[#5C5951] dark:text-[#B6B0A4]">
                Real-time split-route execution quotes directly from Jupiter Ultra on Solana.
              </p>
            </div>

            <div className="flex flex-wrap items-end gap-2.5">
              <div>
                <label className="mb-1 block font-mono text-[10.5px] uppercase text-[#6E6A61] dark:text-[#A39E93]">
                  From Token
                </label>
                <div className="flex items-center gap-1.5 rounded-lg border border-[#DCD6C8] bg-[#F3EFE6] px-2.5 py-1.5 dark:border-[#2A2926] dark:bg-[#161513]">
                  <CoinLogo symbol={fromSymbol} size={18} />
                  <select
                    value={fromSymbol}
                    onChange={(e) => {
                      const next = e.target.value;
                      if (next === toSymbol) setToSymbol(fromSymbol);
                      setFromSymbol(next);
                    }}
                    className="bg-transparent font-mono text-[12.5px] font-semibold focus:outline-none"
                  >
                    {ROUTE_TOKENS.map((t) => (
                      <option key={t.symbol} value={t.symbol} className="bg-[#F3EFE6] dark:bg-[#161513]">
                        {t.symbol}
                      </option>
                    ))}
                  </select>
                </div>
              </div>

              <button
                type="button"
                onClick={swapDirection}
                aria-label="Swap tokens"
                className="inline-flex h-9 w-9 items-center justify-center rounded-lg border border-[#DCD6C8] bg-[#F3EFE6] text-[#5C5951] hover:text-[#161513] dark:border-[#2A2926] dark:bg-[#161513] dark:text-[#A39E93] dark:hover:text-[#F2EFE9]"
              >
                <ArrowLeftRight className="h-3.5 w-3.5" />
              </button>

              <div>
                <label className="mb-1 block font-mono text-[10.5px] uppercase text-[#6E6A61] dark:text-[#A39E93]">
                  To Token
                </label>
                <div className="flex items-center gap-1.5 rounded-lg border border-[#DCD6C8] bg-[#F3EFE6] px-2.5 py-1.5 dark:border-[#2A2926] dark:bg-[#161513]">
                  <CoinLogo symbol={toSymbol} size={18} />
                  <select
                    value={toSymbol}
                    onChange={(e) => {
                      const next = e.target.value;
                      if (next === fromSymbol) setFromSymbol(toSymbol);
                      setToSymbol(next);
                    }}
                    className="bg-transparent font-mono text-[12.5px] font-semibold focus:outline-none"
                  >
                    {ROUTE_TOKENS.map((t) => (
                      <option key={t.symbol} value={t.symbol} className="bg-[#F3EFE6] dark:bg-[#161513]">
                        {t.symbol}
                      </option>
                    ))}
                  </select>
                </div>
              </div>

              <div>
                <label className="mb-1 block font-mono text-[10.5px] uppercase text-[#6E6A61] dark:text-[#A39E93]">
                  Amount ({fromSymbol})
                </label>
                <input
                  type="number"
                  min="0.01"
                  step="any"
                  value={amountInput}
                  onChange={(e) => setAmountInput(e.target.value)}
                  className="h-9 w-32 rounded-lg border border-[#DCD6C8] bg-[#F3EFE6] px-3 font-mono text-[12.5px] focus:border-[#1B4D2E] focus:outline-none dark:border-[#2A2926] dark:bg-[#161513] dark:focus:border-[#4ADE80]"
                />
              </div>

              <button
                type="button"
                onClick={() => void fetchLiveQuote()}
                className="inline-flex h-9 items-center gap-1.5 rounded-lg border border-[#DCD6C8] bg-[#F3EFE6] px-3 font-mono text-[12px] font-semibold hover:border-[#1B4D2E] dark:border-[#2A2926] dark:bg-[#161513] dark:hover:border-[#4ADE80]"
              >
                <RefreshCw className={`h-3.5 w-3.5 ${loading ? 'animate-spin' : ''}`} />
                <span>Quote</span>
              </button>
            </div>
          </div>

          {/* Primary Jupiter Ultra Live Route Card */}
          <div className="rounded-xl border border-[#1B4D2E] bg-[#F3EFE6] p-4 dark:border-[#4ADE80]/70 dark:bg-[#161513]">
            <div className="flex flex-col justify-between gap-4 sm:flex-row sm:items-center">
              <div>
                <div className="flex flex-wrap items-center gap-2">
                  <ProviderLogo provider="Jupiter Ultra" size={20} />
                  <span className="font-mono text-[14.5px] font-bold">Jupiter Ultra Split Route</span>
                  <span className="rounded bg-[#1B4D2E] px-2 py-0.5 font-mono text-[10px] font-semibold uppercase text-[#F3EFE6] dark:bg-[#4ADE80] dark:text-[#161513]">
                    Best Solana Route
                  </span>
                  <span className="inline-flex items-center gap-1 font-mono text-[10.5px] text-[#1B4D2E] dark:text-[#4ADE80]">
                    <CheckCircle2 className="h-3 w-3" />
                    Jito MEV Guard
                  </span>
                </div>

                {quote?.hops && quote.hops.length > 0 && (
                  <div className="mt-2.5 flex flex-wrap items-center gap-2 font-mono text-[11.5px] text-[#5C5951] dark:text-[#A39E93]">
                    {quote.hops.map((hop, idx) => (
                      <span
                        key={`${hop.label}-${idx}`}
                        className="inline-flex items-center gap-1.5 rounded border border-[#DCD6C8] bg-[#EBE6DA] px-2 py-0.5 dark:border-[#2A2926] dark:bg-[#1E1D1A]"
                      >
                        <ProviderLogo provider={hop.label} size={13} />
                        <span>{hop.label}</span>
                        <span className="text-[#1B4D2E] dark:text-[#4ADE80]">{hop.percent}%</span>
                      </span>
                    ))}
                  </div>
                )}
              </div>

              <div className="flex items-center gap-6 font-mono tabular-nums">
                <div className="text-right">
                  <div className="text-[10.5px] uppercase text-[#6E6A61] dark:text-[#A39E93]">Price Impact</div>
                  <div className="text-[13px]">
                    {quote && !quote.error ? `${quote.priceImpactPct.toFixed(4)}%` : '—'}
                  </div>
                </div>
                <div className="text-right">
                  <div className="text-[10.5px] uppercase text-[#6E6A61] dark:text-[#A39E93]">Live Output</div>
                  <div className="inline-flex items-center justify-end gap-1.5 text-[15px] font-bold text-[#1B4D2E] dark:text-[#4ADE80]">
                    <CoinLogo symbol={toSymbol} size={18} />
                    <span>
                      {loading
                        ? 'Quoting...'
                        : quote && !quote.error
                          ? `${quote.outAmount.toLocaleString('en-US', {
                              maximumFractionDigits: toSymbol === 'BONK' ? 0 : 4,
                            })} ${toSymbol}`
                          : 'Unavailable'}
                    </span>
                  </div>
                </div>
              </div>
            </div>
            {quote?.error && (
              <div className="mt-2 font-mono text-[11.5px] text-[#B91C1C] dark:text-[#F87171]">
                {quote.error}
              </div>
            )}
          </div>
        </div>
      </div>
    </StandalonePageShell>
  );
}
