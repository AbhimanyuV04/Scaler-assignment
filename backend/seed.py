"""Drop, recreate, and seed the database with mock data. Run: python seed.py"""
from datetime import timedelta

from database import Base, SessionLocal, engine
from models import Conversation, ConversationMember, Message, MessageReaction, User, utcnow


def seed():
    Base.metadata.drop_all(engine)
    Base.metadata.create_all(engine)

    db = SessionLocal()
    now = utcnow()

    alice = User(username="+15550100", display_name="Alice", avatar_url="https://i.pravatar.cc/150?u=alice", is_online=True, last_seen=now)
    bob = User(username="+15550101", display_name="Bob", avatar_url="https://i.pravatar.cc/150?u=bob", last_seen=now - timedelta(minutes=12))
    carol = User(username="+15550102", display_name="Carol", avatar_url="https://i.pravatar.cc/150?u=carol", is_online=True, last_seen=now)
    dave = User(username="+15550103", display_name="Dave", avatar_url="https://i.pravatar.cc/150?u=dave", last_seen=now - timedelta(hours=3))
    db.add_all([alice, bob, carol, dave])
    db.flush()

    dm = Conversation(type="direct")
    group = Conversation(type="group", name="Weekend Plans", avatar_url="https://i.pravatar.cc/150?u=weekend")
    db.add_all([dm, group])
    db.flush()

    db.add_all([
        ConversationMember(conversation_id=dm.id, user_id=alice.id),
        ConversationMember(conversation_id=dm.id, user_id=bob.id),
        ConversationMember(conversation_id=group.id, user_id=alice.id, role="admin"),
        ConversationMember(conversation_id=group.id, user_id=carol.id),
        ConversationMember(conversation_id=group.id, user_id=dave.id),
    ])

    dm_msgs = [
        (alice, "Hey Bob, did you get the keys?", "read"),
        (bob, "Yep, picked them up this morning.", "read"),
        (alice, "Perfect. See you at 6?", "delivered"),
        (alice, "Bring the charger too", "sent"),
    ]
    group_msgs = [
        (alice, "Who's in for hiking Saturday?", "read"),
        (carol, "Count me in!", "read"),
        (dave, "Depends on the weather...", "delivered"),
        (carol, "Forecast says sunny", "sent"),
        (alice, "Meet at the trailhead at 9am", "sending"),
    ]
    t = now - timedelta(hours=1)
    for i, (sender, text, status) in enumerate(dm_msgs):
        db.add(Message(conversation_id=dm.id, sender_id=sender.id, text_content=text, status=status, created_at=t + timedelta(minutes=i * 5)))
    for i, (sender, text, status) in enumerate(group_msgs):
        db.add(Message(conversation_id=group.id, sender_id=sender.id, text_content=text, status=status, created_at=t + timedelta(minutes=i * 7)))

    db.flush()

    # a quoted reply + a couple of reactions so the rich-messaging UI has demo data
    hiking_msg = db.query(Message).filter(Message.text_content.like("Who's in for hiking%")).one()
    db.add(Message(
        conversation_id=group.id,
        sender_id=dave.id,
        text_content="Only if we're back by 3!",
        status="read",
        created_at=t + timedelta(minutes=40),
        parent_message_id=hiking_msg.id,
    ))
    db.add_all([
        MessageReaction(message_id=hiking_msg.id, user_id=carol.id, emoji="👍"),
        MessageReaction(message_id=hiking_msg.id, user_id=dave.id, emoji="😮"),
    ])
    db.commit()

    # self-check
    assert db.query(User).count() == 4
    assert db.query(Conversation).count() == 2
    assert db.query(ConversationMember).count() == 5
    assert db.query(Message).count() == 10
    assert db.query(MessageReaction).count() == 2
    db.close()
    print("Seeded: 4 users, 2 conversations (1 direct, 1 group), 5 members, 10 messages, 2 reactions -> signal_clone.db")


if __name__ == "__main__":
    seed()
