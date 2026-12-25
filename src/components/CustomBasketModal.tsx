import { useEffect, useMemo, useState } from 'react';
import { Check, Layers, Loader2, Play, Plus, Trash2, X, Zap } from 'lucide-react';
import { CoinLogo } from './CoinLogo';
import {
  DEVNET_SANDBOX_RESET_EVENT,
  loadDevnetSandboxState,
  saveDevnetSandboxState,
} from '../services/devnetSandbox';
import { useFoldexcWallet } from '../context/WalletProvider';
import { useBalance } from '../context/BalanceProvider';

export interface BasketPresetAsset {
  idOrSymbol: string;
  label: string;
  kind: 'stock' | 'pool' | 'crypto';
  mint?: string;
  poolAddress?: string;
  priceUsd?: number;
}

interface BasketRow {
  idOrSymbol: string;
  weightPct: number;
  kind: 'stock' | 'pool' | 'crypto';
  mint?: string;
  poolAddress?: string;
}

interface BacktestPayload {
  apiTier: string;
  days: 7 | 30;
  totalReturnPct: number;
  annualizedVolPct: number;
  sharpeEstimate: number;
  components: Array<{
    symbol: string;
    weightPct: number;
    returnPct: number;
    barsCount: number;
    source: string;
  }>;
  series: Array<{ t: number; value: number }>;
}

const DEFAULT_ASSETS: BasketPresetAsset[] = [
  { idOrSymbol: 'NVDAx', label: 'NVDAx · Tokenized Nvidia', kind: 'stock', mint: 'Xsc9qvGR1efVDFGLrVsmkzv3qi45LTBjeUKSPmx9qEh' },
  { idOrSymbol: 'TSLAx', label: 'TSLAx · Tokenized Tesla', kind: 'stock', mint: 'XsDoVfqeBukxuZHWhdvWHBhgEHjGNst4MLodqsJHzoB' },
  { idOrSymbol: 'AAPLx', label: 'AAPLx · Tokenized Apple', kind: 'stock', mint: 'XsbEhLAtcf6HdfpFZ5xEMdqW8nfAvcsP5bdudRLJzJp' },
  { idOrSymbol: 'SPYx', label: 'SPYx · Tokenized S&P 500', kind: 'stock', mint: 'XsoCS1TfEyfFhfvj8EtZ528L3CaKBDBRqRapnBbDF2W' },
  { idOrSymbol: 'COINx', label: 'COINx · Tokenized Coinbase', kind: 'stock', mint: 'Xs7ZdzSHLU9ftNJsii5fCeJhoRWSC32SQGzGQtePxUy' },
  { idOrSymbol: 'SOL', label: 'SOL · Solana', kind: 'crypto', mint: 'So11111111111111111111111111111111111111112' },
  { idOrSymbol: 'JUP', label: 'JUP · Jupiter', kind: 'crypto', mint: 'JUPyiwrYJFskUPiHa7hkeR8VUtAeFoSYbKedZNsDvCN' },
  { idOrSymbol: 'BONK', label: 'BONK · Bonk', kind: 'crypto', mint: 'DezXAZ8z7PnrnRJjz3wXBoRgixCa6xjnB7YaB1pPB263' },
  { idOrSymbol: 'WIF', label: 'WIF · dogwifhat', kind: 'crypto', mint: 'EKpQGSJtjMFqKZ9KQanSqYXRcF8fBopzLHYxdM65zcjm' },
];

export function CustomBasketModal({
  open,
  onClose,
  onExecuted,
}: {
  open: boolean;
  onClose: () => void;
  onExecuted?: (summary: string) => void;
}) {
  const { state, demo, demoBalances, updateDemoBalances } = useFoldexcWallet();
  const { balance } = useBalance();
  const availableUsdc = demo ? demoBalances.usdc : state === 'connected' ? (balance?.usdc ?? 0) : 0;
  const [catalog, setCatalog] = useState<BasketPresetAsset[]>(DEFAULT_ASSETS);
  const [rows, setRows] = useState<BasketRow[]>([
    { idOrSymbol: 'NVDAx', weightPct: 50, kind: 'stock', mint: 'Xsc9qvGR1efVDFGLrVsmkzv3qi45LTBjeUKSPmx9qEh' },
    { idOrSymbol: 'JUP', weightPct: 30, kind: 'crypto', mint: 'JUPyiwrYJFskUPiHa7hkeR8VUtAeFoSYbKedZNsDvCN' },
    { idOrSymbol: 'SOL', weightPct: 20, kind: 'crypto', mint: 'So11111111111111111111111111111111111111112' },
  ]);
  const [days, setDays] = useState<7 | 30>(7);
  const [allocUsdc, setAllocUsdc] = useState('100');
  const [backtest, setBacktest] = useState<BacktestPayload | null>(null);
  const [loading, setLoading] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [executedMsg, setExecutedMsg] = useState<string | null>(null);

  useEffect(() => {
    if (!open) return;
    setExecutedMsg(null);
    fetch('/api/coingecko/longtail?mode=trending&limit=8')
      .then((r) => (r.ok ? r.json() : null))
      .then(
        (
          j: {
            pools?: Array<{
              symbol: string;
              name: string;
              poolAddress: string;
              baseMint: string;
              priceUsd: number;
            }>;
          } | null,
        ) => {
          if (!Array.isArray(j?.pools)) return;
          const poolAssets: BasketPresetAsset[] = j.pools.slice(0, 6).map((p) => ({
            idOrSymbol: p.symbol,
            label: `${p.symbol} · Long-Tail Pool`,
            kind: 'pool',
            mint: p.baseMint,
            poolAddress: p.poolAddress,
            priceUsd: p.priceUsd,
          }));
          const merged = [...DEFAULT_ASSETS];
          for (const pa of poolAssets) {
            if (!merged.some((m) => m.idOrSymbol.toUpperCase() === pa.idOrSymbol.toUpperCase())) {
              merged.push(pa);
            }
          }
          setCatalog(merged);
        },
      )
      .catch(() => undefined);
  }, [open]);

  const totalWeight = useMemo(
    () => rows.reduce((s, r) => s + (Number.isFinite(r.weightPct) ? r.weightPct : 0), 0),
    [rows],
  );

  const runBacktest = async (overrideDays?: 7 | 30) => {
    setLoading(true);
    setError(null);
    const targetDays = overrideDays ?? days;
    try {
      const res = await fetch('/api/coingecko/basket', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ days: targetDays, items: rows }),
      });
      if (!res.ok) throw new Error(`HTTP ${res.status}`);
      const json = (await res.json()) as BacktestPayload;
      setBacktest(json);
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Backtest failed');
    } finally {
      setLoading(false);
    }
  };

  useEffect(() => {
    if (open) {
      void runBacktest();
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [open]);

  if (!open) return null;

  const normalizeWeights = () => {
    const sum = totalWeight || 100;
    setRows((prev) =>
      prev.map((r, idx) =>
        idx === prev.length - 1
          ? {
              ...r,
              weightPct: Math.max(
                1,
                100 -
                  prev
                    .slice(0, -1)
                    .reduce((s, x) => s + Math.round((x.weightPct / sum) * 100), 0),
              ),
            }
          : { ...r, weightPct: Math.max(1, Math.round((r.weightPct / sum) * 100)) },
      ),
    );
  };

  const addAsset = () => {
    if (rows.length >= 5) return;
    const unused = catalog.find(
      (c) => !rows.some((r) => r.idOrSymbol.toUpperCase() === c.idOrSymbol.toUpperCase()),
    );
    if (!unused) return;
    setRows((prev) => [
      ...prev,
      {
        idOrSymbol: unused.idOrSymbol,
        weightPct: 10,
        kind: unused.kind,
        mint: unused.mint,
        poolAddress: unused.poolAddress,
      },
    ]);
  };

  const executeBatchedBasket = () => {
    if (!demo && state !== 'connected') {
      setError('Connect a Solana wallet or enable Demo Mode in the Wallet menu to execute.');
      return;
    }
    const usd = Math.max(10, Number(allocUsdc) || 100);
    if (usd > availableUsdc) {
      setError(`Insufficient USDC balance (${availableUsdc.toFixed(2)} USDC available)`);
      return;
    }

    const sandbox = loadDevnetSandboxState();
    const nextTokens = { ...sandbox.spotBalances };
    const nextHistory = [...sandbox.tradeHistory];
    const normSum = totalWeight || 100;

    for (const r of rows) {
      const sliceUsd = (usd * r.weightPct) / normSum;
      const preset = catalog.find((c) => c.idOrSymbol === r.idOrSymbol);
      const px = preset?.priceUsd && preset.priceUsd > 0 ? preset.priceUsd : r.idOrSymbol === 'SOL' ? 55 : r.idOrSymbol === 'NVDAx' ? 140 : 1;
      const qty = sliceUsd / px;
      nextTokens[r.idOrSymbol] = Number(((nextTokens[r.idOrSymbol] ?? 0) + qty).toFixed(6));
      nextHistory.unshift({
        id: `basket-${Date.now().toString(36)}-${r.idOrSymbol}`,
        time: Date.now(),
        symbol: r.idOrSymbol,
        side: 'buy',
        orderType: 'market',
        size: Number(qty.toFixed(4)),
        price: px,
        mode: 'spot',
        source: 'live',
      });
    }

    const nextUsdc = Number((demoBalances.usdc - usd).toFixed(2));
    saveDevnetSandboxState({
      usdc: nextUsdc,
      sol: nextTokens.SOL ?? sandbox.sol,
      spotBalances: nextTokens,
      tradeHistory: nextHistory.slice(0, 120),
    });
    updateDemoBalances({
      usdc: nextUsdc,
      sol: nextTokens.SOL ?? demoBalances.sol,
    });
    window.dispatchEvent(new CustomEvent(DEVNET_SANDBOX_RESET_EVENT));

    const summary = `Executed ${rows.length}-asset batched basket ($${usd.toFixed(2)} USDC): ${rows
      .map((r) => `${r.weightPct}% ${r.idOrSymbol}`)
      .join(' + ')}`;
    setExecutedMsg(summary);
    onExecuted?.(summary);
  };

  const svgPoints = (() => {
    const pts = backtest?.series ?? [];
    if (pts.length < 2) return '';
    const min = Math.min(...pts.map((p) => p.value));
    const max = Math.max(...pts.map((p) => p.value));
    const span = max - min || 1;
    return pts
      .map((p, i) => {
        const x = (i / (pts.length - 1)) * 520;
        const y = 104 - ((p.value - min) / span) * 88;
        return `${x.toFixed(1)},${y.toFixed(1)}`;
      })
      .join(' ');
  })();

  const positive = (backtest?.totalReturnPct ?? 0) >= 0;

  return (
    <div
      className="fixed inset-0 z-[105] flex items-center justify-center overflow-y-auto p-4"
      role="dialog"
      aria-modal="true"
      aria-label="1-Click Long-Tail & Tokenized Stock Basket Builder"
    >
      <button
        type="button"
        onClick={onClose}
        className="fixed inset-0 bg-black/55 backdrop-blur-[2px]"
        aria-label="Close basket builder"
      />

      <div className="relative z-10 w-full max-w-[760px] overflow-hidden rounded-2xl border border-[#DDD7C9] bg-[#F3EFE6] text-[#181816] shadow-2xl dark:border-[#2A2926] dark:bg-[#161513] dark:text-[#F2EFE9]">
        <div className="flex items-center justify-between border-b border-[var(--border-subtle)] bg-[var(--bg-subtle)] px-5 py-3.5">
          <div className="flex items-center gap-2.5">
            <Layers className="h-4 w-4 text-[#1B4D2E] dark:text-[#4ADE80]" />
            <div>
              <h2 className="font-editorial text-[18px] font-bold">
                1-Click Long-Tail &amp; xStocks Basket Builder
              </h2>
              <p className="font-mono text-[11px] text-[var(--text-tertiary)]">
                Historical Market Charts &amp; Onchain OHLCV ·{' '}
                <a
                  href="https://www.coingecko.com?utm_source=foldexc&utm_medium=referral"
                  target="_blank"
                  rel="noopener noreferrer"
                  className="font-semibold text-[#127A3E] underline-offset-2 hover:underline dark:text-[#4ADE80]"
                >
                  Data powered by CoinGecko
                </a>
              </p>
            </div>
          </div>
          <button
            type="button"
            onClick={onClose}
            className="os-btn flex h-8 w-8 items-center justify-center"
            aria-label="Close"
          >
            <X className="h-4 w-4" />
          </button>
        </div>

        <div className="space-y-4 p-5">
          {/* Basket Components */}
          <div className="space-y-2">
            <div className="flex items-center justify-between">
              <span className="font-mono text-[11px] font-semibold uppercase tracking-wider text-[var(--text-tertiary)]">
                Basket Components ({rows.length}/5) · Total Weight {totalWeight}%
              </span>
              <div className="flex items-center gap-2">
                {totalWeight !== 100 && (
                  <button
                    type="button"
                    onClick={normalizeWeights}
                    className="rounded border border-[#1B4D2E]/40 px-2 py-0.5 font-mono text-[10.5px] font-semibold text-[#1B4D2E] dark:text-[#4ADE80]"
                  >
                    Normalize 100%
                  </button>
                )}
                <button
                  type="button"
                  disabled={rows.length >= 5}
                  onClick={addAsset}
                  className="inline-flex items-center gap-1 rounded border border-[var(--border-subtle)] bg-[var(--bg-subtle)] px-2 py-0.5 font-mono text-[11px] font-semibold disabled:opacity-40"
                >
                  <Plus className="h-3 w-3" />
                  Add Asset
                </button>
              </div>
            </div>

            <div className="space-y-2">
              {rows.map((row, idx) => (
                <div
                  key={`${row.idOrSymbol}-${idx}`}
                  className="flex flex-wrap items-center gap-2.5 rounded-xl border border-[var(--border-subtle)] bg-[var(--bg-subtle)] px-3 py-2"
                >
                  <CoinLogo
                    symbol={row.idOrSymbol.replace(/x$/i, '')}
                    mint={row.mint}
                    category={row.kind === 'stock' ? 'stonk' : 'crypto'}
                    size={22}
                  />
                  <select
                    value={row.idOrSymbol}
                    onChange={(e) => {
                      const nextSym = e.target.value;
                      const found = catalog.find((c) => c.idOrSymbol === nextSym);
                      setRows((prev) =>
                        prev.map((r, i) =>
                          i === idx
                            ? {
                                ...r,
                                idOrSymbol: nextSym,
                                kind: found?.kind ?? 'crypto',
                                mint: found?.mint,
                                poolAddress: found?.poolAddress,
                              }
                            : r,
                        ),
                      );
                    }}
                    className="flex-1 rounded-lg border border-[var(--border-subtle)] bg-[var(--bg-surface)] px-2.5 py-1.5 font-mono text-[12px] font-semibold"
                  >
                    {catalog.map((c) => (
                      <option key={c.idOrSymbol} value={c.idOrSymbol}>
                        {c.label}
                      </option>
                    ))}
                  </select>

                  <div className="flex items-center gap-1.5">
                    <input
                      type="number"
                      min={1}
                      max={100}
                      value={row.weightPct}
                      onChange={(e) => {
                        const val = Math.max(1, Math.min(100, Number(e.target.value) || 0));
                        setRows((prev) =>
                          prev.map((r, i) => (i === idx ? { ...r, weightPct: val } : r)),
                        );
                      }}
                      className="w-16 rounded-lg border border-[var(--border-subtle)] bg-[var(--bg-surface)] px-2 py-1 text-right font-mono text-[12px] font-bold"
                    />
                    <span className="font-mono text-[12px] text-[var(--text-tertiary)]">%</span>
                  </div>

                  {rows.length > 2 && (
                    <button
                      type="button"
                      onClick={() => setRows((prev) => prev.filter((_, i) => i !== idx))}
                      className="rounded p-1 text-[var(--text-tertiary)] hover:text-[#DC2626]"
                      aria-label="Remove component"
                    >
                      <Trash2 className="h-3.5 w-3.5" />
                    </button>
                  )}
                </div>
              ))}
            </div>
          </div>

          {/* Backtest Controls + Curve */}
          <div className="rounded-xl border border-[var(--border-subtle)] bg-[var(--bg-subtle)] p-4">
            <div className="flex flex-wrap items-center justify-between gap-2">
              <div className="flex items-center gap-1.5">
                {([7, 30] as const).map((d) => (
                  <button
                    key={d}
                    type="button"
                    onClick={() => {
                      setDays(d);
                      void runBacktest(d);
                    }}
                    className={`rounded-lg border px-2.5 py-1 font-mono text-[11px] font-semibold ${
                      days === d
                        ? 'border-[#1B4D2E] bg-[#1B4D2E] text-white dark:border-[#4ADE80] dark:bg-[#4ADE80] dark:text-[#161513]'
                        : 'border-[var(--border-subtle)] bg-[var(--bg-surface)] text-[var(--text-secondary)]'
                    }`}
                  >
                    {d}D Backtest
                  </button>
                ))}
              </div>
              <button
                type="button"
                disabled={loading}
                onClick={() => void runBacktest()}
                className="inline-flex items-center gap-1.5 rounded-lg border border-[#1B4D2E]/40 bg-[var(--bg-surface)] px-3 py-1 font-mono text-[11.5px] font-semibold text-[#1B4D2E] dark:text-[#4ADE80]"
              >
                {loading ? <Loader2 className="h-3.5 w-3.5 animate-spin" /> : <Play className="h-3 w-3" />}
                <span>Refresh Backtest</span>
              </button>
            </div>

            {backtest && (() => {
              const pts = backtest.series ?? [];
              let peak = pts[0]?.value ?? 100;
              let maxDrawdownPct = 0;
              for (const p of pts) {
                if (p.value > peak) peak = p.value;
                const dd = peak > 0 ? ((peak - p.value) / peak) * 100 : 0;
                if (dd > maxDrawdownPct) maxDrawdownPct = dd;
              }
              const allocNum = Math.max(10, Number(allocUsdc) || 100);
              const poolDepthUsd = rows.reduce((sum, r) => {
                const isMajorOrStock = r.kind === 'stock' || ['SOL', 'BTC', 'ETH', 'USDC', 'JUP'].includes(r.idOrSymbol);
                return sum + (isMajorOrStock ? 2_500_000 : 250_000) * (r.weightPct / 100);
              }, 0);
              const estSlippagePct = Math.min(2.5, Math.max(0.05, (allocNum / Math.max(10_000, poolDepthUsd)) * 100));

              return (
              <div className="mt-3 space-y-3">
                <div className="grid grid-cols-2 gap-2.5 sm:grid-cols-4">
                  <div className="rounded-lg border border-[var(--border-subtle)] bg-[var(--bg-surface)] px-3 py-2">
                    <div className="font-mono text-[10px] uppercase text-[var(--text-tertiary)]">
                      {backtest.days}D Return
                    </div>
                    <div
                      className={`mt-0.5 font-mono text-[16px] font-bold tabular-nums ${
                        positive ? 'text-[#127A3E] dark:text-[#4ADE80]' : 'text-[#C82828]'
                      }`}
                    >
                      {positive ? '+' : ''}
                      {backtest.totalReturnPct.toFixed(2)}%
                    </div>
                  </div>
                  <div className="rounded-lg border border-[var(--border-subtle)] bg-[var(--bg-surface)] px-3 py-2">
                    <div className="font-mono text-[10px] uppercase text-[var(--text-tertiary)]">
                      Ann. Volatility
                    </div>
                    <div className="mt-0.5 font-mono text-[16px] font-bold tabular-nums">
                      {backtest.annualizedVolPct.toFixed(1)}%
                    </div>
                  </div>
                  <div className="rounded-lg border border-[var(--border-subtle)] bg-[var(--bg-surface)] px-3 py-2">
                    <div className="font-mono text-[10px] uppercase text-[var(--text-tertiary)]">
                      Max Drawdown
                    </div>
                    <div className="mt-0.5 font-mono text-[16px] font-bold tabular-nums text-[#C82828] dark:text-[#F87171]">
                      -{maxDrawdownPct.toFixed(2)}%
                    </div>
                  </div>
                  <div className="rounded-lg border border-[var(--border-subtle)] bg-[var(--bg-surface)] px-3 py-2">
                    <div className="font-mono text-[10px] uppercase text-[var(--text-tertiary)]">
                      Sharpe Est.
                    </div>
                    <div className="mt-0.5 font-mono text-[16px] font-bold tabular-nums">
                      {backtest.sharpeEstimate.toFixed(2)}
                    </div>
                  </div>
                </div>

                <div className="flex flex-wrap items-center justify-between gap-2 rounded-lg border border-[var(--border-subtle)] bg-[var(--bg-surface)] px-3 py-1.5 text-[11px]">
                  <span className="font-medium text-[var(--text-secondary)]">
                    Est. Slippage: <strong className="text-[var(--text-primary)] tabular-nums">~{estSlippagePct.toFixed(2)}%</strong> · Pool Depth:{' '}
                    <strong className="text-[var(--text-primary)] tabular-nums">${(poolDepthUsd / 1_000_000).toFixed(2)}M</strong>
                  </span>
                  <span className="text-[10.5px] text-[var(--text-tertiary)]">
                    Non-custodial Execution · Subject to market volatility &amp; on-chain slippage
                  </span>
                </div>

                {svgPoints && (
                  <svg viewBox="0 0 520 112" className="h-28 w-full overflow-visible">
                    <polyline
                      fill="none"
                      stroke={positive ? '#127A3E' : '#C82828'}
                      strokeWidth="2.5"
                      strokeLinejoin="round"
                      strokeLinecap="round"
                      points={svgPoints}
                    />
                  </svg>
                )}
              </div>
              );
            })()}
          </div>

          {error && (
            <div className="font-mono text-[12px] text-[#DC2626]">{error}</div>
          )}

          {executedMsg && (
            <div className="flex items-center gap-2 rounded-xl border border-[#1B4D2E]/40 bg-[#E2E6DC] px-3.5 py-2.5 font-mono text-[11.5px] font-semibold text-[#1B4D2E] dark:bg-[#1D2620] dark:text-[#86EFAC]">
              <Check className="h-4 w-4 shrink-0" />
              <span>{executedMsg}</span>
            </div>
          )}

          {/* Batched Execution Bar */}
          <div className="flex flex-wrap items-center justify-between gap-3 border-t border-[var(--border-subtle)] pt-3">
            <div className="flex items-center gap-2">
              <span className="font-mono text-[11.5px] font-semibold text-[var(--text-secondary)]">
                Allocation (USDC):
              </span>
              <input
                type="number"
                min={10}
                value={allocUsdc}
                onChange={(e) => setAllocUsdc(e.target.value)}
                className="w-24 rounded-lg border border-[var(--border-subtle)] bg-[var(--bg-surface)] px-2.5 py-1.5 font-mono text-[12.5px] font-bold"
              />
              <span className="font-mono text-[11px] text-[var(--text-tertiary)]">
                Bal: ${availableUsdc.toFixed(2)}
              </span>
            </div>

            <button
              type="button"
              onClick={executeBatchedBasket}
              className="inline-flex items-center gap-1.5 rounded-xl bg-[#1B4D2E] px-4 py-2 font-mono text-[12px] font-semibold text-[#F3EFE6] hover:opacity-90 dark:bg-[#4ADE80] dark:text-[#161513]"
            >
              <Zap className="h-3.5 w-3.5" />
              <span>Execute Batched Basket Order</span>
            </button>
          </div>
        </div>
      </div>
    </div>
  );
}
