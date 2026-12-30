from collections.abc import Generator
from contextlib import ExitStack
from unittest.mock import patch

import pytest

_FLAG_READERS = [
    "onyx.onyxbot.slack.listener",
    "onyx.onyxbot.slack.handlers.handle_message",
    "onyx.onyxbot.slack.handlers.handle_buttons",
]


def set_slackbot_v2(stack: ExitStack, enabled: bool) -> None:
    for module in _FLAG_READERS:
        stack.enter_context(patch(f"{module}.SLACKBOT_V2_ENABLED", enabled))


@pytest.fixture(autouse=True)
def slackbot_v2_on() -> Generator[None, None, None]:
    """Most tests here cover the new bot, which SLACKBOT_V2_ENABLED turns on."""
    with ExitStack() as stack:
        set_slackbot_v2(stack, True)
        yield
