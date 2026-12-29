"""An agent's analytics count the answers that the agent wrote, also the ones
that it wrote in a chat of another agent after an `@` pick."""

import datetime

import pytest
from sqlalchemy.orm import Session

from ee.onyx.db.analytics import (
    fetch_assistant_message_analytics,
    fetch_assistant_unique_users,
    fetch_assistant_unique_users_total,
    fetch_persona_message_analytics,
    fetch_persona_unique_users,
)
from onyx.configs.constants import MessageType
from onyx.db.chat import create_chat_session
from onyx.db.models import ChatMessage
from tests.external_dependency_unit.conftest import create_test_user
from tests.external_dependency_unit.db.agent_sharing_helpers import create_test_persona

pytestmark = pytest.mark.usefixtures("enable_ee")


def _answer(
    db_session: Session, chat_session_id: object, persona_id: int | None
) -> None:
    db_session.add(
        ChatMessage(
            chat_session_id=chat_session_id,
            message="answer",
            token_count=0,
            message_type=MessageType.ASSISTANT,
            persona_id=persona_id,
        )
    )
    db_session.flush()


def test_an_agents_counts_include_its_answers_in_other_agents_chats(
    db_session: Session,
) -> None:
    owner = create_test_user(db_session, "analytics_counts_owner")
    asker = create_test_user(db_session, "analytics_counts_asker")
    chat_agent = create_test_persona(db_session, owner)
    picked_agent = create_test_persona(db_session, owner)
    # A chat of the chat agent: an older answer with no agent, then an answer
    # that the picked agent wrote after an `@` pick.
    chat = create_chat_session(db_session, "chat", asker.id, chat_agent.id)
    _answer(db_session, chat.id, None)
    _answer(db_session, chat.id, picked_agent.id)
    db_session.commit()

    now = datetime.datetime.now(tz=datetime.timezone.utc)
    start = now - datetime.timedelta(days=1)
    end = now + datetime.timedelta(minutes=1)
    today = now.date()

    for fetch_messages in (
        fetch_assistant_message_analytics,
        fetch_persona_message_analytics,
    ):
        assert fetch_messages(db_session, picked_agent.id, start, end) == [(1, today)]
        assert fetch_messages(db_session, chat_agent.id, start, end) == [(1, today)]
    for fetch_users in (fetch_assistant_unique_users, fetch_persona_unique_users):
        assert fetch_users(db_session, picked_agent.id, start, end) == [(1, today)]
    assert (
        fetch_assistant_unique_users_total(db_session, picked_agent.id, start, end) == 1
    )
