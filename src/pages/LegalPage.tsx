import { useEffect, useState } from 'react';
import { Link } from 'react-router-dom';
import { ArrowLeft, Moon, Sun } from 'lucide-react';
import { FoldexcMark } from '../components/FoldexcMark';
import { useTheme } from '../hooks/useTheme';
import { getAppUrl, getDocsUrl, getMarketingUrl } from '../utils/domains';

export interface LegalPageProps {
  mode: 'privacy' | 'terms';
}

interface LegalSection {
  id: string;
  shortTitle: string;
  title: string;
  body: string[];
  bullets?: string[];
}

const LEGAL_CONTENT: Record<
  'privacy' | 'terms',
  {
    eyebrow: string;
    title: string;
    subtitle: string;
    updated: string;
    sections: LegalSection[];
  }
> = {
  privacy: {
    eyebrow: 'LEGAL & PRIVACY',
    title: 'Privacy Policy',
    subtitle:
      'How FOLDEXC protects your keys, ephemeral session delegates, on-chain telemetry, and local workspace state.',
    updated: 'Last updated: December 4, 2026',
    sections: [
      {
        id: 'sec-1',
        shortTitle: 'Non-Custodial Architecture',
        title: '1. Non-Custodial Architecture & Zero-Key Custody',
        body: [
          'FOLDEXC (across foldexc.xyz, app.foldexc.xyz, and docs.foldexc.xyz) operates strictly as a non-custodial interface. We never generate, request, transmit, log, or store mnemonic seed phrases, private keys, or custodial user funds.',
          'All Solana transactions, Spot swaps, Perpetual margin authorizations, Prediction Market bets, and x402 payment proofs are constructed client-side and signed locally within your connected wallet (such as Phantom or Solflare).',
        ],
      },
      {
        id: 'sec-2',
        shortTitle: '1-Click Session Keys',
        title: '2. Ephemeral 1-Click Trading Session Keys',
        body: [
          'When you optionally enable 1-Click Trading for a connected external Solana wallet, you sign a single off-chain authorization message ("Authorize FOLDEXC 1-Click Trading Session Key (Trade-only, no withdrawal permissions)") to bind an ephemeral Ed25519 session keypair.',
          'This ephemeral keypair is scoped exclusively to your active browser session (stored locally in sessionStorage), carries zero withdrawal or transfer permissions, and is automatically cleared upon wallet disconnection or manual revocation from the Wallet popover.',
        ],
      },
      {
        id: 'sec-3',
        shortTitle: 'On-Chain Wallet Telemetry',
        title: '3. Public On-Chain & Wallet Telemetry',
        body: [
          'When you connect a Solana wallet, your public address is queried in read-only mode via Solana RPC nodes to resolve native SOL balances, SPL USDC and token holdings, active positions, and verifiable x402 settlement receipts.',
          'All blockchain transactions, signatures, and Solscan links are inherently public and permanently recorded on the Solana ledger outside FOLDEXC’s control.',
        ],
      },
      {
        id: 'sec-4',
        shortTitle: 'x402 & MCP Gateway',
        title: '4. x402 Micropayments & MCP Server Gateway (foldexc.xyz/api/mcp)',
        body: [
          'Requests routed through the FOLDEXC Gateway—including HTTP 402 Payment Required SPL USDC micropayments, JSON-RPC 2.0 tool calls across our 12 read-only MCP tools, and integrations using the foldexc/foldexc-labs repo—are processed statelessly.',
          'We do not sell user query logs, build behavioral advertising profiles, or correlate AI Chat prompts with off-chain personal identities.',
        ],
      },
      {
        id: 'sec-5',
        shortTitle: 'Local Storage & Caching',
        title: '5. Client-Side Local Storage & Caching',
        body: [
          'FOLDEXC uses zero third-party advertising cookies. To deliver sub-second responsiveness, the application stores workspace preferences and market caches locally in your browser:',
        ],
        bullets: [
          'In-memory OHLCV candlestick cache (ohlcvCache) with a 45-second stale-while-revalidate TTL.',
          'Watchlist stars, bookmarked prediction markets, recent token searches, and AI prompt recents (localStorage).',
          'Optional Demo Mode paper-trading state (2,500.00 USDC / 12.50 SOL) and 1-Click session delegate state (sessionStorage).',
          'Light / Dark Warm Paper theme preference (foldexc-theme). You may clear all local state at any time via your browser Site Data settings.',
        ],
      },
      {
        id: 'sec-6',
        shortTitle: 'Third-Party Data Feeds',
        title: '6. Third-Party Market Data & Infrastructure Providers',
        body: [
          'To render real-time prices, order books, pool liquidity, and token security audits, FOLDEXC routes read-only market requests to upstream providers including Solana RPC nodes, Jupiter Aggregator, Pyth Network Price Oracles, CoinGecko Analyst Pro, Binance and OKX public market feeds, GeckoTerminal, DexScreener, and @tokens Registry (tokens.xyz).',
          'Standard network transport metadata (such as IP addresses and TLS headers) may be processed by these upstream infrastructure providers and edge CDNs in accordance with their respective privacy policies.',
        ],
      },
      {
        id: 'sec-7',
        shortTitle: 'Security & Transaction v1',
        title: '7. Security Posture & Protocol Readiness',
        body: [
          'All web, API, and MCP traffic is encrypted in transit via HTTPS/TLS. Before execution, FOLDEXC runs client-side Guard checks (evaluating mint authority, freeze authority, and top-holder concentration) and supports modern Solana Transaction v1 (4,096-byte payload) compatibility alongside wallet-level transaction simulation.',
        ],
      },
      {
        id: 'sec-8',
        shortTitle: 'International Users',
        title: '8. International Users & Regulatory Compliance',
        body: [
          'FOLDEXC is a globally accessible decentralized software interface. You must be at least 18 years old (or the age of legal majority in your jurisdiction) to use the interface, and you are solely responsible for ensuring compliance with local laws and regulations.',
        ],
      },
      {
        id: 'sec-9',
        shortTitle: 'Updates & Contact',
        title: '9. Policy Updates & Official Contact Channels',
        body: [
          'We may update this Privacy Policy as FOLDEXC’s protocol integrations and MCP capabilities evolve. Material revisions will be reflected by updating the date at the top of this page.',
          'Official channels: https://foldexc.xyz · https://docs.foldexc.xyz · https://github.com/foldexc/foldexc-labs · X @foldexc.',
        ],
      },
    ],
  },
  terms: {
    eyebrow: 'LEGAL & COMPLIANCE',
    title: 'Terms of Service',
    subtitle:
      'Terms governing access to the FOLDEXC trading terminal, Spot/Perps routing, Prediction Markets, and x402 MCP Gateway.',
    updated: 'Last updated: December 4, 2026',
    sections: [
      {
        id: 'sec-1',
        shortTitle: 'Acceptance & Interface',
        title: '1. Acceptance of Terms & Interface Nature',
        body: [
          'By accessing or using FOLDEXC (foldexc.xyz, app.foldexc.xyz, docs.foldexc.xyz, or the /api/mcp gateway), you agree to be bound by these Terms of Service.',
          'FOLDEXC is strictly a non-custodial analytical terminal, AI MCP router, and decentralized liquidity aggregation interface. FOLDEXC is not a registered broker-dealer, exchange, custodian, clearinghouse, or investment advisor.',
        ],
      },
      {
        id: 'sec-2',
        shortTitle: 'Eligibility & Jurisdictions',
        title: '2. Eligibility & Restricted Jurisdictions',
        body: [
          'You represent and warrant that you are at least 18 years of age, possess full legal capacity to enter into these Terms, and are not located in, organized in, or a resident of any jurisdiction subject to comprehensive trade sanctions or where trading digital assets, leveraged perpetuals, or prediction contracts is prohibited.',
        ],
      },
      {
        id: 'sec-3',
        shortTitle: 'Spot Aggregation',
        title: '3. Solana Spot Aggregation & Smart Order Routing',
        body: [
          'Spot swaps are routed across decentralized Solana liquidity venues including Jupiter, Raydium, Meteora, and Orca. Quotes are dynamic and subject to slippage tolerances, pool depth, and price impact.',
          'Always verify token mint addresses, Slippage Cap settings, and simulation outputs in your wallet before signing. Once confirmed on the Solana blockchain, transactions are irreversible.',
        ],
      },
      {
        id: 'sec-4',
        shortTitle: 'Perps & Leverage Risk',
        title: '4. Perpetual Futures (Solana Perps) & Leverage Risk Disclosure',
        body: [
          'Trading leveraged perpetual futures (Long or Short positions via Jupiter Perps / Solana Perps) involves substantial risk of total margin loss. Adverse price movements relative to Pyth mark-price oracles, funding rate accruals, and volatility spikes can trigger automated liquidation.',
          'Estimated liquidation prices, unrealized PnL, and Breakeven/TP/SL triggers are provided for informational convenience and are subject to on-chain execution conditions.',
        ],
      },
      {
        id: 'sec-5',
        shortTitle: 'Prediction Markets',
        title: '5. Solana-Native Prediction Markets (YES / NO Binary Outcomes)',
        body: [
          'Binary outcome contracts on /predictions are denominated and settled in SPL USDC across Solana-native venues (such as Jupiter Predict, Triad, and CoinGecko Cross-Asset Battles). Implied probabilities (YES ¢ / NO ¢) reflect live market pricing and do not guarantee event outcomes.',
          'Pyth Network and Switchboard act strictly as reference price oracles for underlying spot/spread feeds; binary prediction outcomes settle deterministically according to the price-spread rules specified in each market’s Resolution Rules.',
        ],
      },
      {
        id: 'sec-6',
        shortTitle: 'Demo Mode',
        title: '6. Demo & Paper-Trading Mode',
        body: [
          'FOLDEXC offers a optional paper-trading Demo Mode (initialized with 2,500.00 simulated USDC and 12.50 Devnet SOL, plus optional simulated demo positions) for testing, evaluation, and demonstration.',
          'Demo Mode paper-trading balances have zero real-world monetary value and cannot be redeemed or bridged to Solana Mainnet.',
        ],
      },
      {
        id: 'sec-7',
        shortTitle: 'x402 & AI Agent Usage',
        title: '7. x402 Protocol Micropayments & Autonomous AI Agent Usage',
        body: [
          'Certain intelligence, audit, and market synthesis endpoints settle via HTTP 402 Payment Required challenges in SPL USDC. Micropayments are final upon on-chain settlement and grant immediate access to the requested payload.',
          'Programmatic access via https://foldexc.xyz/api/mcp, llms.txt, and foldexc/foldexc-labs agent skills must respect rate limits and may not be used to disrupt service availability.',
        ],
      },
      {
        id: 'sec-8',
        shortTitle: 'Guard & Newswire',
        title: '8. Token Guard Audit Scores & 24/7 Newswire Disclaimers',
        body: [
          'Automated Guard safety scores (evaluating mint authority, freeze authority, LP status, and top-holder concentration), RugCheck/Tokens.xyz metadata, AI Chat synthesis, and 24/7 Newswire feeds are informational tools only.',
          'They do not constitute financial, legal, or tax advice, nor do they guarantee that any token is free from smart-contract exploits or rug-pull risk.',
        ],
      },
      {
        id: 'sec-9',
        shortTitle: 'Open-Source & IP',
        title: '9. Open-Source License & Intellectual Property',
        body: [
          'Our public developer SDK, MCP configuration templates, and agent skills published at https://github.com/foldexc/foldexc-labs are licensed under the MIT License.',
          'The FOLDEXC name, pixel wordmark, visual design system, and proprietary gateway orchestration remain the intellectual property of FOLDEXC.',
        ],
      },
      {
        id: 'sec-10',
        shortTitle: 'Liability & Governing Law',
        title: '10. Limitation of Liability, Indemnification & Governing Law',
        body: [
          'FOLDEXC IS PROVIDED ON AN "AS IS" AND "AS AVAILABLE" BASIS WITHOUT WARRANTIES OF ANY KIND. To the maximum extent permitted by law, FOLDEXC shall not be liable for any direct, indirect, incidental, or consequential damages arising from RPC latency, oracle discrepancies, smart-contract vulnerabilities in third-party protocols, or user signing errors.',
          'You agree to indemnify and hold harmless FOLDEXC and its contributors from claims arising out of your violation of these Terms or applicable law.',
        ],
      },
    ],
  },
};

export default function LegalPage({ mode }: LegalPageProps) {
  const { theme, toggleTheme } = useTheme();
  const doc = LEGAL_CONTENT[mode];
  const [activeId, setActiveId] = useState<string>(doc.sections[0]?.id ?? 'sec-1');

  useEffect(() => {
    document.title = mode === 'privacy' ? 'Privacy Policy · FOLDEXC' : 'Terms of Service · FOLDEXC';
    setActiveId(LEGAL_CONTENT[mode].sections[0]?.id ?? 'sec-1');
  }, [mode]);

  return (
    <div className="min-h-screen bg-[#F3EFE6] text-[#181816] dark:bg-[#161513] dark:text-[#F2EFE9]">
      {/* Header */}
      <header className="sticky top-0 z-20 border-b border-[#DCD6C8] bg-[#F3EFE6]/95 backdrop-blur-sm dark:border-[#2A2926] dark:bg-[#161513]/95">
        <div className="mx-auto flex h-14 max-w-5xl items-center justify-between gap-4 px-4 sm:px-6">
          <div className="flex items-center gap-3">
            <a href={getMarketingUrl()} className="flex items-center gap-2">
              <FoldexcMark size={20} />
              <span className="font-semibold tracking-tight">FOLDEXC</span>
            </a>
            <a
              href={getAppUrl('/app')}
              className="inline-flex items-center gap-1.5 rounded-full border border-[#DCD6C8] bg-[#EBE6DA] px-3 py-1 text-[12px] font-medium text-[#4A4842] transition-colors hover:border-[#1B4D2E]/40 hover:text-[#181816] dark:border-[#2A2926] dark:bg-[#1E1D1A] dark:text-[#B8B4AC] dark:hover:text-[#F2EFE9]"
            >
              <ArrowLeft className="h-3.5 w-3.5" />
              Open App
            </a>
          </div>

          <div className="flex items-center gap-4 text-[13px] font-medium text-[#4A4842] dark:text-[#B8B4AC]">
            <Link
              to="/privacy"
              className={`transition-colors hover:text-[#181816] dark:hover:text-[#F2EFE9] ${
                mode === 'privacy' ? 'font-semibold text-[#1B4D2E] dark:text-[#4ADE80]' : ''
              }`}
            >
              Privacy
            </Link>
            <Link
              to="/terms"
              className={`transition-colors hover:text-[#181816] dark:hover:text-[#F2EFE9] ${
                mode === 'terms' ? 'font-semibold text-[#1B4D2E] dark:text-[#4ADE80]' : ''
              }`}
            >
              Terms
            </Link>
            <a
              href={getDocsUrl()}
              className="transition-colors hover:text-[#181816] dark:hover:text-[#F2EFE9]"
            >
              Docs
            </a>
            <button
              type="button"
              onClick={toggleTheme}
              aria-label={theme === 'dark' ? 'Switch to light theme' : 'Switch to dark theme'}
              className="rounded-xl border border-[#DCD6C8] bg-[#EBE6DA] p-1.5 text-[#4A4842] transition-colors hover:text-[#181816] dark:border-[#2A2926] dark:bg-[#1E1D1A] dark:text-[#B8B4AC] dark:hover:text-[#F2EFE9]"
            >
              {theme === 'dark' ? <Sun className="h-4 w-4" /> : <Moon className="h-4 w-4" />}
            </button>
          </div>
        </div>
      </header>

      {/* Main Article + Sticky TOC */}
      <main className="mx-auto max-w-5xl px-4 py-10 sm:px-6 sm:py-12">
        <div className="max-w-3xl">
          <div className="text-[11px] font-semibold uppercase tracking-[0.12em] text-[#1B4D2E] dark:text-[#4ADE80]">
            {doc.eyebrow}
          </div>
          <h1 className="font-editorial mt-2 text-[38px] font-semibold leading-tight tracking-tight sm:text-[44px]">
            {doc.title}
          </h1>
          <p className="mt-3 text-[16px] leading-relaxed text-[#4A4842] dark:text-[#B8B4AC]">
            {doc.subtitle}
          </p>
          <div className="mt-4 inline-flex items-center rounded-full border border-[#DCD6C8] bg-[#EBE6DA] px-3 py-1 font-mono text-[12px] text-[#6E6B63] dark:border-[#2A2926] dark:bg-[#1E1D1A] dark:text-[#9A968E]">
            {doc.updated}
          </div>
        </div>

        <hr className="my-8 border-[#DCD6C8] dark:border-[#2A2926]" />

        <div className="grid grid-cols-1 gap-8 lg:grid-cols-[240px_1fr]">
          {/* Quick-Jump Table of Contents */}
          <aside className="lg:sticky lg:top-20 lg:self-start">
            <nav
              aria-label="Table of contents"
              className="rounded-2xl border border-[#DCD6C8] bg-[#EBE6DA] p-4 dark:border-[#2A2926] dark:bg-[#1E1D1A]"
            >
              <div className="mb-2.5 font-mono text-[10.5px] font-bold uppercase tracking-[0.1em] text-[#6E6B63] dark:text-[#9A968E]">
                On this page
              </div>
              <ul className="space-y-1">
                {doc.sections.map((sec, idx) => {
                  const isActive = activeId === sec.id;
                  return (
                    <li key={sec.id}>
                      <a
                        href={`#${sec.id}`}
                        onClick={() => setActiveId(sec.id)}
                        className={`block rounded-lg px-2.5 py-1.5 text-[12.5px] leading-snug transition-colors ${
                          isActive
                            ? 'bg-[#F3EFE6] font-semibold text-[#1B4D2E] dark:bg-[#161513] dark:text-[#4ADE80]'
                            : 'text-[#4A4842] hover:bg-[#F3EFE6]/60 hover:text-[#181816] dark:text-[#B8B4AC] dark:hover:bg-[#161513]/60 dark:hover:text-[#F2EFE9]'
                        }`}
                      >
                        <span className="mr-1.5 font-mono text-[10.5px] opacity-65">
                          {String(idx + 1).padStart(2, '0')}
                        </span>
                        {sec.shortTitle}
                      </a>
                    </li>
                  );
                })}
              </ul>
            </nav>
          </aside>

          {/* Sections */}
          <div className="space-y-6">
            {doc.sections.map((sec) => (
              <section
                key={sec.id}
                id={sec.id}
                className="scroll-mt-20 rounded-2xl border border-[#DCD6C8] bg-[#EBE6DA] p-6 dark:border-[#2A2926] dark:bg-[#1E1D1A]"
              >
                <h2 className="font-editorial text-[22px] font-semibold tracking-tight">
                  {sec.title}
                </h2>
                <div className="mt-3 space-y-3 text-[14.5px] leading-relaxed text-[#2D2C28] dark:text-[#D5D1C8]">
                  {sec.body.map((p, i) => (
                    <p key={i}>{p}</p>
                  ))}
                  {sec.bullets && (
                    <ul className="list-disc space-y-1.5 pl-5 pt-1 text-[14px]">
                      {sec.bullets.map((b, i) => (
                        <li key={i}>{b}</li>
                      ))}
                    </ul>
                  )}
                </div>
              </section>
            ))}
          </div>
        </div>
      </main>
    </div>
  );
}
