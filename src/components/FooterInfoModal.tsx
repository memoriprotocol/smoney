import { useEffect, useState } from 'react';
import { BookOpen, FileText, Shield, X } from 'lucide-react';

export type FooterInfoTab = 'privacy' | 'terms' | 'docs';

export interface FooterInfoModalProps {
  initialTab: FooterInfoTab;
  onClose: () => void;
}

const TAB_META: Record<
  FooterInfoTab,
  { label: string; title: string; subtitle: string; badge: string }
> = {
  privacy: {
    label: 'Privacy',
    title: 'Privacy Policy',
    subtitle: 'Non-custodial architecture & local-first data handling',
    badge: 'NON-CUSTODIAL',
  },
  terms: {
    label: 'Terms',
    title: 'Terms of Use',
    subtitle: 'Execution disclaimers & x402 micropayment terms',
    badge: 'SOLANA & PERPS',
  },
  docs: {
    label: 'Docs',
    title: 'FOLDEXC Quick Reference',
    subtitle: 'Architecture, x402 routing & pro terminal guide',
    badge: 'v1.0 TERMINAL',
  },
};

export function FooterInfoModal({ initialTab, onClose }: FooterInfoModalProps) {
  const [activeTab, setActiveTab] = useState<FooterInfoTab>(initialTab);

  useEffect(() => {
    setActiveTab(initialTab);
  }, [initialTab]);

  useEffect(() => {
    const onKeyDown = (e: KeyboardEvent) => {
      if (e.key === 'Escape') onClose();
    };
    window.addEventListener('keydown', onKeyDown);
    return () => window.removeEventListener('keydown', onKeyDown);
  }, [onClose]);

  const meta = TAB_META[activeTab];

  return (
    <div
      className="fixed inset-0 z-50 flex items-center justify-center bg-black/45 p-4 backdrop-blur-[2px]"
      onClick={onClose}
      role="dialog"
      aria-modal="true"
      aria-labelledby="footer-info-title"
    >
      <div
        className="flex max-h-[86vh] w-full max-w-[640px] flex-col overflow-hidden rounded-2xl border border-[#DDD7C9] bg-[#F3EFE6] text-[#181816] shadow-2xl dark:border-[#2A2926] dark:bg-[#161513] dark:text-[#F2EFE9]"
        onClick={(e) => e.stopPropagation()}
      >
        {/* Header */}
        <div className="flex items-start justify-between gap-4 border-b border-[#DDD7C9] bg-[#F3EFE6] px-6 py-4 dark:border-[#2A2926] dark:bg-[#161513]">
          <div>
            <div className="flex items-center gap-2.5">
              <h2
                id="footer-info-title"
                className="font-editorial text-[22px] font-semibold leading-tight tracking-tight"
              >
                {meta.title}
              </h2>
              <span className="rounded-full border border-[#1B4D2E]/25 bg-[#1B4D2E]/10 px-2.5 py-0.5 text-[10px] font-semibold tracking-wider text-[#1B4D2E] dark:border-[#4ADE80]/30 dark:bg-[#4ADE80]/10 dark:text-[#4ADE80]">
                {meta.badge}
              </span>
            </div>
            <p className="mt-1 text-[13px] text-[#6E6B63] dark:text-[#9A968E]">
              {meta.subtitle}
            </p>
          </div>

          <button
            type="button"
            onClick={onClose}
            aria-label="Close modal"
            className="rounded-lg p-1.5 text-[#6E6B63] transition-colors hover:bg-[#E5E0D5] hover:text-[#181816] dark:text-[#9A968E] dark:hover:bg-[#2A2926] dark:hover:text-[#F2EFE9]"
          >
            <X className="h-4 w-4" />
          </button>
        </div>

        {/* Section switcher */}
        <div className="flex items-center gap-2 border-b border-[#DDD7C9] bg-[#F3EFE6] px-6 py-2.5 dark:border-[#2A2926] dark:bg-[#161513]">
          <button
            type="button"
            onClick={() => setActiveTab('privacy')}
            className={`inline-flex items-center gap-1.5 rounded-lg px-3 py-1.5 text-[12.5px] font-medium transition-colors ${
              activeTab === 'privacy'
                ? 'bg-[#E5E0D5] text-[#181816] dark:bg-[#2A2926] dark:text-[#F2EFE9]'
                : 'text-[#6E6B63] hover:text-[#181816] dark:text-[#9A968E] dark:hover:text-[#F2EFE9]'
            }`}
          >
            <Shield className="h-3.5 w-3.5" />
            Privacy
          </button>
          <button
            type="button"
            onClick={() => setActiveTab('terms')}
            className={`inline-flex items-center gap-1.5 rounded-lg px-3 py-1.5 text-[12.5px] font-medium transition-colors ${
              activeTab === 'terms'
                ? 'bg-[#E5E0D5] text-[#181816] dark:bg-[#2A2926] dark:text-[#F2EFE9]'
                : 'text-[#6E6B63] hover:text-[#181816] dark:text-[#9A968E] dark:hover:text-[#F2EFE9]'
            }`}
          >
            <FileText className="h-3.5 w-3.5" />
            Terms
          </button>
          <button
            type="button"
            onClick={() => setActiveTab('docs')}
            className={`inline-flex items-center gap-1.5 rounded-lg px-3 py-1.5 text-[12.5px] font-medium transition-colors ${
              activeTab === 'docs'
                ? 'bg-[#E5E0D5] text-[#181816] dark:bg-[#2A2926] dark:text-[#F2EFE9]'
                : 'text-[#6E6B63] hover:text-[#181816] dark:text-[#9A968E] dark:hover:text-[#F2EFE9]'
            }`}
          >
            <BookOpen className="h-3.5 w-3.5" />
            Docs
          </button>
        </div>

        {/* Content */}
        <div className="min-h-0 flex-1 space-y-4 overflow-y-auto px-6 py-5 text-[13.5px] leading-relaxed text-[#3A3833] dark:text-[#D5D1C8]">
          {activeTab === 'privacy' && (
            <>
              <div className="rounded-xl border border-[#DDD7C9] bg-[#F3EFE6] p-4 dark:border-[#2A2926] dark:bg-[#161513]">
                <h3 className="text-[12px] font-semibold uppercase tracking-wider text-[#1B4D2E] dark:text-[#4ADE80]">
                  Client-Side Wallet Signing
                </h3>
                <p className="mt-1.5">
                  FOLDEXC is strictly non-custodial. All Solana transactions, x402 payment authorizations,
                  and order signatures are signed locally inside your browser wallet (Phantom, Solflare,
                  or connected signer).
                </p>
              </div>

              <div className="rounded-xl border border-[#DDD7C9] bg-[#F3EFE6] p-4 dark:border-[#2A2926] dark:bg-[#161513]">
                <h3 className="text-[12px] font-semibold uppercase tracking-wider text-[#1B4D2E] dark:text-[#4ADE80]">
                  Zero Private-Key Storage
                </h3>
                <p className="mt-1.5">
                  Our servers never request, transmit, or store private keys, seed phrases, or custody
                  balances. Public wallet addresses are used solely to query on-chain balances and route
                  read-only market telemetry.
                </p>
              </div>

              <div className="rounded-xl border border-[#DDD7C9] bg-[#F3EFE6] p-4 dark:border-[#2A2926] dark:bg-[#161513]">
                <h3 className="text-[12px] font-semibold uppercase tracking-wider text-[#1B4D2E] dark:text-[#4ADE80]">
                  Local Session Storage
                </h3>
                <p className="mt-1.5">
                  Watchlists, starred tickers, recent searches, theme preference, and AI chat threads are
                  persisted locally in browser <code className="rounded bg-[#E5E0D5] px-1.5 py-0.5 text-[12px] dark:bg-[#2A2926]">localStorage</code> so
                  your workspace stays fast without third-party tracking cookies.
                </p>
              </div>
            </>
          )}

          {activeTab === 'terms' && (
            <>
              <div className="rounded-xl border border-[#DDD7C9] bg-[#F3EFE6] p-4 dark:border-[#2A2926] dark:bg-[#161513]">
                <h3 className="text-[12px] font-semibold uppercase tracking-wider text-[#1B4D2E] dark:text-[#4ADE80]">
                  Solana Non-Custodial Execution
                </h3>
                <p className="mt-1.5">
                  FOLDEXC provides an interface for simulated and live on-chain routing across Solana
                  spot liquidity and perpetual order books. Verify the transaction preview in your wallet before approving any signature.
                </p>
              </div>

              <div className="rounded-xl border border-[#DDD7C9] bg-[#F3EFE6] p-4 dark:border-[#2A2926] dark:bg-[#161513]">
                <h3 className="text-[12px] font-semibold uppercase tracking-wider text-[#1B4D2E] dark:text-[#4ADE80]">
                  x402 API Micropayments
                </h3>
                <p className="mt-1.5">
                  Pay-per-call intelligence endpoints settle via HTTP <code className="rounded bg-[#E5E0D5] px-1.5 py-0.5 text-[12px] dark:bg-[#2A2926]">402 Payment Required</code>{' '}
                  receipts in USDC. Micropayments are final once settled on-chain and grant immediate
                  access to the requested market or research payload.
                </p>
              </div>

              <div className="rounded-xl border border-[#DDD7C9] bg-[#F3EFE6] p-4 dark:border-[#2A2926] dark:bg-[#161513]">
                <h3 className="text-[12px] font-semibold uppercase tracking-wider text-[#1B4D2E] dark:text-[#4ADE80]">
                  Risk &amp; Non-Advisory Notice
                </h3>
                <p className="mt-1.5">
                  Digital assets, tokenized equities, and leveraged perpetuals carry substantial risk of
                  loss. AI summaries, RugCheck scores, and Smart Fill Guard diagnostics are informational
                  tools and do not constitute financial or investment advice.
                </p>
              </div>
            </>
          )}

          {activeTab === 'docs' && (
            <>
              <div className="rounded-xl border border-[#DDD7C9] bg-[#F3EFE6] p-4 dark:border-[#2A2926] dark:bg-[#161513]">
                <h3 className="text-[12px] font-semibold uppercase tracking-wider text-[#1B4D2E] dark:text-[#4ADE80]">
                  AI Chat — Live MCP &amp; x402 Routing
                </h3>
                <p className="mt-1.5">
                  Ask natural-language market, macro, or token questions in <strong>AI Chat</strong>.
                  FOLDEXC automatically discovers and settles paid x402 data endpoints, synthesizing live
                  prices, filings, and news catalysts with full receipt transparency.
                </p>
              </div>

              <div className="rounded-xl border border-[#DDD7C9] bg-[#F3EFE6] p-4 dark:border-[#2A2926] dark:bg-[#161513]">
                <h3 className="text-[12px] font-semibold uppercase tracking-wider text-[#1B4D2E] dark:text-[#4ADE80]">
                  Explore — Live DEX &amp; RugCheck Audit
                </h3>
                <p className="mt-1.5">
                  Screen Solana pairs, inspect holder concentration, mint/freeze authority status, and
                  liquidity depth in <strong>Explore</strong>, or paste any SPL mint address directly
                  into the terminal search bar to open its full chart and risk profile.
                </p>
              </div>

              <div className="rounded-xl border border-[#DDD7C9] bg-[#F3EFE6] p-4 dark:border-[#2A2926] dark:bg-[#161513]">
                <h3 className="text-[12px] font-semibold uppercase tracking-wider text-[#1B4D2E] dark:text-[#4ADE80]">
                  Trade — Sub-Second WebSockets &amp; Smart Fill Guard
                </h3>
                <p className="mt-1.5">
                  Stream live L2 order books, real-time trade tapes, and multi-timeframe candlesticks
                  across crypto pairs and 150+ tokenized equities. Use <strong>Smart Fill</strong> to
                  split execution or guard against thin liquidity and high-risk token flags.
                </p>
              </div>
            </>
          )}
        </div>

        {/* Footer */}
        <div className="flex items-center justify-between border-t border-[#DDD7C9] bg-[#F3EFE6] px-6 py-3 text-[12px] text-[#6E6B63] dark:border-[#2A2926] dark:bg-[#161513] dark:text-[#9A968E]">
          <span>FOLDEXC Non-Custodial Terminal</span>
          <button
            type="button"
            onClick={onClose}
            className="rounded-lg border border-[#DDD7C9] bg-[#F3EFE6] px-3.5 py-1.5 text-[12.5px] font-medium text-[#181816] transition-colors hover:bg-[#E5E0D5] dark:border-[#2A2926] dark:bg-[#161513] dark:text-[#F2EFE9] dark:hover:bg-[#2A2926]"
          >
            Close
          </button>
        </div>
      </div>
    </div>
  );
}
