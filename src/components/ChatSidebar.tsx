import { useEffect, useMemo, useRef, useState } from 'react';
import {
  Bookmark,
  Check,
  ChevronDown,
  ChevronRight,
  LayoutGrid,
  MoreHorizontal,
  PanelLeft,
  Pencil,
  Pin,
  PinOff,
  Plus,
  Search,
  Trash2,
  Wallet as WalletIcon,
  X,
} from 'lucide-react';
import { useWalletModal } from '@solana/wallet-adapter-react-ui';
import { useChatSession, type ChatSession } from '../context/ChatSessionProvider';
import { useFoldexcWallet } from '../context/WalletProvider';
import { useBalance } from '../context/BalanceProvider';
import { CONFIG, shortAddr } from '../services/config';

export interface ChatSidebarProps {
  onOpenDirectory: () => void;
  onOpenPresets: () => void;
  onPickPrompt?: (prompt: string) => void;
}

export function ChatSidebar({
  onOpenDirectory,
  onOpenPresets,
}: ChatSidebarProps) {
  const {
    sessions,
    activeSessionId,
    createSession,
    selectSession,
    togglePinSession,
    renameSession,
    deleteSession,
  } = useChatSession();
  const { address, connectDemo } = useFoldexcWallet();
  const { balance } = useBalance();
  const { setVisible: openWalletModal } = useWalletModal();

  const [collapsed, setCollapsed] = useState(false);
  const [mobileOpen, setMobileOpen] = useState(false);
  const [searchOpen, setSearchOpen] = useState(false);
  const [searchQuery, setSearchQuery] = useState('');
  const [recentsOpen, setRecentsOpen] = useState(true);

  const [menuSessionId, setMenuSessionId] = useState<string | null>(null);
  const [renamingId, setRenamingId] = useState<string | null>(null);
  const [renameDraft, setRenameDraft] = useState('');
  const [toast, setToast] = useState<string | null>(null);

  const menuRef = useRef<HTMLDivElement>(null);
  const searchInputRef = useRef<HTMLInputElement>(null);
  const renameInputRef = useRef<HTMLInputElement>(null);
  const toastTimerRef = useRef<number | null>(null);

  const showToast = (msg: string) => {
    setToast(msg);
    if (toastTimerRef.current) window.clearTimeout(toastTimerRef.current);
    toastTimerRef.current = window.setTimeout(() => setToast(null), 2600);
  };

  useEffect(() => {
    return () => {
      if (toastTimerRef.current) window.clearTimeout(toastTimerRef.current);
    };
  }, []);

  useEffect(() => {
    if (searchOpen) searchInputRef.current?.focus();
  }, [searchOpen]);

  useEffect(() => {
    if (renamingId) renameInputRef.current?.focus();
  }, [renamingId]);

  useEffect(() => {
    if (!menuSessionId) return;
    const onPointer = (e: PointerEvent) => {
      if (!menuRef.current?.contains(e.target as Node)) setMenuSessionId(null);
    };
    const onKey = (e: KeyboardEvent) => {
      if (e.key === 'Escape') setMenuSessionId(null);
    };
    window.addEventListener('pointerdown', onPointer);
    window.addEventListener('keydown', onKey);
    return () => {
      window.removeEventListener('pointerdown', onPointer);
      window.removeEventListener('keydown', onKey);
    };
  }, [menuSessionId]);

  const orderedSessions = useMemo<ChatSession[]>(() => {
    const q = searchQuery.trim().toLowerCase();
    const filtered = q
      ? sessions.filter(
          (s) =>
            s.title.toLowerCase().includes(q) ||
            s.messages.some((m) => m.text.toLowerCase().includes(q)),
        )
      : sessions;
    return [...filtered].sort((a, b) => {
      if (Boolean(a.pinned) !== Boolean(b.pinned)) return a.pinned ? -1 : 1;
      return b.updatedAt - a.updatedAt;
    });
  }, [sessions, searchQuery]);

  const commitRename = (id: string) => {
    const clean = renameDraft.trim();
    if (clean) {
      renameSession(id, clean);
      showToast('Session renamed');
    }
    setRenamingId(null);
  };

  const handlePin = (s: ChatSession) => {
    togglePinSession(s.id);
    setMenuSessionId(null);
    showToast(s.pinned ? 'Session unpinned' : 'Session pinned');
  };

  const handleDelete = (id: string) => {
    deleteSession(id);
    setMenuSessionId(null);
    showToast('Session deleted');
  };

  const sidebarContent = (isMobileDrawer: boolean) => {
    const isRail = !isMobileDrawer && collapsed;
    return (
      <aside
        aria-label="Chat history sidebar"
        className={`flex h-full shrink-0 flex-col border-r border-[#DDD7C9] bg-[#F3EFE6] text-[#181816] transition-[width] duration-200 dark:border-[#2A2926] dark:bg-[#161513] dark:text-[#ECEAE2] ${
          isRail ? 'w-[52px]' : 'w-[236px]'
        }`}
      >
        {/* ── Top Collapse Toggle ───────────────────────────────── */}
        <div
          className={`flex h-11 shrink-0 items-center px-2.5 ${
            isRail ? 'justify-center' : 'justify-between'
          }`}
        >
          {!isRail && (
            <span className="pl-1.5 text-[11px] font-semibold uppercase tracking-[0.08em] text-[#7A776F] dark:text-[#73716A]">
              Sessions
            </span>
          )}
          <button
            type="button"
            onClick={() => {
              if (isMobileDrawer) setMobileOpen(false);
              else setCollapsed((v) => !v);
            }}
            aria-label={isRail ? 'Expand chat sidebar' : 'Collapse chat sidebar'}
            title={isRail ? 'Expand sidebar' : 'Collapse sidebar'}
            className="flex h-8 w-8 items-center justify-center rounded-lg text-[#6E6B63] transition-colors hover:bg-[#E5E0D5] hover:text-[#181816] dark:text-[#A6A49C] dark:hover:bg-[#252421] dark:hover:text-[#ECEAE2]"
          >
            {isMobileDrawer ? (
              <X className="h-4 w-4" aria-hidden="true" />
            ) : (
              <PanelLeft className="h-4 w-4" aria-hidden="true" />
            )}
          </button>
        </div>

        {/* ── Top Action List ───────────────────────────────────── */}
        <div className="space-y-0.5 px-2 pb-2">
          <button
            type="button"
            onClick={() => {
              createSession();
              if (isMobileDrawer) setMobileOpen(false);
            }}
            title="New chat"
            className={`flex w-full items-center gap-2.5 rounded-lg bg-[#EAE4D7] px-2.5 py-2 text-[13px] font-medium text-[#181816] transition-colors hover:bg-[#E1DACB] dark:bg-[#22211E] dark:text-[#ECEAE2] dark:hover:bg-[#2B2926] ${
              isRail ? 'justify-center px-0' : ''
            }`}
          >
            <Plus className="h-4 w-4 shrink-0 text-[#1B4D2E] dark:text-[#4ADE80]" aria-hidden="true" />
            {!isRail && <span>New</span>}
          </button>

          <button
            type="button"
            onClick={() => {
              if (isRail) setCollapsed(false);
              setSearchOpen((v) => !v);
              setRecentsOpen(true);
            }}
            title="Search sessions"
            className={`flex w-full items-center gap-2.5 rounded-lg px-2.5 py-2 text-[13px] font-normal text-[#4B4943] transition-colors hover:bg-[#EAE4D7]/80 hover:text-[#181816] dark:text-[#A6A49C] dark:hover:bg-[#22211E] dark:hover:text-[#ECEAE2] ${
              isRail ? 'justify-center px-0' : ''
            }`}
          >
            <Search className="h-4 w-4 shrink-0" aria-hidden="true" />
            {!isRail && <span>Search</span>}
          </button>

          <button
            type="button"
            onClick={() => {
              onOpenDirectory();
              if (isMobileDrawer) setMobileOpen(false);
            }}
            title="x402 Directory (12 live MCP tools)"
            className={`flex w-full items-center gap-2.5 rounded-lg px-2.5 py-2 text-[13px] font-normal text-[#4B4943] transition-colors hover:bg-[#EAE4D7]/80 hover:text-[#181816] dark:text-[#A6A49C] dark:hover:bg-[#22211E] dark:hover:text-[#ECEAE2] ${
              isRail ? 'justify-center px-0' : ''
            }`}
          >
            <LayoutGrid className="h-4 w-4 shrink-0" aria-hidden="true" />
            {!isRail && <span>x402 Directory</span>}
          </button>

          <button
            type="button"
            onClick={() => {
              onOpenPresets();
              if (isMobileDrawer) setMobileOpen(false);
            }}
            title="Saved Prompts"
            className={`flex w-full items-center gap-2.5 rounded-lg px-2.5 py-2 text-[13px] font-normal text-[#4B4943] transition-colors hover:bg-[#EAE4D7]/80 hover:text-[#181816] dark:text-[#A6A49C] dark:hover:bg-[#22211E] dark:hover:text-[#ECEAE2] ${
              isRail ? 'justify-center px-0' : ''
            }`}
          >
            <Bookmark className="h-4 w-4 shrink-0" aria-hidden="true" />
            {!isRail && <span>Saved Prompts</span>}
          </button>
        </div>

        {/* ── Recents List ──────────────────────────────────────── */}
        {!isRail ? (
          <div className="min-h-0 flex-1 overflow-y-auto px-2 pt-2">
            {searchOpen && (
              <div className="mb-2 px-1">
                <div className="flex items-center gap-1.5 rounded-lg border border-[#DDD7C9] bg-[#F3EFE6] px-2.5 py-1.5 dark:border-[#2A2926] dark:bg-[#161513]">
                  <Search className="h-3.5 w-3.5 shrink-0 text-[#7A776F]" aria-hidden="true" />
                  <input
                    ref={searchInputRef}
                    type="text"
                    value={searchQuery}
                    onChange={(e) => setSearchQuery(e.target.value)}
                    placeholder="Filter chats..."
                    className="w-full bg-transparent text-xs text-[#181816] outline-none placeholder:text-[#8E8A80] dark:text-[#ECEAE2]"
                  />
                  {searchQuery && (
                    <button
                      type="button"
                      onClick={() => setSearchQuery('')}
                      aria-label="Clear filter"
                      className="text-[#7A776F] hover:text-[#181816] dark:hover:text-[#ECEAE2]"
                    >
                      <X className="h-3 w-3" aria-hidden="true" />
                    </button>
                  )}
                </div>
              </div>
            )}

            <button
              type="button"
              onClick={() => setRecentsOpen((v) => !v)}
              className="mb-1 flex w-full items-center justify-between px-2 py-1 text-[11px] font-semibold uppercase tracking-[0.06em] text-[#7A776F] hover:text-[#181816] dark:text-[#73716A] dark:hover:text-[#ECEAE2]"
            >
              <span>Recents</span>
              {recentsOpen ? (
                <ChevronDown className="h-3.5 w-3.5" aria-hidden="true" />
              ) : (
                <ChevronRight className="h-3.5 w-3.5" aria-hidden="true" />
              )}
            </button>

            {recentsOpen && (
              <ul className="space-y-0.5 pb-4">
                {orderedSessions.length === 0 ? (
                  <li className="px-2.5 py-3 text-xs text-[#8E8A80] dark:text-[#73716A]">
                    {searchQuery ? 'No matching sessions' : 'No recent chats yet'}
                  </li>
                ) : (
                  orderedSessions.map((s) => {
                    const active = s.id === activeSessionId;
                    const menuOpen = menuSessionId === s.id;
                    const isRenaming = renamingId === s.id;
                    return (
                      <li key={s.id} className="group relative">
                        {isRenaming ? (
                          <div className="flex items-center rounded-lg border border-[#1B4D2E] bg-[#F3EFE6] px-2 py-1 dark:border-[#4ADE80] dark:bg-[#161513]">
                            <input
                              ref={renameInputRef}
                              type="text"
                              value={renameDraft}
                              onChange={(e) => setRenameDraft(e.target.value)}
                              onBlur={() => commitRename(s.id)}
                              onKeyDown={(e) => {
                                if (e.key === 'Enter') commitRename(s.id);
                                if (e.key === 'Escape') setRenamingId(null);
                              }}
                              className="w-full bg-transparent text-[12.5px] text-[#181816] outline-none dark:text-[#ECEAE2]"
                            />
                          </div>
                        ) : (
                          <div
                            className={`flex items-center gap-1 rounded-lg px-2.5 py-1.5 text-[12.5px] transition-colors ${
                              active
                                ? 'bg-[#EAE4D7] font-medium text-[#181816] dark:bg-[#22211E] dark:text-[#ECEAE2]'
                                : 'text-[#4B4943] hover:bg-[#EAE4D7]/70 hover:text-[#181816] dark:text-[#A6A49C] dark:hover:bg-[#22211E]/80 dark:hover:text-[#ECEAE2]'
                            }`}
                          >
                            <button
                              type="button"
                              onClick={() => {
                                selectSession(s.id);
                                if (isMobileDrawer) setMobileOpen(false);
                              }}
                              className="flex min-w-0 flex-1 items-center gap-1.5 text-left"
                              title={s.title}
                            >
                              {s.pinned && (
                                <Pin
                                  className="h-3 w-3 shrink-0 text-[#1B4D2E] dark:text-[#4ADE80]"
                                  aria-hidden="true"
                                />
                              )}
                              <span className="truncate">{s.title}</span>
                            </button>

                            <button
                              type="button"
                              onClick={(e) => {
                                e.stopPropagation();
                                setMenuSessionId((cur) => (cur === s.id ? null : s.id));
                              }}
                              aria-label={`Session actions for ${s.title}`}
                              className={`flex h-6 w-6 shrink-0 items-center justify-center rounded-md text-[#6E6B63] transition hover:bg-[#DDD7C9] hover:text-[#181816] dark:text-[#A6A49C] dark:hover:bg-[#32302C] dark:hover:text-[#ECEAE2] ${
                                menuOpen ? 'opacity-100' : 'opacity-0 group-hover:opacity-100 focus:opacity-100'
                              }`}
                            >
                              <MoreHorizontal className="h-3.5 w-3.5" aria-hidden="true" />
                            </button>
                          </div>
                        )}

                        {menuOpen && (
                          <div
                            ref={menuRef}
                            role="menu"
                            aria-label="Session menu"
                            className="absolute right-1 top-full z-50 mt-1 w-44 rounded-xl border border-[#DDD7C9] bg-[#F3EFE6] p-1 shadow-lg dark:border-[#2A2926] dark:bg-[#161513]"
                          >
                            <button
                              type="button"
                              role="menuitem"
                              onClick={() => handlePin(s)}
                              className="flex w-full items-center justify-between rounded-lg px-2.5 py-1.5 text-left text-[12.5px] text-[#181816] transition hover:bg-[#EAE4D7] dark:text-[#ECEAE2] dark:hover:bg-[#2A2926]"
                            >
                              <span className="flex items-center gap-2">
                                {s.pinned ? (
                                  <PinOff className="h-3.5 w-3.5 text-[#6E6B63]" aria-hidden="true" />
                                ) : (
                                  <Pin className="h-3.5 w-3.5 text-[#6E6B63]" aria-hidden="true" />
                                )}
                                {s.pinned ? 'Unpin' : 'Pin'}
                              </span>
                              <kbd className="font-mono text-[10px] text-[#8E8A80]">P</kbd>
                            </button>

                            <button
                              type="button"
                              role="menuitem"
                              onClick={() => {
                                setMenuSessionId(null);
                                setRenameDraft(s.title);
                                setRenamingId(s.id);
                              }}
                              className="flex w-full items-center justify-between rounded-lg px-2.5 py-1.5 text-left text-[12.5px] text-[#181816] transition hover:bg-[#EAE4D7] dark:text-[#ECEAE2] dark:hover:bg-[#2A2926]"
                            >
                              <span className="flex items-center gap-2">
                                <Pencil className="h-3.5 w-3.5 text-[#6E6B63]" aria-hidden="true" />
                                Rename
                              </span>
                              <kbd className="font-mono text-[10px] text-[#8E8A80]">R</kbd>
                            </button>

                            <button
                              type="button"
                              role="menuitem"
                              onClick={() => handleDelete(s.id)}
                              className="flex w-full items-center justify-between rounded-lg px-2.5 py-1.5 text-left text-[12.5px] text-[#4B4943] transition hover:bg-red-500/10 hover:text-[#DC2626] dark:text-[#A6A49C] dark:hover:text-[#F87171]"
                            >
                              <span className="flex items-center gap-2">
                                <Trash2 className="h-3.5 w-3.5" aria-hidden="true" />
                                Delete
                              </span>
                              <kbd className="font-mono text-[10px] opacity-70">D</kbd>
                            </button>
                          </div>
                        )}
                      </li>
                    );
                  })
                )}
              </ul>
            )}
          </div>
        ) : (
          <div className="flex-1" />
        )}

        {/* ── Sidebar Footer: Solana Wallet / Network Badge ─────── */}
        <div className="shrink-0 border-t border-[#DDD7C9] p-2 dark:border-[#2A2926]">
          <button
            type="button"
            onClick={() => openWalletModal(true)}
            title={address ? `${CONFIG.network} · ${shortAddr(address)}` : 'Connect Solana wallet'}
            className={`flex w-full items-center gap-2.5 rounded-lg px-2 py-1.5 text-left transition-colors hover:bg-[#E5E0D5] dark:hover:bg-[#252421] ${
              isRail ? 'justify-center px-0' : ''
            }`}
          >
            <span className="flex h-7 w-7 shrink-0 items-center justify-center rounded-full border border-[#DDD7C9] bg-[#F3EFE6] text-[#1B4D2E] dark:border-[#2A2926] dark:bg-[#161513] dark:text-[#4ADE80]">
              <WalletIcon className="h-3.5 w-3.5" aria-hidden="true" />
            </span>
            {!isRail && (
              <div className="min-w-0 flex-1">
                <div className="flex items-center gap-1.5">
                  <span
                    className={`h-1.5 w-1.5 rounded-full ${
                      address ? 'bg-[#1B4D2E] dark:bg-[#4ADE80]' : 'bg-[#9A958A]'
                    }`}
                  />
                  <span className="truncate font-mono text-[11px] font-semibold text-[#181816] dark:text-[#ECEAE2]">
                    {address
                      ? `${(balance?.usdc ?? 0).toLocaleString('en-US', { minimumFractionDigits: 2, maximumFractionDigits: 2 })} USDC`
                      : 'Connect Wallet'}
                  </span>
                </div>
                <div className="truncate font-mono text-[10px] text-[#7A776F] dark:text-[#73716A]">
                  {address
                    ? `${shortAddr(address)} · ${(balance?.holdings?.SOL ?? 0).toFixed(3)} SOL`
                    : 'Solana Wallet'}
                </div>
              </div>
            )}
          </button>
        </div>
      </aside>
    );
  };

  return (
    <>
      {/* Desktop rail */}
      <div className="hidden h-full md:flex">{sidebarContent(false)}</div>

      {/* Mobile drawer trigger */}
      <button
        type="button"
        onClick={() => setMobileOpen(true)}
        aria-label="Open chat sidebar"
        className="fixed left-3 top-[58px] z-30 flex h-8 w-8 items-center justify-center rounded-lg border border-[#DDD7C9] bg-[#F3EFE6] text-[#181816] shadow-sm md:hidden dark:border-[#2A2926] dark:bg-[#161513] dark:text-[#ECEAE2]"
      >
        <PanelLeft className="h-4 w-4" aria-hidden="true" />
      </button>

      {/* Mobile slide-over drawer */}
      {mobileOpen && (
        <div className="fixed inset-0 z-50 flex md:hidden">
          <div
            className="fixed inset-0 bg-black/35"
            onClick={() => setMobileOpen(false)}
            aria-hidden="true"
          />
          <div className="relative z-10 h-full">{sidebarContent(true)}</div>
        </div>
      )}

      {/* Bottom-right confirmation toast */}
      {toast && (
        <div
          role="status"
          aria-live="polite"
          className="fixed bottom-5 right-5 z-50 flex items-center gap-2 rounded-xl border border-[#DDD7C9] bg-[#F3EFE6] px-3.5 py-2 text-xs font-medium text-[#181816] shadow-lg dark:border-[#2A2926] dark:bg-[#161513] dark:text-[#ECEAE2]"
        >
          <span className="flex h-4 w-4 items-center justify-center rounded-full bg-[#1B4D2E] text-white dark:bg-[#4ADE80] dark:text-[#111110]">
            <Check className="h-2.5 w-2.5" strokeWidth={3} aria-hidden="true" />
          </span>
          <span>{toast}</span>
        </div>
      )}
    </>
  );
}
