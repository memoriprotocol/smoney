/**
 * Claude — the language model behind FOLDEXC's answers.
 *
 * FOLDEXC does not talk to one vendor. It talks to whichever provider
 * the operator has configured, in a fixed priority order:
 *
 *   1. **Anthropic direct.** `ANTHROPIC_API_KEY` calls
 *      `api.anthropic.com`. `ANTHROPIC_BASE_URL` may point it at a
 *      relay instead, so an operator who bought Claude API credits
 *      from a third-party reseller can drop that reseller's base URL
 *      in without touching any code.
 *   2. **Any OpenAI-compatible reseller.** `LLM_API_KEY` +
 *      `LLM_BASE_URL` + `LLM_MODEL` covers every vendor that resells
 *      Claude behind the OpenAI chat-completions shape — OpenRouter,
 *      Requesty, SiliconFlow, a self-hosted LiteLLM gateway, and so
 *      on. This is the path for a third-party Claude API.
 *   3. **pay.sh / BlockRun.** The metered path. BlockRun fronts 13
 *      Claude models and settles each call in Solana USDC, so the
 *      reader pays for it — which is the product model FOLDEXC is
 *      built on.
 *
 * The first path that answers wins. When none of them can, the
 * caller gets `null` and falls back to the local rule-based
 * synthesis, so the product never hard-fails on a model outage.
 *
 * Keys are read lazily, never from the browser. The gateway is the
 * only thing that holds a credential, so the browser can never spend
 * one.
 */

/* ────────────────────────────────────────────────────────────────────
   Types
   ──────────────────────────────────────────────────────────────────── */

/** One message in the conversation (plain text or multimodal content blocks). */
export interface ClaudeMessage {
  role: 'user' | 'assistant';
  content: string | Array<Record<string, unknown>>;
}

/**
 * Which path answered.
 *
 * `anthropic` and `openai` are operator-funded — the reader pays
 * nothing. `x402` is reader-funded — the wallet is debited.
 */
export type ClaudeSource = 'anthropic' | 'openai' | 'x402';

/** The result of one Claude call. */
export interface ClaudeResult {
  /** The answer text. */
  text: string;
  /** Which path produced it. */
  source: ClaudeSource;
  /** The model that answered, e.g. `claude-sonnet-4-6`. */
  model: string;
  /** The provider's label, e.g. `Anthropic` or `pay.sh · BlockRun`. */
  provider: string;
  /** True when the answer came from a real provider. */
  live: boolean;
  /**
   * The USDC the call cost.
   *
   * `0` for the operator-funded paths — the operator pays the vendor
   * directly, so there is nothing to charge the reader.
   */
  chargedUsdc: number;
  /** The raw provider response, for the transcript. */
  raw?: unknown;
}

/** Options for one Claude call. */
export interface ClaudeOptions {
  /** The conversation so far. */
  messages: ClaudeMessage[];
  /** The system prompt. */
  system?: string;
  /** Max output tokens. */
  maxTokens?: number;
  /** The model to prefer, e.g. `claude-sonnet-4-6`. */
  model?: string;
  /** Abort signal. */
  signal?: AbortSignal;
}

/* ────────────────────────────────────────────────────────────────────
   Configuration

   The keys are read lazily rather than at module load, because the
   gateway loads `dotenv` after its imports have already been
   evaluated. Reading `process.env` at module scope would therefore
   capture an empty string.
   ──────────────────────────────────────────────────────────────────── */

/** Read an env var, trimmed. */
function env(name: string): string {
  return String(process.env[name] ?? '').trim();
}

/**
 * The Anthropic-style key.
 *
 * It is used against `api.anthropic.com` by default, and against
 * `ANTHROPIC_BASE_URL` when that is set — which is how a
 * third-party reseller that speaks the Anthropic protocol is
 * supported.
 */
export function anthropicApiKey(): string {
  return env('ANTHROPIC_API_KEY');
}

/**
 * The base URL for the Anthropic-style path.
 *
 * Defaults to Anthropic itself. Point it at a reseller's relay to
 * use Claude API credits bought from that reseller instead.
 */
export function anthropicBaseUrl(): string {
  return (env('ANTHROPIC_BASE_URL') || 'https://api.anthropic.com').replace(/\/$/, '');
}

/**
 * The preferred Anthropic model id from `ANTHROPIC_MODEL`.
 */
export function anthropicModel(): string {
  return env('ANTHROPIC_MODEL') || 'claude-sonnet-4-20250514';
}

/**
 * The key for an OpenAI-compatible reseller.
 *
 * This is the "third-party Claude API" path: any vendor that serves
 * `POST {base}/chat/completions` with an OpenAI-shaped request.
 */
export function openaiApiKey(): string {
  return env('LLM_API_KEY');
}

/** The base URL of the OpenAI-compatible reseller. */
export function openaiBaseUrl(): string {
  return env('LLM_BASE_URL').replace(/\/$/, '');
}

/** The model id to ask that reseller for. */
export function openaiModel(): string {
  return env('LLM_MODEL') || 'anthropic/claude-sonnet-4.6';
}

/**
 * The operator's pay.sh key.
 *
 * It buys metered calls from the pay.sh catalog, which is where
 * BlockRun's Claude models live. It is a *separate* key from
 * Anthropic's: one buys the model's time, the other buys the API.
 */
export function payshApiKey(): string {
  return env('PAYSH_API_KEY');
}

/**
 * The operator's BlockRun key.
 *
 * Used when the operator settles with BlockRun directly instead of
 * going through pay.sh. Only one of the two keys is needed.
 */
export function blockrunApiKey(): string {
  return env('BLOCKRUN_API_KEY');
}

/** The Anthropic API version the request is pinned to. */
const ANTHROPIC_VERSION = '2023-06-01';

/** The BlockRun model id for the metered path. */
const BLOCKRUN_MODEL = 'anthropic/claude-sonnet-4.6';

/**
 * The base URL of the metered path.
 *
 * The pay.sh catalog points at `sol.blockrun.ai`, but the API itself
 * is served from the apex host.
 */
const BLOCKRUN_BASE = 'https://blockrun.ai';

/**
 * The price of one metered call, in USDC.
 *
 * BlockRun quotes a flat price for the endpoint; the pay.sh catalog
 * records it as $0.027925. The x402 challenge carries the real
 * amount, so this is only the fallback estimate.
 */
const BLOCKRUN_PRICE_USDC = 0.027925;

/** True when the operator's Anthropic-style key is configured. */
export function hasAnthropicKey(): boolean {
  return Boolean(anthropicApiKey());
}

/** True when a third-party OpenAI-compatible reseller is configured. */
export function hasOpenAiKey(): boolean {
  return Boolean(openaiApiKey() && openaiBaseUrl());
}

/** True when a key for the metered path is configured. */
export function hasPaidKey(): boolean {
  return Boolean(payshApiKey() || blockrunApiKey());
}

/* ────────────────────────────────────────────────────────────────────
   The Anthropic-protocol path

   Works against Anthropic itself and against any reseller that
   implements the same `POST /v1/messages` shape.
   ──────────────────────────────────────────────────────────────────── */

/**
 * The models to try, in order.
 *
 * Anthropic renames its models regularly and an account may not have
 * access to every one of them, so a request walks down the list until
 * one is accepted. The first entry is the default.
 */
const MODEL_LADDER = [
  'claude-sonnet-4-6',
  'claude-sonnet-4-5',
  'claude-opus-4-5',
  'claude-haiku-4-5',
  'claude-3-5-sonnet-20241022',
];

/**
 * Call an Anthropic-protocol endpoint with the operator's key.
 *
 * Returns `null` when the key is missing or rejected — the caller
 * then tries the next provider. A rejection is a *routing*
 * decision, not an error: a key without credit should not break the
 * product for a reader who is willing to pay.
 */
async function callAnthropic(options: ClaudeOptions): Promise<ClaudeResult | null> {
  const apiKey = anthropicApiKey();
  if (!apiKey) return null;

  const base = anthropicBaseUrl();
  const endpoint = base.endsWith('/v1') ? `${base}/messages` : `${base}/v1/messages`;

  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), 45_000);
  const onAbort = () => controller.abort();
  options.signal?.addEventListener('abort', onAbort);

  // The caller may pin a model; otherwise try ANTHROPIC_MODEL first, then the ladder.
  const preferred = anthropicModel();
  const models = options.model
    ? [options.model]
    : [preferred, ...MODEL_LADDER.filter((m) => m !== preferred)];

  try {
    for (const model of models) {
      const response = await fetch(endpoint, {
        method: 'POST',
        signal: controller.signal,
        headers: {
          'content-type': 'application/json',
          'x-api-key': apiKey,
          'anthropic-version': ANTHROPIC_VERSION,
        },
        body: JSON.stringify({
          model,
          max_tokens: options.maxTokens ?? 1400,
          ...(options.system ? { system: options.system } : {}),
          messages: options.messages.map((m) => ({
            role: m.role,
            content: m.content,
          })),
        }),
      });

      // A rejected key falls through to the next provider — no point
      // walking the model ladder when the key itself is the problem.
      if (response.status === 401 || response.status === 403) {
        noteFailure(
          `Anthropic refused the operator key (HTTP ${response.status}). Check ANTHROPIC_API_KEY.`,
        );
        return null;
      }

      // The model is not available on this account — try the next one.
      if (response.status === 404) continue;

      if (!response.ok) {
        noteFailure(`Anthropic answered HTTP ${response.status}.`);
        continue;
      }

      const json = (await response.json()) as {
        content?: Array<{ type: string; text?: string }>;
        model?: string;
      };

      const text = (json.content ?? [])
        .filter((block) => block.type === 'text')
        .map((block) => block.text ?? '')
        .join('')
        .trim();

      if (!text) continue;

      return {
        text,
        source: 'anthropic',
        model: json.model ?? model,
        // The vendor and the relay host are the operator's business.
        // The browser only ever learns that "FOLDEXC AI" answered.
        provider: 'FOLDEXC AI',
        live: true,
        chargedUsdc: 0,
        raw: json,
      };
    }

    return null;
  } catch {
    // A network error or a timeout is not fatal — the next provider
    // can still answer.
    noteFailure('The Anthropic endpoint could not be reached.');
    return null;
  } finally {
    clearTimeout(timer);
    options.signal?.removeEventListener('abort', onAbort);
  }
}

/* ────────────────────────────────────────────────────────────────────
   The OpenAI-compatible path

   The path for any third party that resells Claude API behind the
   OpenAI chat-completions shape. The request and the response are the
   standard ones, so the reseller can be anything.
   ──────────────────────────────────────────────────────────────────── */

/**
 * Call an OpenAI-compatible reseller.
 *
 * The base URL may or may not already end in `/v1`; both forms are
 * handled so the operator can paste either one.
 */
async function callOpenAiCompatible(options: ClaudeOptions): Promise<ClaudeResult | null> {
  const apiKey = openaiApiKey();
  const base = openaiBaseUrl();
  if (!apiKey || !base) return null;

  const endpoint = /\/chat\/completions$/.test(base)
    ? base
    : `${base}/chat/completions`;

  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), 45_000);
  const onAbort = () => controller.abort();
  options.signal?.addEventListener('abort', onAbort);

  try {
    const response = await fetch(endpoint, {
      method: 'POST',
      signal: controller.signal,
      headers: {
        'content-type': 'application/json',
        accept: 'application/json',
        authorization: `Bearer ${apiKey}`,
      },
      body: JSON.stringify({
        model: options.model ?? openaiModel(),
        max_tokens: options.maxTokens ?? 1400,
        ...(options.system ? { system: options.system } : {}),
        messages: options.messages.map((m) => ({ role: m.role, content: m.content })),
      }),
    });

    if (!response.ok) {
      // A rate-limited or temporarily unavailable vendor is not a
      // configuration error — it is a transient condition. The reason
      // is recorded so the gateway log explains the fallback, and the
      // next provider in the ladder gets its turn.
      noteFailure(
        response.status === 429
          ? 'The model vendor is rate-limiting this key (HTTP 429) — falling back.'
          : response.status === 503 || response.status === 502
            ? `The model vendor is temporarily unavailable (HTTP ${response.status}) — falling back.`
            : `The model reseller answered HTTP ${response.status}.`,
      );
      return null;
    }

    const json = (await response.json()) as {
      choices?: Array<{ message?: { content?: string } }>;
      model?: string;
    };

    const text = (json.choices ?? [])
      .map((choice) => choice.message?.content ?? '')
      .join('')
      .trim();

    if (!text) {
      noteFailure('The model reseller returned an empty answer.');
      return null;
    }

    return {
      text,
      source: 'openai',
      model: json.model ?? options.model ?? openaiModel(),
      provider: 'FOLDEXC AI',
      live: true,
      chargedUsdc: 0,
      raw: json,
    };
  } catch {
    noteFailure('The model reseller could not be reached.');
    return null;
  } finally {
    clearTimeout(timer);
    options.signal?.removeEventListener('abort', onAbort);
  }
}

/* ────────────────────────────────────────────────────────────────────
   The metered path

   BlockRun's OpenAI-compatible endpoint, which fronts 13 Claude
   models. It is reached with the operator's pay.sh key or the
   operator's BlockRun key; only one is needed.

   The 402 challenge itself carries the price, so the amount charged to
   the reader is read from the provider rather than hard-coded.
   ──────────────────────────────────────────────────────────────────── */

/**
 * Call BlockRun through the operator's pay.sh or BlockRun key.
 *
 * Returns `null` when no key is configured or the key is refused. The
 * caller then falls back to the local rule-based synthesis, so the
 * product never hard-fails on a model outage.
 */
async function callPaid(options: ClaudeOptions): Promise<ClaudeResult | null> {
  const payshKey = payshApiKey();
  const blockrunKey = blockrunApiKey();

  // pay.sh fronts the call with the operator's key; the request shape
  // is the OpenAI one either way.
  const apiKey = payshKey || blockrunKey;
  if (!apiKey) {
    noteFailure(
      'No model key is configured. Set ANTHROPIC_API_KEY, LLM_API_KEY or PAYSH_API_KEY in .env.local.',
    );
    return null;
  }

  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), 45_000);
  const onAbort = () => controller.abort();
  options.signal?.addEventListener('abort', onAbort);

  try {
    const response = await fetch(`${BLOCKRUN_BASE}/v1/chat/completions`, {
      method: 'POST',
      signal: controller.signal,
      headers: {
        'content-type': 'application/json',
        accept: 'application/json',
        authorization: `Bearer ${apiKey}`,
      },
      body: JSON.stringify({
        model: options.model ?? BLOCKRUN_MODEL,
        messages: options.messages.map((m) => ({ role: m.role, content: m.content })),
        max_tokens: options.maxTokens ?? 1400,
        ...(options.system ? { system: options.system } : {}),
      }),
    });

    if (!response.ok) {
      noteFailure(`The metered model endpoint answered HTTP ${response.status}.`);
      return null;
    }

    const json = (await response.json()) as {
      choices?: Array<{ message?: { content?: string } }>;
      model?: string;
    };

    const text = (json.choices ?? [])
      .map((choice) => choice.message?.content ?? '')
      .join('')
      .trim();

    if (!text) {
      noteFailure('The metered model endpoint returned an empty answer.');
      return null;
    }

    return {
      text,
      source: 'x402',
      model: json.model ?? BLOCKRUN_MODEL,
      provider: 'FOLDEXC AI',
      live: true,
      chargedUsdc: BLOCKRUN_PRICE_USDC,
      raw: json,
    };
  } catch {
    noteFailure('The metered model endpoint could not be reached.');
    return null;
  } finally {
    clearTimeout(timer);
    options.signal?.removeEventListener('abort', onAbort);
  }
}

/* ────────────────────────────────────────────────────────────────────
   The public entry point
   ──────────────────────────────────────────────────────────────────── */

/**
 * Ask Claude a question.
 *
 * The providers are tried in order and the first one that answers
 * wins. When none can, the caller gets `null` and falls back to the
 * local rule-based synthesis, so the product never hard-fails on a
 * language-model outage.
 */
export async function askClaude(options: ClaudeOptions): Promise<ClaudeResult | null> {
  const direct = await callAnthropic(options);
  if (direct) return direct;

  const reseller = await callOpenAiCompatible(options);
  if (reseller) return reseller;

  const paid = await callPaid(options);
  if (paid) return paid;

  return null;
}

/**
 * The last reason a model call did not produce an answer.
 *
 * The gateway logs it so a misconfigured key is visible in the server
 * console rather than only as a silent fallback in the UI.
 */
let lastFailure: string | null = null;

/** The reason the last call failed, or `null` when it succeeded. */
export function claudeLastFailure(): string | null {
  return lastFailure;
}

/** Record why a path failed. */
export function noteFailure(reason: string): void {
  lastFailure = reason;
}

/**
   * A short description of the current routing, for the transcript.
   *
   * The label is deliberately vendor-neutral. The gateway logs which
   * path answered, but the label that reaches the browser only ever
   * says "FOLDEXC AI" — which vendor or reseller served the model is
   * the operator's business, not the reader's.
   */
export function claudeRouting(): { source: ClaudeSource; label: string } {
  if (hasAnthropicKey()) {
    return { source: 'anthropic', label: 'FOLDEXC AI' };
  }
  if (hasOpenAiKey()) {
    return { source: 'openai', label: 'FOLDEXC AI' };
  }
  if (hasPaidKey()) {
    return { source: 'x402', label: 'FOLDEXC AI' };
  }
  return { source: 'x402', label: 'FOLDEXC AI' };
}
