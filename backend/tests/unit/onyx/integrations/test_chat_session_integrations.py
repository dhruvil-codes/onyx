"""The chat's saved tool options narrow only the chat's own agent."""

from unittest.mock import MagicMock, patch
from uuid import uuid4

import pytest

from onyx.db.enums import LinkValue
from onyx.integrations import policy
from onyx.integrations.models import ActionSettings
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


def test_two_called_agents_with_one_integration_take_the_stricter_setting() -> None:
    """A VM request does not say which called agent sent it. An integration
    that two of them hold takes the stricter setting of each action, and one
    that only one holds keeps that agent's settings."""
    shared_a = MagicMock(
        settings=ActionSettings(
            default=LinkValue.ALLOW, actions={1: LinkValue.BLOCKED, 2: LinkValue.ALLOW}
        )
    )
    shared_a.model_copy = lambda update: MagicMock(settings=update["settings"])
    shared_b = MagicMock(
        settings=ActionSettings(
            default=LinkValue.INHERIT, actions={2: LinkValue.ASK, 3: LinkValue.ALLOW}
        )
    )
    only_b = MagicMock(settings=ActionSettings(default=LinkValue.ALLOW))
    by_persona = {10: {7: shared_a}, 11: {7: shared_b, 8: only_b}}
    chat_session = MagicMock(persona_id=CHAT_AGENT_ID, tool_options=None)
    with (
        patch.object(policy, "get_chat_session_for_user", return_value=chat_session),
        patch.object(policy, "get_responding_agent_id", return_value=CHAT_AGENT_ID),
        patch.object(policy, "user_can_access_persona", return_value=True),
        patch.object(policy, "list_persona_link_settings", return_value=[]),
        patch.object(
            policy,
            "chat_integrations",
            side_effect=lambda _db, _user, persona_id, *_: (
                {} if persona_id == CHAT_AGENT_ID else by_persona[persona_id]
            ),
        ),
        patch.object(
            policy,
            "get_delegated_personas_for_user",
            return_value=[MagicMock(id=10), MagicMock(id=11)],
        ),
        patch.object(policy, "with_chat_auto", side_effect=lambda held, _auto: held),
    ):
        held = policy.chat_session_integrations(MagicMock(), uuid4(), uuid4())

    assert held is not None
    assert held[8] is only_b
    merged = held[7].settings
    assert merged.default is LinkValue.INHERIT
    assert merged.value_for(1) is LinkValue.BLOCKED
    assert merged.value_for(2) is LinkValue.ASK
    # Agent B allows action 3; agent A's default Allow agrees.
    assert merged.value_for(3) is LinkValue.ALLOW
    assert merged.value_for(4) is LinkValue.INHERIT


def test_stricter_settings_never_allow_more_than_either() -> None:
    a = ActionSettings(default=LinkValue.ASK, argument_overrides={1: {"team": "alpha"}})
    b = ActionSettings(
        default=LinkValue.ALLOW,
        actions={1: LinkValue.BLOCKED},
        argument_overrides={1: {"team": "beta", "region": "eu"}},
    )
    merged = policy.stricter_settings(a, b)
    assert merged.default is LinkValue.ASK
    assert merged.value_for(1) is LinkValue.BLOCKED
    assert merged.argument_overrides == {1: {"team": "alpha", "region": "eu"}}
