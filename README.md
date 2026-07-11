# Signal Clone — Secure Messaging Platform

A full-stack Signal-inspired messaging app: real-time one-on-one and group chats, message delivery states, typing indicators, read receipts, and group admin management.

```
assg/
├── backend/    FastAPI + SQLAlchemy + SQLite (REST + WebSockets)
└── frontend/   Next.js 16 (App Router) + TypeScript + Tailwind CSS
```

---

## Getting Started

### Prerequisites

- Python 3.11+ (developed on 3.12)
- Node.js 20+

### 1. Backend

```bash
cd backend
python -m venv .venv
.venv\Scripts\activate          # Windows  (macOS/Linux: source .venv/bin/activate)
pip install -r requirements.txt
python seed.py                  # creates signal_clone.db with mock data (safe to re-run; resets all data)
uvicorn main:app --port 8000
```

Interactive API docs: http://localhost:8000/docs

### 2. Frontend

```bash
cd frontend
npm install
npm run dev
```

Open http://localhost:3000. The frontend expects the backend at `http://localhost:8000` (see `API_URL` in `src/lib/auth.tsx`); the backend's CORS policy accepts any `localhost` port in dev.

### 3. Log in with seeded users

Any **6-digit pin** passes OTP verification (e.g. `123456`).

| Phone       | Display name | Notes                              |
|-------------|--------------|------------------------------------|
| `+15550100` | Alice        | Admin of the "Weekend Plans" group |
| `+15550101` | Bob          | Direct chat with Alice             |
| `+15550102` | Carol        | Member of "Weekend Plans"          |
| `+15550103` | Dave         | Member of "Weekend Plans"          |

Or register a fresh account from the onboarding screen.

**Multi-user testing:** open a second browser (or an incognito window — sessions live in `localStorage`, so two tabs in the same window share one login) and sign in as a different user.

---

## Configuration

Everything runs with zero config locally; these env vars exist for deployment:

| Variable | Where | Default | Purpose |
|----------|-------|---------|---------|
| `NEXT_PUBLIC_API_URL` | frontend | `http://localhost:8000` | Backend base URL. The WebSocket URL is derived from it (`https` → `wss`). |
| `ALLOWED_ORIGIN_REGEX` | backend | `http://localhost:\d+` | CORS origin regex — set to your frontend's domain in production (e.g. `https://your-app\.vercel\.app`). |
| `SECRET_KEY` | backend | dev value | HMAC signing key for session tokens. Set a real one in production. |
| `DATABASE_URL` | backend | `sqlite:///./signal_clone.db` | SQLAlchemy connection string. |

**Deployment note:** the frontend is static-host friendly (Vercel: root directory `frontend`, default build). The backend needs a persistent process for WebSockets and SQLite — host it on Render/Railway/Fly (`uvicorn main:app --host 0.0.0.0 --port $PORT`), not on serverless.

---

## Tech Stack

| Layer      | Technology | Purpose |
|------------|------------|---------|
| Frontend   | Next.js 16 (App Router), React 19, TypeScript | UI framework |
|            | Tailwind CSS 4 | Styling (Signal-inspired: `#3A76F0` accent) |
|            | Native `WebSocket` API via a custom `useWebSocket` hook | Real-time events with auto-reconnect |
| Backend    | FastAPI | REST + WebSocket endpoints, OpenAPI docs |
|            | SQLAlchemy 2.0 (typed `Mapped` ORM) | Data access |
|            | SQLite | Zero-config persistence |
|            | Uvicorn (`[standard]`, includes `websockets`) | ASGI server |
| Auth       | Hand-rolled HMAC-SHA256 session tokens (stdlib `hmac`) | Stateless session management |

---

## System Architecture

```
┌────────────────────────────┐         REST (JSON)          ┌─────────────────────────────┐
│   Browser — Next.js SPA    │ ───────────────────────────► │      FastAPI  (main.py)     │
│                            │  /auth/*  /users             │                             │
│  AuthContext (localStorage)│  /conversations*             │  Bearer-token dependency    │
│  useWebSocket (reconnect)  │                              │  ConnectionManager          │
│  Chats workspace UI        │ ◄──────────────────────────► │   { user_id → WebSocket }   │
│                            │   WS /ws?token=...           │                             │
└────────────────────────────┘   events (JSON frames)       └──────────────┬──────────────┘
                                                                           │ SQLAlchemy ORM
                                                                           ▼
                                                            ┌─────────────────────────────┐
                                                            │   SQLite (signal_clone.db)  │
                                                            │  users / conversations /    │
                                                            │  conversation_members /     │
                                                            │  messages                   │
                                                            └─────────────────────────────┘
```

- **REST** carries everything request/response-shaped: auth, user search, conversation listing/creation, message history, group moderation.
- **WebSocket** (`/ws`) carries everything push-shaped: new messages, typing indicators, read receipts. The in-memory `ConnectionManager` maps each authenticated `user_id` to its live socket; events fan out to every online member of the target conversation (direct and group use the same broadcast path).
- **Delivery states**: a message is persisted as `sent`, upgraded to `delivered` when a recipient is connected, and bulk-upgraded to `read` when the recipient's client emits a `read_receipt`.

---

## Database Schema (SQLite via SQLAlchemy)

### `users`

| Column         | Type     | Constraints                        |
|----------------|----------|------------------------------------|
| `id`           | INTEGER  | Primary key                        |
| `username`     | VARCHAR(64) | Unique, indexed — phone number or username |
| `display_name` | VARCHAR(128) | Not null                      |
| `avatar_url`   | VARCHAR(512) | Nullable                      |
| `created_at`   | DATETIME | Default: now (UTC)                 |
| `last_seen`    | DATETIME | Nullable                           |
| `is_online`    | BOOLEAN  | Default: false                     |

### `conversations`

| Column       | Type     | Constraints                                       |
|--------------|----------|---------------------------------------------------|
| `id`         | INTEGER  | Primary key                                       |
| `type`       | VARCHAR(16) | CHECK: `'direct'` or `'group'`                 |
| `name`       | VARCHAR(128) | Nullable — groups only; direct-chat names are computed from the other participant |
| `avatar_url` | VARCHAR(512) | Nullable                                      |
| `created_at` | DATETIME | Default: now (UTC)                                |
| `updated_at` | DATETIME | Default: now (UTC), auto-updated on change        |

### `conversation_members`

| Column            | Type     | Constraints                                    |
|-------------------|----------|------------------------------------------------|
| `id`              | INTEGER  | Primary key                                    |
| `conversation_id` | INTEGER  | FK → `conversations.id`, indexed               |
| `user_id`         | INTEGER  | FK → `users.id`, indexed                       |
| `role`            | VARCHAR(16) | CHECK: `'member'` or `'admin'`; default `'member'` |
| `joined_at`       | DATETIME | Default: now (UTC)                             |
|                   |          | UNIQUE (`conversation_id`, `user_id`)          |

### `messages`

| Column            | Type     | Constraints                                              |
|-------------------|----------|----------------------------------------------------------|
| `id`              | INTEGER  | Primary key                                              |
| `conversation_id` | INTEGER  | FK → `conversations.id`, indexed                         |
| `sender_id`       | INTEGER  | FK → `users.id`, indexed                                 |
| `text_content`    | TEXT     | Not null                                                 |
| `created_at`      | DATETIME | Default: now (UTC), indexed                              |
| `status`          | VARCHAR(16) | CHECK: `'sending'`, `'sent'`, `'delivered'`, `'read'`; default `'sending'` |

---

## API Overview

All endpoints except `/auth/*` require `Authorization: Bearer <token>`.

### HTTP

| Method | Path | Description |
|--------|------|-------------|
| POST | `/auth/register` | Create account (`username`, `display_name`, `avatar_url?`, `otp`) → token + user. `409` if taken. |
| POST | `/auth/login` | Log in (`username`, `otp`) → token + user. `404` if unknown. |
| GET | `/users?q=` | Search other users by phone/username/display name (max 20). |
| GET | `/conversations` | The caller's conversations, sorted by latest activity. Each item carries a computed `name`/`avatar_url` (other participant for direct chats), `last_message` preview, and `unread_count`. |
| POST | `/conversations` | Start a direct chat (`user_id`). Returns the existing chat if one already exists (no duplicates). |
| POST | `/conversations/group` | Create a group (`name`, `avatar_url?`, `user_ids[]`). Creator becomes `admin`, others `member`. |
| GET | `/conversations/{id}/members` | Group roster with roles. `404` for non-members. |
| POST | `/conversations/{id}/members` | Add a member (`user_id`). **Admin only** (`403` otherwise), `409` if already a member. |
| DELETE | `/conversations/{id}/members/{user_id}` | Evict a member. **Admin only**; admins cannot be removed (`403`). |
| GET | `/conversations/{id}/messages` | Full message history, oldest first. `404` for non-members. |

### WebSocket — `ws://localhost:8000/ws?token=<session-token>`

Invalid tokens are rejected with close code `4401`. All frames are JSON with a `type` field.

**Client → server**

| Event | Payload | Effect |
|-------|---------|--------|
| `send_message` | `conversation_id`, `text_content` | Persists the message (`sent`, or `delivered` if a recipient is online) and broadcasts it to all online members, sender included (the echo carries the DB `id` and `status`). |
| `typing_status` | `conversation_id`, `is_typing` | Broadcast-only to the other members — never persisted. |
| `read_receipt` | `conversation_id` | Bulk-updates the other parties' non-`read` messages to `read`, then notifies them. |

**Server → client**

| Event | Payload | Meaning |
|-------|---------|---------|
| `new_message` | `message` (id, conversation_id, sender_id, text_content, created_at, status) | A message landed in one of your conversations. |
| `typing_status` | `conversation_id`, `user_id`, `display_name`, `is_typing` | Someone started/stopped typing. |
| `messages_read` | `conversation_id`, `reader_id` | Your messages in that conversation were read — flip your ticks to blue. |

---

## Assumptions & Simplifications

- **OTP is mocked.** Any 6-digit pin verifies; no SMS is sent. The real flow (Twilio et al.) slots into `check_otp()` in `backend/main.py`.
- **Session tokens are hand-rolled HMAC** (`user_id.expiry.signature`, 7-day TTL) rather than JWT — same security properties for this scope, zero extra dependencies. Swap for `python-jose` if claims/interop are ever needed. The signing secret is hardcoded for dev and must come from the environment in production.
- **Tokens live in `localStorage`.** Simple and adequate for a demo; move to httpOnly cookies to harden against XSS.
- **No real end-to-end encryption.** The UI badge says "(Simulated)" — messages are stored in plaintext in SQLite. Real E2EE (Signal protocol: X3DH + Double Ratchet) is far out of scope.
- **One WebSocket per user.** A newer connection replaces the older one (last tab wins). Multi-device support would need `user_id → [sockets]`.
- **Message status is a single per-message field**, not per-recipient. In groups, one member reading marks the message `read` for everyone. Per-recipient receipts would need a `message_receipts` join table.
- **`delivered` means "some recipient was online at send time"** — there is no client acknowledgement round-trip.
- **No pagination.** Message history and conversation lists load in full; fine at demo scale.
- **In-memory connection registry** — real-time state is lost on server restart (clients auto-reconnect every 2s), and horizontal scaling would need a shared broker (e.g. Redis pub/sub).
- **SQLite + dev CORS** (`localhost:*`) are development conveniences; production wants Postgres and a pinned origin.
- **Calls and Stories are placeholders** — buttons exist in the UI with "coming soon" tooltips only.
