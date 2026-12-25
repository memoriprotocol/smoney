import {
  useEffect,
  useMemo,
  useRef,
  useState,
  type ChangeEvent,
  type KeyboardEvent,
  type ReactNode,
} from 'react';
import {
  ArrowUp,
  ChevronDown,
  FileText,
  Image as ImageIcon,
  Plus,
  Sparkles,
  Square,
  StickyNote,
  X,
  Zap,
} from 'lucide-react';
import { SLASH_COMMANDS, TASK_COMMANDS, matchesRouteCategory, routePrompt } from '../services/aiRouter';
import {
  PAYSH_PROVIDERS,
  formatPriceRange,
  formatUsd,
  TOTAL_PROVIDERS,
  type PayShProvider,
} from '../data/payshCatalog';
import { FOLDEXC_PROVIDERS } from '../data/foldexcProviders';
import { providerModeOf } from '../data/providerRoutes';
import type { ChatAttachment } from '../services/claudeApi';

export interface ComposerProps {
  /** Current text. */
  value: string;
  onChange: (v: string) => void;
  /** Send the message with optional attachments. */
  onSubmit: (attachments?: ChatAttachment[]) => void;
  /** True while a turn is running — the send button becomes a stop button. */
  busy?: boolean;
  /** Stop the running turn. */
  onStop?: () => void;
  /** Explicit provider pin (from Auto-Route matrix). */
  providerPin?: string;
  onProviderPinChange?: (slug: string | undefined) => void;
  /** Explicit category pin (from Auto-Route 6-column matrix). */
  routeCategory?: string;
  onRouteCategoryChange?: (category: string | undefined) => void;
  /** Placeholder text. */
  placeholder?: string;
  /** Extra content rendered above the toolbar (e.g. attachments). */
  children?: ReactNode;
  /** Hide the hint line under the composer. */
  hideHint?: boolean;
  /** Incrementing signal from sidebar to open the live MCP Routing Matrix popover. */
  openMatrixTick?: number;
  /** Incrementing signal from sidebar to open the Saved Prompts / Quick Presets popover. */
  openPresetsTick?: number;
}

const MATRIX_CATEGORIES: Array<{ key: string; label: string }> = [
  { key: 'all', label: 'ALL' },
  { key: 'ai_ml', label: 'AI / ML' },
  { key: 'finance', label: 'CRYPTO' },
  { key: 'data', label: 'DATA' },
  { key: 'search', label: 'SEARCH' },
  { key: 'maps', label: 'MAPS' },
  { key: 'messaging', label: 'MESSAGING' },
  { key: 'media', label: 'MEDIA' },
  { key: 'compute', label: 'COMPUTE' },
  { key: 'productivity', label: 'PRODUCTIVITY' },
  { key: 'other', label: 'OTHER' },
];

const ALL_CATALOG_PROVIDERS: PayShProvider[] = [...FOLDEXC_PROVIDERS, ...PAYSH_PROVIDERS];

interface SlashItem {
  command: string;
  provider: string;
  hint: string;
  price: string;
  template?: string;
}

function makeAttachmentId(): string {
  return `att-${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 7)}`;
}

/**
 * The AI Chat Composer.
 *
 * Features a Retro OS `+` attachment menu (Upload Image or Video,
 * Upload File CSV/JSON/TXT/PDF/MD, Add Text Note), removable preview
 * chips above the textarea, unclipped padding, a smart Auto-Route
 * pill, and a high-contrast Send (↑) / Stop (■) button.
 */
export function Composer({
  value,
  onChange,
  onSubmit,
  busy = false,
  onStop,
  providerPin,
  onProviderPinChange,
  routeCategory,
  onRouteCategoryChange,
  placeholder = 'Ask about any Solana token, market move, or x402 API...',
  children,
  hideHint = false,
  openMatrixTick = 0,
  openPresetsTick = 0,
}: ComposerProps) {
  const [slashOpen, setSlashOpen] = useState(false);
  const [slashQuery, setSlashQuery] = useState('');
  const [slashIndex, setSlashIndex] = useState(0);

  const [plusOpen, setPlusOpen] = useState(false);
  const [presetOpen, setPresetOpen] = useState(false);
  const [routeOpen, setRouteOpen] = useState(false);
  const [browseCat, setBrowseCat] = useState<string>(routeCategory ?? 'all');
  const [noteOpen, setNoteOpen] = useState(false);
  const [noteText, setNoteText] = useState('');
  const [attachments, setAttachments] = useState<ChatAttachment[]>([]);

  const textareaRef = useRef<HTMLTextAreaElement>(null);
  const slashMenuRef = useRef<HTMLDivElement>(null);
  const plusMenuRef = useRef<HTMLDivElement>(null);
  const presetMenuRef = useRef<HTMLDivElement>(null);
  const routeMenuRef = useRef<HTMLDivElement>(null);
  const mediaInputRef = useRef<HTMLInputElement>(null);
  const fileInputRef = useRef<HTMLInputElement>(null);

  /* ── Slash-command detection ─────────────────────────────────── */
  const slashItems = useMemo<SlashItem[]>(() => {
    const q = slashQuery.toLowerCase();

    const tasks: SlashItem[] = TASK_COMMANDS.filter(
      (c) =>
        c.name.includes(q) ||
        (c.aliases ?? []).some((a) => a.includes(q)) ||
        c.hint.toLowerCase().includes(q),
    ).map((c) => {
      const provider = routePrompt(`/${c.name}`).provider;
      return {
        command: c.name,
        provider: c.provider,
        hint: c.hint,
        price: formatPriceRange(provider),
        template: c.template,
      };
    });

    const providers: SlashItem[] = SLASH_COMMANDS.filter(
      (c) =>
        c.name.includes(q) ||
        (c.aliases ?? []).some((a) => a.includes(q)) ||
        c.hint.toLowerCase().includes(q),
    ).map((c) => {
      const provider = routePrompt(`/${c.name}`).provider;
      return {
        command: c.name,
        provider: c.provider,
        hint: c.hint,
        price: formatPriceRange(provider),
      };
    });

    return [...tasks, ...providers];
  }, [slashQuery]);

  useEffect(() => {
    setSlashIndex(0);
  }, [slashQuery]);

  useEffect(() => {
    if (!slashOpen) return;
    const onPointer = (e: PointerEvent) => {
      if (!slashMenuRef.current?.contains(e.target as Node)) setSlashOpen(false);
    };
    window.addEventListener('pointerdown', onPointer);
    return () => window.removeEventListener('pointerdown', onPointer);
  }, [slashOpen]);

  useEffect(() => {
    if (!plusOpen) return;
    const onPointer = (e: PointerEvent) => {
      if (!plusMenuRef.current?.contains(e.target as Node)) setPlusOpen(false);
    };
    window.addEventListener('pointerdown', onPointer);
    return () => window.removeEventListener('pointerdown', onPointer);
  }, [plusOpen]);

  useEffect(() => {
    if (!presetOpen) return;
    const onPointer = (e: PointerEvent) => {
      if (!presetMenuRef.current?.contains(e.target as Node)) setPresetOpen(false);
    };
    window.addEventListener('pointerdown', onPointer);
    return () => window.removeEventListener('pointerdown', onPointer);
  }, [presetOpen]);

  useEffect(() => {
    if (openMatrixTick > 0) {
      setBrowseCat(routeCategory ?? 'all');
      setPresetOpen(false);
      setRouteOpen(true);
    }
  }, [openMatrixTick, routeCategory]);

  useEffect(() => {
    if (openPresetsTick > 0) {
      setRouteOpen(false);
      setPresetOpen(true);
    }
  }, [openPresetsTick]);

  useEffect(() => {
    if (!routeOpen) return;
    const onPointer = (e: PointerEvent) => {
      if (!routeMenuRef.current?.contains(e.target as Node)) setRouteOpen(false);
    };
    const onKey = (e: globalThis.KeyboardEvent) => {
      if (e.key === 'Escape') setRouteOpen(false);
    };
    window.addEventListener('pointerdown', onPointer);
    window.addEventListener('keydown', onKey);
    return () => {
      window.removeEventListener('pointerdown', onPointer);
      window.removeEventListener('keydown', onKey);
    };
  }, [routeOpen]);

  const categoryCounts = useMemo(() => {
    const counts = new Map<string, number>();
    for (const c of MATRIX_CATEGORIES) {
      counts.set(
        c.key,
        ALL_CATALOG_PROVIDERS.filter((p) => matchesRouteCategory(p, c.key)).length,
      );
    }
    return counts;
  }, []);

  const browseProviders = useMemo(
    () => ALL_CATALOG_PROVIDERS.filter((p) => matchesRouteCategory(p, browseCat)),
    [browseCat],
  );

  const activeRouteLabel = useMemo(() => {
    if (providerPin) {
      const found = ALL_CATALOG_PROVIDERS.find((p) => p.slug === providerPin);
      return found ? found.title : providerPin;
    }
    if (routeCategory && routeCategory !== 'all') {
      const cat = MATRIX_CATEGORIES.find((c) => c.key === routeCategory);
      return cat ? cat.label : routeCategory.toUpperCase();
    }
    return 'Auto-Route';
  }, [providerPin, routeCategory]);

  /* ── Attachment handlers ─────────────────────────────────────── */
  async function handleMediaFiles(e: ChangeEvent<HTMLInputElement>) {
    const files = Array.from(e.target.files ?? []);
    e.target.value = '';
    setPlusOpen(false);
    for (const file of files) {
      if (file.type.startsWith('image/')) {
        const dataUrl = await new Promise<string>((resolve) => {
          const reader = new FileReader();
          reader.onload = () => resolve(String(reader.result ?? ''));
          reader.onerror = () => resolve('');
          reader.readAsDataURL(file);
        });
        if (dataUrl) {
          setAttachments((prev) => [
            ...prev,
            {
              id: makeAttachmentId(),
              kind: 'image',
              name: file.name,
              mimeType: file.type,
              data: dataUrl,
              size: file.size,
            },
          ]);
        }
      } else {
        setAttachments((prev) => [
          ...prev,
          {
            id: makeAttachmentId(),
            kind: 'video',
            name: file.name,
            mimeType: file.type || 'video/mp4',
            data: `Video file (${Math.round(file.size / 1024)} KB)`,
            size: file.size,
          },
        ]);
      }
    }
  }

  async function handleTextFiles(e: ChangeEvent<HTMLInputElement>) {
    const files = Array.from(e.target.files ?? []);
    e.target.value = '';
    setPlusOpen(false);
    for (const file of files) {
      let text = '';
      try {
        text = (await file.text()).slice(0, 50_000);
      } catch {
        text = `[Binary file: ${file.name}, ${file.size} bytes]`;
      }
      setAttachments((prev) => [
        ...prev,
        {
          id: makeAttachmentId(),
          kind: 'file',
          name: file.name,
          mimeType: file.type || 'text/plain',
          data: text,
          size: file.size,
        },
      ]);
    }
  }

  function handleAttachNote() {
    const clean = noteText.trim();
    if (!clean) return;
    setAttachments((prev) => [
      ...prev,
      {
        id: makeAttachmentId(),
        kind: 'note',
        name: `Note (${clean.length} chars)`,
        mimeType: 'text/plain',
        data: clean.slice(0, 50_000),
        size: clean.length,
      },
    ]);
    setNoteText('');
    setNoteOpen(false);
  }

  function removeAttachment(id: string) {
    setAttachments((prev) => prev.filter((a) => a.id !== id));
  }

  /* ── Submit & Keyboard ───────────────────────────────────────── */
  const hasContent = Boolean(value.trim() || attachments.length > 0);

  function triggerSubmit() {
    if (busy || !hasContent) return;
    const outgoing = attachments.length > 0 ? attachments : undefined;
    setAttachments([]);
    setNoteOpen(false);
    setPlusOpen(false);
    onSubmit(outgoing);
  }

  function applySlash(command: string, template?: string) {
    const rest = value.includes(' ') ? value.slice(value.indexOf(' ') + 1) : '';
    const next = template ? `${template}${rest}` : rest ? `/${command} ${rest}` : `/${command}`;
    onChange(next);
    setSlashOpen(false);
    setSlashQuery('');
    textareaRef.current?.focus();
  }

  function onKeyDown(e: KeyboardEvent<HTMLTextAreaElement>) {
    if (slashOpen && slashItems.length > 0) {
      if (e.key === 'ArrowDown') {
        e.preventDefault();
        setSlashIndex((i) => (i + 1) % slashItems.length);
        return;
      }
      if (e.key === 'ArrowUp') {
        e.preventDefault();
        setSlashIndex((i) => (i - 1 + slashItems.length) % slashItems.length);
        return;
      }
      if (e.key === 'Enter' || e.key === 'Tab') {
        e.preventDefault();
        applySlash(slashItems[slashIndex].command, slashItems[slashIndex].template);
        return;
      }
      if (e.key === 'Escape') {
        e.preventDefault();
        setSlashOpen(false);
        return;
      }
    }

    if (e.key === 'Enter' && !e.shiftKey) {
      e.preventDefault();
      triggerSubmit();
      return;
    }

    if (e.key === 'Escape' && slashOpen) {
      e.preventDefault();
      setSlashOpen(false);
    }
  }

  function onChangeValue(v: string) {
    onChange(v);
    if (v.startsWith('/')) {
      const token = (v.split(/\s+/)[0] ?? '').slice(1);
      setSlashQuery(token);
      setSlashOpen(true);
    } else {
      setSlashOpen(false);
      setSlashQuery('');
    }
  }

  // Auto-grow textarea up to 200px without clipping placeholder.
  useEffect(() => {
    const el = textareaRef.current;
    if (!el) return;
    el.style.height = 'auto';
    el.style.height = `${Math.max(44, Math.min(el.scrollHeight, 200))}px`;
  }, [value]);

  return (
    <div className="relative">
      {/* Hidden file inputs */}
      <input
        ref={mediaInputRef}
        type="file"
        accept="image/*,video/*"
        multiple
        onChange={(e) => void handleMediaFiles(e)}
        className="hidden"
        aria-hidden="true"
      />
      <input
        ref={fileInputRef}
        type="file"
        accept=".csv,.json,.txt,.pdf,.md,text/*"
        multiple
        onChange={(e) => void handleTextFiles(e)}
        className="hidden"
        aria-hidden="true"
      />

      {/* ── Slash-command menu ─────────────────────────────────── */}
      {slashOpen && slashItems.length > 0 && (
        <div
          ref={slashMenuRef}
          role="listbox"
          aria-label="Quick API picker"
          className="absolute bottom-full left-0 z-40 mb-2 max-h-80 w-full overflow-y-auto rounded-[6px] border-[1.5px] border-[var(--ink-border)] bg-[var(--surface-card)] shadow-[var(--sh-2)] sm:max-w-md"
        >
          <div className="border-b border-[var(--surface-line)] px-3 py-2">
            <span className="text-[12px] font-semibold text-[var(--text-tertiary)]">
              Quick actions · {TOTAL_PROVIDERS} metered APIs
            </span>
          </div>
          <ul className="p-1">
            {slashItems.map((item, i) => (
              <li key={item.command}>
                <button
                  role="option"
                  aria-selected={i === slashIndex}
                  onMouseEnter={() => setSlashIndex(i)}
                  onClick={() => applySlash(item.command, item.template)}
                  className={`flex w-full items-center gap-3 rounded-[4px] px-2.5 py-2 text-left transition ${
                    i === slashIndex ? 'bg-[var(--surface-sunken)]' : ''
                  }`}
                >
                  <code className="shrink-0 rounded bg-[var(--surface-sunken)] px-1.5 py-0.5 font-mono text-[11px] text-[var(--text-secondary)]">
                    /{item.command}
                  </code>
                  <span className="min-w-0 flex-1 truncate text-xs text-[var(--text-tertiary)]">
                    {item.hint}
                  </span>
                  <span className="shrink-0 font-mono text-[10px] text-[var(--text-quaternary)]">
                    {item.price}
                  </span>
                </button>
              </li>
            ))}
          </ul>
        </div>
      )}

      {/* ── Composer shell ─────────────────────────────────────── */}
      <div className="composer">
        {children}

        {/* Attached preview chips */}
        {attachments.length > 0 && (
          <div className="flex flex-wrap items-center gap-1.5 border-b border-[var(--surface-line)] px-3.5 pb-2 pt-2.5">
            {attachments.map((att) => (
              <span
                key={att.id}
                className="inline-flex max-w-[220px] items-center gap-1.5 rounded-[4px] border border-[var(--ink-border)] bg-[var(--surface-sunken)] px-2 py-1 text-[11.5px] font-medium text-[var(--text-primary)]"
              >
                {att.kind === 'image' ? (
                  <img
                    src={att.data}
                    alt=""
                    className="h-4 w-4 shrink-0 rounded-[2px] border border-[var(--surface-line-strong)] object-cover"
                  />
                ) : att.kind === 'note' ? (
                  <StickyNote className="h-3.5 w-3.5 shrink-0 text-[var(--accent-blue)]" aria-hidden="true" />
                ) : (
                  <FileText className="h-3.5 w-3.5 shrink-0 text-[var(--text-tertiary)]" aria-hidden="true" />
                )}
                <span className="truncate font-mono text-[11px]">{att.name}</span>
                <button
                  type="button"
                  onClick={() => removeAttachment(att.id)}
                  aria-label={`Remove ${att.name}`}
                  className="ml-0.5 rounded p-0.5 text-[var(--text-tertiary)] transition hover:bg-[var(--surface-card)] hover:text-[var(--text-primary)]"
                >
                  <X className="h-3 w-3" aria-hidden="true" />
                </button>
              </span>
            ))}
          </div>
        )}

        {/* Inline Add Text Note drawer */}
        {noteOpen && (
          <div className="border-b border-[var(--surface-line)] bg-[var(--surface-sunken)] px-3.5 py-2.5">
            <div className="mb-1.5 flex items-center justify-between">
              <span className="flex items-center gap-1.5 font-mono text-[11px] font-semibold uppercase tracking-wide text-[var(--text-secondary)]">
                <StickyNote className="h-3.5 w-3.5 text-[var(--accent-blue)]" aria-hidden="true" />
                Add Text Note
              </span>
              <button
                type="button"
                onClick={() => setNoteOpen(false)}
                className="text-[11px] text-[var(--text-tertiary)] hover:text-[var(--text-primary)]"
              >
                Cancel
              </button>
            </div>
            <textarea
              value={noteText}
              onChange={(e) => setNoteText(e.target.value)}
              rows={3}
              placeholder="Paste wallet addresses, trade logs, or research notes..."
              className="w-full resize-y rounded-[4px] border-[1.5px] border-[var(--ink-border)] bg-[var(--surface-card)] px-2.5 py-2 font-mono text-[12px] text-[var(--text-primary)] outline-none placeholder:text-[var(--text-quaternary)]"
            />
            <div className="mt-1.5 flex justify-end">
              <button
                type="button"
                onClick={handleAttachNote}
                disabled={!noteText.trim()}
                className="rounded-[4px] border-[1.5px] border-[var(--ink-border)] bg-[#141414] px-2.5 py-1 text-[11.5px] font-semibold text-[#F4F3EE] shadow-[1px_1px_0px_var(--ink-border)] transition disabled:opacity-40 dark:bg-[#ECEAE2] dark:text-[#111110]"
              >
                Attach Note
              </button>
            </div>
          </div>
        )}

        <textarea
          ref={textareaRef}
          value={value}
          onChange={(e) => onChangeValue(e.target.value)}
          onKeyDown={onKeyDown}
          rows={1}
          placeholder={placeholder}
          aria-label="Ask a question or type a /api command"
          className="block min-h-[56px] max-h-[200px] w-full resize-none bg-transparent px-4 pt-3.5 pb-2 text-[16px] leading-relaxed text-[var(--text-primary)] outline-none placeholder:text-[#8E8A80] sm:px-5 sm:pt-4 sm:text-[15px] dark:placeholder:text-[#73716A]"
        />

        {/* ── Toolbar ───────────────────────────────────────────── */}
        <div className="flex items-center gap-2 px-4 pb-3 pt-1">
          {/* Interactive Auto-Route & FOLDEXC x402 Category Matrix Popover */}
          <div className="relative" ref={routeMenuRef}>
            <button
              type="button"
              onClick={() => {
                setBrowseCat(routeCategory ?? 'all');
                setRouteOpen((v) => !v);
              }}
              aria-expanded={routeOpen}
              aria-haspopup="dialog"
              className={`inline-flex items-center gap-1.5 rounded-full border px-3.5 py-1.5 text-xs font-medium transition-colors ${
                providerPin || (routeCategory && routeCategory !== 'all')
                  ? 'border-[#1B4D2E] bg-[#1B4D2E]/10 text-[#1B4D2E] dark:border-[#4ADE80] dark:bg-[#4ADE80]/15 dark:text-[#4ADE80]'
                  : 'border-[#D8D3C8] bg-transparent text-[var(--text-primary)] hover:border-[#1B4D2E] dark:border-[#2E2D2A] dark:hover:border-[#4ADE80]'
              }`}
              title={`Route across ${TOTAL_PROVIDERS} metered APIs & FOLDEXC intelligence desks`}
            >
              <Zap
                className="h-3.5 w-3.5 text-[#1B4D2E] dark:text-[#4ADE80]"
                aria-hidden="true"
              />
              <span>{activeRouteLabel}</span>
              <ChevronDown className="h-3.5 w-3.5 text-[var(--text-muted)]" aria-hidden="true" />
            </button>

            {routeOpen && (
              <div
                role="dialog"
                aria-label="FOLDEXC Routing Matrix"
                className="os-card absolute bottom-full left-0 z-40 mb-2 w-[min(92vw,680px)] overflow-hidden"
              >
                {/* Top Mode Row */}
                <div className="flex flex-wrap items-center justify-between gap-2 border-b border-[var(--border-subtle)] bg-[var(--bg-subtle)] px-3 py-2">
                  <button
                    type="button"
                    onClick={() => {
                      onProviderPinChange?.(undefined);
                      onRouteCategoryChange?.(undefined);
                      setRouteOpen(false);
                    }}
                    className={`inline-flex items-center gap-1.5 rounded-[4px] border px-2.5 py-1 font-mono text-[11px] font-bold transition-colors ${
                      !providerPin && (!routeCategory || routeCategory === 'all')
                        ? 'border-[#1B4D3E] bg-[#1B4D3E] text-[#F7F5EE] dark:border-[#4ADE80] dark:bg-[#4ADE80] dark:text-[#161512]'
                        : 'border-[var(--border-subtle)] bg-[var(--bg-surface)] text-[var(--text-primary)] hover:border-[var(--border-strong)]'
                    }`}
                  >
                    <Zap className="h-3 w-3" aria-hidden="true" />
                    AUTO-ROUTE (SMART INTENT)
                    <span className="rounded-[2px] bg-[#161512] px-1.5 py-0.5 text-[9px] font-bold tracking-wider text-[#F7F5EE]">
                      LIVE
                    </span>
                  </button>
                  <span className="font-mono text-[10.5px] text-[var(--text-tertiary)]">
                    {ALL_CATALOG_PROVIDERS.length} providers · x402
                  </span>
                </div>

                {/* 6-Column FOLDEXC x402 Category Matrix */}
                <div className="grid grid-cols-3 border-b border-[var(--border-strong)] sm:grid-cols-6">
                  {MATRIX_CATEGORIES.map((cat) => {
                    const count = categoryCounts.get(cat.key) ?? 0;
                    const isSelected =
                      browseCat === cat.key ||
                      (!providerPin && routeCategory === cat.key);
                    return (
                      <button
                        key={cat.key}
                        type="button"
                        onClick={() => setBrowseCat(cat.key)}
                        className={`flex items-center justify-between gap-1 border-b border-r border-[var(--border-subtle)] px-2 py-2 text-left font-mono text-[10px] font-semibold transition-colors ${
                          isSelected
                            ? 'bg-[#1B4D3E] text-[#F7F5EE] dark:bg-[#4ADE80] dark:text-[#161512]'
                            : 'bg-[var(--bg-surface)] text-[var(--text-primary)] hover:bg-[var(--bg-subtle)]'
                        }`}
                      >
                        <span className="whitespace-nowrap">{cat.label}</span>
                        <span
                          className={`tabular-nums ${
                            isSelected ? 'text-[#F7F5EE]/85 dark:text-[#161512]/80' : 'text-[var(--text-tertiary)]'
                          }`}
                        >
                          {count}
                        </span>
                      </button>
                    );
                  })}
                  {/* 12th slot diagonal-hatched filler cell */}
                  <div
                    aria-hidden="true"
                    className="border-b border-[var(--border-subtle)]"
                    style={{
                      backgroundImage:
                        'repeating-linear-gradient(-45deg, transparent, transparent 4px, var(--border-subtle) 4px, var(--border-subtle) 5px)',
                    }}
                  />
                </div>

                {/* Sub-list of matching endpoints for the selected category */}
                <div className="flex flex-wrap items-center justify-between gap-2 border-b border-[var(--border-subtle)] bg-[var(--bg-subtle)] px-3 py-1.5">
                  <div className="flex items-center gap-2">
                    <span className="font-mono text-[10.5px] font-semibold uppercase text-[var(--text-tertiary)]">
                      {MATRIX_CATEGORIES.find((c) => c.key === browseCat)?.label ?? 'ALL'} ENDPOINTS ({browseProviders.length})
                    </span>
                    <span className="hidden font-mono text-[9.5px] text-[var(--text-quaternary)] sm:inline">
                      · LIVE = FOLDEXC real-time · x402 = SPL USDC wallet required
                    </span>
                  </div>
                  {browseCat !== 'all' && (
                    <button
                      type="button"
                      onClick={() => {
                        onProviderPinChange?.(undefined);
                        onRouteCategoryChange?.(browseCat);
                        setRouteOpen(false);
                      }}
                      className="rounded-[3px] border border-[#1B4D3E] bg-[#1B4D3E] px-2 py-0.5 font-mono text-[10.5px] font-bold text-[#F7F5EE] hover:opacity-90 dark:border-[#4ADE80] dark:bg-[#4ADE80] dark:text-[#161512]"
                    >
                      Use Category
                    </button>
                  )}
                </div>

                <div className="max-h-[190px] divide-y divide-[var(--border-subtle)] overflow-y-auto bg-[var(--bg-surface)]">
                  {browseProviders.map((p) => {
                    const pinned = providerPin === p.slug;
                    const isLive = providerModeOf(p.slug) === 'live';
                    const priceText = isLive
                      ? 'FREE'
                      : p.freeTier || p.minPriceUsd <= 0
                        ? 'FREE'
                        : formatUsd(p.minPriceUsd);
                    return (
                      <button
                        key={p.slug}
                        type="button"
                        onClick={() => {
                          onRouteCategoryChange?.(undefined);
                          onProviderPinChange?.(p.slug);
                          setRouteOpen(false);
                        }}
                        className={`flex w-full items-center justify-between gap-3 px-3 py-2 text-left transition-colors ${
                          pinned
                            ? 'bg-[#1B4D3E]/12 text-[#1B4D3E] dark:bg-[#4ADE80]/15 dark:text-[#4ADE80]'
                            : 'hover:bg-[var(--bg-subtle)]'
                        }`}
                      >
                        <div className="min-w-0">
                          <div className="flex items-center gap-2">
                            <span className="truncate font-mono text-[12px] font-bold text-[var(--text-primary)]">
                              {p.title}
                            </span>
                            {isLive ? (
                              <span className="shrink-0 rounded-[2px] border border-emerald-600/40 bg-emerald-500/15 px-1 py-0.2 font-mono text-[9px] font-bold tracking-wider text-emerald-700 dark:text-emerald-300">
                                LIVE
                              </span>
                            ) : (
                              <span
                                title="Requires SPL USDC wallet signature to unlock paid vendor payload"
                                className="shrink-0 rounded-[2px] border border-[var(--border-subtle)] bg-[var(--bg-subtle)] px-1 py-0.2 font-mono text-[9px] font-bold tracking-wider text-[var(--text-tertiary)]"
                              >
                                x402
                              </span>
                            )}
                            <span className="truncate font-mono text-[10px] text-[var(--text-quaternary)]">
                              {p.slug}
                            </span>
                          </div>
                          <p className="truncate text-[11px] text-[var(--text-tertiary)]">
                            {p.description}
                          </p>
                        </div>
                        <span className="shrink-0 rounded-[3px] border border-[var(--border-subtle)] bg-[var(--bg-subtle)] px-1.5 py-0.5 font-mono text-[10.5px] font-semibold tabular-nums text-[var(--text-primary)]">
                          {priceText}
                        </span>
                      </button>
                    );
                  })}
                </div>
              </div>
            )}
          </div>

          {/* Saved Prompts / Quick Presets circular button */}
          <div className="relative" ref={presetMenuRef}>
            <button
              type="button"
              onClick={() => setPresetOpen((v) => !v)}
              aria-expanded={presetOpen}
              aria-haspopup="menu"
              aria-label="Saved prompts and quick presets"
              title="Saved prompts & quick presets"
              className="flex h-8 w-8 items-center justify-center rounded-full border border-[#D8D3C8] bg-transparent text-[var(--text-secondary)] transition-colors hover:border-[#1B4D2E] hover:text-[var(--text-primary)] dark:border-[#2E2D2A] dark:hover:border-[#4ADE80]"
            >
              <Sparkles className="h-3.5 w-3.5" aria-hidden="true" />
            </button>

            {presetOpen && (
              <div
                role="menu"
                aria-label="Quick prompt presets"
                className="os-card absolute bottom-full left-0 z-40 mb-2 w-72 rounded-[14px] border border-[#D8D3C8] bg-[var(--surface-card)] p-1.5 shadow-lg dark:border-[#2E2D2A]"
              >
                <div className="px-2.5 py-1 text-[10.5px] font-semibold uppercase tracking-wider text-[var(--text-muted)]">
                  Quick Presets
                </div>
                {TASK_COMMANDS.slice(0, 5).map((cmd) => (
                  <button
                    key={cmd.name}
                    type="button"
                    role="menuitem"
                    onClick={() => {
                      onChange(cmd.template ?? `/${cmd.name} `);
                      setPresetOpen(false);
                      textareaRef.current?.focus();
                    }}
                    className="flex w-full flex-col rounded-[8px] px-2.5 py-1.5 text-left transition hover:bg-[var(--bg-subtle)]"
                  >
                    <span className="font-mono text-[11.5px] font-semibold text-[var(--text-primary)]">
                      /{cmd.name}
                    </span>
                    <span className="truncate text-[11px] text-[var(--text-secondary)]">
                      {cmd.hint}
                    </span>
                  </button>
                ))}
              </div>
            )}
          </div>

          {/* Attach / Paste Mint Address circular button */}
          <div className="relative" ref={plusMenuRef}>
            <button
              type="button"
              onClick={() => setPlusOpen((v) => !v)}
              aria-expanded={plusOpen}
              aria-haspopup="menu"
              aria-label="Attach image, file, or paste mint address"
              title="Attach image, file, or note"
              className="flex h-8 w-8 items-center justify-center rounded-full border border-[#D8D3C8] bg-transparent text-[var(--text-secondary)] transition-colors hover:border-[#1B4D2E] hover:text-[var(--text-primary)] dark:border-[#2E2D2A] dark:hover:border-[#4ADE80]"
            >
              <Plus className={`h-4 w-4 transition-transform ${plusOpen ? 'rotate-45' : ''}`} aria-hidden="true" />
            </button>

            {plusOpen && (
              <div
                role="menu"
                aria-label="Attachment options"
                className="os-card absolute bottom-full left-0 z-40 mb-2 w-64 rounded-[14px] border border-[#D8D3C8] bg-[var(--surface-card)] p-1.5 shadow-lg dark:border-[#2E2D2A]"
              >
                <button
                  type="button"
                  role="menuitem"
                  onClick={() => mediaInputRef.current?.click()}
                  className="flex w-full items-center gap-2.5 rounded-[8px] px-2.5 py-2 text-left text-[12.5px] font-medium text-[var(--text-primary)] transition hover:bg-[var(--bg-subtle)]"
                >
                  <ImageIcon className="h-4 w-4 shrink-0 text-[#1B4D2E] dark:text-[#4ADE80]" aria-hidden="true" />
                  <span>Upload Image or Video</span>
                </button>
                <button
                  type="button"
                  role="menuitem"
                  onClick={() => fileInputRef.current?.click()}
                  className="flex w-full items-center gap-2.5 rounded-[8px] px-2.5 py-2 text-left text-[12.5px] font-medium text-[var(--text-primary)] transition hover:bg-[var(--bg-subtle)]"
                >
                  <FileText className="h-4 w-4 shrink-0 text-[var(--accent-emerald)]" aria-hidden="true" />
                  <span>Upload File (CSV, JSON, TXT, PDF, MD)</span>
                </button>
                <button
                  type="button"
                  role="menuitem"
                  onClick={() => {
                    setPlusOpen(false);
                    setNoteOpen(true);
                  }}
                  className="flex w-full items-center gap-2.5 rounded-[8px] px-2.5 py-2 text-left text-[12.5px] font-medium text-[var(--text-primary)] transition hover:bg-[var(--bg-subtle)]"
                >
                  <StickyNote className="h-4 w-4 shrink-0 text-amber-500" aria-hidden="true" />
                  <span>Paste Mint / Add Text Note</span>
                </button>
              </div>
            )}
          </div>

          {/* Right side: "Enter to send" + 36x36 circular Send (↑) / Stop (■) button */}
          <div className="ml-auto flex items-center gap-3">
            {!hideHint && (
              <span className="hidden text-xs text-[#7A776F] dark:text-[#73716A] sm:inline">
                Enter to send
              </span>
            )}
            {busy ? (
              <button
                type="button"
                onClick={onStop}
                className="flex h-9 w-9 items-center justify-center rounded-full bg-[#1B4D2E] text-white transition hover:brightness-110 dark:bg-[#2E7D4B]"
                aria-label="Stop generating"
                title="Stop generating"
              >
                <Square className="h-3.5 w-3.5 fill-current" aria-hidden="true" />
              </button>
            ) : (
              <button
                type="button"
                onClick={triggerSubmit}
                disabled={!hasContent}
                className={`flex h-9 w-9 items-center justify-center rounded-full text-white transition-colors ${
                  hasContent
                    ? 'bg-[#1B4D2E] hover:bg-[#143B23] dark:bg-[#2E7D4B] dark:hover:bg-[#38945A]'
                    : 'bg-[#9C9990] opacity-70 dark:bg-[#3A3833]'
                }`}
                aria-label="Send message"
                title="Send (Enter)"
              >
                <ArrowUp className="h-4 w-4" strokeWidth={2.2} aria-hidden="true" />
              </button>
            )}
          </div>
        </div>
      </div>
    </div>
  );
}
