import { useEffect, useState } from 'react';
import { Check, Copy, Play, Search, Sparkles, Terminal } from 'lucide-react';
import { StandalonePageShell } from '../components/StandalonePageShell';
import { ProviderLogo } from '../components/ProviderLogo';
import { useWorkspace } from '../context/WorkspaceProvider';

interface SkillItem {
  id: string;
  cmd: string;
  title: string;
  category: 'Wallets & Flows' | 'Token Security' | 'Solana Perps' | 'News & Macro';
  provider: string;
  description: string;
  prompt: string;
  mcpTool: string;
  mcpArgs: Record<string, unknown>;
}

const SKILLS: SkillItem[] = [
  {
    id: 'wallet',
    cmd: '/wallet',
    title: 'Solana Wallet Portfolio & Flows',
    category: 'Wallets & Flows',
    provider: 'Solana RPC',
    description: 'Scan live SOL balance and SPL token holdings for any Solana address.',
    prompt: 'Scan the SPL asset portfolio and SOL balance of Solana wallet G2YxRa6wt1qePMwfJzdXZG62ej4qaTC7YURzuh2Lwd3t',
    mcpTool: 'solana_wallet_portfolio',
    mcpArgs: { address: 'G2YxRa6wt1qePMwfJzdXZG62ej4qaTC7YURzuh2Lwd3t' },
  },
  {
    id: 'whales',
    cmd: '/whales',
    title: 'Whale Flow & Smart Money Attribution',
    category: 'Wallets & Flows',
    provider: 'DexScreener + Solana',
    description: 'Track live high-volume Solana DEX pools, buy/sell counts, and 24h liquidity flows.',
    prompt: 'Track live high-volume whale flows across top Solana DEX pools',
    mcpTool: 'solana_whale_flows',
    mcpArgs: { limit: 6 },
  },
  {
    id: 'screen',
    cmd: '/screen',
    title: 'Wallet & Mint Risk Screening',
    category: 'Wallets & Flows',
    provider: 'RugCheck + Solana RPC',
    description: 'Screen a Solana address or SPL mint for on-chain owner state, recent signatures, and RugCheck risk flags.',
    prompt: 'Screen Solana SPL mint JUPyiwrYJFskUPiHa7hkeR8VUtAeFoSYbKedZNsDvCN via RugCheck and Solana RPC',
    mcpTool: 'solana_wallet_screen',
    mcpArgs: { address: 'JUPyiwrYJFskUPiHa7hkeR8VUtAeFoSYbKedZNsDvCN' },
  },
  {
    id: 'token',
    cmd: '/token',
    title: 'Tokens.xyz & RugCheck Mint Audit',
    category: 'Token Security',
    provider: 'Tokens.xyz + RugCheck',
    description: 'Verify canonical metadata, liquidity, variants, and risk score before swapping on Solana.',
    prompt: 'Analyze JUP on Solana via Tokens.xyz and check RugCheck safety score',
    mcpTool: 'tokens_xyz_audit',
    mcpArgs: { symbolOrMint: 'JUP' },
  },
  {
    id: 'perps',
    cmd: '/perps',
    title: 'Jupiter Perps & Market Funding Matrix',
    category: 'Solana Perps',
    provider: 'Jupiter Perps + CoinGecko',
    description: 'Compare 1h funding rates, open interest, and Pyth price oracle spreads across Solana markets (read-only).',
    prompt: 'Analyze Jupiter Perps and Solana market funding & OI for SOL-PERP',
    mcpTool: 'solana_perps_markets',
    mcpArgs: { symbol: 'SOL' },
  },
  {
    id: 'news',
    cmd: '/news',
    title: 'Solana Catalyst & Newswire Digest',
    category: 'News & Macro',
    provider: 'FOLDEXC Wire + Tokens.xyz',
    description: 'Summarize breaking Solana & macro headlines and assess immediate price impact.',
    prompt: 'Summarize breaking Solana news and assess its price impact',
    mcpTool: 'solana_breaking_news',
    mcpArgs: { limit: 4 },
  },
  {
    id: 'megafilter',
    cmd: '/megafilter',
    title: 'CoinGecko Long-Tail Pool Megafilter',
    category: 'Wallets & Flows',
    provider: 'CoinGecko Analyst',
    description: 'Screen trending & brand-new Solana DEX pools via CoinGecko Analyst API by liquidity, 24h volume, age & buy pressure.',
    prompt: 'Screen Solana long-tail DEX pools via CoinGecko Analyst Megafilter with min $10K liquidity',
    mcpTool: 'coingecko_longtail_megafilter',
    mcpArgs: { mode: 'all', minLiquidityUsd: 10000, limit: 6 },
  },
  {
    id: 'stocks',
    cmd: '/stocks',
    title: 'CoinGecko Tokenized Stocks (Solana)',
    category: 'Token Security',
    provider: 'CoinGecko Analyst',
    description: 'Fetch live CoinGecko Analyst market & Solana on-chain telemetry for tokenized equities (NVDAx, TSLAx, AAPLx, COINx, SPYx).',
    prompt: 'Fetch live CoinGecko Analyst market data for tokenized stocks on Solana (NVDAx, TSLAx, AAPLx, SPYx)',
    mcpTool: 'coingecko_tokenized_stocks',
    mcpArgs: { limit: 10 },
  },
  {
    id: 'hunter',
    cmd: '/hunter',
    title: 'Autonomous x402 Alpha Hunter',
    category: 'Wallets & Flows',
    provider: 'CoinGecko + x402',
    description: 'Scan CoinGecko Analyst Solana new/trending pools, settle 0.005 USDC via x402 for OHLCV + RugCheck, and score Alpha Conviction (0-100).',
    prompt: 'Run Autonomous x402 Alpha Hunter across Solana new & trending pools',
    mcpTool: 'coingecko_x402_alpha_hunter',
    mcpArgs: {},
  },
  {
    id: 'basket',
    cmd: '/basket',
    title: 'Long-Tail & xStocks Basket Backtest',
    category: 'Solana Perps',
    provider: 'CoinGecko Analyst',
    description: 'Backtest a weighted 3-5 asset portfolio (e.g. 50% NVDAx + 30% JUP + 20% SOL) using CoinGecko Analyst 7D/30D market charts.',
    prompt: 'Backtest a 50% NVDAx + 30% JUP + 20% SOL Solana basket over 7 days',
    mcpTool: 'coingecko_custom_basket',
    mcpArgs: { days: 7, items: [{ idOrSymbol: 'NVDAx', weightPct: 50 }, { idOrSymbol: 'JUP', weightPct: 30 }, { idOrSymbol: 'SOL', weightPct: 20 }] },
  },
];

function buildMcpCurlCommand(skill: SkillItem): string {
  const payload = JSON.stringify({
    jsonrpc: '2.0',
    id: 1,
    method: 'tools/call',
    params: { name: skill.mcpTool, arguments: skill.mcpArgs },
  });
  return `curl -sS -X POST https://app.foldexc.xyz/api/mcp -H "Content-Type: application/json" -d '${payload}'`;
}

function formatMcpLiveBody(rawText: string): string {
  try {
    const parsed = JSON.parse(rawText) as {
      result?: { content?: Array<{ type?: string; text?: string }>; isError?: boolean };
      error?: unknown;
    };
    const innerText = parsed?.result?.content?.[0]?.text;
    if (typeof innerText === 'string') {
      try {
        return JSON.stringify(JSON.parse(innerText), null, 2);
      } catch {
        return innerText;
      }
    }
    return JSON.stringify(parsed, null, 2);
  } catch {
    return rawText;
  }
}

export default function SkillsPage() {
  const { sendToChat } = useWorkspace();
  const [query, setQuery] = useState('');
  const [copiedId, setCopiedId] = useState<string | null>(null);
  const [runningSkillId, setRunningSkillId] = useState<string | null>(null);
  const [skillOutputs, setSkillOutputs] = useState<Record<string, { status: number; ms: number; body: string }>>({});

  useEffect(() => {
    document.title = 'Agent Skills · MCP & Slash Commands · FOLDEXC';
  }, []);

  const filtered = SKILLS.filter(
    (s) =>
      !query.trim() ||
      s.title.toLowerCase().includes(query.toLowerCase()) ||
      s.cmd.toLowerCase().includes(query.toLowerCase()) ||
      s.description.toLowerCase().includes(query.toLowerCase()),
  );

  const handleCopy = (skill: SkillItem) => {
    const curlCmd = buildMcpCurlCommand(skill);
    if (navigator.clipboard?.writeText) {
      void navigator.clipboard.writeText(curlCmd).catch(() => {});
    } else {
      const ta = document.createElement('textarea');
      ta.value = curlCmd;
      ta.style.position = 'fixed';
      ta.style.opacity = '0';
      document.body.appendChild(ta);
      ta.select();
      try {
        document.execCommand('copy');
      } finally {
        document.body.removeChild(ta);
      }
    }
    setCopiedId(skill.id);
    window.setTimeout(() => setCopiedId(null), 1600);
  };

  const runLiveSkill = async (skill: SkillItem) => {
    setRunningSkillId(skill.id);
    const t0 = performance.now();
    try {
      const res = await fetch('/api/mcp', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          jsonrpc: '2.0',
          id: Date.now(),
          method: 'tools/call',
          params: { name: skill.mcpTool, arguments: skill.mcpArgs },
        }),
      });
      const ms = Math.round(performance.now() - t0);
      const txt = await res.text();
      const formatted = formatMcpLiveBody(txt);
      setSkillOutputs((prev) => ({
        ...prev,
        [skill.id]: { status: res.status, ms, body: formatted.slice(0, 1400) },
      }));
    } catch (err) {
      setSkillOutputs((prev) => ({
        ...prev,
        [skill.id]: {
          status: 0,
          ms: Math.round(performance.now() - t0),
          body: err instanceof Error ? err.message : 'MCP execution failed',
        },
      }));
    } finally {
      setRunningSkillId(null);
    }
  };

  return (
    <StandalonePageShell activeNav="skills">
      <div className="flex flex-col justify-between gap-4 sm:flex-row sm:items-end">
        <div>
          <div className="inline-flex items-center gap-1.5 font-mono text-[11px] uppercase tracking-widest text-[#1B4D2E] dark:text-[#4ADE80]">
            <Sparkles className="h-3.5 w-3.5" />
            <span>MCP Skills &amp; AI Chat Presets</span>
          </div>
          <h1 className="font-editorial mt-2 text-3xl font-normal sm:text-4xl">
            Solana Agent Skills
          </h1>
          <p className="mt-1 text-[14px] text-[#5C5951] dark:text-[#A39E93]">
            Ready-to-run slash commands and live MCP tools (`POST /api/mcp`) for FOLDEXC AI Chat and coding agents.
          </p>
        </div>

        <div className="relative w-full sm:w-64">
          <Search className="pointer-events-none absolute left-3 top-1/2 h-3.5 w-3.5 -translate-y-1/2 text-[#6E6A61]" />
          <input
            type="text"
            value={query}
            onChange={(e) => setQuery(e.target.value)}
            placeholder="Search skills or /command..."
            className="h-9 w-full rounded-lg border border-[#DCD6C8] bg-[#EBE6DA] pl-8 pr-3 text-[12.5px] focus:border-[#1B4D2E] focus:outline-none dark:border-[#2A2926] dark:bg-[#1E1D1A] dark:focus:border-[#4ADE80]"
          />
        </div>
      </div>

      <div className="mt-7 grid grid-cols-1 gap-4 md:grid-cols-2 lg:grid-cols-3">
        {filtered.map((s) => {
          const liveOut = skillOutputs[s.id];
          const isRunning = runningSkillId === s.id;
          return (
            <div
              key={s.id}
              className="flex flex-col justify-between rounded-2xl border border-[#DCD6C8] bg-[#EBE6DA] p-5 dark:border-[#2A2926] dark:bg-[#1E1D1A]"
            >
              <div>
                <div className="flex items-center justify-between gap-2">
                  <code className="rounded bg-[#1B4D2E]/10 px-2 py-0.5 font-mono text-[11.5px] font-bold text-[#1B4D2E] dark:bg-[#4ADE80]/15 dark:text-[#4ADE80]">
                    {s.cmd}
                  </code>
                  <span className="inline-flex items-center gap-1.5 font-mono text-[10.5px] text-[#6E6A61] dark:text-[#A39E93]">
                    <ProviderLogo provider={s.provider} size={14} />
                    {s.provider}
                  </span>
                </div>
                <h2 className="mt-3 text-[15px] font-semibold">{s.title}</h2>
                <p className="mt-1.5 text-[13px] leading-relaxed text-[#5C5951] dark:text-[#A39E93]">
                  {s.description}
                </p>

                {liveOut && (
                  <div className="mt-3">
                    <div className="mb-1 flex items-center justify-between font-mono text-[10.5px]">
                      <span className="font-semibold text-[#1B4D2E] dark:text-[#4ADE80]">
                        MCP {s.mcpTool} · HTTP {liveOut.status}
                      </span>
                      <span className="text-[#6E6A61] dark:text-[#A39E93]">{liveOut.ms}ms</span>
                    </div>
                    <pre className="max-h-36 overflow-auto rounded-xl border border-[#DCD6C8] bg-[#F3EFE6] p-2.5 font-mono text-[10.5px] text-[#161513] dark:border-[#2A2926] dark:bg-[#161513] dark:text-[#86EFAC]">
                      {liveOut.body}
                    </pre>
                  </div>
                )}
              </div>

              <div className="mt-5 flex flex-wrap items-center gap-2 border-t border-[#DCD6C8] pt-3.5 dark:border-[#2A2926]">
                <button
                  type="button"
                  onClick={() => handleCopy(s)}
                  className="inline-flex items-center justify-center gap-1 rounded-lg border border-[#DCD6C8] bg-[#F3EFE6] px-2.5 py-1.5 font-mono text-[11px] font-medium hover:border-[#141413] dark:border-[#2A2926] dark:bg-[#161513] dark:hover:border-[#F2EFE9]"
                >
                  {copiedId === s.id ? <Check className="h-3 w-3" /> : <Copy className="h-3 w-3" />}
                  <span>{copiedId === s.id ? 'Copied' : 'Copy'}</span>
                </button>
                <button
                  type="button"
                  disabled={isRunning}
                  onClick={() => void runLiveSkill(s)}
                  className="inline-flex flex-1 items-center justify-center gap-1 rounded-lg border border-[#1B4D2E]/40 bg-[#E2E6DC] py-1.5 font-mono text-[11px] font-semibold text-[#1B4D2E] hover:border-[#1B4D2E] disabled:opacity-50 dark:border-[#4ADE80]/40 dark:bg-[#1D2620] dark:text-[#86EFAC]"
                >
                  <Terminal className="h-3 w-3" />
                  <span>{isRunning ? 'Calling...' : 'Run Skill'}</span>
                </button>
                <button
                  type="button"
                  onClick={() => sendToChat(`${s.cmd} ${s.prompt}`)}
                  className="inline-flex flex-1 items-center justify-center gap-1 rounded-lg bg-[#1B4D2E] py-1.5 font-mono text-[11px] font-semibold text-[#F3EFE6] hover:opacity-90 dark:bg-[#4ADE80] dark:text-[#161513]"
                >
                  <Play className="h-3 w-3" />
                  <span>AI Chat</span>
                </button>
              </div>
            </div>
          );
        })}
      </div>

      <div className="mt-6 rounded-xl border border-[#DCD6C8] bg-[#F3EFE6] px-4 py-3 text-[12px] text-[#5C5951] dark:border-[#2A2926] dark:bg-[#1A1917] dark:text-[#A39E93]">
        <strong className="font-semibold text-[#161513] dark:text-[#F2EFE9]">Read-Only MCP Scope & Risk Disclosure:</strong>{' '}
        All MCP tools exposed on this page are strictly read-only market intelligence and telemetry queries. Live x402 micropayments settle in SPL USDC on Solana. Nothing returned by these skills constitutes financial advice.
      </div>
    </StandalonePageShell>
  );
}
