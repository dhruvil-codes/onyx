"""A run with no run store (a usage-only incognito chat) saves no response,
so its Auto Approve Model decisions recheck the policies of the run's agent,
which the run gives."""

from collections.abc import Generator
from typing import NamedTuple
from unittest.mock import MagicMock
from uuid import UUID, uuid4

import pytest
from pydantic import BaseModel
from sqlalchemy import update
from sqlalchemy.orm import Session

from onyx.agents.tools import ToolInvocation, ToolProgress
from onyx.chat import tool_approvals
from onyx.chat.models import AutoApprovalCall, AutoApprovalDecision, AutoApprovalVerdict
from onyx.chat.tool_approvals import StorelessAutoApprovals
from onyx.configs.constants import DEFAULT_PERSONA_ID
from onyx.db.enums import IntegrationActionPolicyValue
from onyx.db.models import ChatSession, IntegrationActionPolicy
from onyx.llm.models import ToolCall, ToolDefinition, ToolResult
from onyx.tools.interface import Tool, tool_definition_from_arguments
from onyx.tools.models import (
    ChatApprovalMode,
    CodeModeExposure,
    ToolApprovalScope,
    ToolContext,
    ToolOptions,
)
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


class _NoArguments(BaseModel):
    pass


class _AppTool(Tool):
    """An Auto action of an app, as chat tool construction gates it."""

    id = None
    name = "ping"
    description = "Ping the app."
    display_name = "Ping"
    code_mode_exposure = CodeModeExposure.DIRECT

    def __init__(self, scope: ToolApprovalScope) -> None:
        self.approval = scope

    def tool_definition(self) -> ToolDefinition:
        return tool_definition_from_arguments(self.name, self.description, _NoArguments)

    def _run(self, invocation: ToolInvocation, context: ToolContext) -> ToolResult:  # noqa: ARG002
        raise AssertionError("The approval does not run the tool")


class _App(NamedTuple):
    user_id: UUID
    integration_id: int
    action_id: int
    agent_id: int


@pytest.fixture
def app(
    db_session: Session,
    tenant_context: None,  # noqa: ARG001
    make_test_user: MakeTestUser,
) -> Generator[_App, None, None]:
    user = make_test_user("storeless_auto_approvals")
    integration, _ = make_app_integration(db_session)
    try:
        give_access(db_session, [integration], turned_on_for=[user.id])
        set_policy(
            db_session, integration.id, "query.ping", IntegrationActionPolicyValue.ASK
        )
        agent = create_test_persona(db_session, user)
        link_persona(db_session, agent.id, integration.id)
        yield _App(
            user_id=user.id,
            integration_id=integration.id,
            action_id=stored_action_id(db_session, integration.id, "query.ping"),
            agent_id=agent.id,
        )
    finally:
        delete_integrations(db_session, [integration.id])


def _approve(
    db_session: Session,
    monkeypatch: pytest.MonkeyPatch,
    app: _App,
    agent_id: int,
    *,
    block_while_deciding: bool = False,
) -> ToolResult | ToolProgress | None:
    """The model finds the call safe; the admin can block the action while
    the model decides."""
    chat = ChatSession(id=uuid4(), user_id=app.user_id, persona_id=agent_id)
    db_session.add(chat)
    db_session.commit()

    def decide(_client: object, _call: AutoApprovalCall) -> AutoApprovalDecision:
        if block_while_deciding:
            db_session.execute(
                update(IntegrationActionPolicy)
                .where(
                    IntegrationActionPolicy.integration_id == app.integration_id,
                    IntegrationActionPolicy.action_id == app.action_id,
                    IntegrationActionPolicy.user_id.is_(None),
                )
                .values(policy=IntegrationActionPolicyValue.BLOCKED)
            )
            db_session.commit()
        return AutoApprovalDecision(verdict=AutoApprovalVerdict.SAFE, reason="safe")

    monkeypatch.setattr(tool_approvals, "decide_auto_approval", decide)
    approvals = StorelessAutoApprovals(
        tenant_id=POSTGRES_DEFAULT_SCHEMA,
        user_id=app.user_id,
        chat_session_id=chat.id,
        agent_id=agent_id,
        auto_approval_llm=MagicMock(),
        tool_options=AUTO,
    )
    tool = _AppTool(
        ToolApprovalScope(
            integration_id=app.integration_id,
            integration_action_id=app.action_id,
            auto=True,
        )
    )
    return approvals.request_approval(
        MagicMock(id="run"), ToolCall(id="c1", name=tool.name, arguments={}), None, tool
    )


@pytest.mark.parametrize("picked", [False, True], ids=["chat_agent", "picked_agent"])
def test_a_safe_app_call_runs_in_a_run_with_no_store(
    db_session: Session, monkeypatch: pytest.MonkeyPatch, app: _App, picked: bool
) -> None:
    result = _approve(
        db_session,
        monkeypatch,
        app,
        app.agent_id if picked else DEFAULT_PERSONA_ID,
    )
    assert isinstance(result, ToolProgress), result


@pytest.mark.parametrize("picked", [False, True], ids=["chat_agent", "picked_agent"])
def test_an_app_call_that_the_admin_blocks_while_the_model_decides_is_refused(
    db_session: Session, monkeypatch: pytest.MonkeyPatch, app: _App, picked: bool
) -> None:
    result = _approve(
        db_session,
        monkeypatch,
        app,
        app.agent_id if picked else DEFAULT_PERSONA_ID,
        block_while_deciding=True,
    )
    assert isinstance(result, ToolResult) and result.is_error
    assert result.content == tool_approvals.disabled_result("ping").content
