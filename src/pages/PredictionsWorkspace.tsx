import { useCallback, useEffect, useMemo, useState } from 'react';
import { useWallet } from '@solana/wallet-adapter-react';
import {
  BarChart3,
  Bookmark,
  Check,
  Clock,
  ExternalLink,
  Flame,
  Landmark,
  Search,
  Sparkles,
  TrendingUp,
  X,
} from 'lucide-react';
import { useWorkspace } from '../context/WorkspaceProvider';
import { useFoldexcWallet, PublicKey } from '../context/WalletProvider';
import {
  DEVNET_SANDBOX_RESET_EVENT,
  loadDevnetSandboxState,
  saveDevnetSandboxState,
} from '../services/devnetSandbox';
import { CoinLogo } from '../components/CoinLogo';
import { ProviderLogo } from '../components/ProviderLogo';

type CategoryFilter =
  | 'All Markets'
  | 'Wall Street vs. Trenches'
  | 'Trending'
  | 'Solana Ecosystem'
  | 'Crypto Prices'
  | 'Macro & Fed'
  | 'DeFi & Perps';

type SortMode = 'volume' | 'ending' | 'newest';
type ChartTf = '1H' | '24H' | '7D' | '30D' | 'ALL';

interface PredictionPosition {
  id: string;
  eventId: string;
  symbol: string;
  question: string;
  side: 'yes' | 'no';
  shares: number;
  avgPrice: number;
  costUsdc: number;
  currentPrice: number;
  openedAt: number;
  txHash: string;
}

interface PredictionEvent {
  id: string;
  symbol: string;
  question: string;
  category: 'Wall Street vs. Trenches' | 'Solana Ecosystem' | 'Crypto Prices' | 'Macro & Fed' | 'DeFi & Perps';
  source: 'CoinGecko Analyst' | 'Jupiter Predict' | 'Triad · Solana';
  yesPrice: number;
  noPrice: number;
  volumeUsd: number;
  liquidityUsd: number;
  change24hPct: number;
  endDate: string;
  createdAt: number;
  trending: boolean;
  oracleSource: string;
  resolutionRules: string;
  spreadBadge?: string;
}

interface RecentTrade {
  id: string;
  time: string;
  wallet: string;
  sideLabel: 'Buy Yes' | 'Buy No' | 'Sell Yes' | 'Sell No';
  isYes: boolean;
  priceCents: number;
  amountUsdc: number;
  txHash: string;
}

const CATEGORIES: CategoryFilter[] = [
  'All Markets',
  'Wall Street vs. Trenches',
  'Trending',
  'Solana Ecosystem',
  'Crypto Prices',
  'Macro & Fed',
  'DeFi & Perps',
];

const SORT_OPTIONS: Array<{ id: SortMode; label: string }> = [
  { id: 'volume', label: 'Highest Volume' },
  { id: 'ending', label: 'Ending Soon' },
  { id: 'newest', label: 'Newest' },
];

const TIMEFRAMES: ChartTf[] = ['1H', '24H', '7D', '30D', 'ALL'];

const SAMPLE_WALLETS = [
  '7xKp...9mQ2',
  '4rVn...3aZx',
  '9cMw...8pLk',
  '2fRt...5vBn',
  '6hYs...1dWq',
  '5qAz...4kLp',
];

function formatCompactUsd(n: number): string {
  if (!Number.isFinite(n) || n <= 0) return '$0';
  if (n >= 1_000_000_000) return `$${(n / 1_000_000_000).toFixed(2)}B`;
  if (n >= 1_000_000) return `$${(n / 1_000_000).toFixed(1)}M`;
  if (n >= 1_000) return `$${(n / 1_000).toFixed(0)}K`;
  return `$${n.toFixed(0)}`;
}

function resolvePredictionCoinSymbol(symbol: string): string | null {
  const s = symbol.trim().toUpperCase();
  if (s.startsWith('NVDA')) return 'NVDA';
  if (s.startsWith('TSLA')) return 'TSLA';
  if (s.startsWith('AAPL')) return 'AAPL';
  if (s.startsWith('SPY')) return 'SPY';
  if (s.startsWith('BTC')) return 'BTC';
  if (s.startsWith('ETH')) return 'ETH';
  if (s.startsWith('SOL') || s === 'FIREDANCER') return 'SOL';
  if (s.startsWith('JUP')) return 'JUP';
  if (s.startsWith('USDC')) return 'USDC';
  if (s.startsWith('JITO') || s.startsWith('JTO')) return 'JTO';
  if (s.startsWith('RAY')) return 'RAY';
  if (s.startsWith('PYTH')) return 'PYTH';
  if (s.startsWith('BONK')) return 'BONK';
  if (s.startsWith('WIF')) return 'WIF';
  if (s.startsWith('ORCA')) return 'ORCA';
  if (s.startsWith('KMNO')) return 'KMNO';
  return null;
}

function PredictionMarketIcon({
  event,
  size = 22,
}: {
  event: Pick<PredictionEvent, 'symbol' | 'category'>;
  size?: number;
}) {
  const s = event.symbol.trim().toUpperCase();
  if (s.startsWith('FED')) {
    return <Landmark style={{ width: size, height: size }} className="text-[#1B4D2E] dark:text-[#4ADE80]" />;
  }
  if (s.startsWith('CPI') || event.category === 'Macro & Fed') {
    return <BarChart3 style={{ width: size, height: size }} className="text-[#1B4D2E] dark:text-[#4ADE80]" />;
  }
  const coin = resolvePredictionCoinSymbol(s);
  if (coin) {
    return <CoinLogo symbol={coin} size={size} />;
  }
  return <CoinLogo symbol="SOL" size={size} />;
}

function buildProbSeries(
  event: PredictionEvent,
  tf: ChartTf,
): Array<{ label: string; yes: number; no: number }> {
  const target = event.yesPrice * 100;
  const tfMult =
    tf === '1H' ? 0.35 : tf === '24H' ? 1 : tf === '7D' ? 1.5 : tf === '30D' ? 1.85 : 2.1;
  const start = Math.max(4, Math.min(96, target - event.change24hPct * tfMult));
  let seed = 0;
  for (let i = 0; i < event.id.length; i++) seed = (seed * 31 + event.id.charCodeAt(i)) % 997;

  const count = 24;
  const pts: Array<{ label: string; yes: number; no: number }> = [];
  let drift = 0;
  for (let i = 0; i < count; i++) {
    const t = i / (count - 1);
    // Deterministic pseudo-random walk bridged cleanly to target
    const h = ((seed * (i + 7) * 2654435761) >>> 0) % 1000 / 1000 - 0.5;
    drift = drift * 0.65 + h * (2.6 * tfMult);
    const bridge = drift * (1 - t);
    const yes = Math.max(2, Math.min(98, Number((start + (target - start) * t + bridge).toFixed(1))));
    const no = Number((100 - yes).toFixed(1));
    const label =
      tf === '1H'
        ? `-${Math.round((1 - t) * 60)}m`
        : tf === '24H'
          ? `-${Math.round((1 - t) * 24)}h`
          : tf === '7D'
            ? `-${Math.round((1 - t) * 7)}d`
            : tf === '30D'
              ? `-${Math.round((1 - t) * 30)}d`
              : `T-${count - 1 - i}`;
    pts.push({ label: i === count - 1 ? 'Now' : label, yes, no });
  }
  pts[count - 1] = { label: 'Now', yes: Number(target.toFixed(1)), no: Number((100 - target).toFixed(1)) };
  return pts;
}

function buildInitialTrades(event: PredictionEvent): RecentTrade[] {
  const yesC = Math.round(event.yesPrice * 100);
  const noC = Math.max(1, 100 - yesC);
  const times = ['12s ago', '41s ago', '2m ago', '5m ago', '9m ago', '14m ago'];
  const amounts = [250, 120, 840, 75, 500, 160];
  return times.map((time, idx) => {
    const isYes = idx % 2 === 0;
    const sideLabel: RecentTrade['sideLabel'] =
      idx === 3 ? 'Sell Yes' : isYes ? 'Buy Yes' : 'Buy No';
    return {
      id: `${event.id}-t-${idx}`,
      time,
      wallet: SAMPLE_WALLETS[idx % SAMPLE_WALLETS.length],
      sideLabel,
      isYes,
      priceCents: isYes ? yesC : noC,
      amountUsdc: amounts[idx],
      txHash: `5Sol${event.symbol.replace(/[^A-Z0-9]/g, '')}${idx}x9`,
    };
  });
}

export default function PredictionsWorkspace() {
  const { sendToChat } = useWorkspace();
  const { publicKey } = useWallet();
  const { state: walletState, address, demo, demoBalances, updateDemoBalances, connection } = useFoldexcWallet();

  const [usdcBalance, setUsdcBalance] = useState<number>(() =>
    demo ? loadDevnetSandboxState().usdc : 0,
  );
  const [myPositions, setMyPositions] = useState<PredictionPosition[]>(() =>
    demo ? loadDevnetSandboxState().predictionPositions : [],
  );

  useEffect(() => {
    if (!demo) return;
    saveDevnetSandboxState({
      usdc: usdcBalance,
      predictionPositions: myPositions,
    });
    updateDemoBalances({ usdc: usdcBalance });
  }, [demo, usdcBalance, myPositions, updateDemoBalances]);

  useEffect(() => {
    const onReset = () => {
      const defaults = loadDevnetSandboxState();
      setUsdcBalance(defaults.usdc);
      setMyPositions(defaults.predictionPositions);
    };
    window.addEventListener(DEVNET_SANDBOX_RESET_EVENT, onReset);
    return () => window.removeEventListener(DEVNET_SANDBOX_RESET_EVENT, onReset);
  }, []);

  useEffect(() => {
    if (demo) {
      setUsdcBalance((prev) => (prev === demoBalances.usdc ? prev : demoBalances.usdc));
      return;
    }
    if (walletState === 'connected' && address) {
      let cancelled = false;
      const pk = new PublicKey(address);
      const USDC_MINTS = new Set([
        'EPjFWdd5AufqSSqeM2qN1xzybapC8G4wEGGkZwyTDt1v',
        '4zMMC9srt5Ri5X14GAgXhaHii3GnPAEERYPJgZJDncDU',
      ]);
      const TOKEN_PROGRAM = new PublicKey('TokenkegQfeZyiNwAJbNbGKPFXCWuBvf9Ss623VQ5DA');
      void connection
        .getParsedTokenAccountsByOwner(pk, { programId: TOKEN_PROGRAM })
        .then((tokenAccts) => {
          if (cancelled) return;
          let usdc = 0;
          for (const acct of tokenAccts.value) {
            const info = acct.account.data.parsed?.info as
              | { mint?: string; tokenAmount?: { uiAmount?: number | null } }
              | undefined;
            if (info?.mint && USDC_MINTS.has(info.mint)) {
              usdc += Number(info.tokenAmount?.uiAmount ?? 0);
            }
          }
          setUsdcBalance(usdc);
        })
        .catch(() => undefined);
      return () => {
        cancelled = true;
      };
    }
    setUsdcBalance(0);
  }, [demo, demoBalances.usdc, walletState, address, connection]);

  const [events, setEvents] = useState<PredictionEvent[]>([]);
  const [sourceLabel, setSourceLabel] = useState<string>('Jupiter Predict · Triad · Pyth');
  const [isLive, setIsLive] = useState<boolean>(true);
  const [loading, setLoading] = useState<boolean>(true);

  const [query, setQuery] = useState<string>('');
  const [category, setCategory] = useState<CategoryFilter>('All Markets');
  const [sortBy, setSortBy] = useState<SortMode>('volume');
  const [savedOnly, setSavedOnly] = useState<boolean>(false);
  const [bookmarks, setBookmarks] = useState<string[]>(() => {
    try {
      const raw = localStorage.getItem('foldexc-solana-pred-bookmarks');
      return raw ? (JSON.parse(raw) as string[]) : [];
    } catch {
      return [];
    }
  });

  // Detail Modal / Drawer State
  const [selectedEvent, setSelectedEvent] = useState<PredictionEvent | null>(null);
  const [timeframe, setTimeframe] = useState<ChartTf>('24H');
  const [showYesLine, setShowYesLine] = useState<boolean>(true);
  const [showNoLine, setShowNoLine] = useState<boolean>(true);
  const [hoverIdx, setHoverIdx] = useState<number | null>(null);
  const [bookTab, setBookTab] = useState<'orderbook' | 'rules'>('orderbook');
  const [recentTrades, setRecentTrades] = useState<RecentTrade[]>([]);

  // Quick Trade Ticket State
  const [actionType, setActionType] = useState<'buy' | 'sell'>('buy');
  const [betSide, setBetSide] = useState<'yes' | 'no'>('yes');
  const [betAmount, setBetAmount] = useState<string>('50');
  const [submitting, setSubmitting] = useState<boolean>(false);
  const [orderReceipt, setOrderReceipt] = useState<{
    txHash: string;
    explorerUrl: string;
    label: string;
    shares: number;
    payout: number;
  } | null>(null);

  const loadEvents = useCallback(async () => {
    try {
      const [res, battlesRes] = await Promise.all([
        fetch('/api/solana/predictions'),
        fetch('/api/coingecko/battles').catch(() => null),
      ]);
      const merged: PredictionEvent[] = [];
      if (battlesRes && battlesRes.ok) {
        const bJson = (await battlesRes.json()) as {
          battles?: Array<{
            id: string;
            symbol: string;
            question: string;
            yesPrice: number;
            noPrice: number;
            volumeUsd: number;
            liquidityUsd: number;
            change24hPct: number;
            endDate: string;
            resolutionRule: string;
            stockSymbol: string;
            stockChange24h: number;
            trenchesChange24h: number;
          }>;
        };
        for (const b of bJson.battles ?? []) {
          merged.push({
            id: b.id,
            symbol: b.symbol,
            question: b.question,
            category: 'Wall Street vs. Trenches',
            source: 'CoinGecko Analyst',
            yesPrice: b.yesPrice,
            noPrice: b.noPrice,
            volumeUsd: b.volumeUsd,
            liquidityUsd: b.liquidityUsd,
            change24hPct: b.change24hPct,
            endDate: b.endDate,
            createdAt: Date.now(),
            trending: true,
            oracleSource: 'CoinGecko Analyst API (24h Spread)',
            resolutionRules: b.resolutionRule,
            spreadBadge: `${b.stockSymbol} ${b.stockChange24h >= 0 ? '+' : ''}${b.stockChange24h}% vs Trenches ${b.trenchesChange24h >= 0 ? '+' : ''}${b.trenchesChange24h}%`,
          });
        }
      }
      if (res.ok) {
        const json = (await res.json()) as {
          source?: string;
          live?: boolean;
          events?: PredictionEvent[];
        };
        if (Array.isArray(json.events) && json.events.length > 0) {
          merged.push(...json.events);
          setSourceLabel(json.source ?? 'Jupiter Predict · Triad · Pyth');
          setIsLive(Boolean(json.live));
        }
      }
      if (merged.length > 0) {
        setEvents(merged);
      }
    } catch {
      // Keep existing state
    } finally {
      setLoading(false);
    }
  }, []);

  useEffect(() => {
    void loadEvents();
    const timer = setInterval(() => void loadEvents(), 30_000);
    return () => clearInterval(timer);
  }, [loadEvents]);

  useEffect(() => {
    if (selectedEvent) {
      const pct = Math.round(selectedEvent.yesPrice * 100);
      document.title = `${pct}% ${selectedEvent.symbol} · Predictions · FOLDEXC`;
    } else if (category !== 'All Markets') {
      document.title = `${category} · Predictions · FOLDEXC`;
    } else {
      document.title = 'Prediction Markets · FOLDEXC';
    }
  }, [selectedEvent, category]);

  const toggleBookmark = (id: string, e: React.MouseEvent) => {
    e.stopPropagation();
    setBookmarks((prev) => {
      const next = prev.includes(id) ? prev.filter((x) => x !== id) : [...prev, id];
      try {
        localStorage.setItem('foldexc-solana-pred-bookmarks', JSON.stringify(next));
      } catch {
        // ignore storage error
      }
      return next;
    });
  };

  const openDetail = (ev: PredictionEvent, side: 'yes' | 'no' = 'yes') => {
    setSelectedEvent(ev);
    setActionType('buy');
    setBetSide(side);
    setOrderReceipt(null);
    setHoverIdx(null);
    setBookTab('orderbook');
    setRecentTrades(buildInitialTrades(ev));
  };

  const filteredEvents = useMemo(() => {
    const q = query.trim().toLowerCase();
    let list = events;

    if (savedOnly) {
      list = list.filter((e) => bookmarks.includes(e.id));
    }
    if (category === 'Trending') {
      list = list.filter((e) => e.trending);
    } else if (category !== 'All Markets') {
      list = list.filter((e) => e.category === category);
    }

    if (q) {
      list = list.filter(
        (e) =>
          e.question.toLowerCase().includes(q) ||
          e.category.toLowerCase().includes(q) ||
          e.source.toLowerCase().includes(q) ||
          e.symbol.toLowerCase().includes(q),
      );
    }

    const sorted = [...list];
    if (sortBy === 'volume') {
      sorted.sort((a, b) => b.volumeUsd - a.volumeUsd);
    } else if (sortBy === 'ending') {
      sorted.sort((a, b) => new Date(a.endDate).getTime() - new Date(b.endDate).getTime());
    } else if (sortBy === 'newest') {
      sorted.sort((a, b) => b.createdAt - a.createdAt);
    }
    return sorted;
  }, [events, savedOnly, bookmarks, category, query, sortBy]);

  const chartSeries = useMemo(
    () => (selectedEvent ? buildProbSeries(selectedEvent, timeframe) : []),
    [selectedEvent, timeframe],
  );

  const activePoint =
    hoverIdx !== null && chartSeries[hoverIdx]
      ? chartSeries[hoverIdx]
      : chartSeries[chartSeries.length - 1] ?? { label: 'Now', yes: 50, no: 50 };

  const activePrice = selectedEvent
    ? betSide === 'yes'
      ? selectedEvent.yesPrice
      : selectedEvent.noPrice
    : 0.5;
  const amountNum = Number(betAmount) || 0;
  const estShares = amountNum > 0 ? amountNum / activePrice : 0;
  const estProfit = estShares - amountNum;
  const estReturnPct = amountNum > 0 ? (estProfit / amountNum) * 100 : 0;

  const handlePlaceOrder = async () => {
    if (!selectedEvent || amountNum <= 0) return;
    if (actionType === 'buy' && amountNum > usdcBalance + 1e-6) return;
    setSubmitting(true);
    setOrderReceipt(null);

    const walletStr = publicKey
      ? `${publicKey.toBase58().slice(0, 4)}...${publicKey.toBase58().slice(-4)}`
      : address
        ? `${address.slice(0, 4)}...${address.slice(-4)}`
        : '7pyg...D39J';

    try {
      const res = await fetch('/api/solana/execute', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          address: address ?? publicKey?.toBase58() ?? 'devnet-demo',
          symbol: selectedEvent.symbol,
          marketType: 'prediction',
          side: betSide,
          amountUsdc: amountNum,
          price: activePrice,
        }),
      });
      const json = (await res.json()) as { txHash?: string; explorerUrl?: string };
      const txHash = json.txHash ?? `5Sol${Date.now().toString(36)}`;
      const explorerUrl = json.explorerUrl ?? `https://solscan.io/tx/${txHash}?cluster=devnet`;
      const sideLabel: RecentTrade['sideLabel'] =
        actionType === 'buy'
          ? betSide === 'yes'
            ? 'Buy Yes'
            : 'Buy No'
          : betSide === 'yes'
            ? 'Sell Yes'
            : 'Sell No';

      if (actionType === 'buy') {
        setUsdcBalance((prev) => Math.max(0, prev - amountNum));
        setMyPositions((prev) => {
          const existing = prev.find(
            (p) => p.eventId === selectedEvent.id && p.side === betSide,
          );
          if (existing) {
            const totalShares = existing.shares + estShares;
            const totalCost = existing.costUsdc + amountNum;
            return prev.map((p) =>
              p.id === existing.id
                ? {
                    ...p,
                    shares: totalShares,
                    costUsdc: totalCost,
                    avgPrice: totalCost / totalShares,
                    currentPrice: activePrice,
                    txHash,
                  }
                : p,
            );
          }
          return [
            {
              id: `pos-${selectedEvent.id}-${betSide}-${Date.now()}`,
              eventId: selectedEvent.id,
              symbol: selectedEvent.symbol,
              question: selectedEvent.question,
              side: betSide,
              shares: estShares,
              avgPrice: activePrice,
              costUsdc: amountNum,
              currentPrice: activePrice,
              openedAt: Date.now(),
              txHash,
            },
            ...prev,
          ];
        });
      } else {
        setUsdcBalance((prev) => prev + amountNum);
      }

      setOrderReceipt({
        txHash,
        explorerUrl,
        label: `${actionType.toUpperCase()} ${betSide.toUpperCase()}`,
        shares: estShares,
        payout: estShares,
      });

      setRecentTrades((prev) => [
        {
          id: `live-${Date.now()}`,
          time: 'Just now',
          wallet: walletStr,
          sideLabel,
          isYes: betSide === 'yes',
          priceCents: Math.round(activePrice * 100),
          amountUsdc: amountNum,
          txHash,
        },
        ...prev.slice(0, 7),
      ]);
    } catch {
      // ignore network failure
    } finally {
      setSubmitting(false);
    }
  };

  const handleCashOutPosition = (pos: PredictionPosition) => {
    const proceeds = pos.shares * pos.currentPrice;
    setUsdcBalance((prev) => prev + proceeds);
    setMyPositions((prev) => prev.filter((p) => p.id !== pos.id));
    if (selectedEvent && selectedEvent.id === pos.eventId) {
      setRecentTrades((prev) => [
        {
          id: `sell-${Date.now()}`,
          time: 'Just now',
          wallet: address ? `${address.slice(0, 4)}...${address.slice(-4)}` : '7pyg...D39J',
          sideLabel: pos.side === 'yes' ? 'Sell Yes' : 'Sell No',
          isYes: pos.side === 'yes',
          priceCents: Math.round(pos.currentPrice * 100),
          amountUsdc: Number(proceeds.toFixed(2)),
          txHash: pos.txHash,
        },
        ...prev.slice(0, 7),
      ]);
    }
  };

  return (
    <div className="flex min-h-0 flex-1 flex-col overflow-x-hidden bg-[#F3EFE6] text-[#141413] dark:bg-[#161513] dark:text-[#F2EFE9]">
      {/* ── Top Header & Category Filters ── */}
      <div className="border-b border-[#DDD7C9] bg-[#F3EFE6] py-4 dark:border-[#2A2926] dark:bg-[#161513]">
        <div className="mx-auto max-w-[1600px] px-6">
          <div className="flex flex-col justify-between gap-3 lg:flex-row lg:items-center">
            <div>
              <div className="flex items-center gap-2.5">
                <h1 className="font-serif-display text-2xl font-normal tracking-tight text-[#141413] sm:text-[28px] dark:text-[#F2EFE9]">
                  Solana Prediction Markets
                </h1>
                <span className="inline-flex shrink-0 items-center gap-1.5 whitespace-nowrap rounded-full border border-[#DDD7C9] bg-[#F3EFE6] px-2.5 py-0.5 text-[11px] font-medium text-[#5C5951] dark:border-[#2A2926] dark:bg-[#161513] dark:text-[#A39E93]">
                  <span
                    className={`h-1.5 w-1.5 rounded-full ${
                      isLive ? 'bg-[#1B4D2E] dark:bg-[#4ADE80]' : 'bg-amber-500'
                    }`}
                  />
                  {sourceLabel}
                </span>
              </div>
              <p className="mt-0.5 text-[13px] text-[#6E6A61] dark:text-[#A39E93]">
                100% Solana-native binary markets across Jupiter Predict, Triad &amp; CoinGecko Analyst — settled in SPL USDC.
              </p>
            </div>

            {/* Search + Sort + Saved */}
            <div className="flex shrink-0 flex-wrap items-center gap-2 sm:flex-nowrap">
              <div className="relative min-w-[220px] flex-1 sm:w-64 sm:flex-initial">
                <Search
                  className="pointer-events-none absolute left-3 top-1/2 h-3.5 w-3.5 -translate-y-1/2 text-[#6E6A61] dark:text-[#A39E93]"
                  aria-hidden="true"
                />
                <input
                  type="text"
                  value={query}
                  onChange={(e) => setQuery(e.target.value)}
                  placeholder="Search Solana, Jupiter, CoinGecko, Fed..."
                  className="h-9 w-full rounded-lg border border-[#DDD7C9] bg-[#F3EFE6] pl-8 pr-3 text-[12.5px] text-[#141413] placeholder:text-[#8A857B] focus:border-[#1B4D2E] focus:outline-none dark:border-[#2A2926] dark:bg-[#161513] dark:text-[#F2EFE9] dark:focus:border-[#4ADE80]"
                />
              </div>

              <select
                value={sortBy}
                onChange={(e) => setSortBy(e.target.value as SortMode)}
                aria-label="Sort prediction markets"
                style={{ appearance: 'none', WebkitAppearance: 'none', backgroundImage: 'none' }}
                className="h-9 shrink-0 rounded-lg border border-[#DDD7C9] bg-[#F3EFE6] px-3 text-[12.5px] font-medium text-[#141413] focus:border-[#1B4D2E] focus:outline-none dark:border-[#2A2926] dark:bg-[#161513] dark:text-[#F2EFE9] dark:focus:border-[#4ADE80]"
              >
                {SORT_OPTIONS.map((opt) => (
                  <option key={opt.id} value={opt.id}>
                    {opt.label}
                  </option>
                ))}
              </select>

              <button
                type="button"
                onClick={() => setSavedOnly((v) => !v)}
                className={`inline-flex h-9 shrink-0 items-center gap-1.5 whitespace-nowrap rounded-lg border px-3 text-[12.5px] font-medium transition-colors ${
                  savedOnly
                    ? 'border-[#1B4D2E] bg-[#E2E6DC] font-semibold text-[#1B4D2E] dark:border-[#4ADE80]/60 dark:bg-[#1D2620] dark:text-[#86EFAC]'
                    : 'border-[#DDD7C9] bg-[#F3EFE6] text-[#5C5951] hover:text-[#141413] dark:border-[#2A2926] dark:bg-[#161513] dark:text-[#A39E93] dark:hover:text-[#F2EFE9]'
                }`}
              >
                <Bookmark className="h-3.5 w-3.5" />
                <span className="tabular-nums">Saved ({bookmarks.length})</span>
              </button>
            </div>
          </div>

          {/* Horizontal Category Pills */}
          <div className="mt-3.5 flex items-center gap-1.5 overflow-x-auto pb-1">
            {CATEGORIES.map((cat) => {
              const active = category === cat;
              return (
                <button
                  key={cat}
                  type="button"
                  onClick={() => setCategory(cat)}
                  className={`inline-flex shrink-0 items-center gap-1.5 rounded-full border px-3 py-1 text-[12px] font-medium transition-colors ${
                    active
                      ? 'border-[#1B4D2E] bg-[#E2E6DC] font-semibold text-[#1B4D2E] dark:border-[#4ADE80]/60 dark:bg-[#1D2620] dark:text-[#86EFAC]'
                      : 'border-[#DDD7C9] bg-[#F3EFE6] text-[#5C5951] hover:border-[#141413]/40 hover:text-[#141413] dark:border-[#2A2926] dark:bg-[#161513] dark:text-[#A39E93] dark:hover:text-[#F2EFE9]'
                  }`}
                >
                  {cat === 'Trending' && <Flame className="h-3 w-3" />}
                  <span>{cat}</span>
                </button>
              );
            })}
          </div>
        </div>
      </div>

      {/* ── Event Cards Grid ── */}
      <div className="min-h-0 flex-1 overflow-y-auto py-5">
        <div className="mx-auto max-w-[1600px] px-6">
          {myPositions.length > 0 && (
            <div className="mb-5 rounded-xl border border-[#DDD7C9] bg-[#EBE6DA] p-4 dark:border-[#2A2926] dark:bg-[#1E1D1A]">
              <div className="mb-2.5 flex flex-wrap items-center justify-between gap-2">
                <span className="text-[11.5px] font-bold uppercase tracking-wider text-[#141413] tabular-nums dark:text-[#F2EFE9]">
                  My Positions ({myPositions.length})
                </span>
                <span className="text-[12px] font-semibold text-[#1B4D2E] tabular-nums dark:text-[#4ADE80]">
                  Wallet: {usdcBalance.toLocaleString('en-US', { minimumFractionDigits: 2, maximumFractionDigits: 2 })} USDC
                </span>
              </div>
              <div className="grid grid-cols-1 gap-2.5 md:grid-cols-2 lg:grid-cols-3">
                {myPositions.map((pos) => {
                  const valueUsd = pos.shares * pos.currentPrice;
                  const pnlPct = pos.costUsdc > 0 ? ((valueUsd - pos.costUsdc) / pos.costUsdc) * 100 : 0;
                  return (
                    <div
                      key={pos.id}
                      className="flex items-center justify-between gap-3 rounded-lg border border-[#DDD7C9] bg-[#F3EFE6] px-3 py-2.5 dark:border-[#2A2926] dark:bg-[#161513]"
                    >
                      <div className="min-w-0 flex-1">
                        <div className="flex items-center gap-1.5 whitespace-nowrap text-[12px] font-semibold">
                          <span
                            className={
                              pos.side === 'yes'
                                ? 'text-[#1B4D2E] dark:text-[#4ADE80]'
                                : 'text-[#991B1B] dark:text-[#F87171]'
                            }
                          >
                            {pos.side.toUpperCase()}
                          </span>
                          <span className="whitespace-nowrap text-[#141413] dark:text-[#F2EFE9]">{pos.symbol}</span>
                          <span className="text-[#6E6A61] tabular-nums dark:text-[#A39E93]">
                            · {pos.shares.toFixed(1)} sh @ {Math.round(pos.avgPrice * 100)}¢
                          </span>
                        </div>
                        <div className="mt-0.5 truncate text-[12px] font-medium text-[#6E6A61] tabular-nums dark:text-[#A39E93]">
                          ${valueUsd.toFixed(2)} ({pnlPct >= 0 ? '+' : ''}{pnlPct.toFixed(1)}%)
                        </div>
                      </div>
                      <button
                        type="button"
                        onClick={() => handleCashOutPosition(pos)}
                        className="shrink-0 whitespace-nowrap rounded-md border border-[#1B4D2E]/40 bg-[#1B4D2E]/10 px-2.5 py-1 text-[11.5px] font-semibold text-[#1B4D2E] transition-colors hover:bg-[#1B4D2E] hover:text-[#F3EFE6] dark:border-[#4ADE80]/40 dark:bg-[#4ADE80]/15 dark:text-[#4ADE80] dark:hover:bg-[#4ADE80] dark:hover:text-[#161513]"
                      >
                        Sell / Cash Out
                      </button>
                    </div>
                  );
                })}
              </div>
            </div>
          )}

          {loading ? (
            <div className="grid grid-cols-1 gap-4 md:grid-cols-2 lg:grid-cols-3 2xl:grid-cols-4">
              {Array.from({ length: 8 }).map((_, i) => (
                <div
                  key={i}
                  className="h-56 animate-pulse rounded-xl border border-[#DDD7C9] bg-[#F3EFE6] p-4 dark:border-[#2A2926] dark:bg-[#161513]"
                />
              ))}
            </div>
          ) : filteredEvents.length === 0 ? (
            <div className="flex flex-col items-center justify-center rounded-xl border border-[#DDD7C9] bg-[#F3EFE6] py-16 text-center dark:border-[#2A2926] dark:bg-[#161513]">
              <p className="text-[15px] font-medium text-[#141413] dark:text-[#F2EFE9]">
                No Solana prediction markets match your filter.
              </p>
              <button
                type="button"
                onClick={() => {
                  setQuery('');
                  setCategory('All Markets');
                  setSavedOnly(false);
                }}
                className="mt-3 rounded-lg border border-[#DDD7C9] px-3 py-1.5 text-[12.5px] font-medium hover:border-[#1B4D2E] dark:border-[#2A2926] dark:hover:border-[#4ADE80]"
              >
                Reset filters
              </button>
            </div>
          ) : (
            <div className="grid grid-cols-1 gap-3.5 sm:grid-cols-2 lg:grid-cols-3">
              {filteredEvents.map((ev) => {
                const yesPct = Math.round(ev.yesPrice * 100);
                const noPct = Math.max(1, 100 - yesPct);
                const isBookmarked = bookmarks.includes(ev.id);

                return (
                  <div
                    key={ev.id}
                    onClick={() => openDetail(ev, 'yes')}
                    role="button"
                    tabIndex={0}
                    onKeyDown={(e) => {
                      if (e.key === 'Enter' || e.key === ' ') {
                        e.preventDefault();
                        openDetail(ev, 'yes');
                      }
                    }}
                    className="group flex cursor-pointer flex-col justify-between rounded-xl border border-[#DCD6C8] bg-[#EBE6DA] p-4 transition-colors hover:border-[#1B4D2E] dark:border-[#2A2926] dark:bg-[#1E1D1A] dark:hover:border-[#4ADE80]"
                  >
                    <div>
                      <div className="flex items-start justify-between gap-2.5">
                        <div className="flex min-w-0 items-start gap-2.5">
                          <div className="flex h-9 w-9 shrink-0 items-center justify-center rounded-lg border border-[#DCD6C8] bg-[#F3EFE6] dark:border-[#2A2926] dark:bg-[#161513]">
                            <PredictionMarketIcon event={ev} size={22} />
                          </div>
                          <h2 className="text-[14px] font-semibold leading-snug text-[#141413] group-hover:text-[#1B4D2E] dark:text-[#F2EFE9] dark:group-hover:text-[#4ADE80]">
                            {ev.question}
                          </h2>
                        </div>
                        <span className="inline-flex shrink-0 items-center gap-1 whitespace-nowrap rounded border border-[#DCD6C8] bg-[#F3EFE6] px-1.5 py-0.5 text-[10.5px] font-medium text-[#6E6A61] dark:border-[#2A2926] dark:bg-[#161513] dark:text-[#A39E93]">
                          <ProviderLogo provider={ev.source} size={12} />
                          <span>{ev.source}</span>
                        </span>
                      </div>

                      {ev.spreadBadge && (
                        <div className="mt-2 space-y-1.5">
                          <div className="inline-flex items-center gap-1.5 rounded border border-[#1B4D2E]/30 bg-[#E2E6DC]/70 px-2 py-0.5 font-mono text-[10.5px] font-semibold text-[#1B4D2E] dark:border-[#4ADE80]/30 dark:bg-[#1D2620] dark:text-[#86EFAC]">
                            <span>24H Spread:</span>
                            <span>{ev.spreadBadge}</span>
                          </div>
                          <div className="flex flex-wrap items-center justify-between gap-2 rounded-md border border-[#DDD7C9] bg-[#F3EFE6]/70 px-2.5 py-1.5 text-[10.5px] text-[#525E56] tabular-nums dark:border-[#2A2926] dark:bg-[#161513] dark:text-[#A39E93]">
                            <span>
                              Implied: <strong className="text-[#141A15] dark:text-[#F2EFE9]">{yesPct}% YES / {noPct}% NO</strong>
                            </span>
                            <span>
                              Per $100: <strong className="text-[#127A3E] dark:text-[#4ADE80]">+${(100 / Math.max(0.01, ev.yesPrice) - 100).toFixed(0)} Max</strong> /{' '}
                              <strong className="text-[#C82828] dark:text-[#F87171]">-$100 Loss</strong>
                            </span>
                          </div>
                          <div className="flex items-center justify-between gap-2 text-[10px] text-[#525E56] dark:text-[#A39E93]">
                            <span className="truncate" title={ev.resolutionRules}>
                              Oracle: {ev.oracleSource} · {ev.resolutionRules}
                            </span>
                            <a
                              href="https://www.coingecko.com?utm_source=foldexc&utm_medium=referral"
                              target="_blank"
                              rel="noopener noreferrer"
                              onClick={(e) => e.stopPropagation()}
                              className="shrink-0 font-semibold text-[#127A3E] hover:underline dark:text-[#4ADE80]"
                            >
                              Data powered by CoinGecko
                            </a>
                          </div>
                        </div>
                      )}

                      <div className="mt-3.5">
                        <div className="flex items-baseline justify-between">
                          <div className="flex items-baseline gap-1.5">
                            <span className="text-[19px] font-bold text-[#1B4D2E] tabular-nums dark:text-[#4ADE80]">
                              {yesPct}%
                            </span>
                            <span className="text-[11.5px] font-medium text-[#6E6A61] dark:text-[#A39E93]">
                              Yes
                            </span>
                          </div>
                          <span
                            className={`text-[11.5px] font-semibold tabular-nums ${
                              ev.change24hPct >= 0
                                ? 'text-[#1B4D2E] dark:text-[#4ADE80]'
                                : 'text-[#B91C1C] dark:text-[#F87171]'
                            }`}
                          >
                            {ev.change24hPct >= 0 ? '+' : ''}
                            {ev.change24hPct.toFixed(1)}%
                          </span>
                        </div>
                        <div className="mt-1.5 h-1.5 w-full overflow-hidden rounded-full bg-[#DDD7C9] dark:bg-[#2A2926]">
                          <div
                            className="h-full rounded-full bg-[#1B4D2E] transition-all dark:bg-[#4ADE80]"
                            style={{ width: `${yesPct}%` }}
                          />
                        </div>
                      </div>
                    </div>

                    <div className="mt-3.5">
                      <div className="grid grid-cols-2 gap-2">
                        <button
                          type="button"
                          onClick={(e) => {
                            e.stopPropagation();
                            openDetail(ev, 'yes');
                          }}
                          className="flex h-8 items-center justify-center whitespace-nowrap rounded-lg border border-[#1B4D2E]/25 bg-[#1B4D2E]/10 text-[12.5px] font-semibold text-[#1B4D2E] tabular-nums transition-colors hover:bg-[#1B4D2E] hover:text-[#F3EFE6] dark:border-[#4ADE80]/25 dark:bg-[#4ADE80]/15 dark:text-[#4ADE80] dark:hover:bg-[#4ADE80] dark:hover:text-[#161513]"
                        >
                          Buy Yes {yesPct}¢
                        </button>
                        <button
                          type="button"
                          onClick={(e) => {
                            e.stopPropagation();
                            openDetail(ev, 'no');
                          }}
                          className="flex h-8 items-center justify-center whitespace-nowrap rounded-lg border border-[#B91C1C]/25 bg-[#B91C1C]/10 text-[12.5px] font-semibold text-[#991B1B] tabular-nums transition-colors hover:bg-[#991B1B] hover:text-[#F3EFE6] dark:border-[#F87171]/25 dark:bg-[#F87171]/15 dark:text-[#FCA5A5] dark:hover:bg-[#F87171] dark:hover:text-[#161513]"
                        >
                          Buy No {noPct}¢
                        </button>
                      </div>

                      <div className="mt-3 flex items-center justify-between border-t border-[#DDD7C9] pt-2.5 text-[11px] font-medium text-[#6E6A61] tabular-nums dark:border-[#2A2926] dark:text-[#A39E93]">
                        <div className="flex items-center gap-2.5">
                          <span>{formatCompactUsd(ev.volumeUsd)} USDC</span>
                          <span className="inline-flex items-center gap-1">
                            <Clock className="h-3 w-3" />
                            {ev.endDate}
                          </span>
                        </div>
                        <div className="flex items-center gap-1.5">
                          <button
                            type="button"
                            onClick={(e) => {
                              e.stopPropagation();
                              sendToChat(
                                `Analyze the Solana prediction market "${ev.question}" (${ev.source}, Oracle: ${ev.oracleSource}). Current Yes odds: ${yesPct}¢, Volume: ${formatCompactUsd(ev.volumeUsd)} USDC, Ends: ${ev.endDate}. What on-chain Solana signals support Yes or No?`,
                              );
                            }}
                            title="Ask AI to analyze on-chain Solana signals"
                            className="inline-flex items-center gap-1 rounded px-1.5 py-0.5 text-[10.5px] font-semibold text-[#1B4D2E] hover:bg-[#1B4D2E]/10 dark:text-[#4ADE80] dark:hover:bg-[#4ADE80]/15"
                          >
                            <Sparkles className="h-3 w-3" />
                            <span>Ask AI</span>
                          </button>
                          <button
                            type="button"
                            onClick={(e) => toggleBookmark(ev.id, e)}
                            aria-label="Bookmark market"
                            className={`rounded p-1 hover:bg-[#DDD7C9]/40 dark:hover:bg-[#2A2926] ${
                              isBookmarked ? 'text-[#1B4D2E] dark:text-[#4ADE80]' : ''
                            }`}
                          >
                            <Bookmark className="h-3.5 w-3.5" fill={isBookmarked ? 'currentColor' : 'none'} />
                          </button>
                        </div>
                      </div>
                    </div>
                  </div>
                );
              })}
            </div>
          )}
        </div>
      </div>

      {/* ── Event Detail Terminal Modal (A. Chart + B. Book/Rules + C. Recent Trades + D. SPL USDC Ticket) ── */}
      {selectedEvent && (
        <div
          className="fixed inset-0 z-50 flex items-center justify-center bg-black/45 p-3 backdrop-blur-[1px] sm:p-6"
          onClick={() => setSelectedEvent(null)}
        >
          <div
            role="dialog"
            aria-label={selectedEvent.question}
            onClick={(e) => e.stopPropagation()}
            className="flex max-h-[92vh] w-full max-w-5xl flex-col overflow-hidden rounded-2xl border border-[#DDD7C9] bg-[#F3EFE6] text-[#141413] shadow-2xl dark:border-[#2A2926] dark:bg-[#161513] dark:text-[#F2EFE9]"
          >
            {/* Modal Top Bar */}
            <div className="flex items-start justify-between gap-4 border-b border-[#DDD7C9] px-5 py-4 dark:border-[#2A2926]">
              <div>
                <div className="flex flex-wrap items-center gap-2 font-mono text-[11px] uppercase tracking-wider text-[#6E6A61] dark:text-[#A39E93]">
                  <span className="inline-flex items-center gap-1 rounded border border-[#DDD7C9] px-1.5 py-0.5 text-[#1B4D2E] dark:border-[#2A2926] dark:text-[#4ADE80]">
                    <ProviderLogo provider={selectedEvent.source} size={13} />
                    <span>{selectedEvent.source}</span>
                  </span>
                  <span>{selectedEvent.category}</span>
                  <span>·</span>
                  <span>{selectedEvent.oracleSource}</span>
                  <span>·</span>
                  <span>Ends {selectedEvent.endDate}</span>
                </div>
                <div className="mt-2 flex items-center gap-3">
                  <div className="flex h-9 w-9 shrink-0 items-center justify-center rounded-lg border border-[#DCD6C8] bg-[#EBE6DA] dark:border-[#2A2926] dark:bg-[#1E1D1A]">
                    <PredictionMarketIcon event={selectedEvent} size={22} />
                  </div>
                  <h2 className="font-serif-display text-xl font-normal leading-snug text-[#141413] sm:text-2xl dark:text-[#F2EFE9]">
                    {selectedEvent.question}
                  </h2>
                </div>
              </div>
              <button
                type="button"
                onClick={() => setSelectedEvent(null)}
                aria-label="Close market detail"
                className="rounded-lg border border-[#DDD7C9] p-1.5 text-[#6E6A61] hover:text-[#141413] dark:border-[#2A2926] dark:text-[#A39E93] dark:hover:text-[#F2EFE9]"
              >
                <X className="h-4 w-4" />
              </button>
            </div>

            {/* Modal Body: Left (Chart + Orderbook/Rules + Recent Trades) & Right (Trade Ticket) */}
            <div className="grid min-h-0 flex-1 grid-cols-1 overflow-y-auto lg:grid-cols-12">
              {/* Left 8 Columns */}
              <div className="space-y-4 border-b border-[#DDD7C9] p-5 lg:col-span-8 lg:border-b-0 lg:border-r dark:border-[#2A2926]">
                {/* A. Interactive Yes / No Probability Chart */}
                <div className="rounded-xl border border-[#DDD7C9] bg-[#F3EFE6] p-4 dark:border-[#2A2926] dark:bg-[#161513]">
                  <div className="flex flex-wrap items-center justify-between gap-2">
                    <div className="flex flex-wrap items-center gap-3">
                      <button
                        type="button"
                        onClick={() => setShowYesLine((v) => !v)}
                        className={`inline-flex items-center gap-1.5 rounded-md border px-2 py-0.5 font-mono text-[12px] font-semibold transition-opacity ${
                          showYesLine ? 'opacity-100' : 'opacity-40'
                        } border-[#1B4D2E]/30 text-[#1B4D2E] dark:border-[#4ADE80]/30 dark:text-[#4ADE80]`}
                      >
                        <span className="h-2 w-2 rounded-full bg-[#1B4D2E] dark:bg-[#4ADE80]" />
                        Yes {activePoint.yes.toFixed(1)}%
                      </button>
                      <button
                        type="button"
                        onClick={() => setShowNoLine((v) => !v)}
                        className={`inline-flex items-center gap-1.5 rounded-md border px-2 py-0.5 font-mono text-[12px] font-semibold transition-opacity ${
                          showNoLine ? 'opacity-100' : 'opacity-40'
                        } border-[#B91C1C]/30 text-[#991B1B] dark:border-[#F87171]/30 dark:text-[#FCA5A5]`}
                      >
                        <span className="h-2 w-2 rounded-full bg-[#B91C1C] dark:bg-[#F87171]" />
                        No {activePoint.no.toFixed(1)}%
                      </button>
                      <span className="font-mono text-[11px] text-[#6E6A61] dark:text-[#A39E93]">
                        {activePoint.label} · {formatCompactUsd(selectedEvent.volumeUsd)} Vol.
                      </span>
                    </div>

                    {/* Timeframe Switcher */}
                    <div className="flex items-center gap-1">
                      {TIMEFRAMES.map((tf) => (
                        <button
                          key={tf}
                          type="button"
                          onClick={() => setTimeframe(tf)}
                          className={`rounded px-2 py-0.5 font-mono text-[11px] font-medium transition-colors ${
                            timeframe === tf
                              ? 'bg-[#1B4D2E] text-[#F3EFE6] dark:bg-[#4ADE80] dark:text-[#161513]'
                              : 'text-[#6E6A61] hover:text-[#141413] dark:text-[#A39E93] dark:hover:text-[#F2EFE9]'
                          }`}
                        >
                          {tf}
                        </button>
                      ))}
                    </div>
                  </div>

                  {/* Interactive SVG Chart with Crosshair */}
                  <div
                    className="relative mt-3 h-40 w-full select-none"
                    onMouseLeave={() => setHoverIdx(null)}
                    onMouseMove={(e) => {
                      const rect = e.currentTarget.getBoundingClientRect();
                      const ratio = Math.max(0, Math.min(1, (e.clientX - rect.left) / rect.width));
                      setHoverIdx(Math.round(ratio * (chartSeries.length - 1)));
                    }}
                  >
                    <svg
                      width="100%"
                      height="100%"
                      viewBox="0 0 600 140"
                      preserveAspectRatio="none"
                      className="block h-full w-full overflow-visible"
                    >
                      {[25, 50, 75].map((pct) => {
                        const y = 132 - (pct / 100) * 124;
                        return (
                          <g key={pct}>
                            <line
                              x1="0"
                              y1={y}
                              x2="600"
                              y2={y}
                              stroke="currentColor"
                              strokeOpacity="0.12"
                              strokeDasharray="3 3"
                            />
                            <text
                              x="4"
                              y={y - 3}
                              fontSize="9"
                              fill="currentColor"
                              opacity="0.45"
                              fontFamily="monospace"
                            >
                              {pct}%
                            </text>
                          </g>
                        );
                      })}

                      {showNoLine && chartSeries.length > 1 && (
                        <polyline
                          fill="none"
                          stroke="currentColor"
                          className="text-[#B91C1C] dark:text-[#F87171]"
                          strokeWidth="1.8"
                          strokeOpacity="0.75"
                          points={chartSeries
                            .map((pt, i) => {
                              const x = (i / (chartSeries.length - 1)) * 600;
                              const y = 132 - (pt.no / 100) * 124;
                              return `${x.toFixed(1)},${y.toFixed(1)}`;
                            })
                            .join(' ')}
                        />
                      )}

                      {showYesLine && chartSeries.length > 1 && (
                        <polyline
                          fill="none"
                          stroke="currentColor"
                          className="text-[#1B4D2E] dark:text-[#4ADE80]"
                          strokeWidth="2.4"
                          points={chartSeries
                            .map((pt, i) => {
                              const x = (i / (chartSeries.length - 1)) * 600;
                              const y = 132 - (pt.yes / 100) * 124;
                              return `${x.toFixed(1)},${y.toFixed(1)}`;
                            })
                            .join(' ')}
                        />
                      )}

                      {hoverIdx !== null && chartSeries[hoverIdx] && (
                        <g>
                          <line
                            x1={(hoverIdx / (chartSeries.length - 1)) * 600}
                            y1="4"
                            x2={(hoverIdx / (chartSeries.length - 1)) * 600}
                            y2="136"
                            stroke="currentColor"
                            strokeOpacity="0.35"
                          />
                          {showYesLine && (
                            <circle
                              cx={(hoverIdx / (chartSeries.length - 1)) * 600}
                              cy={132 - (chartSeries[hoverIdx].yes / 100) * 124}
                              r="4"
                              className="fill-[#1B4D2E] dark:fill-[#4ADE80]"
                            />
                          )}
                          {showNoLine && (
                            <circle
                              cx={(hoverIdx / (chartSeries.length - 1)) * 600}
                              cy={132 - (chartSeries[hoverIdx].no / 100) * 124}
                              r="3.5"
                              className="fill-[#B91C1C] dark:fill-[#F87171]"
                            />
                          )}
                        </g>
                      )}
                    </svg>
                    {hoverIdx !== null && chartSeries[hoverIdx] && (
                      <div className="pointer-events-none absolute left-2 top-1.5 rounded border border-[#DDD7C9] bg-[#F3EFE6]/95 px-2 py-0.5 font-mono text-[10.5px] font-semibold tabular-nums text-[#141413] shadow-sm dark:border-[#2A2926] dark:bg-[#161513]/95 dark:text-[#F2EFE9]">
                        {chartSeries[hoverIdx].label} · YES {chartSeries[hoverIdx].yes.toFixed(1)}% · NO{' '}
                        {chartSeries[hoverIdx].no.toFixed(1)}%
                      </div>
                    )}
                  </div>
                </div>

                {/* B. Orderbook & Resolution Rules Tabs */}
                <div className="rounded-xl border border-[#DDD7C9] bg-[#F3EFE6] p-4 dark:border-[#2A2926] dark:bg-[#161513]">
                  <div className="flex items-center gap-4 border-b border-[#DDD7C9] pb-2 dark:border-[#2A2926]">
                    <button
                      type="button"
                      onClick={() => setBookTab('orderbook')}
                      className={`font-mono text-[12px] font-semibold ${
                        bookTab === 'orderbook'
                          ? 'text-[#1B4D2E] underline underline-offset-8 dark:text-[#4ADE80]'
                          : 'text-[#6E6A61] dark:text-[#A39E93]'
                      }`}
                    >
                      Yes / No Orderbook
                    </button>
                    <button
                      type="button"
                      onClick={() => setBookTab('rules')}
                      className={`font-mono text-[12px] font-semibold ${
                        bookTab === 'rules'
                          ? 'text-[#1B4D2E] underline underline-offset-8 dark:text-[#4ADE80]'
                          : 'text-[#6E6A61] dark:text-[#A39E93]'
                      }`}
                    >
                      Resolution Rules (Pyth Oracle)
                    </button>
                  </div>

                  {bookTab === 'orderbook' ? (
                    <div className="mt-3 grid grid-cols-1 gap-4 sm:grid-cols-2 font-mono text-[11.5px]">
                      <div>
                        <div className="mb-1.5 flex justify-between text-[10.5px] uppercase text-[#1B4D2E] dark:text-[#4ADE80]">
                          <span>YES BIDS / ASKS</span>
                          <span>LIQUIDITY (USDC)</span>
                        </div>
                        {[0, 1, 2, 3].map((off) => {
                          const p = Math.max(1, Math.round(selectedEvent.yesPrice * 100) - off);
                          const liq = Math.round((selectedEvent.liquidityUsd / 140) * (1 + off * 0.45));
                          return (
                            <div key={off} className="flex justify-between py-0.5">
                              <span className="text-[#1B4D2E] dark:text-[#4ADE80]">{p}¢</span>
                              <span>${liq.toLocaleString()}</span>
                            </div>
                          );
                        })}
                      </div>
                      <div>
                        <div className="mb-1.5 flex justify-between text-[10.5px] uppercase text-[#991B1B] dark:text-[#FCA5A5]">
                          <span>NO BIDS / ASKS</span>
                          <span>LIQUIDITY (USDC)</span>
                        </div>
                        {[0, 1, 2, 3].map((off) => {
                          const p = Math.max(1, Math.round(selectedEvent.noPrice * 100) - off);
                          const liq = Math.round((selectedEvent.liquidityUsd / 150) * (1 + off * 0.4));
                          return (
                            <div key={off} className="flex justify-between py-0.5">
                              <span className="text-[#991B1B] dark:text-[#FCA5A5]">{p}¢</span>
                              <span>${liq.toLocaleString()}</span>
                            </div>
                          );
                        })}
                      </div>
                    </div>
                  ) : (
                    <div className="mt-3 space-y-2 text-[12.5px] leading-relaxed text-[#5C5951] dark:text-[#A39E93]">
                      <p>{selectedEvent.resolutionRules}</p>
                      <div className="font-mono text-[11px] text-[#1B4D2E] dark:text-[#4ADE80]">
                        Oracle: {selectedEvent.oracleSource} · Settlement: SPL USDC ({selectedEvent.source})
                      </div>
                    </div>
                  )}
                </div>

                {/* C. Recent Yes/No Trades Table */}
                <div className="rounded-xl border border-[#DDD7C9] bg-[#F3EFE6] p-4 dark:border-[#2A2926] dark:bg-[#161513]">
                  <div className="mb-2.5 flex items-center justify-between">
                    <span className="font-mono text-[11.5px] font-semibold uppercase tracking-wider text-[#6E6A61] dark:text-[#A39E93]">
                      Recent Yes / No Trades
                    </span>
                    <span className="inline-flex items-center gap-1 font-mono text-[10.5px] text-[#1B4D2E] dark:text-[#4ADE80]">
                      <TrendingUp className="h-3 w-3" />
                      Solana Live Tape
                    </span>
                  </div>
                  <div className="overflow-x-auto">
                    <table className="w-full text-left font-mono text-[11.5px]">
                      <thead>
                        <tr className="border-b border-[#DDD7C9] text-[10.5px] uppercase text-[#6E6A61] dark:border-[#2A2926] dark:text-[#A39E93]">
                          <th className="py-1.5 pr-3">Time</th>
                          <th className="py-1.5 pr-3">Wallet</th>
                          <th className="py-1.5 pr-3">Side</th>
                          <th className="py-1.5 pr-3">Price</th>
                          <th className="py-1.5 pr-3">Amount</th>
                          <th className="py-1.5 text-right">Tx</th>
                        </tr>
                      </thead>
                      <tbody>
                        {recentTrades.map((t) => (
                          <tr
                            key={t.id}
                            className="border-b border-[#DDD7C9]/60 last:border-0 dark:border-[#2A2926]/60"
                          >
                            <td className="py-1.5 pr-3 text-[#6E6A61] dark:text-[#A39E93]">{t.time}</td>
                            <td className="py-1.5 pr-3">{t.wallet}</td>
                            <td
                              className={`py-1.5 pr-3 font-semibold ${
                                t.isYes
                                  ? 'text-[#1B4D2E] dark:text-[#4ADE80]'
                                  : 'text-[#991B1B] dark:text-[#FCA5A5]'
                              }`}
                            >
                              {t.sideLabel}
                            </td>
                            <td className="py-1.5 pr-3">{t.priceCents}¢</td>
                            <td className="py-1.5 pr-3">${t.amountUsdc.toLocaleString()} USDC</td>
                            <td className="py-1.5 text-right">
                              <a
                                href={`https://solscan.io/tx/${t.txHash}?cluster=devnet`}
                                target="_blank"
                                rel="noopener noreferrer"
                                className="inline-flex items-center gap-0.5 text-[#1B4D2E] hover:underline dark:text-[#4ADE80]"
                              >
                                Solscan <ExternalLink className="h-2.5 w-2.5" />
                              </a>
                            </td>
                          </tr>
                        ))}
                      </tbody>
                    </table>
                  </div>
                </div>
              </div>

              {/* D. Right 4 Columns: Quick Trade Ticket (SPL USDC) */}
              <div className="p-5 lg:col-span-4">
                <div className="rounded-xl border border-[#DDD7C9] bg-[#F3EFE6] p-4 dark:border-[#2A2926] dark:bg-[#161513]">
                  <div className="flex items-center justify-between border-b border-[#DDD7C9] pb-2.5 dark:border-[#2A2926]">
                    <div className="flex gap-3">
                      {(['buy', 'sell'] as const).map((act) => (
                        <button
                          key={act}
                          type="button"
                          onClick={() => setActionType(act)}
                          className={`font-mono text-[12px] font-semibold uppercase ${
                            actionType === act
                              ? 'text-[#141413] underline underline-offset-8 dark:text-[#F2EFE9]'
                              : 'text-[#6E6A61] dark:text-[#A39E93]'
                          }`}
                        >
                          {act}
                        </button>
                      ))}
                    </div>
                    <span className="font-mono text-[10.5px] text-[#1B4D2E] dark:text-[#4ADE80]">
                      SPL USDC
                    </span>
                  </div>

                  <div className="mt-3 grid grid-cols-2 gap-2">
                    <button
                      type="button"
                      onClick={() => setBetSide('yes')}
                      className={`h-9 rounded-lg border font-mono text-[12.5px] font-semibold transition-colors ${
                        betSide === 'yes'
                          ? 'border-[#1B4D2E] bg-[#1B4D2E] text-[#F3EFE6] dark:border-[#4ADE80] dark:bg-[#4ADE80] dark:text-[#161513]'
                          : 'border-[#DDD7C9] text-[#5C5951] dark:border-[#2A2926] dark:text-[#A39E93]'
                      }`}
                    >
                      Yes {Math.round(selectedEvent.yesPrice * 100)}¢
                    </button>
                    <button
                      type="button"
                      onClick={() => setBetSide('no')}
                      className={`h-9 rounded-lg border font-mono text-[12.5px] font-semibold transition-colors ${
                        betSide === 'no'
                          ? 'border-[#991B1B] bg-[#991B1B] text-[#F3EFE6] dark:border-[#F87171] dark:bg-[#F87171] dark:text-[#161513]'
                          : 'border-[#DDD7C9] text-[#5C5951] dark:border-[#2A2926] dark:text-[#A39E93]'
                      }`}
                    >
                      No {Math.round(selectedEvent.noPrice * 100)}¢
                    </button>
                  </div>

                  <div className="mt-3.5">
                    <div className="flex items-center justify-between font-mono text-[11px] text-[#6E6A61] dark:text-[#A39E93]">
                      <label className="uppercase tracking-wider">Amount (Solana USDC)</label>
                      <span className="tabular-nums">
                        Balance{' '}
                        <strong className="text-[#141413] dark:text-[#F2EFE9]">
                          {usdcBalance.toLocaleString('en-US', {
                            minimumFractionDigits: 2,
                            maximumFractionDigits: 2,
                          })}{' '}
                          USDC
                        </strong>
                      </span>
                    </div>
                    <input
                      type="number"
                      min="1"
                      step="1"
                      value={betAmount}
                      onChange={(e) => setBetAmount(e.target.value)}
                      className="mt-1 h-10 w-full rounded-lg border border-[#DDD7C9] bg-[#F3EFE6] px-3 font-mono text-[14px] font-semibold text-[#141413] focus:border-[#1B4D2E] focus:outline-none dark:border-[#2A2926] dark:bg-[#161513] dark:text-[#F2EFE9] dark:focus:border-[#4ADE80]"
                    />
                    <div className="mt-2 flex gap-1.5">
                      {['10', '50', '100', '500'].map((amt) => (
                        <button
                          key={amt}
                          type="button"
                          onClick={() => setBetAmount(amt)}
                          className="flex-1 rounded border border-[#DDD7C9] py-1 font-mono text-[11px] text-[#5C5951] hover:border-[#1B4D2E] hover:text-[#141413] dark:border-[#2A2926] dark:text-[#A39E93] dark:hover:border-[#4ADE80] dark:hover:text-[#F2EFE9]"
                        >
                          ${amt}
                        </button>
                      ))}
                      <button
                        type="button"
                        onClick={() => setBetAmount(String(Math.floor(usdcBalance * 100) / 100))}
                        className="flex-1 rounded border border-[#DDD7C9] py-1 font-mono text-[11px] font-semibold text-[#1B4D2E] hover:border-[#1B4D2E] dark:border-[#2A2926] dark:text-[#4ADE80] dark:hover:border-[#4ADE80]"
                      >
                        Max
                      </button>
                    </div>
                    {actionType === 'buy' && amountNum > usdcBalance + 1e-6 && (
                      <p className="mt-1.5 font-mono text-[10.5px] text-[#991B1B] dark:text-[#F87171]">
                        Insufficient USDC balance ({usdcBalance.toFixed(2)} USDC available).
                      </p>
                    )}
                  </div>

                  <div className="mt-4 space-y-1.5 border-t border-[#DDD7C9] pt-3 font-mono text-[12px] dark:border-[#2A2926]">
                    <div className="flex justify-between">
                      <span className="text-[#6E6A61] dark:text-[#A39E93]">Avg. Price</span>
                      <span>{Math.round(activePrice * 100)}¢</span>
                    </div>
                    <div className="flex justify-between">
                      <span className="text-[#6E6A61] dark:text-[#A39E93]">Est. Shares</span>
                      <span>{estShares.toFixed(2)}</span>
                    </div>
                    <div className="flex justify-between font-semibold text-[#1B4D2E] dark:text-[#4ADE80]">
                      <span>Potential Return</span>
                      <span>
                        ${estShares.toFixed(2)} (+{estReturnPct.toFixed(0)}%)
                      </span>
                    </div>
                  </div>

                  <button
                    type="button"
                    disabled={
                      submitting ||
                      amountNum <= 0 ||
                      (actionType === 'buy' && amountNum > usdcBalance + 1e-6)
                    }
                    onClick={handlePlaceOrder}
                    className="mt-4 flex h-10 w-full items-center justify-center rounded-lg bg-[#1B4D2E] font-mono text-[12.5px] font-semibold text-[#F3EFE6] transition-opacity hover:opacity-90 disabled:opacity-50 dark:bg-[#4ADE80] dark:text-[#161513]"
                  >
                    {submitting
                      ? 'Settling on Solana...'
                      : `${actionType === 'buy' ? 'Buy' : 'Sell'} ${betSide.toUpperCase()} · $${amountNum.toFixed(0)} USDC`}
                  </button>

                  {orderReceipt && (
                    <div className="mt-3 rounded-lg border border-[#1B4D2E]/40 bg-[#1B4D2E]/10 p-2.5 font-mono text-[11px] text-[#1B4D2E] dark:border-[#4ADE80]/40 dark:bg-[#4ADE80]/15 dark:text-[#4ADE80]">
                      <div className="flex items-center justify-between font-semibold">
                        <span className="inline-flex items-center gap-1">
                          <Check className="h-3.5 w-3.5" />
                          Order Settled ({orderReceipt.label})
                        </span>
                        <a
                          href={orderReceipt.explorerUrl}
                          target="_blank"
                          rel="noopener noreferrer"
                          className="inline-flex items-center gap-1 underline"
                        >
                          Solscan <ExternalLink className="h-3 w-3" />
                        </a>
                      </div>
                      <div className="mt-1 opacity-90">
                        {orderReceipt.shares.toFixed(2)} shares · Max Return ${orderReceipt.payout.toFixed(2)}
                      </div>
                    </div>
                  )}
                </div>
              </div>
            </div>
          </div>
        </div>
      )}
    </div>
  );
}
