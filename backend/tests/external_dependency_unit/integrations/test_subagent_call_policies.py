"""A call that a subagent makes rechecks the policies of the agent that the
subagent runs, alone. The agent comes from the call's saved response, so a
decision after a restart, or on another server, finds it too. The tests
read with new database sessions only."""

from collections.abc import Generator
from typing import NamedTuple
from uuid import UUID, uuid4

import pytest
from sqlalchemy.orm import Session

from onyx.chat.tool_approvals import action_now_blocked, current_auto_policy
from onyx.configs.constants import MessageType
from onyx.db.engine.sql_engine import get_session_with_tenant
from onyx.db.enums import IntegrationActionPolicyValue, LinkValue
from onyx.db.models import ChatMessage, ChatSession, Integration, Persona
from onyx.db.persona_access import write_persona_preferences__no_commit
from onyx.integrations.models import ActionSettings, EffectivePolicy
from onyx.skills.naming import DELEGATED_AGENT_PREFIX
from onyx.tools.models import ChatApprovalMode, ToolApprovalScope, ToolOptions
from shared_configs.contextvars import POSTGRES_DEFAULT_SCHEMA
from tests.external_dependency_unit.conftest import MakeTestUser
from tests.external_dependency_unit.db.agent_sharing_helpers import (
    create_test_persona,
)
from tests.external_dependency_unit.integration_helpers import (
    delete_integrations,
    give_access,
    link_persona,
    make_app_integration,
    set_policy,
    stored_action_id,
)

AUTO = ToolOptions(approval_mode=ChatApprovalMode.AUTO)


class _Chat(NamedTuple):
    user_id: UUID
    chat_session_id: UUID
    # The root's response (agent A), a delegated child's (agent B), and the
    # response of a child that the delegated child started.
    root_response: int
    child_response: int
    grandchild_response: int
    shared: ToolApprovalScope
    only_b: ToolApprovalScope
    agent_a: int
    agent_b: int


def _response(db_session: Session, chat_session_id: UUID) -> ChatMessage:
    response = ChatMessage(
        chat_session_id=chat_session_id,
        message="",
        token_count=0,
        message_type=MessageType.ASSISTANT,
    )
    db_session.add(response)
    db_session.flush()
    return response


def _scope(db_session: Session, integration: Integration) -> ToolApprovalScope:
    return ToolApprovalScope(
        integration_id=integration.id,
        integration_action_id=stored_action_id(
            db_session, integration.id, "query.ping"
        ),
    )


@pytest.fixture
def chat(
    db_session: Session,
    tenant_context: None,  # noqa: ARG001
    make_test_user: MakeTestUser,
) -> Generator[_Chat, None, None]:
    user = make_test_user("subagent_call_policies")
    shared, _ = make_app_integration(db_session)
    only_b, _ = make_app_integration(db_session)
    try:
        give_access(db_session, [shared, only_b], turned_on_for=[user.id])
        for integration in (shared, only_b):
            set_policy(
                db_session,
                integration.id,
                "query.ping",
                IntegrationActionPolicyValue.ASK,
            )
        agent_a = create_test_persona(db_session, user)
        agent_b = create_test_persona(db_session, user)
        # Onyx can call agent B for this user.
        db_session.query(Persona).filter(Persona.id == agent_b.id).update(
            {"allow_delegation": True}
        )
        write_persona_preferences__no_commit(user.id, [agent_b.id], True, db_session)
        link_persona(db_session, agent_a.id, shared.id)
        link_persona(db_session, agent_b.id, shared.id)
        link_persona(db_session, agent_b.id, only_b.id)
        root = ChatSession(id=uuid4(), user_id=user.id, persona_id=agent_a.id)
        db_session.add(root)
        db_session.flush()
        root_response = _response(db_session, root.id)
        # As `reserve_child_response` saves them: the delegated child runs
        # agent B, and so does the child that it starts.
        child = ChatSession(
            id=uuid4(),
            user_id=user.id,
            persona_id=agent_b.id,
            spawned_by_message_id=root_response.id,
            agent_type=f"{DELEGATED_AGENT_PREFIX}{agent_b.id}",
        )
        db_session.add(child)
        db_session.flush()
        child_response = _response(db_session, child.id)
        grandchild = ChatSession(
            id=uuid4(),
            user_id=user.id,
            persona_id=agent_b.id,
            spawned_by_message_id=child_response.id,
        )
        db_session.add(grandchild)
        db_session.flush()
        grandchild_response = _response(db_session, grandchild.id)
        db_session.commit()
        yield _Chat(
            user_id=user.id,
            chat_session_id=root.id,
            root_response=root_response.id,
            child_response=child_response.id,
            grandchild_response=grandchild_response.id,
            shared=_scope(db_session, shared),
            only_b=_scope(db_session, only_b),
            agent_a=agent_a.id,
            agent_b=agent_b.id,
        )
    finally:
        delete_integrations(db_session, [shared.id, only_b.id])


def _link(chat: _Chat, agent_id: int, value: LinkValue) -> None:
    with get_session_with_tenant(tenant_id=POSTGRES_DEFAULT_SCHEMA) as db_session:
        link_persona(
            db_session,
            agent_id,
            chat.shared.integration_id or 0,
            ActionSettings(default=value),
        )


def _blocked(chat: _Chat, scope: ToolApprovalScope, response_id: int) -> bool:
    with get_session_with_tenant(tenant_id=POSTGRES_DEFAULT_SCHEMA) as db_session:
        return action_now_blocked(
            db_session,
            scope=scope,
            user_id=chat.user_id,
            chat_session_id=chat.chat_session_id,
            response_id=response_id,
        )


def _auto(chat: _Chat, scope: ToolApprovalScope, response_id: int) -> EffectivePolicy:
    with get_session_with_tenant(tenant_id=POSTGRES_DEFAULT_SCHEMA) as db_session:
        return current_auto_policy(
            db_session,
            scope=scope,
            user_id=chat.user_id,
            chat_session_id=chat.chat_session_id,
            tool_options=AUTO,
            response_id=response_id,
        )


def test_a_subagents_call_takes_its_agents_setting_when_the_root_blocks(
    chat: _Chat,
) -> None:
    _link(chat, chat.agent_a, LinkValue.BLOCKED)
    _link(chat, chat.agent_b, LinkValue.ASK)

    for response in (chat.child_response, chat.grandchild_response):
        assert not _blocked(chat, chat.shared, response)
        assert _auto(chat, chat.shared, response) is EffectivePolicy.AUTO
    assert _blocked(chat, chat.shared, chat.root_response)
    assert _auto(chat, chat.shared, chat.root_response) is EffectivePolicy.BLOCKED


def test_a_subagents_call_takes_its_agents_block_when_the_root_allows(
    chat: _Chat,
) -> None:
    _link(chat, chat.agent_a, LinkValue.ALLOW)
    _link(chat, chat.agent_b, LinkValue.BLOCKED)

    for response in (chat.child_response, chat.grandchild_response):
        assert _blocked(chat, chat.shared, response)
        assert _auto(chat, chat.shared, response) is EffectivePolicy.BLOCKED
    assert not _blocked(chat, chat.shared, chat.root_response)
    assert _auto(chat, chat.shared, chat.root_response) is EffectivePolicy.ALLOW


def test_the_roots_call_cannot_use_an_integration_that_only_a_subagent_has(
    chat: _Chat,
) -> None:
    assert _blocked(chat, chat.only_b, chat.root_response)
    assert _auto(chat, chat.only_b, chat.root_response) is EffectivePolicy.BLOCKED
    assert not _blocked(chat, chat.only_b, chat.child_response)
    assert _auto(chat, chat.only_b, chat.child_response) is EffectivePolicy.AUTO


def test_a_call_whose_agent_is_not_found_is_blocked(
    chat: _Chat, make_test_user: MakeTestUser
) -> None:
    """A response of another user, or no response, names no agent."""
    other = make_test_user("subagent_call_policies_other")
    with get_session_with_tenant(tenant_id=POSTGRES_DEFAULT_SCHEMA) as db_session:
        foreign = ChatSession(id=uuid4(), user_id=other.id, persona_id=chat.agent_b)
        db_session.add(foreign)
        db_session.flush()
        foreign_response = _response(db_session, foreign.id).id
        db_session.commit()

    assert _blocked(chat, chat.only_b, foreign_response)
    with get_session_with_tenant(tenant_id=POSTGRES_DEFAULT_SCHEMA) as db_session:
        assert action_now_blocked(
            db_session,
            scope=chat.shared,
            user_id=chat.user_id,
            chat_session_id=chat.chat_session_id,
            response_id=None,
        )
