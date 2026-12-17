"""The chat's saved tool options narrow only the chat's own agent."""

from unittest.mock import MagicMock, patch
from uuid import uuid4

import pytest

from onyx.integrations import policy
from onyx.tools.models import ChatApprovalMode, IntegrationEntry, ToolOptions

CHAT_AGENT_ID = 1
OTHER_AGENT_ID = 2
SAVED = ToolOptions(
    allowed=[IntegrationEntry(integration_id=7)],
    approval_mode=ChatApprovalMode.AUTO,
)


@pytest.mark.parametrize(
    ("responding_agent_id", "narrowed"),
    [(CHAT_AGENT_ID, True), (OTHER_AGENT_ID, False)],
    ids=["chat_agent", "another_agent"],
)
def test_saved_options_narrow_only_the_chats_own_agent(
    responding_agent_id: int, narrowed: bool
) -> None:
    """`current_auto_policy` passes the saved options as `tool_options`. They
    narrow the chat agent's integrations, while a handed-off or delegated
    agent keeps all of its own. The approval mode applies to both."""
    chat_session = MagicMock(persona_id=CHAT_AGENT_ID, tool_options=SAVED)
    with (
        patch.object(policy, "get_chat_session_for_user", return_value=chat_session),
        patch.object(
            policy, "get_responding_agent_id", return_value=responding_agent_id
        ),
        patch.object(policy, "user_can_access_persona", return_value=True),
        patch.object(policy, "list_persona_link_settings", return_value=[]),
        patch.object(policy, "chat_integrations", return_value={}),
        patch.object(policy, "get_delegated_personas_for_user", return_value=[]),
        patch.object(policy, "apply_tool_options", return_value={}) as apply,
        patch.object(policy, "with_chat_auto", return_value={}) as with_auto,
    ):
        policy.chat_session_integrations(
            MagicMock(), uuid4(), uuid4(), tool_options=SAVED, response_id=5
        )

    allowed = apply.call_args.args[1]
    assert (allowed is not None) is narrowed
    assert with_auto.call_args.args[1] is True
