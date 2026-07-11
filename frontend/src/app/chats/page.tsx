"use client";

import { useCallback, useEffect, useRef, useState } from "react";
import { useRouter } from "next/navigation";
import { API_URL, useAuth, type User } from "@/lib/auth";
import { useWebSocket, type WsEvent } from "@/hooks/useWebSocket";

type LastMessage = {
  text_content: string;
  created_at: string;
  sender_id: number;
};

type Conversation = {
  id: number;
  type: "direct" | "group";
  name: string | null;
  avatar_url: string | null;
  last_message: LastMessage | null;
  unread_count: number;
  updated_at: string;
};

type Message = {
  id: number;
  conversation_id: number;
  sender_id: number;
  text_content: string;
  created_at: string;
  status: "sending" | "sent" | "delivered" | "read";
};

type Member = {
  role: "member" | "admin";
  user: User;
};

function formatTime(iso: string) {
  const d = new Date(iso);
  const now = new Date();
  if (d.toDateString() === now.toDateString())
    return d.toLocaleTimeString([], { hour: "2-digit", minute: "2-digit" });
  if (now.getTime() - d.getTime() < 7 * 86400_000)
    return d.toLocaleDateString([], { weekday: "short" });
  return d.toLocaleDateString([], { month: "short", day: "numeric" });
}

function Avatar({ name, url, size = "h-12 w-12" }: { name: string; url: string | null; size?: string }) {
  return url ? (
    // eslint-disable-next-line @next/next/no-img-element
    <img src={url} alt="" className={`${size} shrink-0 rounded-full object-cover`} />
  ) : (
    <div className={`${size} flex shrink-0 items-center justify-center rounded-full bg-[#3A76F0] font-medium text-white`}>
      {name[0]?.toUpperCase()}
    </div>
  );
}

/** Signal-style ticks: 1 = sent, 2 = delivered, 2 blue = read */
function Ticks({ status }: { status: Message["status"] }) {
  if (status === "sending") return <span className="text-[10px]">…</span>;
  const color = status === "read" ? "text-[#3A76F0]" : "text-neutral-400";
  return (
    <span className={`text-[10px] leading-none ${color}`}>
      {status === "sent" ? "✓" : "✓✓"}
    </span>
  );
}

export default function ChatsPage() {
  const router = useRouter();
  const { token, user, loading, logout } = useAuth();

  const [conversations, setConversations] = useState<Conversation[]>([]);
  const [selected, setSelected] = useState<Conversation | null>(null);
  const [messages, setMessages] = useState<Message[]>([]);
  const [query, setQuery] = useState("");
  const [searchResults, setSearchResults] = useState<User[]>([]);
  const [typing, setTyping] = useState<Record<number, string | null>>({}); // conversation_id -> who is typing
  const [draft, setDraft] = useState("");
  const [showGroupModal, setShowGroupModal] = useState(false);
  const [contacts, setContacts] = useState<User[]>([]);
  const [roster, setRoster] = useState<Member[] | null>(null); // null = drawer closed

  const selectedRef = useRef<Conversation | null>(null);
  selectedRef.current = selected;
  const userRef = useRef(user);
  userRef.current = user;
  const bottomRef = useRef<HTMLDivElement>(null);
  const typingTimers = useRef<Record<number, ReturnType<typeof setTimeout>>>({});
  const draftTypingRef = useRef(false);
  const draftIdleTimer = useRef<ReturnType<typeof setTimeout> | undefined>(undefined);

  const authFetch = useCallback(
    (path: string, init?: RequestInit) =>
      fetch(`${API_URL}${path}`, {
        ...init,
        headers: { ...init?.headers, Authorization: `Bearer ${token}` },
      }),
    [token],
  );

  const loadConversations = useCallback(async () => {
    const res = await authFetch("/conversations");
    if (res.status === 401) return logout();
    setConversations(await res.json());
  }, [authFetch, logout]);

  // --- websocket events ---

  const onEvent = useCallback(
    (e: WsEvent) => {
      const current = selectedRef.current;
      const me = userRef.current;
      if (e.type === "new_message") {
        const msg = e.message as Message;
        if (current && msg.conversation_id === current.id) {
          setMessages((m) => [...m, msg]);
          // reading the open conversation as messages arrive
          if (me && msg.sender_id !== me.id) {
            send({ type: "read_receipt", conversation_id: msg.conversation_id });
          }
        }
        loadConversations(); // refresh snippets/unread badges
      } else if (e.type === "typing_status") {
        const cid = e.conversation_id as number;
        setTyping((t) => ({ ...t, [cid]: e.is_typing ? (e.display_name as string) : null }));
        clearTimeout(typingTimers.current[cid]);
        if (e.is_typing) {
          // safety net in case the "stopped typing" event is lost
          typingTimers.current[cid] = setTimeout(
            () => setTyping((t) => ({ ...t, [cid]: null })),
            5000,
          );
        }
      } else if (e.type === "messages_read") {
        if (current && e.conversation_id === current.id && me) {
          setMessages((m) =>
            m.map((x) => (x.sender_id === me.id ? { ...x, status: "read" } : x)),
          );
        }
      }
    },
    // eslint-disable-next-line react-hooks/exhaustive-deps
    [loadConversations],
  );

  const { send, connected } = useWebSocket(token, onEvent);

  // --- effects ---

  useEffect(() => {
    if (!loading && !token) router.replace("/");
  }, [loading, token, router]);

  useEffect(() => {
    if (token) loadConversations();
  }, [token, loadConversations]);

  // load history + mark read when a conversation is opened
  useEffect(() => {
    if (!selected || !token) return;
    let stale = false;
    (async () => {
      const res = await authFetch(`/conversations/${selected.id}/messages`);
      if (res.ok && !stale) {
        setMessages(await res.json());
        send({ type: "read_receipt", conversation_id: selected.id });
        loadConversations(); // clears the unread badge
      }
    })();
    return () => {
      stale = true;
    };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [selected?.id, token]);

  useEffect(() => {
    bottomRef.current?.scrollIntoView({ behavior: "smooth" });
  }, [messages]);

  // search users while typing (debounced)
  useEffect(() => {
    if (!token || !query.trim()) {
      setSearchResults([]);
      return;
    }
    const t = setTimeout(async () => {
      const res = await authFetch(`/users?q=${encodeURIComponent(query.trim())}`);
      if (res.ok) setSearchResults(await res.json());
    }, 250);
    return () => clearTimeout(t);
  }, [token, query, authFetch]);

  // --- actions ---

  async function startChat(userId: number) {
    const res = await authFetch("/conversations", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ user_id: userId }),
    });
    if (!res.ok) return;
    const convo: Conversation = await res.json();
    setQuery("");
    await loadConversations();
    setSelected(convo);
  }

  function emitTyping() {
    if (!selected) return;
    if (!draftTypingRef.current) {
      draftTypingRef.current = true;
      send({ type: "typing_status", conversation_id: selected.id, is_typing: true });
    }
    clearTimeout(draftIdleTimer.current);
    draftIdleTimer.current = setTimeout(() => {
      draftTypingRef.current = false;
      send({ type: "typing_status", conversation_id: selected.id, is_typing: false });
    }, 2000);
  }

  async function openGroupModal() {
    const res = await authFetch("/users");
    if (res.ok) setContacts(await res.json());
    setShowGroupModal(true);
  }

  async function createGroup(name: string, userIds: number[]) {
    const res = await authFetch("/conversations/group", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ name, user_ids: userIds }),
    });
    if (!res.ok) return;
    const convo: Conversation = await res.json();
    setShowGroupModal(false);
    await loadConversations();
    setSelected(convo);
  }

  async function openRoster() {
    if (!selected || selected.type !== "group") return;
    const res = await authFetch(`/conversations/${selected.id}/members`);
    if (res.ok) setRoster(await res.json());
  }

  async function removeMember(userId: number) {
    if (!selected) return;
    const res = await authFetch(`/conversations/${selected.id}/members/${userId}`, {
      method: "DELETE",
    });
    if (res.ok) openRoster(); // refresh the drawer
  }

  function sendMessage() {
    const text = draft.trim();
    if (!text || !selected) return;
    send({ type: "send_message", conversation_id: selected.id, text_content: text });
    setDraft("");
    clearTimeout(draftIdleTimer.current);
    if (draftTypingRef.current) {
      draftTypingRef.current = false;
      send({ type: "typing_status", conversation_id: selected.id, is_typing: false });
    }
    // ponytail: no optimistic bubble — the server echo lands in ms on localhost; add one if latency shows
  }

  if (loading || !token || !user) return null;

  const typingName = selected ? typing[selected.id] : null;

  return (
    <div className="flex h-screen overflow-hidden bg-white">
      {/* Left sidebar */}
      <aside className="flex w-1/3 min-w-[300px] flex-col border-r border-neutral-200">
        <header className="flex items-center gap-3 border-b border-neutral-200 px-4 py-3">
          <Avatar name={user.display_name} url={user.avatar_url} size="h-10 w-10" />
          <div className="min-w-0 flex-1">
            <p className="truncate font-semibold text-neutral-900">{user.display_name}</p>
            <p className="truncate text-xs text-neutral-500">
              {connected ? user.username : "Connecting…"}
            </p>
          </div>
          <button
            onClick={() => {
              logout();
              router.replace("/");
            }}
            title="Sign out"
            className="rounded-full p-2 text-neutral-500 hover:bg-neutral-100"
          >
            <svg viewBox="0 0 24 24" className="h-5 w-5 fill-none stroke-current stroke-2" aria-hidden>
              <path strokeLinecap="round" strokeLinejoin="round" d="M15 3h4a1 1 0 0 1 1 1v16a1 1 0 0 1-1 1h-4M10 17l5-5-5-5M15 12H3" />
            </svg>
          </button>
        </header>

        <div className="flex items-center gap-2 px-3 py-2">
          <input
            type="search"
            placeholder="Search or start new chat"
            value={query}
            onChange={(e) => setQuery(e.target.value)}
            className="min-w-0 flex-1 rounded-full bg-neutral-100 px-4 py-2 text-sm text-neutral-900 outline-none focus:ring-2 focus:ring-[#3A76F0]"
          />
          <button
            onClick={openGroupModal}
            title="New group"
            className="rounded-full p-2 text-neutral-500 hover:bg-neutral-100"
          >
            <svg viewBox="0 0 24 24" className="h-5 w-5 fill-none stroke-current stroke-2" aria-hidden>
              <path strokeLinecap="round" strokeLinejoin="round" d="M17 21v-2a4 4 0 0 0-4-4H5a4 4 0 0 0-4 4v2M9 11a4 4 0 1 0 0-8 4 4 0 0 0 0 8M20 8v6M23 11h-6" />
            </svg>
          </button>
          <button
            title="Stories — coming soon"
            className="cursor-not-allowed rounded-full p-2 text-neutral-400 hover:bg-neutral-100"
          >
            <svg viewBox="0 0 24 24" className="h-5 w-5 fill-none stroke-current stroke-2" aria-hidden>
              <circle cx="12" cy="12" r="9" strokeDasharray="4 3" />
              <circle cx="12" cy="12" r="3.5" />
            </svg>
          </button>
        </div>

        <p
          title="Simulated for this demo — no real cryptography"
          className="flex items-center justify-center gap-1 pb-2 text-[11px] text-neutral-400"
        >
          <svg viewBox="0 0 24 24" className="h-3 w-3 fill-current" aria-hidden>
            <path d="M12 2a5 5 0 0 0-5 5v3H6a2 2 0 0 0-2 2v8a2 2 0 0 0 2 2h12a2 2 0 0 0 2-2v-8a2 2 0 0 0-2-2h-1V7a5 5 0 0 0-5-5Zm-3 8V7a3 3 0 1 1 6 0v3H9Z" />
          </svg>
          End-to-End Encryption (Simulated)
        </p>

        <div className="flex-1 overflow-y-auto">
          {query.trim() ? (
            <>
              <p className="px-4 pb-1 pt-2 text-xs font-medium uppercase tracking-wide text-neutral-400">
                Contacts
              </p>
              {searchResults.map((u) => (
                <button
                  key={u.id}
                  onClick={() => startChat(u.id)}
                  className="flex w-full items-center gap-3 px-4 py-3 text-left hover:bg-neutral-100"
                >
                  <Avatar name={u.display_name} url={u.avatar_url} />
                  <div className="min-w-0">
                    <p className="truncate font-medium text-neutral-900">{u.display_name}</p>
                    <p className="truncate text-sm text-neutral-500">{u.username}</p>
                  </div>
                </button>
              ))}
              {searchResults.length === 0 && (
                <p className="px-4 py-6 text-center text-sm text-neutral-400">No users found</p>
              )}
            </>
          ) : (
            <>
              {conversations.map((c) => (
                <button
                  key={c.id}
                  onClick={() => setSelected(c)}
                  className={`flex w-full items-center gap-3 px-4 py-3 text-left hover:bg-neutral-100 ${
                    selected?.id === c.id ? "bg-neutral-100" : ""
                  }`}
                >
                  <Avatar name={c.name ?? "?"} url={c.avatar_url} />
                  <div className="min-w-0 flex-1">
                    <div className="flex items-baseline justify-between gap-2">
                      <p className="truncate font-medium text-neutral-900">{c.name}</p>
                      {c.last_message && (
                        <span className="shrink-0 text-xs text-neutral-400">
                          {formatTime(c.last_message.created_at)}
                        </span>
                      )}
                    </div>
                    <div className="flex items-center justify-between gap-2">
                      <p className="truncate text-sm text-neutral-500">
                        {typing[c.id] ? (
                          <span className="text-[#3A76F0]">typing…</span>
                        ) : (
                          c.last_message?.text_content ?? "No messages yet"
                        )}
                      </p>
                      {c.unread_count > 0 && (
                        <span className="shrink-0 rounded-full bg-[#3A76F0] px-1.5 py-0.5 text-xs font-medium text-white">
                          {c.unread_count}
                        </span>
                      )}
                    </div>
                  </div>
                </button>
              ))}
              {conversations.length === 0 && (
                <p className="px-4 py-6 text-center text-sm text-neutral-400">
                  No conversations yet — search above to start one
                </p>
              )}
            </>
          )}
        </div>
      </aside>

      {/* Right pane */}
      <section className="flex flex-1 flex-col bg-neutral-50">
        {selected ? (
          <>
            <header
              onClick={selected.type === "group" ? openRoster : undefined}
              className={`flex items-center gap-3 border-b border-neutral-200 bg-white px-4 py-3 ${
                selected.type === "group" ? "cursor-pointer hover:bg-neutral-50" : ""
              }`}
            >
              <Avatar name={selected.name ?? "?"} url={selected.avatar_url} size="h-10 w-10" />
              <div className="min-w-0 flex-1">
                <p className="truncate font-semibold text-neutral-900">{selected.name}</p>
                {selected.type === "group" && (
                  <p className="text-xs text-neutral-400">Click for group info</p>
                )}
              </div>
              <button
                title="Voice call — coming soon"
                onClick={(e) => e.stopPropagation()}
                className="cursor-not-allowed rounded-full p-2 text-neutral-400 hover:bg-neutral-100"
              >
                <svg viewBox="0 0 24 24" className="h-5 w-5 fill-none stroke-current stroke-2" aria-hidden>
                  <path strokeLinecap="round" strokeLinejoin="round" d="M22 16.9v3a2 2 0 0 1-2.2 2 19.8 19.8 0 0 1-8.6-3 19.5 19.5 0 0 1-6-6 19.8 19.8 0 0 1-3-8.7A2 2 0 0 1 4.1 2h3a2 2 0 0 1 2 1.7c.1 1 .4 2 .7 2.8a2 2 0 0 1-.4 2.1L8.1 9.9a16 16 0 0 0 6 6l1.3-1.3a2 2 0 0 1 2.1-.4c.9.3 1.9.6 2.8.7a2 2 0 0 1 1.7 2Z" />
                </svg>
              </button>
              <button
                title="Video call — coming soon"
                onClick={(e) => e.stopPropagation()}
                className="cursor-not-allowed rounded-full p-2 text-neutral-400 hover:bg-neutral-100"
              >
                <svg viewBox="0 0 24 24" className="h-5 w-5 fill-none stroke-current stroke-2" aria-hidden>
                  <path strokeLinecap="round" strokeLinejoin="round" d="m22 8-6 4 6 4V8Z" />
                  <rect x="2" y="6" width="14" height="12" rx="2" />
                </svg>
              </button>
            </header>

            {/* message log */}
            <div className="flex-1 space-y-1 overflow-y-auto px-6 py-4">
              <p className="pb-3 text-center text-[11px] text-neutral-400">
                🔒 Messages in this chat are end-to-end encrypted (simulated)
              </p>
              {messages.map((m) => {
                const mine = m.sender_id === user.id;
                return (
                  <div key={m.id} className={`flex ${mine ? "justify-end" : "justify-start"}`}>
                    <div
                      className={`max-w-[70%] rounded-2xl px-3.5 py-2 ${
                        mine
                          ? "rounded-br-md bg-[#3A76F0] text-white"
                          : "rounded-bl-md bg-white text-neutral-900 shadow-sm"
                      }`}
                    >
                      <p className="whitespace-pre-wrap break-words text-sm">{m.text_content}</p>
                      <div
                        className={`mt-0.5 flex items-center justify-end gap-1 ${
                          mine ? "text-blue-100" : "text-neutral-400"
                        }`}
                      >
                        <span className="text-[10px]">{formatTime(m.created_at)}</span>
                        {mine && <Ticks status={m.status} />}
                      </div>
                    </div>
                  </div>
                );
              })}
              <div ref={bottomRef} />
            </div>

            {/* typing indicator + composer */}
            <div className="border-t border-neutral-200 bg-white px-4 pb-3 pt-1">
              <p className="h-5 px-1 text-xs text-neutral-500">
                {typingName ? `${typingName} is typing…` : ""}
              </p>
              <div className="flex items-end gap-2">
                <input
                  type="text"
                  placeholder="Message"
                  value={draft}
                  onChange={(e) => {
                    setDraft(e.target.value);
                    emitTyping();
                  }}
                  onKeyDown={(e) => {
                    if (e.key === "Enter" && !e.shiftKey) {
                      e.preventDefault();
                      sendMessage();
                    }
                  }}
                  className="flex-1 rounded-full bg-neutral-100 px-4 py-2.5 text-sm text-neutral-900 outline-none focus:ring-2 focus:ring-[#3A76F0]"
                />
                <button
                  onClick={sendMessage}
                  disabled={!draft.trim()}
                  title="Send"
                  className="flex h-10 w-10 items-center justify-center rounded-full bg-[#3A76F0] text-white transition-opacity hover:opacity-90 disabled:opacity-40"
                >
                  <svg viewBox="0 0 24 24" className="h-5 w-5 fill-current" aria-hidden>
                    <path d="M3 20.5 21.5 12 3 3.5v6.5l12 2-12 2v6.5Z" />
                  </svg>
                </button>
              </div>
            </div>
          </>
        ) : (
          <div className="flex flex-1 flex-col items-center justify-center gap-4">
            <div className="flex h-20 w-20 items-center justify-center rounded-full bg-[#3A76F0]/10">
              <svg viewBox="0 0 24 24" className="h-10 w-10 fill-[#3A76F0]" aria-hidden>
                <path d="M12 2a10 10 0 1 0 4.9 18.7L21 22l-1.3-4.1A10 10 0 0 0 12 2Z" />
              </svg>
            </div>
            <p className="text-neutral-500">Select a conversation to start messaging</p>
          </div>
        )}
      </section>

      {/* new-group modal */}
      {showGroupModal && (
        <GroupModal
          contacts={contacts}
          onClose={() => setShowGroupModal(false)}
          onCreate={createGroup}
        />
      )}

      {/* group roster drawer */}
      {roster && selected && (
        <div
          className="fixed inset-0 z-20 flex justify-end bg-black/30"
          onClick={() => setRoster(null)}
        >
          <div
            className="flex h-full w-80 flex-col bg-white shadow-xl"
            onClick={(e) => e.stopPropagation()}
          >
            <header className="flex items-center gap-3 border-b border-neutral-200 px-4 py-4">
              <Avatar name={selected.name ?? "?"} url={selected.avatar_url} size="h-10 w-10" />
              <div className="min-w-0 flex-1">
                <p className="truncate font-semibold text-neutral-900">{selected.name}</p>
                <p className="text-xs text-neutral-500">
                  {roster.length} member{roster.length === 1 ? "" : "s"}
                </p>
              </div>
              <button
                onClick={() => setRoster(null)}
                className="rounded-full p-2 text-neutral-500 hover:bg-neutral-100"
                title="Close"
              >
                ✕
              </button>
            </header>
            <div className="flex-1 overflow-y-auto py-2">
              {roster.map((m) => (
                <div key={m.user.id} className="flex items-center gap-3 px-4 py-2.5">
                  <Avatar name={m.user.display_name} url={m.user.avatar_url} size="h-10 w-10" />
                  <div className="min-w-0 flex-1">
                    <p className="truncate font-medium text-neutral-900">
                      {m.user.display_name}
                      {m.user.id === user.id && (
                        <span className="text-neutral-400"> (you)</span>
                      )}
                    </p>
                    <p className="truncate text-sm text-neutral-500">{m.user.username}</p>
                  </div>
                  {m.role === "admin" ? (
                    <span className="shrink-0 rounded-full bg-[#3A76F0]/10 px-2 py-0.5 text-xs font-medium text-[#3A76F0]">
                      Admin
                    </span>
                  ) : (
                    roster.some((r) => r.user.id === user.id && r.role === "admin") && (
                      <button
                        onClick={() => removeMember(m.user.id)}
                        className="shrink-0 rounded-full border border-red-200 px-2 py-0.5 text-xs text-red-600 hover:bg-red-50"
                      >
                        Remove
                      </button>
                    )
                  )}
                </div>
              ))}
            </div>
          </div>
        </div>
      )}
    </div>
  );
}

function GroupModal({
  contacts,
  onClose,
  onCreate,
}: {
  contacts: User[];
  onClose: () => void;
  onCreate: (name: string, userIds: number[]) => void;
}) {
  const [name, setName] = useState("");
  const [picked, setPicked] = useState<Set<number>>(new Set());

  function toggle(id: number) {
    setPicked((p) => {
      const next = new Set(p);
      if (next.has(id)) next.delete(id);
      else next.add(id);
      return next;
    });
  }

  return (
    <div
      className="fixed inset-0 z-20 flex items-center justify-center bg-black/30 px-4"
      onClick={onClose}
    >
      <div
        className="flex max-h-[80vh] w-full max-w-sm flex-col rounded-2xl bg-white p-6 shadow-xl"
        onClick={(e) => e.stopPropagation()}
      >
        <h2 className="text-lg font-semibold text-neutral-900">New group</h2>
        <input
          type="text"
          autoFocus
          placeholder="Group name"
          value={name}
          onChange={(e) => setName(e.target.value)}
          className="mt-4 w-full rounded-lg border border-neutral-300 px-4 py-2.5 text-neutral-900 outline-none focus:border-transparent focus:ring-2 focus:ring-[#3A76F0]"
        />
        <p className="mb-1 mt-4 text-xs font-medium uppercase tracking-wide text-neutral-400">
          Members
        </p>
        <div className="flex-1 overflow-y-auto">
          {contacts.map((u) => (
            <label
              key={u.id}
              className="flex cursor-pointer items-center gap-3 rounded-lg px-2 py-2 hover:bg-neutral-50"
            >
              <input
                type="checkbox"
                checked={picked.has(u.id)}
                onChange={() => toggle(u.id)}
                className="h-4 w-4 accent-[#3A76F0]"
              />
              <Avatar name={u.display_name} url={u.avatar_url} size="h-8 w-8" />
              <span className="min-w-0 flex-1 truncate text-sm text-neutral-900">
                {u.display_name}
              </span>
            </label>
          ))}
          {contacts.length === 0 && (
            <p className="py-4 text-center text-sm text-neutral-400">No contacts yet</p>
          )}
        </div>
        <div className="mt-4 flex gap-2">
          <button
            onClick={onClose}
            className="flex-1 rounded-full border border-neutral-300 py-2.5 text-sm font-medium text-neutral-700 hover:bg-neutral-50"
          >
            Cancel
          </button>
          <button
            onClick={() => onCreate(name.trim(), [...picked])}
            disabled={!name.trim() || picked.size === 0}
            className="flex-1 rounded-full bg-[#3A76F0] py-2.5 text-sm font-medium text-white hover:opacity-90 disabled:opacity-40"
          >
            Create
          </button>
        </div>
      </div>
    </div>
  );
}
