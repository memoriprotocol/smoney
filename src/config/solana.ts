export type SolanaCluster = 'mainnet-beta' | 'devnet';

export const MAINNET_USDC_MINT = 'EPjFWdd5AufqSSqeM2qN1xzybapC8G4wEGGkZwyTDt1v';
export const DEVNET_USDC_MINT = '4zMMC9srt5Ri5X14GAgXhaHii3GnPAEERYPJgZJDncDU';

export const DEFAULT_MAINNET_RPC =
  (import.meta.env.VITE_MAINNET_RPC_URL as string) ||
  (import.meta.env.VITE_SOLANA_NETWORK === 'mainnet-beta' && import.meta.env.VITE_RPC_URL
    ? (import.meta.env.VITE_RPC_URL as string)
    : 'https://api.mainnet-beta.solana.com');

export const DEFAULT_DEVNET_RPC =
  (import.meta.env.VITE_DEVNET_RPC_URL as string) ||
  (import.meta.env.VITE_SOLANA_NETWORK !== 'mainnet-beta' && import.meta.env.VITE_RPC_URL
    ? (import.meta.env.VITE_RPC_URL as string)
    : 'https://api.devnet.solana.com');

export interface SolanaClusterConfig {
  cluster: SolanaCluster;
  label: 'Mainnet' | 'Devnet';
  rpcUrl: string;
  usdcMint: string;
}

export function getSolanaClusterConfig(cluster: SolanaCluster): SolanaClusterConfig {
  if (cluster === 'devnet') {
    return {
      cluster: 'devnet',
      label: 'Devnet',
      rpcUrl: DEFAULT_DEVNET_RPC,
      usdcMint: DEVNET_USDC_MINT,
    };
  }
  return {
    cluster: 'mainnet-beta',
    label: 'Mainnet',
    rpcUrl: DEFAULT_MAINNET_RPC,
    usdcMint: MAINNET_USDC_MINT,
  };
}
