"""The thread that a named agent reads when it runs again after a wait
(`chat/mention_history.py`): rebuilt from saved rows, it matches its first
run, attachment paths included."""

from unittest.mock import patch
from uuid import uuid4

import pytest
from sqlalchemy.orm import Session

from onyx.chat.files import chat_upload_path
from onyx.chat.mention_history import mention_thread
from onyx.configs.constants import MessageType
from onyx.db.models import ChatMessage, ChatSession, UserFile
from onyx.file_store.models import ChatFileType, ChatLoadedFile
from tests.external_dependency_unit.conftest import MakeTestUser


@pytest.mark.parametrize("in_sandbox", [True, False])
def test_a_resumed_named_agent_reads_its_attachments_sandbox_path(
    db_session: Session, make_test_user: MakeTestUser, in_sandbox: bool
) -> None:
    user = make_test_user("mention-thread")
    chat_session = ChatSession(id=uuid4(), user_id=user.id)
    file_id = f"file-{uuid4()}"
    user_file = UserFile(
        id=uuid4(),
        user_id=user.id,
        file_id=file_id,
        name="notes.txt",
        file_type="text/plain",
    )
    db_session.add_all([chat_session, user_file])
    db_session.flush()
    question = ChatMessage(
        chat_session_id=chat_session.id,
        message="@Reviewer read this",
        token_count=0,
        message_type=MessageType.USER,
        files=[
            {
                "id": file_id,
                "type": ChatFileType.PLAIN_TEXT.value,
                "name": "notes.txt",
                "user_file_id": str(user_file.id),
            }
        ],
    )
    db_session.add(question)
    db_session.flush()
    loaded = ChatLoadedFile(
        file_id=file_id,
        content=b"notes",
        file_type=ChatFileType.PLAIN_TEXT,
        filename="notes.txt",
        content_text="notes",
        token_count=1,
    )

    with patch("onyx.chat.mention_history.load_chat_files", return_value=[loaded]):
        messages, _ = mention_thread(
            db_session, [question], persona_id=1, in_sandbox=in_sandbox
        )

    path = chat_upload_path(file_id, "notes.txt")
    assert any(path in message.text for message in messages) is in_sandbox
