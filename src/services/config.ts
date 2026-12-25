/**
 * Shared runtime configuration + demo-mode helpers.
 *
 * Demo Mode lets a reviewer without a Phantom wallet experience the whole
 * payment / swap / GamePay / x402 flow against a simulated balance.
 */

export type Network = 'mainnet-beta' | 'devnet' | 'testnet';

export interface FoldexcConfig {
  network: Network;
  rpcUrl: string;
  /** pay.sh x402 gateway base URL */
  payshBaseUrl: string;
  /** Wallet address that receives x402 micropayments on the hub */
  payshReceiver: string;
  /** Public site origin used to build shareable pay links */
  appOrigin: string;
  usdcMint: string;
  solNativeMint: string;
  jupiterBaseUrl: string;
  demoMode: boolean;
}

const DEVNET_USDC = '4zMMC9srt5Ri5X14GAgXhaHii3GnPAEERYPJgZJDncDU';
const MAINNET_USDC = 'EPjFWdd5AufqSSqeM2qN1xzybapC8G4wEGGkZwyTDt1v';

export const CONFIG: FoldexcConfig = {
  network: (import.meta.env.VITE_SOLANA_NETWORK as Network) || 'mainnet-beta',
  rpcUrl:
    (import.meta.env.VITE_MAINNET_RPC_URL as string) ||
    (import.meta.env.VITE_RPC_URL as string) ||
    (import.meta.env.VITE_SOLANA_NETWORK === 'devnet'
      ? 'https://api.devnet.solana.com'
      : 'https://api.mainnet-beta.solana.com'),
  payshBaseUrl: (import.meta.env.VITE_PAYSH_BASE_URL as string) || 'https://api.pay.sh',
  payshReceiver: (import.meta.env.VITE_PAYSH_RECEIVER as string) || '2wHkF9kjHUbXvZQ9SDRrupQQhweGB1zvYy4YzeDFWVfZ',
  appOrigin: (import.meta.env.VITE_APP_ORIGIN as string) || 'https://foldexc.xyz',
  usdcMint: import.meta.env.VITE_SOLANA_NETWORK === 'devnet' ? DEVNET_USDC : MAINNET_USDC,
  solNativeMint: 'So11111111111111111111111111111111111111112',
  jupiterBaseUrl: 'https://lite-api.jup.ag',
  demoMode: import.meta.env.VITE_DEMO_MODE === 'true',
};

/**
 * Base URL used by the browser to reach the Jupiter quote API.
 *
 * In dev the request goes through the Vite proxy (`/api/jupiter/*`) so the
 * browser never hits a CORS wall; in a static build it falls back to the
 * public origin, which is CORS-enabled by Jupiter.
 */
export const JUPITER_API_BASE = import.meta.env.DEV ? '/api/jupiter' : CONFIG.jupiterBaseUrl;

export const DEMO_BALANCE = {
  usdc: 2500.0,
  sol: 12.5,
};

/** Persisted demo wallet (address + fake balance) for one-click review. */
export interface DemoWallet {
  address: string;
  label: string;
  usdc: number;
  sol: number;
}

export const DEMO_WALLET: DemoWallet = {
  address: '7pygRQEcWs6PKW7RJxSGE5A3GHo4NSxC33aFKxP7D39J',
  label: 'Demo Wallet',
  usdc: DEMO_BALANCE.usdc,
  sol: DEMO_BALANCE.sol,
};

/** Stable pseudo-random generator so demo data is deterministic across renders. */
export function seeded(seed: number) {
  let s = seed % 2147483647;
  if (s <= 0) s += 2147483646;
  return () => {
    s = (s * 16807) % 2147483647;
    return (s - 1) / 2147483646;
  };
}

export function shortAddr(addr: string, size = 4): string {
  if (!addr) return '';
  if (addr.length <= size * 2 + 3) return addr;
  return `${addr.slice(0, size)}…${addr.slice(-size)}`;
}

export function explorerTx(sig: string, network = CONFIG.network): string {
  const cluster = network === 'mainnet-beta' ? '' : `?cluster=${network}`;
  return `https://explorer.solana.com/tx/${sig}${cluster}`;
}

export function explorerAddr(addr: string, network = CONFIG.network): string {
  const cluster = network === 'mainnet-beta' ? '' : `?cluster=${network}`;
  return `https://explorer.solana.com/address/${addr}${cluster}`;
}

export function sleep(ms: number): Promise<void> {
  return new Promise((r) => setTimeout(r, ms));
}
