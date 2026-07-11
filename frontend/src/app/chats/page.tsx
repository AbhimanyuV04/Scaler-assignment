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

type Reaction = { user_id: number; emoji: string };

type ParentPreview = {
  id: number;
  sender_id: number;
  text_content: string;
  sender: User;
};

type Message = {
  id: number;
  conversation_id: number;
  sender_id: number;
  text_content: string;
  created_at: string;
  status: "sending" | "sent" | "delivered" | "read";
  parent_message_id: number | null;
  attachment_url: string | null;
  attachment_type: "image" | "file" | null;
  parent: ParentPreview | null;
  reactions: Reaction[];
};

type Member = {
  role: "member" | "admin";
  user: User;
};

type PendingFile = { type: "image" | "file"; url: string; name: string };

const REACTION_EMOJIS = ["👍", "❤️", "😂", "😮", "😢"];

function formatTime(iso: string) {
  const d = new Date(iso);
  const now = new Date();
  if (d.toDateString() === now.toDateString())
    return d.toLocaleTimeString([], { hour: "2-digit", minute: "2-digit" });
  if (now.getTime() - d.getTime() < 7 * 86400_000)
    return d.toLocaleDateString([], { weekday: "short" });
  return d.toLocaleDateString([], { month: "short", day: "numeric" });
}

function groupReactions(reactions: Reaction[], myId: number) {
  const map = new Map<string, { count: number; mine: boolean }>();
  for (const r of reactions) {
    const g = map.get(r.emoji) ?? { count: 0, mine: false };
    g.count++;
    if (r.user_id === myId) g.mine = true;
    map.set(r.emoji, g);
  }
  return [...map.entries()];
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
  const [replyTo, setReplyTo] = useState<Message | null>(null);
  const [pendingFile, setPendingFile] = useState<PendingFile | null>(null);
  const [dark, setDark] = useState(false);

  const selectedRef = useRef<Conversation | null>(null);
  selectedRef.current = selected;
  const userRef = useRef(user);
  userRef.current = user;
  const bottomRef = useRef<HTMLDivElement>(null);
  const fileRef = useRef<HTMLInputElement>(null);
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
      } else if (e.type === "reaction_updated") {
        if (current && e.conversation_id === current.id) {
          setMessages((m) =>
            m.map((x) =>
              x.id === e.message_id ? { ...x, reactions: e.reactions as Reaction[] } : x,
            ),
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

  // restore theme choice
  useEffect(() => {
    const d = localStorage.getItem("theme") === "dark";
    setDark(d);
    document.documentElement.classList.toggle("dark", d);
  }, []);

  useEffect(() => {
    if (token) loadConversations();
  }, [token, loadConversations]);

  // load history + mark read when a conversation is opened
  useEffect(() => {
    if (!selected || !token) return;
    setReplyTo(null);
    setPendingFile(null);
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

  function toggleTheme() {
    const d = !dark;
    setDark(d);
    localStorage.setItem("theme", d ? "dark" : "light");
    document.documentElement.classList.toggle("dark", d);
  }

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

  function react(message: Message, emoji: string) {
    send({ type: "add_reaction", message_id: message.id, emoji });
  }

  function onPickFile(e: React.ChangeEvent<HTMLInputElement>) {
    const f = e.target.files?.[0];
    if (!f) return;
    const isImage = f.type.startsWith("image/");
    // ponytail: mock upload — images get a seeded placeholder URL, other files just carry their name
    setPendingFile({
      type: isImage ? "image" : "file",
      url: isImage ? `https://picsum.photos/seed/${encodeURIComponent(f.name)}/400/260` : f.name,
      name: f.name,
    });
    e.target.value = "";
  }

  function sendMessage() {
    const text = draft.trim();
    if ((!text && !pendingFile) || !selected) return;
    send({
      type: "send_message",
      conversation_id: selected.id,
      text_content: text,
      parent_message_id: replyTo?.id ?? null,
      attachment_url: pendingFile?.url ?? null,
      attachment_type: pendingFile?.type ?? null,
    });
    setDraft("");
    setReplyTo(null);
    setPendingFile(null);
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
    <div className="flex h-screen overflow-hidden bg-white dark:bg-neutral-950">
      {/* Left sidebar */}
      <aside className="flex w-1/3 min-w-[300px] flex-col border-r border-neutral-200 dark:border-neutral-800">
        <header className="flex items-center gap-3 border-b border-neutral-200 px-4 py-3 dark:border-neutral-800">
          <Avatar name={user.display_name} url={user.avatar_url} size="h-10 w-10" />
          <div className="min-w-0 flex-1">
            <p className="truncate font-semibold text-neutral-900 dark:text-neutral-100">{user.display_name}</p>
            <p className="truncate text-xs text-neutral-500 dark:text-neutral-400">
              {connected ? user.username : "Connecting…"}
            </p>
          </div>
          <button
            onClick={toggleTheme}
            title={dark ? "Switch to light mode" : "Switch to dark mode"}
            className="rounded-full p-2 text-neutral-500 hover:bg-neutral-100 dark:text-neutral-400 dark:hover:bg-neutral-800"
          >
            {dark ? (
              <svg viewBox="0 0 24 24" className="h-5 w-5 fill-none stroke-current stroke-2" aria-hidden>
                <circle cx="12" cy="12" r="4" />
                <path strokeLinecap="round" d="M12 2v2m0 16v2M4.9 4.9l1.4 1.4m11.4 11.4 1.4 1.4M2 12h2m16 0h2M4.9 19.1l1.4-1.4M17.7 6.3l1.4-1.4" />
              </svg>
            ) : (
              <svg viewBox="0 0 24 24" className="h-5 w-5 fill-none stroke-current stroke-2" aria-hidden>
                <path strokeLinecap="round" strokeLinejoin="round" d="M21 12.8A9 9 0 1 1 11.2 3a7 7 0 0 0 9.8 9.8Z" />
              </svg>
            )}
          </button>
          <button
            onClick={() => {
              logout();
              router.replace("/");
            }}
            title="Sign out"
            className="rounded-full p-2 text-neutral-500 hover:bg-neutral-100 dark:text-neutral-400 dark:hover:bg-neutral-800"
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
            className="min-w-0 flex-1 rounded-full bg-neutral-100 px-4 py-2 text-sm text-neutral-900 outline-none focus:ring-2 focus:ring-[#3A76F0] dark:bg-neutral-800 dark:text-neutral-100"
          />
          <button
            onClick={openGroupModal}
            title="New group"
            className="rounded-full p-2 text-neutral-500 hover:bg-neutral-100 dark:text-neutral-400 dark:hover:bg-neutral-800"
          >
            <svg viewBox="0 0 24 24" className="h-5 w-5 fill-none stroke-current stroke-2" aria-hidden>
              <path strokeLinecap="round" strokeLinejoin="round" d="M17 21v-2a4 4 0 0 0-4-4H5a4 4 0 0 0-4 4v2M9 11a4 4 0 1 0 0-8 4 4 0 0 0 0 8M20 8v6M23 11h-6" />
            </svg>
          </button>
          <button
            title="Stories — coming soon"
            className="cursor-not-allowed rounded-full p-2 text-neutral-400 hover:bg-neutral-100 dark:text-neutral-500 dark:hover:bg-neutral-800"
          >
            <svg viewBox="0 0 24 24" className="h-5 w-5 fill-none stroke-current stroke-2" aria-hidden>
              <circle cx="12" cy="12" r="9" strokeDasharray="4 3" />
              <circle cx="12" cy="12" r="3.5" />
            </svg>
          </button>
        </div>

        <p
          title="Simulated for this demo — no real cryptography"
          className="flex items-center justify-center gap-1 pb-2 text-[11px] text-neutral-400 dark:text-neutral-500"
        >
          <svg viewBox="0 0 24 24" className="h-3 w-3 fill-current" aria-hidden>
            <path d="M12 2a5 5 0 0 0-5 5v3H6a2 2 0 0 0-2 2v8a2 2 0 0 0 2 2h12a2 2 0 0 0 2-2v-8a2 2 0 0 0-2-2h-1V7a5 5 0 0 0-5-5Zm-3 8V7a3 3 0 1 1 6 0v3H9Z" />
          </svg>
          End-to-End Encryption (Simulated)
        </p>

        <div className="flex-1 overflow-y-auto">
          {query.trim() ? (
            <>
              <p className="px-4 pb-1 pt-2 text-xs font-medium uppercase tracking-wide text-neutral-400 dark:text-neutral-500">
                Contacts
              </p>
              {searchResults.map((u) => (
                <button
                  key={u.id}
                  onClick={() => startChat(u.id)}
                  className="flex w-full items-center gap-3 px-4 py-3 text-left hover:bg-neutral-100 dark:hover:bg-neutral-800/60"
                >
                  <Avatar name={u.display_name} url={u.avatar_url} />
                  <div className="min-w-0">
                    <p className="truncate font-medium text-neutral-900 dark:text-neutral-100">{u.display_name}</p>
                    <p className="truncate text-sm text-neutral-500 dark:text-neutral-400">{u.username}</p>
                  </div>
                </button>
              ))}
              {searchResults.length === 0 && (
                <p className="px-4 py-6 text-center text-sm text-neutral-400 dark:text-neutral-500">No users found</p>
              )}
            </>
          ) : (
            <>
              {conversations.map((c) => (
                <button
                  key={c.id}
                  onClick={() => setSelected(c)}
                  className={`flex w-full items-center gap-3 px-4 py-3 text-left hover:bg-neutral-100 dark:hover:bg-neutral-800/60 ${
                    selected?.id === c.id ? "bg-neutral-100 dark:bg-neutral-800" : ""
                  }`}
                >
                  <Avatar name={c.name ?? "?"} url={c.avatar_url} />
                  <div className="min-w-0 flex-1">
                    <div className="flex items-baseline justify-between gap-2">
                      <p className="truncate font-medium text-neutral-900 dark:text-neutral-100">{c.name}</p>
                      {c.last_message && (
                        <span className="shrink-0 text-xs text-neutral-400 dark:text-neutral-500">
                          {formatTime(c.last_message.created_at)}
                        </span>
                      )}
                    </div>
                    <div className="flex items-center justify-between gap-2">
                      <p className="truncate text-sm text-neutral-500 dark:text-neutral-400">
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
                <p className="px-4 py-6 text-center text-sm text-neutral-400 dark:text-neutral-500">
                  No conversations yet — search above to start one
                </p>
              )}
            </>
          )}
        </div>
      </aside>

      {/* Right pane */}
      <section className="flex flex-1 flex-col bg-neutral-50 dark:bg-neutral-900">
        {selected ? (
          <>
            <header
              onClick={selected.type === "group" ? openRoster : undefined}
              className={`flex items-center gap-3 border-b border-neutral-200 bg-white px-4 py-3 dark:border-neutral-800 dark:bg-neutral-950 ${
                selected.type === "group" ? "cursor-pointer hover:bg-neutral-50 dark:hover:bg-neutral-900" : ""
              }`}
            >
              <Avatar name={selected.name ?? "?"} url={selected.avatar_url} size="h-10 w-10" />
              <div className="min-w-0 flex-1">
                <p className="truncate font-semibold text-neutral-900 dark:text-neutral-100">{selected.name}</p>
                {selected.type === "group" && (
                  <p className="text-xs text-neutral-400 dark:text-neutral-500">Click for group info</p>
                )}
              </div>
              <button
                title="Voice call — coming soon"
                onClick={(e) => e.stopPropagation()}
                className="cursor-not-allowed rounded-full p-2 text-neutral-400 hover:bg-neutral-100 dark:text-neutral-500 dark:hover:bg-neutral-800"
              >
                <svg viewBox="0 0 24 24" className="h-5 w-5 fill-none stroke-current stroke-2" aria-hidden>
                  <path strokeLinecap="round" strokeLinejoin="round" d="M22 16.9v3a2 2 0 0 1-2.2 2 19.8 19.8 0 0 1-8.6-3 19.5 19.5 0 0 1-6-6 19.8 19.8 0 0 1-3-8.7A2 2 0 0 1 4.1 2h3a2 2 0 0 1 2 1.7c.1 1 .4 2 .7 2.8a2 2 0 0 1-.4 2.1L8.1 9.9a16 16 0 0 0 6 6l1.3-1.3a2 2 0 0 1 2.1-.4c.9.3 1.9.6 2.8.7a2 2 0 0 1 1.7 2Z" />
                </svg>
              </button>
              <button
                title="Video call — coming soon"
                onClick={(e) => e.stopPropagation()}
                className="cursor-not-allowed rounded-full p-2 text-neutral-400 hover:bg-neutral-100 dark:text-neutral-500 dark:hover:bg-neutral-800"
              >
                <svg viewBox="0 0 24 24" className="h-5 w-5 fill-none stroke-current stroke-2" aria-hidden>
                  <path strokeLinecap="round" strokeLinejoin="round" d="m22 8-6 4 6 4V8Z" />
                  <rect x="2" y="6" width="14" height="12" rx="2" />
                </svg>
              </button>
            </header>

            {/* message log */}
            <div className="flex-1 space-y-1 overflow-y-auto px-6 py-4">
              <p className="pb-3 text-center text-[11px] text-neutral-400 dark:text-neutral-500">
                🔒 Messages in this chat are end-to-end encrypted (simulated)
              </p>
              {messages.map((m) => {
                const mine = m.sender_id === user.id;
                const pills = groupReactions(m.reactions, user.id);
                return (
                  <div key={m.id}>
                    <div className={`group relative flex ${mine ? "justify-end" : "justify-start"}`}>
                      {/* hover actions: reply + reaction bar */}
                      <div
                        className={`absolute -top-7 z-10 hidden items-center gap-0.5 rounded-full border border-neutral-200 bg-white px-1.5 py-0.5 shadow-sm group-hover:flex dark:border-neutral-700 dark:bg-neutral-800 ${
                          mine ? "right-0" : "left-0"
                        }`}
                      >
                        {REACTION_EMOJIS.map((em) => (
                          <button
                            key={em}
                            onClick={() => react(m, em)}
                            className="rounded-full px-1 text-sm hover:scale-125"
                            title={`React ${em}`}
                          >
                            {em}
                          </button>
                        ))}
                        <button
                          onClick={() => setReplyTo(m)}
                          title="Reply"
                          className="ml-0.5 rounded-full p-1 text-neutral-500 hover:bg-neutral-100 dark:text-neutral-400 dark:hover:bg-neutral-700"
                        >
                          <svg viewBox="0 0 24 24" className="h-3.5 w-3.5 fill-none stroke-current stroke-2" aria-hidden>
                            <path strokeLinecap="round" strokeLinejoin="round" d="M9 14 4 9l5-5M4 9h11a5 5 0 0 1 5 5v6" />
                          </svg>
                        </button>
                      </div>

                      <div
                        className={`max-w-[70%] rounded-2xl px-3.5 py-2 ${
                          mine
                            ? "rounded-br-md bg-[#3A76F0] text-white"
                            : "rounded-bl-md bg-white text-neutral-900 shadow-sm dark:bg-neutral-800 dark:text-neutral-100"
                        }`}
                      >
                        {m.parent && (
                          <div
                            className={`mb-1.5 rounded-lg border-l-2 px-2 py-1 text-xs ${
                              mine
                                ? "border-white/70 bg-white/15 text-blue-50"
                                : "border-[#3A76F0] bg-neutral-100 text-neutral-600 dark:bg-neutral-700/60 dark:text-neutral-300"
                            }`}
                          >
                            <p className="font-semibold">
                              {m.parent.sender_id === user.id ? "You" : m.parent.sender.display_name}
                            </p>
                            <p className="truncate">{m.parent.text_content}</p>
                          </div>
                        )}
                        {m.attachment_type === "image" && m.attachment_url && (
                          // eslint-disable-next-line @next/next/no-img-element
                          <img
                            src={m.attachment_url}
                            alt="attachment"
                            className="mb-1.5 max-h-60 w-full rounded-lg object-cover"
                          />
                        )}
                        {m.attachment_type === "file" && m.attachment_url && (
                          <div
                            className={`mb-1.5 flex items-center gap-2 rounded-lg px-2.5 py-2 text-xs ${
                              mine ? "bg-white/15" : "bg-neutral-100 dark:bg-neutral-700/60"
                            }`}
                          >
                            <span aria-hidden>📎</span>
                            <span className="truncate font-medium">{m.attachment_url}</span>
                          </div>
                        )}
                        {m.text_content && (
                          <p className="whitespace-pre-wrap break-words text-sm">{m.text_content}</p>
                        )}
                        <div
                          className={`mt-0.5 flex items-center justify-end gap-1 ${
                            mine ? "text-blue-100" : "text-neutral-400 dark:text-neutral-500"
                          }`}
                        >
                          <span className="text-[10px]">{formatTime(m.created_at)}</span>
                          {mine && <Ticks status={m.status} />}
                        </div>
                      </div>
                    </div>

                    {/* reaction pills */}
                    {pills.length > 0 && (
                      <div className={`z-10 -mt-1.5 flex gap-1 ${mine ? "justify-end pr-2" : "pl-2"}`}>
                        {pills.map(([emoji, g]) => (
                          <button
                            key={emoji}
                            onClick={() => react(m, emoji)}
                            title={g.mine ? "Remove your reaction" : "React too"}
                            className={`flex items-center gap-0.5 rounded-full border bg-white px-1.5 py-0.5 text-xs shadow-sm dark:bg-neutral-800 ${
                              g.mine
                                ? "border-[#3A76F0] ring-1 ring-[#3A76F0]/40"
                                : "border-neutral-200 dark:border-neutral-700"
                            }`}
                          >
                            <span>{emoji}</span>
                            {g.count > 1 && (
                              <span className="text-neutral-500 dark:text-neutral-400">{g.count}</span>
                            )}
                          </button>
                        ))}
                      </div>
                    )}
                  </div>
                );
              })}
              <div ref={bottomRef} />
            </div>

            {/* typing indicator + composer */}
            <div className="border-t border-neutral-200 bg-white px-4 pb-3 pt-1 dark:border-neutral-800 dark:bg-neutral-950">
              <p className="h-5 px-1 text-xs text-neutral-500 dark:text-neutral-400">
                {typingName ? `${typingName} is typing…` : ""}
              </p>

              {replyTo && (
                <div className="mb-2 flex items-center gap-2 rounded-lg border-l-2 border-[#3A76F0] bg-neutral-100 px-3 py-1.5 dark:bg-neutral-800">
                  <div className="min-w-0 flex-1 text-xs">
                    <p className="font-semibold text-[#3A76F0]">
                      Replying to {replyTo.sender_id === user.id ? "yourself" : selected.type === "direct" ? selected.name : "member"}
                    </p>
                    <p className="truncate text-neutral-600 dark:text-neutral-300">{replyTo.text_content}</p>
                  </div>
                  <button
                    onClick={() => setReplyTo(null)}
                    className="rounded-full p-1 text-neutral-500 hover:bg-neutral-200 dark:text-neutral-400 dark:hover:bg-neutral-700"
                    title="Cancel reply"
                  >
                    ✕
                  </button>
                </div>
              )}

              {pendingFile && (
                <div className="mb-2 flex items-center gap-2 rounded-lg bg-neutral-100 px-3 py-1.5 dark:bg-neutral-800">
                  {pendingFile.type === "image" ? (
                    // eslint-disable-next-line @next/next/no-img-element
                    <img src={pendingFile.url} alt="" className="h-10 w-14 rounded object-cover" />
                  ) : (
                    <span aria-hidden>📎</span>
                  )}
                  <span className="min-w-0 flex-1 truncate text-xs text-neutral-600 dark:text-neutral-300">
                    {pendingFile.name}
                  </span>
                  <button
                    onClick={() => setPendingFile(null)}
                    className="rounded-full p-1 text-neutral-500 hover:bg-neutral-200 dark:text-neutral-400 dark:hover:bg-neutral-700"
                    title="Remove attachment"
                  >
                    ✕
                  </button>
                </div>
              )}

              <div className="flex items-end gap-2">
                <input ref={fileRef} type="file" className="hidden" onChange={onPickFile} />
                <button
                  onClick={() => fileRef.current?.click()}
                  title="Attach a file (mocked upload)"
                  className="flex h-10 w-10 shrink-0 items-center justify-center rounded-full text-neutral-500 hover:bg-neutral-100 dark:text-neutral-400 dark:hover:bg-neutral-800"
                >
                  <svg viewBox="0 0 24 24" className="h-5 w-5 fill-none stroke-current stroke-2" aria-hidden>
                    <path strokeLinecap="round" strokeLinejoin="round" d="m21.4 11.05-9.19 9.19a6 6 0 0 1-8.49-8.49l8.57-8.57A4 4 0 1 1 18 8.84l-8.59 8.57a2 2 0 0 1-2.83-2.83l8.49-8.48" />
                  </svg>
                </button>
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
                  className="flex-1 rounded-full bg-neutral-100 px-4 py-2.5 text-sm text-neutral-900 outline-none focus:ring-2 focus:ring-[#3A76F0] dark:bg-neutral-800 dark:text-neutral-100"
                />
                <button
                  onClick={sendMessage}
                  disabled={!draft.trim() && !pendingFile}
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
            <p className="text-neutral-500 dark:text-neutral-400">Select a conversation to start messaging</p>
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
          className="fixed inset-0 z-20 flex justify-end bg-black/30 dark:bg-black/60"
          onClick={() => setRoster(null)}
        >
          <div
            className="flex h-full w-80 flex-col bg-white shadow-xl dark:bg-neutral-900"
            onClick={(e) => e.stopPropagation()}
          >
            <header className="flex items-center gap-3 border-b border-neutral-200 px-4 py-4 dark:border-neutral-800">
              <Avatar name={selected.name ?? "?"} url={selected.avatar_url} size="h-10 w-10" />
              <div className="min-w-0 flex-1">
                <p className="truncate font-semibold text-neutral-900 dark:text-neutral-100">{selected.name}</p>
                <p className="text-xs text-neutral-500 dark:text-neutral-400">
                  {roster.length} member{roster.length === 1 ? "" : "s"}
                </p>
              </div>
              <button
                onClick={() => setRoster(null)}
                className="rounded-full p-2 text-neutral-500 hover:bg-neutral-100 dark:text-neutral-400 dark:hover:bg-neutral-800"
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
                    <p className="truncate font-medium text-neutral-900 dark:text-neutral-100">
                      {m.user.display_name}
                      {m.user.id === user.id && (
                        <span className="text-neutral-400 dark:text-neutral-500"> (you)</span>
                      )}
                    </p>
                    <p className="truncate text-sm text-neutral-500 dark:text-neutral-400">{m.user.username}</p>
                  </div>
                  {m.role === "admin" ? (
                    <span className="shrink-0 rounded-full bg-[#3A76F0]/10 px-2 py-0.5 text-xs font-medium text-[#3A76F0]">
                      Admin
                    </span>
                  ) : (
                    roster.some((r) => r.user.id === user.id && r.role === "admin") && (
                      <button
                        onClick={() => removeMember(m.user.id)}
                        className="shrink-0 rounded-full border border-red-200 px-2 py-0.5 text-xs text-red-600 hover:bg-red-50 dark:border-red-900 dark:hover:bg-red-950"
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
      className="fixed inset-0 z-20 flex items-center justify-center bg-black/30 px-4 dark:bg-black/60"
      onClick={onClose}
    >
      <div
        className="flex max-h-[80vh] w-full max-w-sm flex-col rounded-2xl bg-white p-6 shadow-xl dark:bg-neutral-900"
        onClick={(e) => e.stopPropagation()}
      >
        <h2 className="text-lg font-semibold text-neutral-900 dark:text-neutral-100">New group</h2>
        <input
          type="text"
          autoFocus
          placeholder="Group name"
          value={name}
          onChange={(e) => setName(e.target.value)}
          className="mt-4 w-full rounded-lg border border-neutral-300 px-4 py-2.5 text-neutral-900 outline-none focus:border-transparent focus:ring-2 focus:ring-[#3A76F0] dark:border-neutral-700 dark:bg-neutral-800 dark:text-neutral-100"
        />
        <p className="mb-1 mt-4 text-xs font-medium uppercase tracking-wide text-neutral-400 dark:text-neutral-500">
          Members
        </p>
        <div className="flex-1 overflow-y-auto">
          {contacts.map((u) => (
            <label
              key={u.id}
              className="flex cursor-pointer items-center gap-3 rounded-lg px-2 py-2 hover:bg-neutral-50 dark:hover:bg-neutral-800/60"
            >
              <input
                type="checkbox"
                checked={picked.has(u.id)}
                onChange={() => toggle(u.id)}
                className="h-4 w-4 accent-[#3A76F0]"
              />
              <Avatar name={u.display_name} url={u.avatar_url} size="h-8 w-8" />
              <span className="min-w-0 flex-1 truncate text-sm text-neutral-900 dark:text-neutral-100">
                {u.display_name}
              </span>
            </label>
          ))}
          {contacts.length === 0 && (
            <p className="py-4 text-center text-sm text-neutral-400 dark:text-neutral-500">No contacts yet</p>
          )}
        </div>
        <div className="mt-4 flex gap-2">
          <button
            onClick={onClose}
            className="flex-1 rounded-full border border-neutral-300 py-2.5 text-sm font-medium text-neutral-700 hover:bg-neutral-50 dark:border-neutral-700 dark:text-neutral-300 dark:hover:bg-neutral-800"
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
