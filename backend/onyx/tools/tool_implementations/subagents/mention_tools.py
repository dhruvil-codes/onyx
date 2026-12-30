"""The agents that the user names with `@` in an existing chat. The root's
first step is a scripted call of this tool for each named agent (the model
does not decide), and each call runs its agent as a foreground subagent. The
root's next step reads each answer as the call's result."""

from collections.abc import Callable, Mapping

from pydantic import BaseModel

from onyx.agents.models import RunState, RunStatus
from onyx.agents.runtime import Agent
from onyx.agents.tools import AgentLifetime, ChildRunWait, ToolInvocation
from onyx.chat.citation_processor import text_without_citations
from onyx.chat.delegation import MAX_DELEGATED_NAME_CHARS, capped_text
from onyx.chat.models import MentionedAgentRun
from onyx.configs.chat_configs import CHAT_EXECUTION_TIMEOUT_S
from onyx.llm.models import (
    AssistantMessage,
    ToolCall,
    ToolResult,
    ToolResultMessage,
    UserMessage,
)
from onyx.prompts.chat_prompts import (
    MENTION_CONNECT_PENDING_NOTE,
    MENTION_RESULT_NOTE,
)
from onyx.skills.naming import MENTIONED_AGENT_PREFIX
from onyx.tools.constants import (
    ASK_MENTIONED_AGENT_TOOL_NAME,
    END_TURN_TOOL_NAME,
    SCRIPTED_MENTION_CALL_PREFIX,
)
from onyx.tools.models import (
    CONNECTION_OFFER_RESPONSE_TYPE,
    CustomToolCallSummary,
    ToolCallException,
    ToolContext,
)
from onyx.tools.ordering import ToolRank
from onyx.tools.tool_implementations.connectors.models import ConnectionOffer
from onyx.tools.tool_implementations.subagents.models import (
    ChatConfiguration,
    MentionAnswerDetails,
)
from onyx.tools.tool_implementations.subagents.subagent_tools import SubagentTool


class MentionedAgentArguments(BaseModel):
    agent_id: int


class EndTurnArguments(BaseModel):
    pass


def is_scripted_mention_call(name: str, call_id: str) -> bool:
    """A call that runs a named agent: the server's call of the mention
    tool. A model's call of it is refused, and shows nowhere."""
    return name == ASK_MENTIONED_AGENT_TOOL_NAME and call_id.startswith(
        SCRIPTED_MENTION_CALL_PREFIX
    )


def mention_calls(runs: tuple[MentionedAgentRun, ...]) -> list[ToolCall]:
    """The scripted first step of a root whose question names agents: one
    call for each, in the question's order."""
    return [
        ToolCall(
            id=f"{SCRIPTED_MENTION_CALL_PREFIX}{index}",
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


def prompt_name(name: str) -> str:
    """An agent's name, which its creator wrote, in a model's prompt: on one
    line, capped as the delegated agents' names are, and with no bracket
    that could end a note early."""
    return (
        capped_text(name, MAX_DELEGATED_NAME_CHARS).replace("[", "(").replace("]", ")")
    )


def mention_input_text(result: ToolResultMessage) -> str:
    """A named agent's result as the root's model reads it: the notes around
    the answer, which the saved result leaves out. The answer's citation
    numbers are its own run's, which the root would read as the root's."""
    details = result.details
    if not isinstance(details, MentionAnswerDetails):
        return result.content
    name = prompt_name(details.agent_name)
    parts = [
        MENTION_RESULT_NOTE.format(name=name),
        text_without_citations(result.content),
    ]
    if details.connect_apps:
        parts.append(
            MENTION_CONNECT_PENDING_NOTE.format(
                name=name, apps=", ".join(map(prompt_name, details.connect_apps))
            )
        )
    return "\n\n".join(parts)


def _opened_connect_apps(child: RunState) -> list[str]:
    """The apps whose connect cards the child opened (`OpenedConnectRequests`
    offers saved as its calls' results)."""
    apps: list[str] = []
    for step in child.steps:
        for execution in step.tools.values():
            details = execution.result.details if execution.result else None
            if (
                isinstance(details, CustomToolCallSummary)
                and details.response_type == CONNECTION_OFFER_RESPONSE_TYPE
                and isinstance(details.tool_result, dict)
            ):
                offer = ConnectionOffer.model_validate(details.tool_result)
                if offer.question_request_ids:
                    apps += [entry.name for entry in offer.apps]
    return list(dict.fromkeys(apps))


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
        ends_turn: bool = False,
    ) -> None:
        """`ends_turn`: the question is only the agents' `@` names, so their
        answers end the turn and the root takes no step of its own."""
        self._runs: Mapping[int, MentionedAgentRun] = {
            run.persona_id: run for run in runs
        }
        self._ends_turn = ends_turn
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
        if run is None or not invocation.call_id.startswith(
            SCRIPTED_MENTION_CALL_PREFIX
        ):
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
        # A note needs a name; an agent's saved name can be blank.
        name = (run.name.strip() if run is not None else "") or (
            f"agent {request.agent_id}"
        )
        child = children[0]
        answer = mention_answer(child)
        if child.status is not RunStatus.COMPLETE:
            reason = child.failure.message if child.failure else child.status.value
            return ToolResult(
                content=f"{prompt_name(name)} did not finish its answer ({reason})."
                + (f" It wrote:\n\n{answer}" if answer else ""),
                is_error=True,
                terminate=self._ends_turn,
            )
        return ToolResult(
            content=answer,
            details=MentionAnswerDetails(
                agent_name=name, connect_apps=_opened_connect_apps(child)
            ),
            terminate=self._ends_turn,
        )


class EndTurnTool(SubagentTool):
    """Ends the root's turn with no answer of its own, after the answers of
    the agents that the user named: a step of its own that the user does not
    see, in place of an empty reply, which models write badly."""

    rank = ToolRank.END_TURN
    name = END_TURN_TOOL_NAME
    display_name = "End turn"
    description = (
        "End your turn without an answer of your own, when the answers of "
        "the agents that the user named with @ cover the user's message. "
        "Call it alone and write no text. Only for a turn in which such an "
        "agent answered."
    )
    arguments = EndTurnArguments
    root_agent_only = True
    read_only = True

    def __init__(self, *, names_agents: bool) -> None:
        """`names_agents`: the turn's question names agents."""
        self._names_agents = names_agents

    def _run(self, invocation: ToolInvocation, context: ToolContext) -> ToolResult:  # noqa: ARG002
        if not self._names_agents:
            raise ToolCallException(
                "No agent that the user named answered in this turn.",
                "No agent that the user named answered in this turn. Answer "
                "the user yourself.",
            )
        return ToolResult(content="The turn ended.", terminate=True)
