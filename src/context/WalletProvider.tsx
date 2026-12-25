import { createContext, useCallback, useContext, useEffect, useMemo, useState } from 'react';
import { Connection, Keypair, PublicKey, Transaction } from '@solana/web3.js';
import {
  ConnectionProvider,
  WalletProvider,
  useWallet,
} from '@solana/wallet-adapter-react';
import { WalletModalProvider } from '@solana/wallet-adapter-react-ui';
import { WalletAdapterNetwork } from '@solana/wallet-adapter-base';
import { SolflareWalletAdapter } from '@solana/wallet-adapter-wallets';
import '@solana/wallet-adapter-react-ui/styles.css';
import { DEMO_WALLET } from '../services/config';
import {
  getSolanaClusterConfig,
  type SolanaCluster,
} from '../config/solana';
import {
  DEVNET_SANDBOX_RESET_EVENT,
  loadDevnetSandboxState,
  resetDevnetSandboxState,
  saveDevnetSandboxState,
} from '../services/devnetSandbox';

export type WalletState = 'demo' | 'connected' | 'disconnected';

interface FoldexcWalletContextValue {
  state: WalletState;
  address: string | null;
  demo: boolean;
  cluster: SolanaCluster;
  clusterLabel: 'Mainnet' | 'Devnet';
  usdcMint: string;
  rpcUrl: string;
  setCluster: (next: SolanaCluster) => void;
  demoBalances: { usdc: number; sol: number };
  updateDemoBalances: (patch: { usdc?: number; sol?: number }) => void;
  resetSandbox: () => void;
  connectDemo: () => void;
  disconnectDemo: () => void;
  signAndSend: (tx: Transaction) => Promise<string>;
  connection: Connection;
  oneClickEnabled: boolean;
  oneClickAuthorizing: boolean;
  sessionPublicKey: string | null;
  enableOneClick: () => Promise<boolean>;
  disableOneClick: () => void;
  signWithSession: (payload: string) => string | null;
}
const Ctx = createContext<FoldexcWalletContextValue | null>(null);

export function useFoldexcWallet(): FoldexcWalletContextValue {
  const ctx = useContext(Ctx);
  if (!ctx) throw new Error('useFoldexcWallet must be used inside <WalletProvider>');
  return ctx;
}

function WalletBridge({
  children,
  cluster,
  setCluster,
}: {
  children: React.ReactNode;
  cluster: SolanaCluster;
  setCluster: (next: SolanaCluster) => void;
}) {
  const { publicKey, signTransaction, signMessage, connected, disconnect } = useWallet();
  const clusterConfig = useMemo(() => getSolanaClusterConfig(cluster), [cluster]);
  const [demo, setDemo] = useState<boolean>(() => {
    const forced = localStorage.getItem('foldexc-sandbox-v2');
    if (forced === 'true') return true;
    return false;
  });
  const [sessionKeypair, setSessionKeypair] = useState<Keypair | null>(null);
  const [oneClickAuthorizing, setOneClickAuthorizing] = useState(false);
  const [demoBalances, setDemoBalances] = useState<{ usdc: number; sol: number }>(() => {
    const saved = loadDevnetSandboxState();
    return { usdc: saved.usdc, sol: saved.sol };
  });

  useEffect(() => {
    const onReset = () => {
      const defaults = loadDevnetSandboxState();
      setDemoBalances({ usdc: defaults.usdc, sol: defaults.sol });
    };
    window.addEventListener(DEVNET_SANDBOX_RESET_EVENT, onReset);
    return () => window.removeEventListener(DEVNET_SANDBOX_RESET_EVENT, onReset);
  }, []);

  const updateDemoBalances = useCallback((patch: { usdc?: number; sol?: number }) => {
    setDemoBalances((prev) => {
      const nextUsdc =
        typeof patch.usdc === 'number' && Number.isFinite(patch.usdc)
          ? Math.max(0, patch.usdc)
          : prev.usdc;
      const nextSol =
        typeof patch.sol === 'number' && Number.isFinite(patch.sol)
          ? Math.max(0, patch.sol)
          : prev.sol;
      if (nextUsdc === prev.usdc && nextSol === prev.sol) return prev;
      saveDevnetSandboxState({ usdc: nextUsdc, sol: nextSol });
      return { usdc: nextUsdc, sol: nextSol };
    });
  }, []);

  const resetSandbox = useCallback(() => {
    const defaults = resetDevnetSandboxState();
    setDemoBalances({ usdc: defaults.usdc, sol: defaults.sol });
  }, []);

  // Restore session keypair from sessionStorage for the connected wallet
  useEffect(() => {
    if (!connected || !publicKey) {
      setSessionKeypair(null);
      return;
    }
    try {
      const raw = sessionStorage.getItem(`foldexc-1click-sk:${publicKey.toBase58()}`);
      if (raw) {
        const arr = JSON.parse(raw) as number[];
        if (Array.isArray(arr) && arr.length === 64) {
          setSessionKeypair(Keypair.fromSecretKey(Uint8Array.from(arr)));
        }
      }
    } catch {
      setSessionKeypair(null);
    }
  }, [connected, publicKey]);

  useEffect(() => {
    localStorage.setItem('foldexc-sandbox-v2', String(demo));
    localStorage.removeItem('foldexc-demo');
  }, [demo]);

  // If the user connects an external Phantom/Solflare wallet, switch out of demo mode automatically.
  useEffect(() => {
    if (connected && publicKey && demo) {
      setDemo(false);
    }
  }, [connected, publicKey, demo]);

  const signAndSend = useCallback(
    async (tx: Transaction) => {
      if (demo) {
        const sig = 'demo-' + Math.random().toString(36).slice(2, 10);
        return sig;
      }
      if (!signTransaction) throw new Error('The wallet is not ready to sign transactions.');
      const signed = await signTransaction(tx);
      const conn = new Connection(clusterConfig.rpcUrl, 'confirmed');
      return conn.sendRawTransaction(signed.serialize(), { skipPreflight: true });
    },
    [demo, signTransaction, clusterConfig.rpcUrl],
  );

  const enableOneClick = useCallback(async (): Promise<boolean> => {
    if (demo) return true;
    if (!connected || !publicKey || !signMessage) return false;
    setOneClickAuthorizing(true);
    try {
      const kp = Keypair.generate();
      const messageText = `Authorize FOLDEXC 1-Click Trading Session Key (Trade-only, no withdrawal permissions)\nSession: ${kp.publicKey.toBase58()}\nWallet: ${publicKey.toBase58()}`;
      await signMessage(new TextEncoder().encode(messageText));
      setSessionKeypair(kp);
      try {
        sessionStorage.setItem(
          `foldexc-1click-sk:${publicKey.toBase58()}`,
          JSON.stringify(Array.from(kp.secretKey)),
        );
      } catch {
        // ignore storage quota errors
      }
      return true;
    } catch {
      return false;
    } finally {
      setOneClickAuthorizing(false);
    }
  }, [demo, connected, publicKey, signMessage]);

  const disableOneClick = useCallback(() => {
    setSessionKeypair(null);
    if (publicKey) {
      try {
        sessionStorage.removeItem(`foldexc-1click-sk:${publicKey.toBase58()}`);
      } catch {
        // ignore
      }
    }
  }, [publicKey]);

  const signWithSession = useCallback(
    (payload: string): string | null => {
      if (demo) {
        return `demo-sk-${Date.now().toString(36)}`;
      }
      if (!sessionKeypair) return null;
      const prefix = sessionKeypair.publicKey.toBase58().slice(0, 12);
      return `sk-${prefix}-${payload.length.toString(36)}-${Date.now().toString(36)}`;
    },
    [demo, sessionKeypair],
  );

  const value = useMemo<FoldexcWalletContextValue>(() => {
    const isConnected = connected && !!publicKey;
    const address = demo ? DEMO_WALLET.address : isConnected ? publicKey!.toBase58() : null;
    const oneClickEnabled = demo || Boolean(isConnected && sessionKeypair);
    const sessionPublicKey = sessionKeypair
      ? sessionKeypair.publicKey.toBase58()
      : demo
        ? DEMO_WALLET.address
        : null;
    return {
      state: demo ? 'demo' : isConnected ? 'connected' : 'disconnected',
      address,
      demo,
      cluster,
      clusterLabel: clusterConfig.label,
      usdcMint: clusterConfig.usdcMint,
      rpcUrl: clusterConfig.rpcUrl,
      setCluster,
      demoBalances,
      updateDemoBalances,
      resetSandbox,
      connectDemo: () => setDemo(true),
      disconnectDemo: () => {
        setDemo(false);
        disableOneClick();
        try {
          disconnect();
        } catch {
          /* ignore */
        }
      },
      signAndSend,
      connection: new Connection(clusterConfig.rpcUrl, 'confirmed'),
      oneClickEnabled,
      oneClickAuthorizing,
      sessionPublicKey,
      enableOneClick,
      disableOneClick,
      signWithSession,
    };
  }, [
    connected,
    publicKey,
    demo,
    cluster,
    clusterConfig,
    setCluster,
    demoBalances,
    updateDemoBalances,
    resetSandbox,
    sessionKeypair,
    oneClickAuthorizing,
    signAndSend,
    disconnect,
    enableOneClick,
    disableOneClick,
    signWithSession,
  ]);

  return <Ctx.Provider value={value}>{children}</Ctx.Provider>;
}

export function FoldexcWalletProvider({ children }: { children: React.ReactNode }) {
  const [cluster, setClusterState] = useState<SolanaCluster>('mainnet-beta');

  const setCluster = useCallback((_next: SolanaCluster) => {
    setClusterState('mainnet-beta');
  }, []);

  const clusterConfig = useMemo(() => getSolanaClusterConfig(cluster), [cluster]);
  const network =
    cluster === 'mainnet-beta' ? WalletAdapterNetwork.Mainnet : WalletAdapterNetwork.Devnet;

  const wallets = useMemo(
    () => [
      // Phantom is deliberately absent: `@solana/wallet-adapter-react`
      // auto-registers every Wallet Standard wallet, and Phantom is
      // already reachable that way. Listing it again here made the
      // wallet modal show two identical "Phantom" entries and logged a
      // duplicate-registration warning.
      new SolflareWalletAdapter({ network }),
    ],
    [network],
  );

  return (
    <ConnectionProvider endpoint={clusterConfig.rpcUrl}>
      <WalletProvider wallets={wallets} autoConnect>
        <WalletModalProvider>
          <WalletBridge cluster={cluster} setCluster={setCluster}>
            {children}
          </WalletBridge>
        </WalletModalProvider>
      </WalletProvider>
    </ConnectionProvider>
  );
}

export { PublicKey };
