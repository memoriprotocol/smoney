import { useEffect, useRef, useState } from 'react';
import {
  Check,
  Coins,
  Copy,
  ExternalLink,
  Loader2,
  Plus,
  RotateCcw,
  Wallet as WalletIcon,
  X,
  Zap,
} from 'lucide-react';
import { useNavigate } from 'react-router-dom';
import { useWalletModal } from '@solana/wallet-adapter-react-ui';
import { useFoldexcWallet } from '../context/WalletProvider';
import { useBalance } from '../context/BalanceProvider';
import { fetchReceipts, receiptExplorerUrl, type Receipt } from '../services/workspaceApi';
import { shortAddr, CONFIG } from '../services/config';

/**
 * Wallet popover.
 *
 * The balance chip in the top-right corner opens this. It replaces the
 * old sidebar wallet widget: connection state, balance, top-up and the
 * payment ledger all live in one dismissible surface, so the left rail
 * can stay focused on navigation.
 */
export function WalletPopover() {
  const navigate = useNavigate();
  const { setVisible: openWalletModal } = useWalletModal();
  const {
    state,
    address,
    demo,
    demoBalances,
    updateDemoBalances,
    resetSandbox,
    connectDemo,
    disconnectDemo,
    oneClickEnabled,
    oneClickAuthorizing,
    sessionPublicKey,
    enableOneClick,
    disableOneClick,
  } = useFoldexcWallet();
  const { balance, loading, topUp, refresh } = useBalance();
  const displayedUsdc = demo ? demoBalances.usdc : balance?.usdc ?? 0;
  const displayedSol = demo ? demoBalances.sol : balance?.holdings?.SOL ?? 0;
  const [open, setOpen] = useState(false);
  const [copied, setCopied] = useState(false);
  const [receipts, setReceipts] = useState<Receipt[]>([]);
  const [busy, setBusy] = useState(false);
  const wrapRef = useRef<HTMLDivElement>(null);

  // Dismiss on outside click.
  useEffect(() => {
    if (!open) return;
    const onPointer = (e: PointerEvent) => {
      if (!wrapRef.current?.contains(e.target as Node)) setOpen(false);
    };
    const onKey = (e: KeyboardEvent) => {
      if (e.key === 'Escape') setOpen(false);
    };
    window.addEventListener('pointerdown', onPointer);
    window.addEventListener('keydown', onKey);
    return () => {
      window.removeEventListener('pointerdown', onPointer);
      window.removeEventListener('keydown', onKey);
    };
  }, [open]);

  // Load the ledger only when connected or in explicit Demo Mode; clear when disconnected.
  useEffect(() => {
    if (!address || state === 'disconnected') {
      setReceipts([]);
      return;
    }
    if (!open) return;
    let cancelled = false;
    setBusy(true);
    fetchReceipts(address)
      .then((r) => {
        if (!cancelled) setReceipts(r);
      })
      .catch(() => {
        if (!cancelled) setReceipts([]);
      })
      .finally(() => {
        if (!cancelled) setBusy(false);
      });
    return () => {
      cancelled = true;
    };
  }, [open, address, state]);

  return (
    <div ref={wrapRef} className="relative">
      {/* ── Balance / Connect chip ──────────────────────────────── */}
      <button
        type="button"
        onClick={() => setOpen((v) => !v)}
        aria-expanded={open}
        aria-haspopup="dialog"
        aria-label={state === 'disconnected' ? 'Connect Wallet' : 'Wallet and USDC balance'}
        className="flex h-[32px] items-center gap-2 rounded-full border border-[var(--border-subtle)] bg-[var(--bg-surface)] px-3 transition-colors duration-150 hover:border-[var(--border-strong)] hover:bg-[var(--bg-subtle)]"
      >
        {state === 'disconnected' ? (
          <>
            <WalletIcon className="h-3.5 w-3.5 text-[var(--accent-emerald)]" aria-hidden="true" />
            <span className="text-xs font-semibold text-[var(--text-primary)]">Connect Wallet</span>
          </>
        ) : (
          <>
            <span
              className={`h-1.5 w-1.5 shrink-0 rounded-full ${demo ? 'bg-amber-500' : 'bg-[var(--accent-emerald)]'}`}
              aria-hidden="true"
            />
            <span className="font-mono text-xs font-semibold text-[var(--text-primary)]">
              {loading && !demo ? '...' : displayedUsdc.toFixed(2)}
            </span>
            <span className="text-[11px] text-[var(--text-tertiary)]">USDC</span>
            {!demo && (
              <>
                <span className="text-[11px] text-[var(--text-quaternary)]">·</span>
                <span className="font-mono text-xs font-semibold text-[var(--text-primary)]">
                  {loading ? '...' : displayedSol.toFixed(3)}
                </span>
                <span className="text-[11px] text-[var(--text-tertiary)]">SOL</span>
              </>
            )}
          </>
        )}
      </button>

      {/* ── Popover ────────────────────────────────────────────── */}
      {open && (
        <div
          role="dialog"
          aria-label="Wallet and payment history"
          className="os-card absolute right-0 top-full z-50 mt-2 w-[22rem] overflow-hidden"
        >
          {/* Header */}
          <div className="os-header">
            <span className="flex h-5 w-5 items-center justify-center rounded-[4px] border border-[var(--border-strong)] bg-[var(--accent-emerald-soft)]">
              <WalletIcon
                className="h-3 w-3 text-[var(--accent-emerald)]"
                aria-hidden="true"
              />
            </span>
            <span className="os-title">Wallet</span>
            {demo && (
              <>
                <button
                  type="button"
                  onClick={resetSandbox}
                  title="Reset demo balances to 2,500.00 USDC / 12.50 SOL"
                  className="ml-auto inline-flex items-center gap-1 rounded-md border border-[var(--border-subtle)] bg-[var(--bg-subtle)] px-2 py-0.5 font-mono text-[10px] font-semibold text-[var(--text-secondary)] transition-colors hover:border-[var(--border-strong)] hover:text-[var(--text-primary)]"
                >
                  <RotateCcw className="h-2.5 w-2.5" aria-hidden="true" />
                  Reset
                </button>
                <button
                  type="button"
                  onClick={() => {
                    disconnectDemo();
                    setOpen(false);
                  }}
                  title="Exit Demo Mode"
                  className="ml-1 inline-flex items-center rounded-md border border-[var(--border-subtle)] bg-[var(--bg-subtle)] px-2 py-0.5 font-mono text-[10px] font-semibold text-[var(--text-secondary)] transition-colors hover:border-[var(--border-strong)] hover:text-[var(--text-primary)]"
                >
                  Exit
                </button>
              </>
            )}
            <button
              type="button"
              onClick={() => setOpen(false)}
              className={`btn-icon !h-7 !w-7 ${demo ? 'ml-1.5' : 'ml-auto'}`}
              aria-label="Close"
            >
              <X className="h-3.5 w-3.5" aria-hidden="true" />
            </button>
          </div>

          {/* Address + balance */}
          <div className="px-4 py-3.5">
            {address ? (
              <>
                <button
                  type="button"
                  onClick={() => {
                    navigator.clipboard?.writeText(address);
                    setCopied(true);
                    setTimeout(() => setCopied(false), 1400);
                  }}
                  className="flex w-full items-center gap-2 rounded-lg px-1 py-1 text-left transition hover:bg-[var(--surface-sunken)]"
                  aria-label={copied ? 'Wallet address copied' : `Copy wallet address ${address}`}
                >
                  <span className="min-w-0 flex-1 truncate font-mono text-[11px] text-[var(--text-tertiary)]">
                    {copied ? 'Copied!' : shortAddr(address, 6)}
                  </span>
                  {copied ? (
                    <Check className="h-3.5 w-3.5 shrink-0 text-emerald-600" aria-hidden="true" />
                  ) : (
                    <Copy className="h-3.5 w-3.5 shrink-0 text-[var(--text-quaternary)]" aria-hidden="true" />
                  )}
                </button>

                <div className="mt-2 flex items-baseline gap-2">
                  <span className="font-mono text-2xl font-semibold tracking-tight text-[var(--text-primary)]">
                    {loading && !demo
                      ? '...'
                      : displayedUsdc.toLocaleString('en-US', {
                          minimumFractionDigits: 2,
                          maximumFractionDigits: 2,
                        })}
                  </span>
                  <span className="text-sm text-[var(--text-tertiary)]">USDC</span>
                  <span className="ml-auto font-mono text-xs font-medium text-[var(--text-secondary)]">
                    {displayedSol.toFixed(4)} SOL
                  </span>
                </div>
                {balance && balance.spentUsdc > 0 && (
                  <p className="mt-1 text-[11px] text-[var(--text-quaternary)]">
                    {balance.spentUsdc.toFixed(4)} USDC paid for {receipts.length} API calls
                  </p>
                )}

                {/* 1-Click Trading (Session Key) */}
                <div className="mt-3 flex items-center justify-between gap-2 rounded-lg border border-[var(--border-subtle)] bg-[var(--bg-subtle)] px-2.5 py-2">
                  <div className="min-w-0">
                    <div className="flex items-center gap-1.5 text-[11.5px] font-semibold text-[var(--text-primary)]">
                      <Zap className="h-3.5 w-3.5 text-[#1B4D2E] dark:text-[#4ADE80]" aria-hidden="true" />
                      <span>1-Click Trading</span>
                    </div>
                    <p className="truncate font-mono text-[10px] text-[var(--text-tertiary)]">
                      {demo
                        ? 'Active · Demo Session Key'
                        : oneClickEnabled && sessionPublicKey
                          ? `Active · ${shortAddr(sessionPublicKey, 4)}`
                          : 'Sign once for zero-popup trades'}
                    </p>
                  </div>
                  {demo ? (
                    <span className="shrink-0 rounded-full border border-[#1B4D2E]/30 bg-[#1B4D2E]/10 px-2 py-0.5 font-mono text-[10px] font-semibold text-[#1B4D2E] dark:border-[#4ADE80]/30 dark:bg-[#4ADE80]/15 dark:text-[#4ADE80]">
                      Active
                    </span>
                  ) : oneClickEnabled ? (
                    <button
                      type="button"
                      onClick={disableOneClick}
                      className="shrink-0 rounded-md border border-[var(--border-subtle)] px-2 py-1 font-mono text-[10px] font-semibold text-[var(--text-secondary)] hover:text-[var(--text-primary)]"
                    >
                      Disable
                    </button>
                  ) : (
                    <button
                      type="button"
                      onClick={() => void enableOneClick()}
                      disabled={oneClickAuthorizing}
                      className="shrink-0 rounded-md border border-[#1B4D2E] bg-[#1B4D2E] px-2.5 py-1 font-mono text-[10px] font-semibold text-white hover:opacity-90 disabled:opacity-60 dark:border-[#4ADE80] dark:bg-[#4ADE80] dark:text-[#161513]"
                    >
                      {oneClickAuthorizing ? 'Signing…' : 'Enable 1-Click Trading'}
                    </button>
                  )}
                </div>
              </>
            ) : (
              <>
                <p className="text-sm text-[var(--text-secondary)]">
                  Connect a Solana wallet for live on-chain balances and x402 payments.
                </p>
                <div className="mt-3 flex flex-col gap-2">
                  <button
                    type="button"
                    onClick={() => {
                      setOpen(false);
                      openWalletModal(true);
                    }}
                    className="btn-primary w-full !py-2"
                  >
                    Connect Solana Wallet (Phantom / Solflare)
                  </button>
                  <button type="button" onClick={connectDemo} className="btn-ghost w-full !py-2 text-xs">
                    Try Demo Mode
                  </button>
                </div>
              </>
            )}
          </div>

          {/* Actions: Refresh / Top up / Disconnect */}
          {address && (
            <div className="flex gap-2 border-t border-[var(--surface-line)] px-4 py-3">
              {demo ? (
                <>
                  <button
                    type="button"
                    onClick={() => {
                      updateDemoBalances({ usdc: demoBalances.usdc + 50 });
                      void topUp(50);
                    }}
                    disabled={loading}
                    className="btn-ghost flex-1 !py-2 text-xs"
                  >
                    {loading ? (
                      <Loader2 className="h-3.5 w-3.5 animate-spin" aria-hidden="true" />
                    ) : (
                      <Plus className="h-3.5 w-3.5" aria-hidden="true" />
                    )}
                    Top up 50 USDC
                  </button>
                  <button
                    type="button"
                    onClick={() => {
                      setOpen(false);
                      openWalletModal(true);
                    }}
                    className="btn-ghost flex-1 !py-2 text-xs"
                  >
                    Connect Wallet
                  </button>
                </>
              ) : (
                <>
                  <button
                    type="button"
                    onClick={() => void refresh()}
                    disabled={loading}
                    className="btn-ghost flex-1 !py-2 text-xs"
                  >
                    <RotateCcw className={`h-3.5 w-3.5 ${loading ? 'animate-spin' : ''}`} aria-hidden="true" />
                    Refresh Balance
                  </button>
                  <button
                    type="button"
                    onClick={() => {
                      disconnectDemo();
                      setOpen(false);
                    }}
                    className="btn-ghost flex-1 !py-2 text-xs"
                  >
                    Disconnect
                  </button>
                </>
              )}
            </div>
          )}

          {/* Ledger — only shown when connected or in explicit Demo Mode */}
          {address && state !== 'disconnected' && (
            <div className="border-t border-[var(--surface-line)]">
              <div className="flex items-center gap-2 px-4 py-2.5">
                <Coins className="h-3.5 w-3.5 text-[var(--text-quaternary)]" aria-hidden="true" />
                <span className="text-[12.5px] font-semibold text-[var(--text-tertiary)] text-[var(--text-quaternary)]">
                  Payment history
                </span>
              </div>

              {busy ? (
                <p className="px-4 pb-3 text-[11px] text-[var(--text-quaternary)]">Loading…</p>
              ) : receipts.length === 0 ? (
                <p className="px-4 pb-3 text-[11px] leading-relaxed text-[var(--text-quaternary)]">
                  No transactions yet. Every AI API call will generate a receipt here.
                </p>
              ) : (
                <ul className="max-h-56 divide-y divide-[var(--surface-line)] overflow-y-auto">
                  {receipts.map((r) => (
                    <li key={r.id} className="px-4 py-2.5">
                      <div className="flex items-baseline justify-between gap-3">
                        <span className="min-w-0 truncate text-xs text-[var(--text-secondary)]">
                          {r.providerTitle}
                        </span>
                        <span className="shrink-0 font-mono text-xs text-[var(--text-primary)]">
                          {r.amountUsdc.toFixed(4)} USDC
                        </span>
                      </div>
                      <div className="mt-0.5 flex items-center gap-2 text-[10px] text-[var(--text-quaternary)]">
                        <span>{r.elapsedMs}ms</span>
                        <span>·</span>
                        <span className="truncate">{r.prompt}</span>
                        <a
                          href={receiptExplorerUrl(r.signature)}
                          target="_blank"
                          rel="noreferrer"
                          className="ml-auto shrink-0 inline-flex items-center gap-0.5 hover:text-[var(--text-primary)]"
                          aria-label={`View the ${r.providerTitle} transaction`}
                        >
                          <ExternalLink className="h-2.5 w-2.5" aria-hidden="true" />
                        </a>
                      </div>
                    </li>
                  ))}
                </ul>
              )}
            </div>
          )}
        </div>
      )}
    </div>
  );
}
