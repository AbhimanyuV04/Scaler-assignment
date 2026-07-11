import hashlib
import hmac
import os
import re
import time
from datetime import datetime

from fastapi import Depends, FastAPI, Header, HTTPException, WebSocket, WebSocketDisconnect
from fastapi.middleware.cors import CORSMiddleware
from pydantic import BaseModel, ConfigDict
from sqlalchemy import func, or_
from sqlalchemy.orm import Session

from database import Base, SessionLocal, engine, get_db
from models import Conversation, ConversationMember, Message, MessageReaction, User, utcnow

# ponytail: hand-rolled HMAC session token (stdlib), swap for python-jose JWTs if we ever need claims/interop
SECRET = os.environ.get("SECRET_KEY", "dev-secret-change-me")
TOKEN_TTL_SECONDS = 7 * 24 * 3600
OTP_RE = re.compile(r"^\d{6}$")  # ponytail: mock OTP — any 6-digit pin passes; wire real SMS verification later

Base.metadata.create_all(engine)

app = FastAPI(title="Signal Clone API")
app.add_middleware(
    CORSMiddleware,
    # e.g. ALLOWED_ORIGIN_REGEX="https://your-app\.vercel\.app" in production
    allow_origin_regex=os.environ.get("ALLOWED_ORIGIN_REGEX", r"http://localhost:\d+"),
    allow_methods=["*"],
    allow_headers=["*"],
)


# --- token helpers: "user_id.expiry.hexsig" ---

def make_token(user_id: int) -> str:
    payload = f"{user_id}.{int(time.time()) + TOKEN_TTL_SECONDS}"
    sig = hmac.new(SECRET.encode(), payload.encode(), hashlib.sha256).hexdigest()
    return f"{payload}.{sig}"


def parse_token(token: str) -> int:
    try:
        user_id, expiry, sig = token.split(".")
        expected = hmac.new(SECRET.encode(), f"{user_id}.{expiry}".encode(), hashlib.sha256).hexdigest()
        if not hmac.compare_digest(sig, expected) or time.time() > int(expiry):
            raise ValueError
        return int(user_id)
    except ValueError:
        raise HTTPException(status_code=401, detail="Invalid or expired token")


def get_current_user(authorization: str | None = Header(None), db: Session = Depends(get_db)) -> User:
    if not authorization or not authorization.startswith("Bearer "):
        raise HTTPException(status_code=401, detail="Missing bearer token")
    user = db.get(User, parse_token(authorization.removeprefix("Bearer ")))
    if user is None:
        raise HTTPException(status_code=401, detail="User no longer exists")
    return user


# --- schemas ---

class RegisterIn(BaseModel):
    username: str  # phone number or username
    display_name: str
    avatar_url: str | None = None
    otp: str


class LoginIn(BaseModel):
    username: str
    otp: str


class UserOut(BaseModel):
    model_config = ConfigDict(from_attributes=True)

    id: int
    username: str
    display_name: str
    avatar_url: str | None
    is_online: bool


class AuthOut(BaseModel):
    token: str
    user: UserOut


def check_otp(otp: str) -> None:
    if not OTP_RE.match(otp):
        raise HTTPException(status_code=400, detail="Invalid OTP: expected a 6-digit pin")


# --- endpoints ---

@app.post("/auth/register", response_model=AuthOut, status_code=201)
def register(body: RegisterIn, db: Session = Depends(get_db)):
    check_otp(body.otp)
    if db.query(User).filter(User.username == body.username).first():
        raise HTTPException(status_code=409, detail="A user with that phone/username already exists")
    user = User(
        username=body.username,
        display_name=body.display_name,
        avatar_url=body.avatar_url,
        is_online=True,
        last_seen=utcnow(),
    )
    db.add(user)
    db.commit()
    db.refresh(user)
    return AuthOut(token=make_token(user.id), user=UserOut.model_validate(user))


@app.post("/auth/login", response_model=AuthOut)
def login(body: LoginIn, db: Session = Depends(get_db)):
    check_otp(body.otp)
    user = db.query(User).filter(User.username == body.username).first()
    if user is None:
        raise HTTPException(status_code=404, detail="No account found for that phone/username")
    user.is_online = True
    user.last_seen = utcnow()
    db.commit()
    return AuthOut(token=make_token(user.id), user=UserOut.model_validate(user))


# --- conversations ---

class LastMessageOut(BaseModel):
    model_config = ConfigDict(from_attributes=True)

    text_content: str
    created_at: datetime
    sender_id: int


class ConversationOut(BaseModel):
    id: int
    type: str
    name: str | None
    avatar_url: str | None
    last_message: LastMessageOut | None
    unread_count: int
    updated_at: datetime  # last activity: last message time, else conversation updated_at


class DirectChatIn(BaseModel):
    user_id: int


def conversation_out(c: Conversation, me: User, db: Session) -> ConversationOut:
    # ponytail: per-conversation queries (N+1); batch with grouped subqueries if chat lists get big
    last = (
        db.query(Message)
        .filter(Message.conversation_id == c.id)
        .order_by(Message.created_at.desc())
        .first()
    )
    unread = (
        db.query(Message)
        .filter(Message.conversation_id == c.id, Message.status != "read", Message.sender_id != me.id)
        .count()
    )
    name, avatar = c.name, c.avatar_url
    if c.type == "direct":
        other = next((m.user for m in c.members if m.user_id != me.id), None)
        if other:
            name, avatar = other.display_name, other.avatar_url
    return ConversationOut(
        id=c.id,
        type=c.type,
        name=name,
        avatar_url=avatar,
        last_message=LastMessageOut.model_validate(last) if last else None,
        unread_count=unread,
        updated_at=last.created_at if last else c.updated_at,
    )


@app.get("/conversations", response_model=list[ConversationOut])
def list_conversations(me: User = Depends(get_current_user), db: Session = Depends(get_db)):
    convos = (
        db.query(Conversation)
        .join(ConversationMember)
        .filter(ConversationMember.user_id == me.id)
        .all()
    )
    out = [conversation_out(c, me, db) for c in convos]
    out.sort(key=lambda c: c.updated_at, reverse=True)
    return out


@app.post("/conversations", response_model=ConversationOut, status_code=201)
def start_direct_chat(body: DirectChatIn, me: User = Depends(get_current_user), db: Session = Depends(get_db)):
    if body.user_id == me.id:
        raise HTTPException(status_code=400, detail="Cannot start a chat with yourself")
    if db.get(User, body.user_id) is None:
        raise HTTPException(status_code=404, detail="User not found")

    # reuse the existing direct chat between the two users if there is one
    existing = (
        db.query(Conversation)
        .join(ConversationMember)
        .filter(Conversation.type == "direct", ConversationMember.user_id.in_([me.id, body.user_id]))
        .group_by(Conversation.id)
        .having(func.count(ConversationMember.user_id.distinct()) == 2)
        .first()
    )
    if existing:
        return conversation_out(existing, me, db)

    convo = Conversation(type="direct")
    db.add(convo)
    db.flush()
    db.add_all([
        ConversationMember(conversation_id=convo.id, user_id=me.id),
        ConversationMember(conversation_id=convo.id, user_id=body.user_id),
    ])
    db.commit()
    db.refresh(convo)
    return conversation_out(convo, me, db)


@app.get("/users", response_model=list[UserOut])
def search_users(q: str = "", me: User = Depends(get_current_user), db: Session = Depends(get_db)):
    query = db.query(User).filter(User.id != me.id)
    if q:
        like = f"%{q}%"
        query = query.filter(or_(User.username.like(like), User.display_name.like(like)))
    return query.order_by(User.display_name).limit(20).all()


# --- groups ---

class GroupCreateIn(BaseModel):
    name: str
    avatar_url: str | None = None
    user_ids: list[int]


class MemberIn(BaseModel):
    user_id: int


class MemberOut(BaseModel):
    role: str
    user: UserOut


def require_group_admin(db: Session, conversation_id: int, user_id: int) -> Conversation:
    convo = db.get(Conversation, conversation_id)
    if convo is None:
        raise HTTPException(status_code=404, detail="Conversation not found")
    if convo.type != "group":
        raise HTTPException(status_code=400, detail="Not a group conversation")
    membership = (
        db.query(ConversationMember)
        .filter_by(conversation_id=conversation_id, user_id=user_id)
        .first()
    )
    if membership is None:
        raise HTTPException(status_code=404, detail="Conversation not found")
    if membership.role != "admin":
        raise HTTPException(status_code=403, detail="Only group admins can do that")
    return convo


@app.post("/conversations/group", response_model=ConversationOut, status_code=201)
def create_group(body: GroupCreateIn, me: User = Depends(get_current_user), db: Session = Depends(get_db)):
    others = set(body.user_ids) - {me.id}
    if not others:
        raise HTTPException(status_code=400, detail="A group needs at least one other member")
    if db.query(User).filter(User.id.in_(others)).count() != len(others):
        raise HTTPException(status_code=404, detail="One or more users not found")

    convo = Conversation(type="group", name=body.name, avatar_url=body.avatar_url)
    db.add(convo)
    db.flush()
    db.add(ConversationMember(conversation_id=convo.id, user_id=me.id, role="admin"))
    db.add_all(ConversationMember(conversation_id=convo.id, user_id=uid) for uid in others)
    db.commit()
    db.refresh(convo)
    return conversation_out(convo, me, db)


@app.get("/conversations/{conversation_id}/members", response_model=list[MemberOut])
def list_members(conversation_id: int, me: User = Depends(get_current_user), db: Session = Depends(get_db)):
    memberships = (
        db.query(ConversationMember)
        .filter(ConversationMember.conversation_id == conversation_id)
        .all()
    )
    if me.id not in {m.user_id for m in memberships}:
        raise HTTPException(status_code=404, detail="Conversation not found")
    return [MemberOut(role=m.role, user=UserOut.model_validate(m.user)) for m in memberships]


@app.post("/conversations/{conversation_id}/members", response_model=MemberOut, status_code=201)
def add_member(conversation_id: int, body: MemberIn, me: User = Depends(get_current_user), db: Session = Depends(get_db)):
    require_group_admin(db, conversation_id, me.id)
    user = db.get(User, body.user_id)
    if user is None:
        raise HTTPException(status_code=404, detail="User not found")
    if db.query(ConversationMember).filter_by(conversation_id=conversation_id, user_id=body.user_id).first():
        raise HTTPException(status_code=409, detail="Already a member")
    db.add(ConversationMember(conversation_id=conversation_id, user_id=body.user_id))
    db.commit()
    return MemberOut(role="member", user=UserOut.model_validate(user))


@app.delete("/conversations/{conversation_id}/members/{user_id}", status_code=204)
def remove_member(conversation_id: int, user_id: int, me: User = Depends(get_current_user), db: Session = Depends(get_db)):
    require_group_admin(db, conversation_id, me.id)
    membership = (
        db.query(ConversationMember)
        .filter_by(conversation_id=conversation_id, user_id=user_id)
        .first()
    )
    if membership is None:
        raise HTTPException(status_code=404, detail="Not a member of this group")
    if membership.role == "admin":
        raise HTTPException(status_code=403, detail="Admins cannot be removed")
    db.delete(membership)
    db.commit()


# --- messages ---

class ReactionOut(BaseModel):
    model_config = ConfigDict(from_attributes=True)

    user_id: int
    emoji: str


class ParentPreviewOut(BaseModel):
    model_config = ConfigDict(from_attributes=True)

    id: int
    sender_id: int
    text_content: str
    sender: UserOut  # lets the quoted snippet show the author's name


class MessageOut(BaseModel):
    model_config = ConfigDict(from_attributes=True)

    id: int
    conversation_id: int
    sender_id: int
    text_content: str
    created_at: datetime
    status: str
    parent_message_id: int | None
    attachment_url: str | None
    attachment_type: str | None
    parent: ParentPreviewOut | None
    reactions: list[ReactionOut]


def member_ids(db: Session, conversation_id: int) -> list[int]:
    rows = db.query(ConversationMember.user_id).filter(
        ConversationMember.conversation_id == conversation_id
    )
    return [r[0] for r in rows]


@app.get("/conversations/{conversation_id}/messages", response_model=list[MessageOut])
def get_messages(conversation_id: int, me: User = Depends(get_current_user), db: Session = Depends(get_db)):
    if me.id not in member_ids(db, conversation_id):
        raise HTTPException(status_code=404, detail="Conversation not found")
    return (
        db.query(Message)
        .filter(Message.conversation_id == conversation_id)
        .order_by(Message.created_at)
        .all()
    )


# --- websockets ---

class ConnectionManager:
    """Maps authenticated user_ids to their live WebSocket."""

    def __init__(self):
        # ponytail: one connection per user — a new tab replaces the old; dict[int, list] if multi-device matters
        self.active: dict[int, WebSocket] = {}

    async def connect(self, user_id: int, ws: WebSocket):
        await ws.accept()
        self.active[user_id] = ws

    def disconnect(self, user_id: int):
        self.active.pop(user_id, None)

    def is_online(self, user_id: int) -> bool:
        return user_id in self.active

    async def send(self, user_id: int, payload: dict):
        ws = self.active.get(user_id)
        if ws is None:
            return
        try:
            await ws.send_json(payload)
        except Exception:
            self.disconnect(user_id)


manager = ConnectionManager()


async def ws_send_message(db: Session, sender: User, data: dict):
    conversation_id = data["conversation_id"]
    members = member_ids(db, conversation_id)
    if sender.id not in members:
        return
    recipients = [uid for uid in members if uid != sender.id]

    # optional quoted reply — parent must live in the same conversation
    parent_id = data.get("parent_message_id")
    if parent_id is not None:
        parent = db.get(Message, parent_id)
        if parent is None or parent.conversation_id != conversation_id:
            parent_id = None

    attachment_type = data.get("attachment_type")
    msg = Message(
        conversation_id=conversation_id,
        sender_id=sender.id,
        text_content=data["text_content"],
        status="delivered" if any(manager.is_online(uid) for uid in recipients) else "sent",
        parent_message_id=parent_id,
        attachment_url=data.get("attachment_url"),
        attachment_type=attachment_type if attachment_type in ("image", "file") else None,
    )
    db.add(msg)
    db.commit()
    db.refresh(msg)

    payload = {"type": "new_message", "message": MessageOut.model_validate(msg).model_dump(mode="json")}
    for uid in members:  # sender included — the echo confirms persistence and carries id/status
        await manager.send(uid, payload)


async def ws_typing_status(db: Session, sender: User, data: dict):
    conversation_id = data["conversation_id"]
    members = member_ids(db, conversation_id)
    if sender.id not in members:
        return
    payload = {
        "type": "typing_status",
        "conversation_id": conversation_id,
        "user_id": sender.id,
        "display_name": sender.display_name,
        "is_typing": bool(data.get("is_typing")),
    }
    for uid in members:
        if uid != sender.id:
            await manager.send(uid, payload)


async def ws_read_receipt(db: Session, reader: User, data: dict):
    conversation_id = data["conversation_id"]
    members = member_ids(db, conversation_id)
    if reader.id not in members:
        return
    updated = (
        db.query(Message)
        .filter(
            Message.conversation_id == conversation_id,
            Message.sender_id != reader.id,
            Message.status != "read",
        )
        .update({"status": "read"})
    )
    db.commit()
    if not updated:
        return
    payload = {"type": "messages_read", "conversation_id": conversation_id, "reader_id": reader.id}
    for uid in members:
        if uid != reader.id:
            await manager.send(uid, payload)


async def ws_add_reaction(db: Session, sender: User, data: dict):
    msg = db.get(Message, data["message_id"])
    if msg is None:
        return
    members = member_ids(db, msg.conversation_id)
    if sender.id not in members:
        return

    emoji = str(data.get("emoji", ""))[:16]
    if not emoji:
        return
    existing = db.query(MessageReaction).filter_by(message_id=msg.id, user_id=sender.id).first()
    if existing and existing.emoji == emoji:
        db.delete(existing)  # same emoji again toggles the reaction off
    elif existing:
        existing.emoji = emoji  # unique (message_id, user_id): switching emoji replaces
    else:
        db.add(MessageReaction(message_id=msg.id, user_id=sender.id, emoji=emoji))
    db.commit()

    payload = {
        "type": "reaction_updated",
        "conversation_id": msg.conversation_id,
        "message_id": msg.id,
        "reactions": [
            ReactionOut.model_validate(r).model_dump()
            for r in db.query(MessageReaction).filter_by(message_id=msg.id)
        ],
    }
    for uid in members:
        await manager.send(uid, payload)


WS_HANDLERS = {
    "send_message": ws_send_message,
    "typing_status": ws_typing_status,
    "read_receipt": ws_read_receipt,
    "add_reaction": ws_add_reaction,
}


@app.websocket("/ws")
async def websocket_endpoint(ws: WebSocket, token: str = ""):
    try:
        user_id = parse_token(token)
    except HTTPException:
        await ws.close(code=4401)
        return

    db = SessionLocal()
    try:
        user = db.get(User, user_id)
        if user is None:
            await ws.close(code=4401)
            return
        user.is_online = True
        user.last_seen = utcnow()
        db.commit()
    finally:
        db.close()

    await manager.connect(user_id, ws)
    try:
        while True:
            event = await ws.receive_json()
            handler = WS_HANDLERS.get(event.get("type"))
            if handler is None:
                continue
            db = SessionLocal()
            try:
                user = db.get(User, user_id)
                await handler(db, user, event)
            finally:
                db.close()
    except WebSocketDisconnect:
        pass
    finally:
        manager.disconnect(user_id)
        db = SessionLocal()
        try:
            db.query(User).filter(User.id == user_id).update({"is_online": False, "last_seen": utcnow()})
            db.commit()
        finally:
            db.close()
