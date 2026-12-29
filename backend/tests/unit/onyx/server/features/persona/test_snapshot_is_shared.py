"""`MinimalPersonaSnapshot.is_shared` shows a user or group share to the
owner and editors only."""

from unittest.mock import MagicMock

import pytest

from onyx.db.enums import PersonaAccessLevel
from onyx.server.features.persona.models import MinimalPersonaSnapshot
from tests.unit.onyx.server.features.persona.test_knowledge_sources import (
    _make_persona,
)


@pytest.mark.parametrize(
    ("level", "user_shares", "group_shares", "expected"),
    [
        (PersonaAccessLevel.OWNER, [MagicMock()], [], True),
        (PersonaAccessLevel.EDITOR, [], [MagicMock()], True),
        (PersonaAccessLevel.OWNER, [], [], False),
        (PersonaAccessLevel.VIEWER, [MagicMock()], [], None),
        (None, [MagicMock()], [], None),
    ],
)
def test_is_shared_is_for_the_owner_and_editors(
    level: PersonaAccessLevel | None,
    user_shares: list[MagicMock],
    group_shares: list[MagicMock],
    expected: bool | None,
) -> None:
    persona = _make_persona(
        is_public=False, user_shares=user_shares, group_shares=group_shares
    )
    snapshot = MinimalPersonaSnapshot.from_model(persona, user_permission=level)
    assert snapshot.is_shared is expected
