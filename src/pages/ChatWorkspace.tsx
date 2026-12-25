import { useEffect, useRef, useState } from 'react';
import { useLocation, useNavigate } from 'react-router-dom';
import { ArrowUpRight, ExternalLink, FileText, Newspaper, Radar, ShieldCheck, StickyNote, Wallet, Zap } from 'lucide-react';
import { PublicKey, SystemProgram, Transaction, TransactionInstruction } from '@solana/web3.js';
import { useWalletModal } from '@solana/wallet-adapter-react-ui';
import { Composer } from '../components/Composer';
import { ChatSidebar } from '../components/ChatSidebar';
import { RouteBadge } from '../components/RouteBadge';
import { FoldexcMascot } from '../components/FoldexcMascot';
import { ChatMarkdown } from '../components/ChatMarkdown';
import { CoinLogo } from '../components/CoinLogo';
import { useWorkspace } from '../context/WorkspaceProvider';
import { useMarketData } from '../context/MarketDataProvider';
import { useFoldexcWallet } from '../context/WalletProvider';
import { useBalance } from '../context/BalanceProvider';
import { useChatSession } from '../context/ChatSessionProvider';

interface AlphaHunterPayload {
  apiTier: string;
  scannedPools: number;
  spikesDetected: number;
  walletBalanceUsdc?: number;
  txSignature?: string;
  solscanUrl?: string;
  verificationMode?: 'onchain-devnet-x402' | 'devnet-sandbox-simulation';
  x402Payment: {
    protocol: string;
    amountUsdc: number;
    receiptId: string;
    unlockedEndpoints: string[];
  };
  topPick: {
    poolAddress: string;
    symbol: string;
    quoteSymbol: string;
    baseMint: string;
    dexId: string;
    priceUsd: number;
    priceChange1h: number;
    volume24hUsd: number;
    liquidityUsd: number;
    volumeToLiquidity: number;
    buyPressurePct: number;
    convictionScore: number;
    convictionGrade: string;
    ohlcvBarsUnlocked: number;
    rugCheck: { score: number | null; riskLevel: string };
    rationale: string;
  };
}

export default function ChatWorkspace() {
  const navigate = useNavigate();
  const location = useLocation();
  const consumedQueryRef = useRef<string | null>(null);
  const { setVisible: openWalletModal } = useWalletModal();
  const { bySymbol } = useMarketData();
  const { handoffPrompt, clearHandoff, pushRecent, tokenModalSymbol, sendToTrade } = useWorkspace();
  const { address, state, demo, signAndSend, connection, connectDemo } = useFoldexcWallet();
  const { balance, refresh: refreshBalance } = useBalance();
  const [hunterBusy, setHunterBusy] = useState(false);
  const [hunterStatus, setHunterStatus] = useState<string | null>(null);
  const [hunterResult, setHunterResult] = useState<AlphaHunterPayload | null>(null);
  const [hunterError, setHunterError] = useState<string | null>(null);
  const [hunterAssetPref, setHunterAssetPref] = useState<'auto' | 'USDC' | 'SOL'>('auto');

  const isRealWalletConnected = state === 'connected' && !demo && Boolean(address);
  const devnetUsdc = balance?.usdc ?? 0;
  const devnetSol = balance?.holdings?.SOL ?? 0;
  const resolvedHunterAsset: 'USDC' | 'SOL' =
    hunterAssetPref !== 'auto'
      ? hunterAssetPref
      : devnetUsdc >= 0.005
        ? 'USDC'
        : devnetSol >= 0.0001
          ? 'SOL'
          : 'USDC';

  const runSandboxAlphaHunter = async () => {
    setHunterBusy(true);
    setHunterStatus('Running Demo Alpha Hunter…');
    setHunterError(null);
    try {
      const res = await fetch('/api/coingecko/hunter', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ wallet: address }),
      });
      if (!res.ok) throw new Error(`HTTP ${res.status}`);
      const json = (await res.json()) as AlphaHunterPayload;
      setHunterResult({ ...json, verificationMode: 'devnet-sandbox-simulation' });
      void refreshBalance();
    } catch (err) {
      setHunterError(err instanceof Error ? err.message : 'Alpha Hunter scan failed');
    } finally {
      setHunterBusy(false);
      setHunterStatus(null);
    }
  };

  const runOnChainAlphaHunter = async () => {
    if (!address) {
      openWalletModal(true);
      return;
    }
    setHunterBusy(true);
    setHunterError(null);
    try {
      setHunterStatus('Requesting HTTP 402 payment challenge…');
      const challengeRes = await fetch('/api/x402/alpha-hunter', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ wallet: address }),
      });

      if (challengeRes.status !== 402) {
        if (!challengeRes.ok) throw new Error(`HTTP ${challengeRes.status}`);
        const json = (await challengeRes.json()) as AlphaHunterPayload;
        setHunterResult(json);
        return;
      }

      const challenge = (await challengeRes.json()) as {
        mint: string;
        amount: string;
        solAmountLamports?: string;
        recipient: string;
        decimals?: number;
        accepts?: Array<{
          asset?: 'USDC' | 'SOL';
          mint?: string;
          amount?: string;
          decimals?: number;
          recipient?: string;
        }>;
      };

      const ownerPk = new PublicKey(address);
      const recipientPk = new PublicKey(challenge.recipient);
      const { blockhash, lastValidBlockHeight } = await connection.getLatestBlockhash('confirmed');
      const tx = new Transaction({ feePayer: ownerPk, recentBlockhash: blockhash });

      if (resolvedHunterAsset === 'SOL') {
        const solOffer = challenge.accepts?.find((a) => a.asset === 'SOL');
        const lamports = Number(solOffer?.amount || challenge.solAmountLamports || '100000');
        tx.add(
          SystemProgram.transfer({
            fromPubkey: ownerPk,
            toPubkey: recipientPk,
            lamports,
          }),
        );
        setHunterStatus('Approve 0.0001 SOL transfer in wallet…');
      } else {
        const TOKEN_PROGRAM_ID = new PublicKey('TokenkegQfeZyiNwAJbNbGKPFXCWuBvf9Ss623VQ5DA');
        const ASSOCIATED_TOKEN_PROGRAM_ID = new PublicKey('ATokenGPvbdGVxr1b2hvZbsiqW5xWH25efTNsLJA8knL');
        const usdcOffer = challenge.accepts?.find((a) => a.asset === 'USDC');
        const mintPk = new PublicKey(usdcOffer?.mint || challenge.mint);

        const findAta = (owner: PublicKey) =>
          PublicKey.findProgramAddressSync(
            [owner.toBuffer(), TOKEN_PROGRAM_ID.toBuffer(), mintPk.toBuffer()],
            ASSOCIATED_TOKEN_PROGRAM_ID,
          )[0];

        const sourceAta = findAta(ownerPk);
        const destAta = findAta(recipientPk);

        const createAtaIx = new TransactionInstruction({
          programId: ASSOCIATED_TOKEN_PROGRAM_ID,
          keys: [
            { pubkey: ownerPk, isSigner: true, isWritable: true },
            { pubkey: destAta, isSigner: false, isWritable: true },
            { pubkey: recipientPk, isSigner: false, isWritable: false },
            { pubkey: mintPk, isSigner: false, isWritable: false },
            { pubkey: SystemProgram.programId, isSigner: false, isWritable: false },
            { pubkey: TOKEN_PROGRAM_ID, isSigner: false, isWritable: false },
          ],
          data: Buffer.from([1]),
        });

        const transferData = new Uint8Array(10);
        transferData[0] = 12;
        const view = new DataView(transferData.buffer);
        view.setBigUint64(1, BigInt(usdcOffer?.amount || challenge.amount || '5000'), true);
        transferData[9] = usdcOffer?.decimals ?? challenge.decimals ?? 6;

        const transferIx = new TransactionInstruction({
          programId: TOKEN_PROGRAM_ID,
          keys: [
            { pubkey: sourceAta, isSigner: false, isWritable: true },
            { pubkey: mintPk, isSigner: false, isWritable: false },
            { pubkey: destAta, isSigner: false, isWritable: true },
            { pubkey: ownerPk, isSigner: true, isWritable: false },
          ],
          data: Buffer.from(transferData),
        });

        tx.add(createAtaIx, transferIx);
        setHunterStatus('Approve 0.005 USDC transfer in wallet…');
      }

      const txSignature = await signAndSend(tx);
      setHunterStatus('Confirming transaction on Solana…');
      await connection.confirmTransaction(
        { signature: txSignature, blockhash, lastValidBlockHeight },
        'confirmed',
      );
      await new Promise((resolve) => setTimeout(resolve, 1_500));

      setHunterStatus('Verifying X-PAYMENT proof & unlocking CoinGecko Alpha…');
      const unlockRes = await fetch('/api/x402/alpha-hunter', {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          'X-PAYMENT': txSignature,
        },
        body: JSON.stringify({ wallet: address, txSignature }),
      });

      if (!unlockRes.ok) {
        const errJson = (await unlockRes.json().catch(() => null)) as { message?: string } | null;
        throw new Error(errJson?.message || `HTTP ${unlockRes.status}`);
      }

      const unlocked = (await unlockRes.json()) as AlphaHunterPayload;
      setHunterResult(unlocked);
      void refreshBalance();
    } catch (err) {
      const msg = err instanceof Error ? err.message : 'On-chain x402 payment failed';
      setHunterError(
        /devnet/i.test(msg)
          ? msg
          : `${msg} — Ensure your Solana wallet has sufficient balance and approved the transaction.`,
      );
    } finally {
      setHunterBusy(false);
      setHunterStatus(null);
    }
  };
  const {
    messages,
    sessions,
    activeSessionId,
    busy,
    send,
    stop,
    reset,
    preferredProvider,
    setPreferredProvider,
    routeCategory,
    setRouteCategory,
  } = useChatSession();

  useEffect(() => {
    if (tokenModalSymbol) {
      const sym = tokenModalSymbol.toUpperCase();
      const px = bySymbol.get(sym)?.price ?? 0;
      document.title =
        px > 0
          ? `${sym} ($${px >= 1 ? px.toFixed(2) : px.toPrecision(4)}) · AI Chat · FOLDEXC`
          : `${sym} · AI Chat · FOLDEXC`;
      return;
    }
    const active = activeSessionId
      ? sessions.find((s) => s.id === activeSessionId)
      : undefined;
    const title = active?.title?.trim();
    document.title =
      title && active && active.messages.length > 0
        ? `${title} · FOLDEXC`
        : 'AI Chat · FOLDEXC';
  }, [activeSessionId, sessions, tokenModalSymbol, bySymbol]);
  const [input, setInput] = useState('');
  const [openMatrixTick, setOpenMatrixTick] = useState(0);
  const [openPresetsTick, setOpenPresetsTick] = useState(0);
  const scrollRef = useRef<HTMLDivElement>(null);

  /* ── Incoming prompt via URL query (?q=...) from foldexc.xyz/skills ── */
  useEffect(() => {
    const params = new URLSearchParams(location.search);
    const q = (params.get('q') ?? params.get('prompt') ?? '').trim();
    if (!q || consumedQueryRef.current === q) return;
    consumedQueryRef.current = q;
    pushRecent(q);
    void send(q);
    navigate(location.pathname, { replace: true });
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [location.search, location.pathname]);

  /* ── Incoming prompt from another workspace ──────────────────── */
  useEffect(() => {
    if (handoffPrompt === null) return;
    if (handoffPrompt.trim()) {
      // The handoff is a complete request, so it runs on arrival —
      // "Ask AI" on a news row should not need a second click.
      pushRecent(handoffPrompt);
      void send(handoffPrompt);
    } else {
      // Empty string = "New chat" — clear the transcript.
      reset();
    }
    clearHandoff();
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [handoffPrompt, clearHandoff]);

  /* ── Keep the transcript pinned to the bottom ─────────────────── */
  useEffect(() => {
    const el = scrollRef.current;
    if (!el) return;
    el.scrollTop = el.scrollHeight;
  }, [messages]);

  const empty = messages.length === 0;
  void state;

  return (
    <div className="flex min-h-0 flex-1 overflow-hidden bg-[#F3EFE6] dark:bg-[#161513]">
      <ChatSidebar
        onOpenDirectory={() => setOpenMatrixTick((t) => t + 1)}
        onOpenPresets={() => setOpenPresetsTick((t) => t + 1)}
      />

      <div className="flex min-w-0 min-h-0 flex-1 flex-col bg-[#F3EFE6] dark:bg-[#161513]">
        {/* ── Transcript ─────────────────────────────────────────── */}
        <div ref={scrollRef} className="min-h-0 flex-1 overflow-y-auto">
          {empty ? (
            /* ── Empty state: Warm Paper Editorial centerpiece ─────── */
            <div className="mx-auto flex min-h-full max-w-[740px] flex-col items-center justify-center px-4 py-12">
              <h1 className="font-landing-display text-center text-[36px] font-normal leading-[1.12] text-[var(--text-primary)] sm:text-[44px]">
                Ask anything on <strong className="font-normal text-[#1B4D2E] dark:text-[#4ADE80]">Solana.</strong>
              </h1>

              {/* Rounded editorial composer */}
              <div className="mt-7 w-full">
                <Composer
                  value={input}
                  onChange={setInput}
                  onSubmit={(atts) => {
                    const prompt = input.trim();
                    if (!prompt && (!atts || atts.length === 0)) return;
                    setInput('');
                    if (prompt) pushRecent(prompt);
                    void send(prompt, atts);
                  }}
                  busy={busy}
                  onStop={stop}
                  providerPin={preferredProvider}
                  onProviderPinChange={setPreferredProvider}
                  routeCategory={routeCategory}
                  onRouteCategoryChange={setRouteCategory}
                  openMatrixTick={openMatrixTick}
                  openPresetsTick={openPresetsTick}
                />
              </div>

              {/* Editorial underlined sub-links */}
              <div className="mt-4 flex flex-wrap items-center justify-center gap-x-2.5 gap-y-1 text-[12.5px] text-[#6E6B63] dark:text-[#9A968E]">
                <button
                  type="button"
                  onClick={() => setOpenMatrixTick((t) => t + 1)}
                  className="cursor-pointer underline decoration-[#BDB6A5] underline-offset-4 transition-colors hover:text-[#181816] hover:decoration-[#181816] dark:decoration-[#4A4842] dark:hover:text-[#F2EFE9] dark:hover:decoration-[#F2EFE9]"
                >
                  12 read-only MCP tools
                </button>
                <span aria-hidden="true">·</span>
                <button
                  type="button"
                  onClick={() => {
                    const samplePrompt =
                      'Compare Jupiter Solana perp funding rates, open interest, and top Solana prediction market odds';
                    pushRecent(samplePrompt);
                    void send(samplePrompt);
                  }}
                  className="cursor-pointer underline decoration-[#BDB6A5] underline-offset-4 transition-colors hover:text-[#181816] hover:decoration-[#181816] dark:decoration-[#4A4842] dark:hover:text-[#F2EFE9] dark:hover:decoration-[#F2EFE9]"
                >
                  CoinGecko Analyst Pro
                </button>
                <span aria-hidden="true">·</span>
                <button
                  type="button"
                  onClick={() => openWalletModal(true)}
                  className="cursor-pointer underline decoration-[#BDB6A5] underline-offset-4 transition-colors hover:text-[#181816] hover:decoration-[#181816] dark:decoration-[#4A4842] dark:hover:text-[#F2EFE9] dark:hover:decoration-[#F2EFE9]"
                >
                  Non-custodial SPL USDC settlement
                </button>
              </div>

              {/* Landing-synced slash command chips (horizontally swipeable on mobile) */}
              <div className="no-scrollbar mt-5 flex w-full flex-nowrap items-center gap-2 overflow-x-auto pb-1 sm:flex-wrap sm:justify-center">
                {isRealWalletConnected ? (
                  <div className="inline-flex shrink-0 items-center gap-1 rounded-full border border-[#1B4D2E]/30 bg-[#E2E6DC] p-0.5 dark:border-[#4ADE80]/30 dark:bg-[#1D2620]">
                    <button
                      type="button"
                      disabled={hunterBusy}
                      onClick={() => void runOnChainAlphaHunter()}
                      className="inline-flex items-center gap-1.5 whitespace-nowrap rounded-full bg-[#1B4D2E] px-3 py-1 text-[11.5px] font-semibold text-[#F3EFE6] transition-opacity hover:opacity-90 disabled:opacity-60 dark:bg-[#4ADE80] dark:text-[#161513]"
                    >
                      <Radar className={`h-3.5 w-3.5 ${hunterBusy ? 'animate-spin' : ''}`} />
                      <span>
                        {hunterBusy
                          ? hunterStatus || 'Verifying x402…'
                          : resolvedHunterAsset === 'SOL'
                            ? 'Pay 0.0001 SOL (On-Chain x402)'
                            : 'Pay 0.005 USDC (On-Chain x402)'}
                      </span>
                    </button>
                    <button
                      type="button"
                      disabled={hunterBusy}
                      onClick={() =>
                        setHunterAssetPref(resolvedHunterAsset === 'USDC' ? 'SOL' : 'USDC')
                      }
                      title="Toggle x402 payment asset (USDC or SOL)"
                      className="rounded-full px-2 py-1 font-mono text-[10.5px] font-semibold text-[#1B4D2E] hover:bg-[#1B4D2E]/10 dark:text-[#86EFAC]"
                    >
                      {resolvedHunterAsset === 'USDC' ? 'Switch to SOL' : 'Switch to USDC'}
                    </button>
                  </div>
                ) : (
                  <>
                    <button
                      type="button"
                      disabled={hunterBusy}
                      onClick={() => openWalletModal(true)}
                      className="inline-flex shrink-0 items-center gap-1.5 whitespace-nowrap rounded-full border border-[#1B4D2E] bg-[#1B4D2E] px-3 py-1 text-[11.5px] font-semibold text-[#F3EFE6] transition-opacity hover:opacity-90 disabled:opacity-60 dark:border-[#4ADE80] dark:bg-[#4ADE80] dark:text-[#161513]"
                    >
                      <Wallet className="h-3.5 w-3.5" />
                      <span>Pay 0.005 USDC (On-Chain x402)</span>
                    </button>
                    <button
                      type="button"
                      disabled={hunterBusy}
                      onClick={() => void runSandboxAlphaHunter()}
                      className="inline-flex shrink-0 items-center gap-1.5 whitespace-nowrap rounded-full border border-[#1B4D2E]/40 bg-[#E2E6DC] px-3 py-1 text-[11.5px] font-semibold text-[#1B4D2E] transition-opacity hover:opacity-90 disabled:opacity-60 dark:border-[#4ADE80]/40 dark:bg-[#1D2620] dark:text-[#86EFAC]"
                    >
                      <Radar className={`h-3.5 w-3.5 ${hunterBusy ? 'animate-spin' : ''}`} />
                      <span>
                        {hunterBusy ? hunterStatus || 'Simulating…' : '/hunter Demo Scan'}
                      </span>
                    </button>
                  </>
                )}
                {[
                  { cmd: '/wallet', hint: 'Portfolio & flows', template: '/wallet ' },
                  { cmd: '/whales', hint: 'Smart money', template: 'Track recent whale flows on Solana via Helius & Solscan' },
                  { cmd: '/screen', hint: 'Mint & wallet risk', template: '/screen ' },
                  { cmd: '/news', hint: 'Live catalyst', template: 'Summarize breaking Solana news and assess its price impact' },
                  { cmd: '/token', hint: 'Tokens.xyz audit', template: '/token SOL' },
                ].map((chip) => (
                  <button
                    key={chip.cmd}
                    type="button"
                    onClick={() => {
                      if (chip.template.endsWith(' ')) {
                        setInput(chip.template);
                      } else {
                        pushRecent(chip.template);
                        void send(chip.template);
                      }
                    }}
                    className="inline-flex shrink-0 items-center gap-1.5 whitespace-nowrap rounded-full border border-[#DCD6C8] bg-[#EBE6DA] px-3 py-1 text-[11.5px] transition-colors hover:border-[#1B4D2E] dark:border-[#2A2926] dark:bg-[#1E1D1A] dark:hover:border-[#4ADE80]"
                  >
                    <span className="font-mono font-semibold text-[#1B4D2E] dark:text-[#4ADE80]">
                      {chip.cmd}
                    </span>
                    <span className="text-[#5C5951] dark:text-[#A39E93]">{chip.hint}</span>
                  </button>
                ))}
              </div>

              {(hunterResult || hunterError) && (
                <div className="mt-5 w-full rounded-2xl border border-[#1B4D2E]/40 bg-[#EBE6DA] p-4 text-left shadow-sm dark:border-[#4ADE80]/30 dark:bg-[#1E1D1A]">
                  {hunterError ? (
                    <div className="font-mono text-[12px] text-[#B91C1C] dark:text-[#F87171]">
                      Alpha Hunter error: {hunterError}
                    </div>
                  ) : hunterResult ? (
                    <div className="space-y-3">
                      <div className="flex flex-wrap items-center justify-between gap-2">
                        <div className="flex items-center gap-2 font-mono text-[11px] font-bold uppercase tracking-wider text-[#1B4D2E] dark:text-[#4ADE80]">
                          <Radar className="h-3.5 w-3.5" />
                          <span>Autonomous x402 Alpha Hunter · {hunterResult.scannedPools} Pools Scanned</span>
                        </div>
                        {hunterResult.verificationMode === 'onchain-devnet-x402' && hunterResult.solscanUrl ? (
                          <a
                            href={hunterResult.solscanUrl}
                            target="_blank"
                            rel="noopener noreferrer"
                            className="inline-flex items-center gap-1.5 rounded-full bg-[#127A3E] px-2.5 py-0.5 font-mono text-[10.5px] font-semibold text-white hover:opacity-90"
                          >
                            <span>On-Chain x402 Receipt · {hunterResult.txSignature?.slice(0, 8)}…</span>
                            <ExternalLink className="h-3 w-3" />
                          </a>
                        ) : (
                          <span className="rounded-full bg-[#161513] px-2.5 py-0.5 font-mono text-[10.5px] font-semibold text-[#4ADE80]">
                            Demo Simulation · 0.005 USDC · {hunterResult.x402Payment.receiptId}
                          </span>
                        )}
                      </div>

                      <div className="flex flex-wrap items-center justify-between gap-3 rounded-xl border border-[#DCD6C8] bg-[#F3EFE6] p-3.5 dark:border-[#2A2926] dark:bg-[#161513]">
                        <div className="flex items-center gap-3">
                          <CoinLogo
                            symbol={hunterResult.topPick.symbol}
                            mint={hunterResult.topPick.baseMint}
                            size={28}
                          />
                          <div>
                            <div className="flex items-center gap-2 text-[14px] font-bold">
                              <span>
                                {hunterResult.topPick.symbol}/{hunterResult.topPick.quoteSymbol}
                              </span>
                              <span className="rounded bg-[#1B4D2E]/10 px-1.5 py-0.5 font-mono text-[10px] uppercase text-[#1B4D2E] dark:text-[#4ADE80]">
                                {hunterResult.topPick.dexId}
                              </span>
                            </div>
                            <div className="mt-0.5 font-mono text-[11px] text-[#5C5951] dark:text-[#A39E93]">
                              Vol/Liq {hunterResult.topPick.volumeToLiquidity}x · Buy{' '}
                              {hunterResult.topPick.buyPressurePct}% · OHLCV{' '}
                              {hunterResult.topPick.ohlcvBarsUnlocked} bars
                            </div>
                          </div>
                        </div>

                        <div className="flex items-center gap-3">
                          <div className="text-right">
                            <div className="font-mono text-[10px] uppercase text-[#6E6A61] dark:text-[#A39E93]">
                              Conviction Score
                            </div>
                            <div className="font-mono text-[18px] font-bold text-[#1B4D2E] dark:text-[#4ADE80]">
                              {hunterResult.topPick.convictionScore}/100
                            </div>
                          </div>
                          <button
                            type="button"
                            onClick={() =>
                              sendToTrade(hunterResult.topPick.symbol, hunterResult.topPick.baseMint)
                            }
                            className="inline-flex items-center gap-1.5 rounded-lg bg-[#1B4D2E] px-3 py-2 font-mono text-[11.5px] font-semibold text-[#F3EFE6] hover:opacity-90 dark:bg-[#4ADE80] dark:text-[#161513]"
                          >
                            <Zap className="h-3.5 w-3.5" />
                            <span>1-Click Trade</span>
                          </button>
                        </div>
                      </div>

                      <p className="text-[12.5px] leading-relaxed text-[#4A4842] dark:text-[#B8B4AC]">
                        {hunterResult.topPick.rationale}
                      </p>

                      <div className="flex flex-wrap items-center justify-between gap-2 font-mono text-[10.5px] text-[#6E6A61] dark:text-[#A39E93]">
                        <span className="inline-flex items-center gap-1">
                          <ShieldCheck className="h-3.5 w-3.5 text-[#1B4D2E] dark:text-[#4ADE80]" />
                          RugCheck: {hunterResult.topPick.rugCheck.riskLevel}
                        </span>
                        <span>Unlocked: {hunterResult.x402Payment.unlockedEndpoints.join(' + ')}</span>
                        <a
                          href="https://www.coingecko.com?utm_source=foldexc&utm_medium=referral"
                          target="_blank"
                          rel="noopener noreferrer"
                          className="font-semibold text-[#127A3E] hover:underline dark:text-[#4ADE80]"
                        >
                          Data powered by CoinGecko
                        </a>
                      </div>
                      <p className="border-t border-[#DCD6C8]/60 pt-2 text-[10.5px] leading-relaxed text-[#6E6A61] dark:border-[#2A2926] dark:text-[#A39E93]">
                        Risk Disclosure: Experimental Solana x402 research tool. Token signals and conviction scores are informational telemetry only and not financial advice.
                      </p>
                    </div>
                  ) : null}
                </div>
              )}
            </div>
          ) : (
          /* ── Conversation ─────────────────────────────────────── */
          <div className="mx-auto w-full max-w-3xl px-4 py-8">
            <ul className="space-y-8">
              {messages.map((m) =>
                m.role === 'user' ? (
                  <li key={m.id} className="flex justify-end">
                    <div className="chat-bubble-user space-y-2">
                      {m.attachments && m.attachments.length > 0 && (
                        <div className="flex flex-wrap gap-1.5">
                          {m.attachments.map((att) =>
                            att.kind === 'image' ? (
                              <img
                                key={att.id}
                                src={att.data}
                                alt={att.name}
                                className="max-h-28 rounded-[4px] border border-white/25 object-cover"
                              />
                            ) : (
                              <span
                                key={att.id}
                                className="inline-flex items-center gap-1 rounded-[4px] border border-white/25 bg-black/20 px-2 py-0.5 font-mono text-[11px]"
                              >
                                {att.kind === 'note' ? (
                                  <StickyNote className="h-3 w-3 shrink-0" aria-hidden="true" />
                                ) : (
                                  <FileText className="h-3 w-3 shrink-0" aria-hidden="true" />
                                )}
                                <span className="max-w-[160px] truncate">{att.name}</span>
                              </span>
                            ),
                          )}
                        </div>
                      )}
                      {m.text && <div>{m.text}</div>}
                    </div>
                  </li>
                ) : (
                  <li key={m.id} className="flex items-start gap-3">
                    <span className="mt-0.5 flex h-7 w-7 shrink-0 items-center justify-center rounded-[4px] border-[1.5px] border-[var(--ink-border)] bg-[var(--surface-card)] shadow-[1px_1px_0px_#181818] dark:shadow-[1px_1px_0px_#000000]">
                      <FoldexcMascot size={20} />
                    </span>

                    <div className="min-w-0 flex-1 space-y-2.5">
                      <RouteBadge
                        providerTitle={m.providerTitle ?? 'Routing...'}
                        providerSlug={m.providerSlug ?? ''}
                        status={m.status ?? null}
                        receipt={m.receipt}
                        busy={m.busy}
                        error={m.error}
                        estimatedUsdc={m.estimatedUsdc}
                        live={m.live ?? true}
                        challengeLive={m.challengeLive ?? true}
                        reference={m.reference ?? false}
                        claude={m.claude}
                      />

                      {m.text && <ChatMarkdown text={m.text} />}

                      {!m.busy && m.relatedNews && m.relatedNews.length > 0 && (
                        <div className="os-card mt-3 overflow-hidden">
                          <div className="os-header">
                            <span className="flex items-center gap-1.5 os-kicker">
                              <Newspaper className="h-3.5 w-3.5 text-[var(--text-primary)]" aria-hidden="true" />
                              Related Newswire
                            </span>
                            <button
                              type="button"
                              onClick={() => navigate('/news')}
                              className="font-mono text-[10.5px] font-medium text-[var(--text-secondary)] hover:text-[var(--text-primary)] hover:underline"
                            >
                              All news →
                            </button>
                          </div>
                          <ul className="divide-y divide-[var(--border-subtle)]">
                            {m.relatedNews.map((n) => (
                              <li key={n.no}>
                                <button
                                  type="button"
                                  onClick={() => navigate(`/news?story=${encodeURIComponent(n.no)}`)}
                                  className="flex w-full items-start justify-between gap-3 px-3.5 py-2.5 text-left transition hover:bg-[var(--bg-subtle)]"
                                >
                                  <div className="min-w-0 flex-1 space-y-1">
                                    <div className="flex flex-wrap items-center gap-1.5">
                                      <span className="rounded-[3px] border border-[var(--border-strong)] bg-[var(--bg-subtle)] px-1.5 py-[1px] font-mono text-[9.5px] font-semibold uppercase text-[var(--text-primary)]">
                                        {n.channel}
                                      </span>
                                      {n.time > 0 && (
                                        <span className="font-mono text-[10.5px] tabular-nums text-[var(--text-muted)]">
                                          {new Date(n.time).toLocaleTimeString('en-US', {
                                            hour: '2-digit',
                                            minute: '2-digit',
                                            hour12: false,
                                          })}
                                        </span>
                                      )}
                                      {n.coins.slice(0, 3).map((sym) => (
                                        <span
                                          key={sym}
                                          className="inline-flex items-center gap-1 rounded-[3px] border border-[var(--border-subtle)] bg-[var(--bg-surface)] px-1 py-[1px] font-mono text-[10px] font-semibold text-[var(--text-primary)]"
                                        >
                                          <CoinLogo
                                            hash={bySymbol.get(sym.toUpperCase())?.icon}
                                            symbol={sym}
                                            size={12}
                                          />
                                          {sym}
                                        </span>
                                      ))}
                                    </div>
                                    <p className="line-clamp-2 text-[12.5px] font-medium leading-[1.35] text-[var(--text-primary)]">
                                      {n.title}
                                    </p>
                                  </div>
                                  <ArrowUpRight
                                    className="mt-1 h-3.5 w-3.5 shrink-0 text-[var(--text-muted)]"
                                    aria-hidden="true"
                                  />
                                </button>
                              </li>
                            ))}
                          </ul>
                        </div>
                      )}

                      {m.busy && !m.text && (
                        <div className="flex items-center gap-2 text-sm text-[var(--text-tertiary)]">
                          <span className="flex gap-1" aria-hidden="true">
                            <span className="h-1.5 w-1.5 animate-bounce rounded-full bg-[var(--accent-blue)] [animation-delay:-0.2s]" />
                            <span className="h-1.5 w-1.5 animate-bounce rounded-full bg-[var(--accent-blue)] [animation-delay:-0.1s]" />
                            <span className="h-1.5 w-1.5 animate-bounce rounded-full bg-[var(--accent-blue)]" />
                          </span>
                          {m.status?.label ?? 'Working...'}
                        </div>
                      )}
                    </div>
                  </li>
                ),
              )}
            </ul>
          </div>
        )}
      </div>

      {/* ── Composer (conversation view) ─────────────────────────── */}
      {!empty && (
        <div className="sticky bottom-0 z-20 border-t border-[var(--border-subtle)] bg-[var(--bg-canvas)]/95 px-3 pt-2.5 pb-[max(0.65rem,env(safe-area-inset-bottom))] backdrop-blur-sm sm:px-4 sm:py-3">
          <div className="mx-auto max-w-[740px]">
            <Composer
              value={input}
              onChange={setInput}
              onSubmit={(atts) => {
                const prompt = input.trim();
                if (!prompt && (!atts || atts.length === 0)) return;
                setInput('');
                if (prompt) pushRecent(prompt);
                void send(prompt, atts);
              }}
              busy={busy}
              onStop={stop}
              providerPin={preferredProvider}
              onProviderPinChange={setPreferredProvider}
              routeCategory={routeCategory}
              onRouteCategoryChange={setRouteCategory}
              openMatrixTick={openMatrixTick}
              openPresetsTick={openPresetsTick}
              hideHint
            />
          </div>
        </div>
      )}
      </div>
    </div>
  );
}
