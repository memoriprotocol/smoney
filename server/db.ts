import { Pool } from 'pg';

export interface DbUserProfile {
  wallet: string;
  watchlist: string[];
  baskets: unknown[];
  preferences: Record<string, unknown>;
  updatedAt: string;
}

export interface DbChatSession {
  id: string;
  wallet: string;
  title: string;
  messages: unknown[];
  updatedAt: string;
}

export interface DbReceiptRow {
  id: string;
  wallet: string;
  provider: string;
  providerTitle: string;
  endpoint: string;
  amountUsdc: number;
  baseUsdc: number;
  feeUsdc: number;
  protocol: string;
  scheme: string;
  network: string;
  signature: string;
  settledAt: string;
  elapsedMs: number;
  status: string;
  prompt: string;
}

let pool: Pool | null = null;
let initPromise: Promise<boolean> | null = null;
let dbReady = false;

const memProfiles = new Map<string, DbUserProfile>();
const memChats = new Map<string, Map<string, DbChatSession>>();

function getDatabaseUrl(): string {
  return String(process.env.DATABASE_URL ?? '').trim();
}

export function isDbEnabled(): boolean {
  return dbReady && pool !== null;
}

export async function initDatabase(): Promise<boolean> {
  if (dbReady) return true;
  if (initPromise) return initPromise;

  const url = getDatabaseUrl();
  if (!url) {
    return false;
  }

  initPromise = (async () => {
    try {
      const useSsl =
        process.env.PGSSLMODE !== 'disable' &&
        !/localhost|127\.0\.0\.1/i.test(url);

      pool = new Pool({
        connectionString: url,
        max: 10,
        idleTimeoutMillis: 30_000,
        connectionTimeoutMillis: 8_000,
        ...(useSsl ? { ssl: { rejectUnauthorized: false } } : {}),
      });

      await pool.query(`
        CREATE TABLE IF NOT EXISTS user_profiles (
          wallet TEXT PRIMARY KEY,
          watchlist JSONB NOT NULL DEFAULT '[]'::jsonb,
          baskets JSONB NOT NULL DEFAULT '[]'::jsonb,
          preferences JSONB NOT NULL DEFAULT '{}'::jsonb,
          updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
        );

        CREATE TABLE IF NOT EXISTS user_chat_sessions (
          id TEXT PRIMARY KEY,
          wallet TEXT NOT NULL,
          title TEXT NOT NULL DEFAULT 'New Chat',
          messages JSONB NOT NULL DEFAULT '[]'::jsonb,
          updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
        );
        CREATE INDEX IF NOT EXISTS idx_user_chat_wallet ON user_chat_sessions (wallet, updated_at DESC);

        CREATE TABLE IF NOT EXISTS user_receipts (
          id TEXT PRIMARY KEY,
          wallet TEXT NOT NULL,
          provider TEXT NOT NULL,
          provider_title TEXT NOT NULL,
          endpoint TEXT NOT NULL,
          amount_usdc DOUBLE PRECISION NOT NULL,
          base_usdc DOUBLE PRECISION NOT NULL DEFAULT 0,
          fee_usdc DOUBLE PRECISION NOT NULL DEFAULT 0,
          protocol TEXT NOT NULL DEFAULT 'x402',
          scheme TEXT NOT NULL DEFAULT 'exact',
          network TEXT NOT NULL DEFAULT 'mainnet-beta',
          signature TEXT NOT NULL,
          settled_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
          elapsed_ms INTEGER NOT NULL DEFAULT 0,
          status TEXT NOT NULL DEFAULT 'settled',
          prompt TEXT NOT NULL DEFAULT ''
        );
        CREATE INDEX IF NOT EXISTS idx_user_receipts_wallet ON user_receipts (wallet, settled_at DESC);

        CREATE TABLE IF NOT EXISTS x402_used_signatures (
          signature TEXT PRIMARY KEY,
          wallet TEXT NOT NULL,
          asset TEXT NOT NULL,
          created_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
        );
      `);

      dbReady = true;
      // eslint-disable-next-line no-console
      console.info('[foldexc-db] PostgreSQL connected and schema verified');
      return true;
    } catch (err) {
      // eslint-disable-next-line no-console
      console.warn(
        '[foldexc-db] PostgreSQL unavailable, using in-memory storage:',
        err instanceof Error ? err.message : String(err),
      );
      pool = null;
      dbReady = false;
      return false;
    }
  })();

  return initPromise;
}

export async function dbGetProfile(wallet: string): Promise<DbUserProfile> {
  const key = wallet.trim();
  if (isDbEnabled() && pool) {
    const res = await pool.query(
      'SELECT wallet, watchlist, baskets, preferences, updated_at FROM user_profiles WHERE wallet = $1',
      [key],
    );
    if (res.rows[0]) {
      const r = res.rows[0];
      return {
        wallet: r.wallet,
        watchlist: Array.isArray(r.watchlist) ? r.watchlist : [],
        baskets: Array.isArray(r.baskets) ? r.baskets : [],
        preferences: r.preferences && typeof r.preferences === 'object' ? r.preferences : {},
        updatedAt: new Date(r.updated_at).toISOString(),
      };
    }
  }
  return (
    memProfiles.get(key) ?? {
      wallet: key,
      watchlist: [],
      baskets: [],
      preferences: {},
      updatedAt: new Date().toISOString(),
    }
  );
}

export async function dbUpsertProfile(
  wallet: string,
  patch: Partial<Pick<DbUserProfile, 'watchlist' | 'baskets' | 'preferences'>>,
): Promise<DbUserProfile> {
  const cur = await dbGetProfile(wallet);
  const next: DbUserProfile = {
    wallet: wallet.trim(),
    watchlist: patch.watchlist ?? cur.watchlist,
    baskets: patch.baskets ?? cur.baskets,
    preferences: patch.preferences ? { ...cur.preferences, ...patch.preferences } : cur.preferences,
    updatedAt: new Date().toISOString(),
  };

  if (isDbEnabled() && pool) {
    await pool.query(
      `INSERT INTO user_profiles (wallet, watchlist, baskets, preferences, updated_at)
       VALUES ($1, $2::jsonb, $3::jsonb, $4::jsonb, NOW())
       ON CONFLICT (wallet) DO UPDATE SET
         watchlist = EXCLUDED.watchlist,
         baskets = EXCLUDED.baskets,
         preferences = EXCLUDED.preferences,
         updated_at = NOW()`,
      [
        next.wallet,
        JSON.stringify(next.watchlist),
        JSON.stringify(next.baskets),
        JSON.stringify(next.preferences),
      ],
    );
  } else {
    memProfiles.set(next.wallet, next);
  }
  return next;
}

export async function dbListChatSessions(wallet: string): Promise<DbChatSession[]> {
  const key = wallet.trim();
  if (isDbEnabled() && pool) {
    const res = await pool.query(
      'SELECT id, wallet, title, messages, updated_at FROM user_chat_sessions WHERE wallet = $1 ORDER BY updated_at DESC LIMIT 50',
      [key],
    );
    return res.rows.map((r) => ({
      id: r.id,
      wallet: r.wallet,
      title: r.title,
      messages: Array.isArray(r.messages) ? r.messages : [],
      updatedAt: new Date(r.updated_at).toISOString(),
    }));
  }
  const map = memChats.get(key);
  return map ? Array.from(map.values()) : [];
}

export async function dbUpsertChatSession(session: DbChatSession): Promise<DbChatSession> {
  const next: DbChatSession = {
    ...session,
    updatedAt: new Date().toISOString(),
  };
  if (isDbEnabled() && pool) {
    await pool.query(
      `INSERT INTO user_chat_sessions (id, wallet, title, messages, updated_at)
       VALUES ($1, $2, $3, $4::jsonb, NOW())
       ON CONFLICT (id) DO UPDATE SET
         title = EXCLUDED.title,
         messages = EXCLUDED.messages,
         updated_at = NOW()`,
      [next.id, next.wallet, next.title, JSON.stringify(next.messages)],
    );
  } else {
    const map = memChats.get(next.wallet) ?? new Map<string, DbChatSession>();
    map.set(next.id, next);
    memChats.set(next.wallet, map);
  }
  return next;
}

export async function dbDeleteChatSession(wallet: string, id: string): Promise<void> {
  if (isDbEnabled() && pool) {
    await pool.query('DELETE FROM user_chat_sessions WHERE id = $1 AND wallet = $2', [id, wallet]);
  } else {
    memChats.get(wallet)?.delete(id);
  }
}

export async function dbInsertReceipt(r: DbReceiptRow): Promise<void> {
  if (!isDbEnabled() || !pool) return;
  try {
    await pool.query(
      `INSERT INTO user_receipts
        (id, wallet, provider, provider_title, endpoint, amount_usdc, base_usdc, fee_usdc, protocol, scheme, network, signature, settled_at, elapsed_ms, status, prompt)
       VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13,$14,$15,$16)
       ON CONFLICT (id) DO NOTHING`,
      [
        r.id,
        r.wallet,
        r.provider,
        r.providerTitle,
        r.endpoint,
        r.amountUsdc,
        r.baseUsdc,
        r.feeUsdc,
        r.protocol,
        r.scheme,
        r.network,
        r.signature,
        r.settledAt,
        r.elapsedMs,
        r.status,
        r.prompt,
      ],
    );
  } catch {
    // non-fatal
  }
}

export async function dbListReceipts(wallet?: string, limit = 100): Promise<DbReceiptRow[]> {
  if (!isDbEnabled() || !pool) return [];
  const res = wallet
    ? await pool.query(
        'SELECT * FROM user_receipts WHERE wallet = $1 ORDER BY settled_at DESC LIMIT $2',
        [wallet, limit],
      )
    : await pool.query('SELECT * FROM user_receipts ORDER BY settled_at DESC LIMIT $1', [limit]);

  return res.rows.map((r) => ({
    id: r.id,
    wallet: r.wallet,
    provider: r.provider,
    providerTitle: r.provider_title,
    endpoint: r.endpoint,
    amountUsdc: Number(r.amount_usdc),
    baseUsdc: Number(r.base_usdc),
    feeUsdc: Number(r.fee_usdc),
    protocol: r.protocol,
    scheme: r.scheme,
    network: r.network,
    signature: r.signature,
    settledAt: new Date(r.settled_at).toISOString(),
    elapsedMs: Number(r.elapsed_ms),
    status: r.status,
    prompt: r.prompt,
  }));
}

export async function dbHasUsedSignature(sig: string): Promise<boolean> {
  if (!isDbEnabled() || !pool) return false;
  const res = await pool.query('SELECT 1 FROM x402_used_signatures WHERE signature = $1', [sig]);
  return (res.rowCount ?? 0) > 0;
}

export async function dbRecordUsedSignature(sig: string, wallet: string, asset: string): Promise<void> {
  if (!isDbEnabled() || !pool) return;
  await pool.query(
    `INSERT INTO x402_used_signatures (signature, wallet, asset) VALUES ($1, $2, $3) ON CONFLICT (signature) DO NOTHING`,
    [sig, wallet, asset],
  );
}
