"""`@` in an existing chat runs each named agent as a subagent for that
message: the agent answers with its own prompt and model and sees the chat,
the chat's agent stays the one that answers, and continues only when the
message asks for more."""

import io
import json
from uuid import UUID

import pytest
from PIL import Image
from sqlalchemy import select

from onyx.chat.mention_models import AgentMention
from onyx.configs.constants import MessageType
from onyx.db.engine.sql_engine import get_session_with_current_tenant
from onyx.db.models import ChatMessage, ChatSession
from onyx.prompts.chat_prompts import MENTION_ONLY_TASK, MENTION_RESULT_NOTE
from onyx.tools.constants import ASK_MENTIONED_AGENT_TOOL_NAME
from tests.integration.common_utils.constants import API_SERVER_URL
from tests.integration.common_utils.http_client import client
from tests.integration.common_utils.managers.chat import ChatSessionManager
from tests.integration.common_utils.managers.file import FileManager
from tests.integration.common_utils.managers.llm_provider import LLMProviderManager
from tests.integration.common_utils.managers.mock_llm import (
    MOCK_LLM_MODEL_NAME,
    MockLLMScript,
)
from tests.integration.common_utils.managers.persona import PersonaManager
from tests.integration.common_utils.managers.project import ProjectManager
from tests.integration.common_utils.test_models import (
    DATestChatSession,
    DATestPersona,
    DATestUser,
)
from tests.integration.mock_services.mock_llm_server.models import (
    RecordedRequest,
    Reply,
)

AGENT_MODEL_NAME = "agent-mock-model"
OTHER_AGENT_NOTE = "not you, wrote the next answer"
REVIEWER_PROMPT = "You are the reviewer agent."
POET_PROMPT = "You are the poet agent."


def _send(
    user: DATestUser,
    chat_session: DATestChatSession,
    message: str,
    agents: tuple[DATestPersona, ...] = (),
    parent_message_id: int | None = None,
) -> str:
    response = ChatSessionManager.send_message(
        chat_session_id=chat_session.id,
        message=message,
        user_performing_action=user,
        parent_message_id=parent_message_id,
        mentions=[AgentMention(persona_id=agent.id) for agent in agents],
    )
    assert response.error is None, response.error
    return response.full_message


def _agent(user: DATestUser, mock_llm: MockLLMScript, prompt: str) -> DATestPersona:
    provider = LLMProviderManager.create(
        user,
        api_base=mock_llm.api_base,
        default_model_name=AGENT_MODEL_NAME,
        set_as_default=False,
    )
    return PersonaManager.create(
        user_performing_action=user,
        system_prompt=prompt,
        default_model_configuration_id=provider.model_configuration_ids[0],
    )


def _messages(request: RecordedRequest) -> list[tuple[str, str]]:
    return [(m.role, m.content or "") for m in request.messages]


def _count(request: RecordedRequest, text: str) -> int:
    return sum(content.count(text) for _, content in _messages(request))


def _text_before(request: RecordedRequest, answer: str) -> str:
    """The last user message before the assistant message `answer`."""
    messages = _messages(request)
    index = next(
        i
        for i, (role, content) in enumerate(messages)
        if role == "assistant" and answer in content
    )
    return next(c for r, c in reversed(messages[:index]) if r == "user")


def test_a_named_agent_answers_as_a_subagent_and_the_chat_agent_stays(
    reset: None,  # noqa: ARG001
    admin_user: DATestUser,
    mock_llm: MockLLMScript,
) -> None:
    reviewer = _agent(admin_user, mock_llm, REVIEWER_PROMPT)
    mock_llm.conversation(
        "chat",
        Reply(text="Onyx one."),
        # @reviewer: the reviewer answers, and Onyx adds nothing.
        Reply(text="Reviewer two."),
        Reply(text=""),
        Reply(text="Onyx three."),
        # @reviewer again, and the message asks Onyx for more.
        Reply(text="Reviewer four."),
        Reply(text="Onyx adds five."),
    )
    chat = ChatSessionManager.create(user_performing_action=admin_user)
    _send(admin_user, chat, "First question")
    _send(admin_user, chat, f"@{reviewer.name} check this", (reviewer,))
    _send(admin_user, chat, "Next question")
    _send(admin_user, chat, f"@{reviewer.name} check again, then sum up", (reviewer,))

    one, reviewer_two, root_two, three, reviewer_four, root_four = mock_llm.requests_in(
        "chat"
    )
    # The named agent runs with its own prompt and model; the chat's agent
    # keeps its own.
    for request, is_reviewer in (
        (one, False),
        (reviewer_two, True),
        (root_two, False),
        (three, False),
        (reviewer_four, True),
        (root_four, False),
    ):
        assert (REVIEWER_PROMPT in request.prompt_text) is is_reviewer
        model = AGENT_MODEL_NAME if is_reviewer else MOCK_LLM_MODEL_NAME
        assert request.body["model"] == model
    # The chat's agent offers the same tools with and without a mention, so
    # its cached prompt does not change between turns.
    assert ASK_MENTIONED_AGENT_TOOL_NAME in one.tools
    assert one.tools == root_two.tools == three.tools
    # The reviewer sees the chat, with Onyx's answer labelled as another's.
    assert OTHER_AGENT_NOTE in _text_before(reviewer_two, "Onyx one.")
    # Onyx reads the answer once, in the same turn, with the note.
    assert _count(root_two, "Reviewer two.") == 1
    note = MENTION_RESULT_NOTE.format(name=reviewer.name)
    assert _count(root_two, note) == 1
    # Later, Onyx reads it as the reviewer's answer, once, after its name.
    assert _count(three, "Reviewer two.") == 1
    label = _text_before(three, "Reviewer two.")
    assert OTHER_AGENT_NOTE in label and f"<name>{reviewer.name}</name>" in label
    assert _count(three, note) == 0
    # A second @ sees its own earlier answer as its own, once, unlabelled.
    assert _count(reviewer_four, "Reviewer two.") == 1
    assert OTHER_AGENT_NOTE not in _text_before(reviewer_four, "Reviewer two.")
    assert OTHER_AGENT_NOTE in _text_before(reviewer_four, "Onyx three.")

    history = ChatSessionManager.get_chat_history(chat, admin_user)
    answers = [m for m in history if m.message_type == MessageType.ASSISTANT]
    # One answer of the chat's agent per question; the named answers are
    # saved in its text under the agent's name.
    assert [m.persona_id for m in answers] == [0, 0, 0, 0]
    assert answers[1].message == f"{reviewer.name}:\nReviewer two."
    assert answers[3].message == f"{reviewer.name}:\nReviewer four.\n\nOnyx adds five."
    questions = [m for m in history if m.message_type == MessageType.USER]
    assert [m.model_dump() for m in questions[1].mentions] == [
        {"type": "agent", "persona_id": reviewer.id, "name": reviewer.name}
    ]
    with get_session_with_current_tenant() as db_session:
        children = db_session.scalars(
            select(ChatSession)
            .join(ChatMessage, ChatMessage.id == ChatSession.spawned_by_message_id)
            .where(ChatMessage.chat_session_id == UUID(str(chat.id)))
        ).all()
        assert sorted(child.agent_type or "" for child in children) == [
            f"mention:{reviewer.id}",
            f"mention:{reviewer.id}",
        ]
        assert {child.persona_id for child in children} == {reviewer.id}


def test_several_agents_answer_in_parallel_and_a_name_alone_asks_the_latest(
    reset: None,  # noqa: ARG001
    admin_user: DATestUser,
    mock_llm: MockLLMScript,
) -> None:
    reviewer = _agent(admin_user, mock_llm, REVIEWER_PROMPT)
    poet = _agent(admin_user, mock_llm, POET_PROMPT)
    mock_llm.conversation(
        "chat",
        Reply(text="Onyx one."),
        Reply(text="Agent answer.", required=True),
        Reply(text="Agent answer.", required=True),
        Reply(text=""),
    )
    chat = ChatSessionManager.create(user_performing_action=admin_user)
    _send(admin_user, chat, "What is a haiku?")
    _send(admin_user, chat, f"@{reviewer.name} @{poet.name}", (reviewer, poet))

    _, first, second, root = mock_llm.requests_in("chat")
    prompts = {REVIEWER_PROMPT in r.prompt_text for r in (first, second)}
    assert prompts == {True, False}
    assert any(POET_PROMPT in r.prompt_text for r in (first, second))
    # A message of only names asks each agent to answer the latest message.
    for request in (first, second):
        assert MENTION_ONLY_TASK in request.prompt_text
    assert _count(root, "Agent answer.") == 2
    answer = [
        m
        for m in ChatSessionManager.get_chat_history(chat, admin_user)
        if m.message_type == MessageType.ASSISTANT
    ][-1]
    # Saved in mention order.
    assert answer.message == (
        f"{reviewer.name}:\nAgent answer.\n\n{poet.name}:\nAgent answer."
    )


def test_a_non_streaming_caller_gets_the_named_agents_answer(
    reset: None,  # noqa: ARG001
    admin_user: DATestUser,
    mock_llm: MockLLMScript,
) -> None:
    reviewer = _agent(admin_user, mock_llm, REVIEWER_PROMPT)
    mock_llm.conversation("chat", Reply(text="Reviewer says yes."), Reply(text=""))
    chat = ChatSessionManager.create(user_performing_action=admin_user)
    response = client.post(
        f"{API_SERVER_URL}/chat/send-chat-message",
        json={
            "message": f"@{reviewer.name} is this OK?",
            "chat_session_id": str(chat.id),
            "stream": False,
            "mentions": [{"type": "agent", "persona_id": reviewer.id}],
        },
        headers=admin_user.headers,
        cookies=admin_user.cookies,
    )
    response.raise_for_status()
    assert response.json()["answer"] == f"{reviewer.name}:\nReviewer says yes."


@pytest.mark.parametrize("route", ["send", "queue"])
@pytest.mark.parametrize(
    "case,status,error_code",
    [
        ("private", 403, "AGENT_ACCESS_DENIED"),
        ("project", 400, "AGENT_IN_PROJECT_CHAT"),
        ("too many", 422, "TOO_MANY_AGENT_MENTIONS"),
    ],
)
def test_a_refused_agent_mention_saves_no_message(
    reset: None,  # noqa: ARG001
    admin_user: DATestUser,
    basic_user: DATestUser,
    mock_llm: MockLLMScript,  # noqa: ARG001
    route: str,
    case: str,
    status: int,
    error_code: str,
) -> None:
    agents = [
        PersonaManager.create(
            user_performing_action=admin_user, is_public=case != "private"
        )
        for _ in range(6 if case == "too many" else 1)
    ]
    user = basic_user if case == "private" else admin_user
    project_id = (
        ProjectManager.create(name="Mentions", user_performing_action=user).id
        if case == "project"
        else None
    )
    chat_session = ChatSessionManager.create(
        user_performing_action=user, project_id=project_id
    )
    body: dict[str, object] = {
        "message": "hello",
        "mentions": [{"type": "agent", "persona_id": a.id} for a in agents],
    }
    if route == "send":
        url = f"{API_SERVER_URL}/chat/send-chat-message"
        body["chat_session_id"] = str(chat_session.id)
    else:
        url = f"{API_SERVER_URL}/chat/chat-session/{chat_session.id}/pending-messages"
        body["delivery"] = "queue"

    response = client.post(url, json=body, headers=user.headers, cookies=user.cookies)

    assert response.status_code == status
    assert response.json()["error_code"] == error_code
    assert ChatSessionManager.get_chat_history(chat_session, user) == []


def test_feedback_on_a_named_agents_answer_is_saved(
    reset: None,  # noqa: ARG001
    admin_user: DATestUser,
    mock_llm: MockLLMScript,
) -> None:
    reviewer = _agent(admin_user, mock_llm, REVIEWER_PROMPT)
    mock_llm.conversation("chat", Reply(text="Reviewer says yes."), Reply(text=""))
    chat = ChatSessionManager.create(user_performing_action=admin_user)
    _send(admin_user, chat, f"@{reviewer.name} OK?", (reviewer,))
    with get_session_with_current_tenant() as db_session:
        child_answer = db_session.scalar(
            select(ChatMessage.id)
            .join(ChatSession, ChatSession.id == ChatMessage.chat_session_id)
            .where(
                ChatSession.agent_type == f"mention:{reviewer.id}",
                ChatMessage.message_type == MessageType.ASSISTANT,
            )
        )
    response = client.post(
        f"{API_SERVER_URL}/chat/create-chat-message-feedback",
        json={"chat_message_id": child_answer, "is_positive": True},
        headers=admin_user.headers,
        cookies=admin_user.cookies,
    )
    assert response.status_code == 200, response.text
    # The agents list gives the vote back, as a reload reads it, and says
    # that the user named the agent.
    listed = client.get(
        f"{API_SERVER_URL}/chat/chat-session/{chat.id}/agents",
        headers=admin_user.headers,
        cookies=admin_user.cookies,
    ).json()
    assert [
        (
            agent["named_by_user"],
            agent["answer_run_id"],
            agent["current_feedback"],
            agent["agent_name"],
        )
        for agent in listed
    ] == [(True, child_answer, "like", reviewer.name)]
    # A later response of the agent does not take the answer's vote.
    with get_session_with_current_tenant() as db_session:
        answer = db_session.get_one(ChatMessage, child_answer)
        later = ChatMessage(
            chat_session_id=answer.chat_session_id,
            parent_message_id=child_answer,
            message_type=MessageType.ASSISTANT,
            message="A later report.",
            token_count=0,
        )
        db_session.add(later)
        db_session.commit()
    relisted = client.get(
        f"{API_SERVER_URL}/chat/chat-session/{chat.id}/agents",
        headers=admin_user.headers,
        cookies=admin_user.cookies,
    ).json()
    assert [
        (agent["answer_run_id"], agent["current_feedback"]) for agent in relisted
    ] == [(child_answer, "like")]
    # Once the chat is deleted, its named agent's answer takes no feedback.
    ChatSessionManager.soft_delete(chat, admin_user)
    after_delete = client.post(
        f"{API_SERVER_URL}/chat/create-chat-message-feedback",
        json={"chat_message_id": child_answer, "is_positive": False},
        headers=admin_user.headers,
        cookies=admin_user.cookies,
    )
    assert after_delete.status_code == 404, after_delete.text


@pytest.mark.parametrize("through_session_info", [False, True])
def test_a_chat_created_with_an_agent_answers_with_it(
    reset: None,  # noqa: ARG001
    admin_user: DATestUser,
    mock_llm: MockLLMScript,
    through_session_info: bool,
) -> None:
    """A new chat picks its agent when it is made, and sends no agent
    mention: `@` in a new chat picks the chat's agent."""
    agent = PersonaManager.create(
        user_performing_action=admin_user, system_prompt=REVIEWER_PROMPT
    )
    mock_llm.conversation("chat", Reply(text="One."))
    body: dict[str, object] = {"message": "Hi", "stream": False}
    if through_session_info:
        body["chat_session_info"] = {"persona_id": agent.id}
    else:
        body["chat_session_id"] = str(
            ChatSessionManager.create(
                user_performing_action=admin_user, persona_id=agent.id
            ).id
        )

    client.post(
        f"{API_SERVER_URL}/chat/send-chat-message",
        json=body,
        headers=admin_user.headers,
        cookies=admin_user.cookies,
    ).raise_for_status()

    (request,) = mock_llm.requests_in("chat")
    assert REVIEWER_PROMPT in request.prompt_text


def test_a_root_that_fails_after_the_named_agent_shows_its_error(
    reset: None,  # noqa: ARG001
    admin_user: DATestUser,
    mock_llm: MockLLMScript,
) -> None:
    """Only a normal end counts as "nothing to add". A provider failure of the
    root's own step still shows, after the named agent's answer."""
    reviewer = _agent(admin_user, mock_llm, REVIEWER_PROMPT)
    mock_llm.conversation(
        "chat",
        Reply(text="Reviewer says yes."),
        Reply(text="", error_after_text="The provider is over its quota."),
    )
    chat = ChatSessionManager.create(user_performing_action=admin_user)
    response = ChatSessionManager.send_message(
        chat_session_id=chat.id,
        message=f"@{reviewer.name} is this OK, and then update the summary?",
        user_performing_action=admin_user,
        mentions=[AgentMention(persona_id=reviewer.id)],
    )
    assert response.error is not None
    assert "Reviewer says yes." in response.full_message


def _pdf(text: str) -> bytes:
    """A one-page PDF that shows `text`."""
    stream = f"BT /F1 12 Tf 72 720 Td ({text}) Tj ET".encode()
    objects = [
        b"<< /Type /Catalog /Pages 2 0 R >>",
        b"<< /Type /Pages /Kids [3 0 R] /Count 1 >>",
        b"<< /Type /Page /Parent 2 0 R /MediaBox [0 0 612 792] "
        b"/Contents 4 0 R /Resources << /Font << /F1 5 0 R >> >> >>",
        b"<< /Length %d >>\nstream\n%s\nendstream" % (len(stream), stream),
        b"<< /Type /Font /Subtype /Type1 /BaseFont /Helvetica >>",
    ]
    out = b"%PDF-1.4\n"
    offsets = []
    for number, body in enumerate(objects, start=1):
        offsets.append(len(out))
        out += b"%d 0 obj\n%s\nendobj\n" % (number, body)
    xref = len(out)
    out += b"xref\n0 %d\n0000000000 65535 f \n" % (len(objects) + 1)
    out += b"".join(b"%010d 00000 n \n" % offset for offset in offsets)
    out += b"trailer\n<< /Size %d /Root 1 0 R >>\nstartxref\n%d\n%%%%EOF\n" % (
        len(objects) + 1,
        xref,
    )
    return out


def _png() -> bytes:
    image = io.BytesIO()
    Image.new("RGB", (8, 8), (200, 30, 30)).save(image, format="PNG")
    return image.getvalue()


def test_a_named_agent_reads_the_questions_files_and_earlier_ones(
    reset: None,  # noqa: ARG001
    admin_user: DATestUser,
    mock_llm: MockLLMScript,
) -> None:
    """A named agent gets the question's attachments as the chat's agent
    does: a PDF's text, an image, and a file of an earlier message."""
    reviewer = _agent(admin_user, mock_llm, REVIEWER_PROMPT)
    mock_llm.conversation(
        "chat",
        Reply(text="Noted."),
        Reply(text="Reviewer read it."),
        Reply(text=""),
    )
    (notes,), error = FileManager.upload_files(
        [("notes.txt", io.BytesIO(b"Earlier notes say: budget is 40k."))], admin_user
    )
    assert not error
    (contract, chart), error = FileManager.upload_files(
        [
            ("contract.pdf", io.BytesIO(_pdf("Clause seven caps liability"))),
            ("chart.png", io.BytesIO(_png())),
        ],
        admin_user,
    )
    assert not error
    chat = ChatSessionManager.create(user_performing_action=admin_user)
    first = ChatSessionManager.send_message(
        chat_session_id=chat.id,
        message="Keep these notes.",
        user_performing_action=admin_user,
        file_descriptors=[notes],
    )
    assert first.error is None, first.error
    response = ChatSessionManager.send_message(
        chat_session_id=chat.id,
        message=f"@{reviewer.name} review the contract and the chart",
        user_performing_action=admin_user,
        mentions=[AgentMention(persona_id=reviewer.id)],
        file_descriptors=[contract, chart],
    )
    assert response.error is None, response.error

    _, reviewer_request, root_request = mock_llm.requests_in("chat")
    assert REVIEWER_PROMPT in reviewer_request.prompt_text
    for request in (reviewer_request, root_request):
        assert "Clause seven caps liability" in request.prompt_text
        assert "budget is 40k" in request.prompt_text
    root_has_image = "image_url" in json.dumps(root_request.body)
    assert root_has_image
    assert "image_url" in json.dumps(reviewer_request.body)
