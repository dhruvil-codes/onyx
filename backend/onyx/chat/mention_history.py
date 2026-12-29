"""The conversation that an agent named with `@` reads: the thread before
the question, labelled for that agent. A named child that parks or waits
and runs again rebuilds it from saved rows."""

from collections.abc import Mapping
from uuid import UUID

from sqlalchemy.orm import Session

from onyx.agents.models import CompactionCheckpoint
from onyx.chat.chat_utils import capture_chat_history, convert_chat_history
from onyx.chat.models import SavedAgentContext
from onyx.db.chat import (
    checkpoint_from_summary,
    find_summary_for_branch,
    load_message_branch,
)
from onyx.db.chat_subagents import spawning_question_parent
from onyx.db.engine.sql_engine import get_session_with_current_tenant
from onyx.db.models import ChatMessage
from onyx.db.tools import get_tools
from onyx.file_store.models import ChatLoadedFile
from onyx.llm.models import Message
from onyx.natural_language_processing.utils import get_tokenizer
from onyx.skills.naming import mentioned_persona_id


def mention_thread(
    db_session: Session,
    chat_history: list[ChatMessage],
    persona_id: int,
    *,
    files: list[ChatLoadedFile] | None = None,
    vm_paths: Mapping[str, str] | None = None,
) -> tuple[list[Message], CompactionCheckpoint | None]:
    """The conversation before a question, as the agent `persona_id` that
    the question names reads it: each answer that another agent wrote has
    that agent's name before it. `chat_history` is the branch up to the
    question's parent."""
    tokenizer = get_tokenizer(None, None)
    captured = capture_chat_history(
        chat_history,
        {tool.id: tool.name for tool in get_tools(db_session)},
        lambda text: len(tokenizer.encode(text)),
        checkpoint := checkpoint_from_summary(
            find_summary_for_branch(db_session, chat_history)
        ),
        turn_agent_id=persona_id,
    )
    return (
        convert_chat_history(captured, files or [], vm_paths or {}).messages,
        checkpoint,
    )


def with_mention_thread(saved: SavedAgentContext) -> SavedAgentContext:
    """A child's saved history, after the thread that it saw as it started
    when the user named it with `@`. A parked or idle child that runs again
    rebuilds the same history. Other children are unchanged."""
    if mentioned_persona_id(saved.agent_type) is None:
        return saved
    with get_session_with_current_tenant() as db_session:
        parent = spawning_question_parent(db_session, UUID(saved.agent_id))
        if parent is None:
            return saved
        chat_session_id, parent_id = parent
        chain, _ = load_message_branch(
            chat_session_id, parent_id, db_session, any_branch=True
        )
        thread, checkpoint = mention_thread(
            db_session, chain, mentioned_persona_id(saved.agent_type) or 0
        )
    return saved.model_copy(
        update={
            "messages": [*thread, *saved.messages],
            "checkpoint": saved.checkpoint or checkpoint,
        }
    )
