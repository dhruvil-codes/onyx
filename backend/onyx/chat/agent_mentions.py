"""The agents that a message names with `@` in an existing chat. Each runs
as a foreground subagent of the turn's root response (`mention:<id>`), and
the chat's agent stays the one that answers."""

from collections.abc import Callable, Mapping, Sequence

from sqlalchemy.orm import Session

from onyx.chat.citation_processor import remove_citation_markers
from onyx.chat.delegation import MAX_DELEGATED_NAME_CHARS, capped_text
from onyx.chat.mention_models import (
    MAX_AGENT_MENTIONS,
    AgentMention,
    Mention,
    RecordedAgentMention,
    RecordedMention,
)
from onyx.chat.models import ChatHistoryResult, ChatResponseSnapshot, PromptMetadata
from onyx.db.api_key import ApiKeyChatScope
from onyx.db.engine.sql_engine import get_session_with_current_tenant
from onyx.db.models import ChatSession, User
from onyx.db.persona import get_persona_names, user_can_access_persona
from onyx.error_handling.error_codes import OnyxErrorCode
from onyx.error_handling.exceptions import OnyxError
from onyx.llm.models import (
    AssistantMessage,
    Message,
    TextContent,
    ToolResultMessage,
    UserMessage,
)
from onyx.prompts.chat_prompts import (
    MENTION_ANSWERED_MARK,
    MENTION_IMAGES_NOTE,
    MENTION_ONLY_TASK,
    OTHER_AGENT_ANSWER_LABEL,
)
from onyx.tools.constants import ASK_MENTIONED_AGENT_TOOL_NAME
from onyx.tools.tool_implementations.subagents.mention_tools import (
    mention_result_name,
    split_mention_result,
)


def mentioned_agent_ids(
    mentions: Sequence[Mention | RecordedMention],
) -> list[int]:
    """The agents that `mentions` name, once each, in order."""
    return list(
        dict.fromkeys(m.persona_id for m in mentions if isinstance(m, AgentMention))
    )


def resolve_agent_mentions(
    db_session: Session,
    user: User,
    chat_session: ChatSession,
    mentions: Sequence[Mention | RecordedMention],
    key_scope: ApiKeyChatScope | None = None,
) -> list[RecordedAgentMention]:
    """The records of the agents that `mentions` name, after the checks that
    a turn makes before it starts them. The chat's own agent already answers,
    so a mention of it starts nothing."""
    agent_ids = [
        agent_id
        for agent_id in mentioned_agent_ids(mentions)
        if agent_id != chat_session.persona_id
    ]
    if not agent_ids:
        return []
    if len(agent_ids) > MAX_AGENT_MENTIONS:
        raise OnyxError(
            OnyxErrorCode.TOO_MANY_AGENT_MENTIONS,
            f"Name at most {MAX_AGENT_MENTIONS} agents in one message",
        )
    if chat_session.project_id is not None:
        raise OnyxError(OnyxErrorCode.AGENT_IN_PROJECT_CHAT, "No agents in projects")
    if chat_session.incognito_record_mode is not None:
        raise OnyxError(
            OnyxErrorCode.AGENT_IN_INCOGNITO_CHAT, "No agents in incognito chats"
        )
    names = get_persona_names(db_session, agent_ids)
    records: list[RecordedAgentMention] = []
    for agent_id in agent_ids:
        if agent_id not in names or not user_can_access_persona(
            db_session, agent_id, user
        ):
            raise OnyxError(
                OnyxErrorCode.AGENT_ACCESS_DENIED, "No access to this agent"
            )
        if key_scope is not None:
            key_scope.check_persona(agent_id)
        records.append(RecordedAgentMention(persona_id=agent_id, name=names[agent_id]))
    return records


def question_attachments(
    history: ChatHistoryResult, *, skill_message_count: int
) -> list[Message]:
    """The question's attachments, as the root reads them, for a named agent:
    its file messages, then one message with its images. The question's text
    is not here: the child's own first message is its task. The root's skill
    messages are left out."""
    question_messages = history.messages[history.input_start :]
    *files, question = question_messages[: len(question_messages) - skill_message_count]
    if not isinstance(question, UserMessage):
        raise ValueError("The question's last message is not the user's.")
    metadata = question.metadata
    images = metadata.image_files if isinstance(metadata, PromptMetadata) else None
    if not images:
        return files
    image_tokens = sum(image.token_count for image in images)
    return [
        *files,
        UserMessage(
            content=MENTION_IMAGES_NOTE,
            metadata=PromptMetadata(
                token_count=image_tokens,
                image_files=images,
                image_token_count=image_tokens,
            ),
        ),
    ]


def mention_task_text(question: str, mentions: Sequence[RecordedAgentMention]) -> str:
    """The first message of each named agent: the question, or the fixed
    task when the question is only the agents' `@` names."""
    rest = question
    # A longer name first, so a shorter one cannot take part of it.
    for mention in sorted(mentions, key=lambda m: len(m.name), reverse=True):
        rest = rest.replace(f"@{mention.name}", "")
    return question if rest.strip() else MENTION_ONLY_TASK


def expand_mention_answers(
    messages: list[Message],
    *,
    response_id: int,
    turn_agent_id: int | None,
    names: Mapping[int, str],
    token_counter: Callable[[str], int],
) -> tuple[list[Message], list[Message]]:
    """A saved root response's messages for history: the answers of the
    agents that its question named, then the root's own messages. Each
    answer becomes an answer of its agent, as a past answer is: the turn's
    agent reads its own as its own, and another agent's after a label with
    that agent's name. The scripted call and its results leave."""
    calls: dict[str, int] = {}
    answers: list[Message] = []
    rest: list[Message] = []
    for message in messages:
        if (
            isinstance(message, AssistantMessage)
            and message.tool_calls
            and all(
                call.name == ASK_MENTIONED_AGENT_TOOL_NAME
                for call in message.tool_calls
            )
        ):
            for call in message.tool_calls:
                agent_id = call.arguments.get("agent_id")
                if isinstance(agent_id, int):
                    calls[call.id] = agent_id
            continue
        if isinstance(message, ToolResultMessage) and message.tool_call_id in calls:
            agent_id = calls[message.tool_call_id]
            name = names.get(agent_id, "another agent")
            if agent_id != turn_agent_id:
                label = OTHER_AGENT_ANSWER_LABEL.format(name=name)
                answers.append(
                    UserMessage(
                        id=f"chat:{response_id}:mention:{agent_id}:agent",
                        content=label,
                        metadata=PromptMetadata(
                            token_count=token_counter(label),
                            is_input_context=True,
                            labels_next=True,
                        ),
                    )
                )
            answer = split_mention_result(message.content)
            answers.append(
                AssistantMessage(
                    id=f"chat:{response_id}:mention:{agent_id}",
                    content=[TextContent(text=answer)],
                    metadata=PromptMetadata(token_count=token_counter(answer)),
                )
            )
            continue
        rest.append(message)
    # A root that added nothing to its agents' answers leaves no answer.
    if answers and not any(
        isinstance(message, AssistantMessage) and (message.text or message.tool_calls)
        for message in rest
    ):
        rest = []
    return answers, rest


def _is_input_context(message: Message) -> bool:
    metadata = message.metadata
    return isinstance(metadata, PromptMetadata) and metadata.is_input_context


def _marked_name(name: str) -> str:
    """An agent's name, which its creator wrote, inside the root's note:
    on one line and capped as the delegated agents' names are, and with no
    bracket that could end the note early."""
    return (
        capped_text(name, MAX_DELEGATED_NAME_CHARS).replace("[", "(").replace("]", ")")
    )


def mention_results_as_input(
    messages: Sequence[Message], *, token_counter: Callable[[str], int]
) -> list[Message]:
    """The root's messages as its model reads them in the turn of its named
    agents: the scripted call leaves, each result, its note and the agent's
    answer, is a user message, and in the question each `@` name of an agent
    that answered says so. Code mode calls tools only from programs, so a
    direct call in the model's history leads it to call program functions
    directly; a raw `@` name reads to a small model as an order to contact
    that agent. The saved messages do not change."""
    calls: set[str] = set()
    assembled: list[Message] = []
    question_index: int | None = None
    answered: list[str] = []
    for message in messages:
        if (
            isinstance(message, AssistantMessage)
            and message.tool_calls
            and all(
                call.name == ASK_MENTIONED_AGENT_TOOL_NAME
                for call in message.tool_calls
            )
        ):
            if not calls:
                # The question: the last user message that is not context,
                # such as a picked skill's or integration's message after it.
                question_index = next(
                    (
                        index
                        for index in range(len(assembled) - 1, -1, -1)
                        if isinstance(assembled[index], UserMessage)
                        and not _is_input_context(assembled[index])
                    ),
                    None,
                )
            calls.update(call.id for call in message.tool_calls)
            continue
        if isinstance(message, ToolResultMessage) and message.tool_call_id in calls:
            if (name := mention_result_name(message.content)) is not None:
                answered.append(name)
            assembled.append(
                UserMessage(
                    id=message.id,
                    content=message.content,
                    metadata=PromptMetadata(token_count=token_counter(message.content)),
                )
            )
            continue
        assembled.append(message)
    if question_index is not None:
        question = assembled[question_index]
        if isinstance(question, UserMessage) and isinstance(question.content, str):
            content = question.content
            # A longer name first, so a shorter one cannot take part of it.
            for name in sorted(answered, key=len, reverse=True):
                content = content.replace(
                    f"@{name}", MENTION_ANSWERED_MARK.format(name=_marked_name(name))
                )
            if content != question.content:
                assembled[question_index] = question.model_copy(
                    update={"content": content}
                )
    return assembled


def mention_answers_text(
    calls: Sequence[tuple[str, Mapping[str, object] | None, str | None]],
) -> str:
    """The answers of the named agents among a response's calls (name,
    arguments, result), each under its agent's name, for a caller that reads
    one answer text."""
    answers = [
        (agent_id, result)
        for name, arguments, result in calls
        if name == ASK_MENTIONED_AGENT_TOOL_NAME
        and arguments is not None
        and isinstance(agent_id := arguments.get("agent_id"), int)
        and result is not None
    ]
    if not answers:
        return ""
    with get_session_with_current_tenant() as db_session:
        names = get_persona_names(db_session, [a for a, _ in answers])
    return "\n\n".join(
        # The answer's citation numbers are its own run's, which this text
        # keeps no map of.
        f"{names.get(agent_id) or 'Agent'}:\n"
        + remove_citation_markers(split_mention_result(result))
        for agent_id, result in answers
    )


def with_mention_answers(response: ChatResponseSnapshot) -> ChatResponseSnapshot:
    """The response with its named agents' answers, each under its agent's
    name, before its own text: the saved text that search, exports and
    clients that read only text show. The model's history reads the saved
    steps, so the answers reach it once; usage comes from the model runs, so
    the text charges nothing again."""
    answers = mention_answers_text(
        [
            (call.tool_name, call.tool_call_arguments, call.tool_call_response)
            for call in response.tool_calls
        ]
    )
    if not answers:
        return response
    own = response.answer or ""
    return response.model_copy(
        update={"answer": f"{answers}\n\n{own}" if own else answers}
    )
