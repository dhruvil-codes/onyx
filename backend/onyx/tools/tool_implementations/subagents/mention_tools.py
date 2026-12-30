"""The agents that the user names with `@` in an existing chat. The root's
first step is a scripted call of this tool for each named agent (the model
does not decide), and each call runs its agent as a foreground subagent. The
root's next step reads each answer as the call's result."""

import re
from collections.abc import Callable, Mapping

from pydantic import BaseModel

from onyx.agents.models import RunState, RunStatus
from onyx.agents.runtime import Agent
from onyx.agents.tools import AgentLifetime, ChildRunWait, ToolInvocation
from onyx.chat.models import MentionedAgentRun
from onyx.configs.chat_configs import CHAT_EXECUTION_TIMEOUT_S
from onyx.llm.models import AssistantMessage, ToolCall, ToolResult, UserMessage
from onyx.prompts.chat_prompts import MENTION_RESULT_NOTE
from onyx.skills.naming import MENTIONED_AGENT_PREFIX
from onyx.tools.constants import ASK_MENTIONED_AGENT_TOOL_NAME
from onyx.tools.models import ToolCallException, ToolContext
from onyx.tools.ordering import ToolRank
from onyx.tools.tool_implementations.subagents.models import ChatConfiguration
from onyx.tools.tool_implementations.subagents.subagent_tools import SubagentTool


class MentionedAgentArguments(BaseModel):
    agent_id: int


# The ID prefix of the scripted calls; a model's call has another ID.
_SCRIPTED_CALL_PREFIX = "onyx_mention_"


def mention_calls(runs: tuple[MentionedAgentRun, ...]) -> list[ToolCall]:
    """The scripted first step of a root whose question names agents: one
    call for each, in the question's order."""
    return [
        ToolCall(
            id=f"{_SCRIPTED_CALL_PREFIX}{index}",
            name=ASK_MENTIONED_AGENT_TOOL_NAME,
            arguments={"agent_id": run.persona_id},
        )
        for index, run in enumerate(runs)
    ]


def mention_answer(child: RunState) -> str:
    """The text of each of the child's steps in order, each a paragraph, as
    the web shows it; after a stop, what it wrote until then. The child's
    steps share one citation map, so the markers keep their sources."""
    return "\n\n".join(
        text
        for message in child.messages
        if isinstance(message, AssistantMessage) and (text := message.text.strip())
    )


# The note before an answer, with any agent name: an agent renamed since its
# answer keeps the note of its old name.
_NOTE_PARTS = MENTION_RESULT_NOTE.split("{name}")
_NOTE_PREFIX = re.compile(
    "^"
    + re.escape(_NOTE_PARTS[0])
    + "(?P<name>.+?)"
    + "".join(re.escape(part) + "(?P=name)" for part in _NOTE_PARTS[1:-1])
    + re.escape(_NOTE_PARTS[-1])
    + "\n\n",
    re.DOTALL,
)


def mention_result_name(content: str) -> str | None:
    """The name of the agent whose answer the result holds, or None for a
    result without the note, such as an agent's failure."""
    match = _NOTE_PREFIX.match(content)
    return match.group("name") if match else None


def split_mention_result(content: str) -> str:
    """The answer of a call's result, without the note before it."""
    return _NOTE_PREFIX.sub("", content, count=1)


class AskMentionedAgentTool(SubagentTool):
    """Runs an agent that the question names, as a foreground subagent, and
    gives its answer as the call's result. Only the server calls it."""

    rank = ToolRank.ASK_MENTIONED_AGENT
    name = ASK_MENTIONED_AGENT_TOOL_NAME
    display_name = "Ask agent"
    description = "Run an agent that the user named with @. Only Onyx calls it."
    arguments = MentionedAgentArguments
    root_agent_only = True

    def __init__(
        self,
        runs: tuple[MentionedAgentRun, ...],
        create_agent: Callable[[MentionedAgentRun], Agent],
        *,
        max_steps: int,
    ) -> None:
        self._runs: Mapping[int, MentionedAgentRun] = {
            run.persona_id: run for run in runs
        }
        self._create_agent = create_agent
        self.max_steps = max_steps
        self.result_from_children = self._result_from_children

    @property
    def calls(self) -> list[ToolCall]:
        """The calls of the scripted first step that runs these agents."""
        return mention_calls(tuple(self._runs.values()))

    def _run(self, invocation: ToolInvocation, context: ToolContext) -> ChildRunWait:  # noqa: ARG002
        request = MentionedAgentArguments.model_validate(invocation.arguments)
        run = self._runs.get(request.agent_id)
        if run is None or not invocation.call_id.startswith(_SCRIPTED_CALL_PREFIX):
            raise ToolCallException(
                f"The question names no agent {request.agent_id}.",
                "Only Onyx calls this tool, for the agents that the user named.",
            )
        started = invocation.agents.spawn_agent(
            self._create_agent(run),
            # One path per root response, so the same agent can answer the
            # questions of later turns.
            name=f"agent-{run.persona_id}-{invocation.run_id}",
            description=run.name,
            max_steps=self.max_steps,
            messages=[UserMessage(content=run.task)],
            restoration_config=ChatConfiguration(
                kind="chat", agent_type=f"{MENTIONED_AGENT_PREFIX}{run.persona_id}"
            ),
            lifetime=AgentLifetime.FOREGROUND,
            total_timeout_s=CHAT_EXECUTION_TIMEOUT_S,
        )
        return ChildRunWait(run_ids=[started.run_id])

    def _result_from_children(
        self,
        invocation: ToolInvocation,
        context: ToolContext,  # noqa: ARG002
        children: list[RunState],
    ) -> ToolResult:
        request = MentionedAgentArguments.model_validate(invocation.arguments)
        run = self._runs.get(request.agent_id)
        # The note needs a name; an agent's saved name can be blank.
        name = (run.name.strip() if run is not None else "") or (
            f"agent {request.agent_id}"
        )
        child = children[0]
        answer = mention_answer(child)
        if child.status is not RunStatus.COMPLETE:
            reason = child.failure.message if child.failure else child.status.value
            return ToolResult(
                content=f"{name} did not finish its answer ({reason})."
                + (f" It wrote:\n\n{answer}" if answer else ""),
                is_error=True,
            )
        return ToolResult(
            content=f"{MENTION_RESULT_NOTE.format(name=name)}\n\n{answer}"
        )
