import { act, render, screen, within } from "@tests/setup/test-utils";
import type { Message } from "@/app/app/types";
import {
  type Packet,
  PacketType,
  StopReason,
} from "@/app/app/services/streamingModels";
import AgentMessage from "@/lib/timeline/chat/message/messageComponents/AgentMessage";
import { groupCitations } from "@/lib/timeline/chat/renderers/agent/MentionAnswerBlock";
import type { GroupedPacket } from "@/lib/timeline/chat/hooks/packetProcessor";
import type { FullChatState } from "@/lib/timeline/chat/message/messageComponents/types";
import { mockFetch } from "@tests/setup/integrationTestUtils";
import { SWR_KEYS } from "@/lib/swr-keys";
import type { LlmManager } from "@/lib/hooks";

jest.mock("@/providers/VoiceModeProvider", () => ({
  useVoiceMode: () => ({
    resetTTS: jest.fn(),
    streamTTS: jest.fn(),
    stopTTS: jest.fn(),
    activeMessageNodeId: null,
    isAwaitingAutoPlaybackStart: false,
  }),
}));

const chatState: FullChatState = { agent: { id: 3, name: "Planner" } };

const BUDGET = { type: "agent", persona_id: 7, name: "Budget" } as const;
const TRAVEL = { type: "agent", persona_id: 8, name: "Travel" } as const;

/** The server's call that runs a named agent, with its answer nested. */
function mentionCall(
  tab: number,
  agentId: number,
  answer: string,
  failed = false
): Packet[] {
  const at = { turn_index: 0, tab_index: tab, sub_turn_index: null };
  const nested = { turn_index: 0, tab_index: tab, sub_turn_index: 0 };
  return [
    {
      placement: at,
      obj: {
        type: PacketType.CUSTOM_TOOL_START,
        tool_name: "ask_mentioned_agent",
        display_name: "Ask agent",
      },
    },
    {
      placement: at,
      obj: {
        type: PacketType.CUSTOM_TOOL_ARGS,
        tool_name: "ask_mentioned_agent",
        tool_args: { agent_id: agentId },
      },
    },
    ...(answer
      ? ([
          {
            placement: nested,
            obj: {
              type: PacketType.MESSAGE_START,
              id: `answer-${agentId}`,
              content: "",
              final_documents: null,
            },
          },
          {
            placement: nested,
            obj: { type: PacketType.MESSAGE_DELTA, content: answer },
          },
          { placement: nested, obj: { type: PacketType.SECTION_END } },
        ] satisfies Packet[])
      : []),
    {
      placement: at,
      obj: {
        type: PacketType.CUSTOM_TOOL_DELTA,
        tool_name: "ask_mentioned_agent",
        response_type: failed ? "error" : "text",
        data: failed ? undefined : answer,
      },
    },
    { placement: at, obj: { type: PacketType.SECTION_END } },
  ];
}

function ownText(text: string, turn = 1): Packet[] {
  const at = { turn_index: turn, tab_index: 0 };
  return [
    {
      placement: at,
      obj: {
        type: PacketType.MESSAGE_START,
        id: "own",
        content: "",
        final_documents: null,
      },
    },
    { placement: at, obj: { type: PacketType.MESSAGE_DELTA, content: text } },
    { placement: at, obj: { type: PacketType.SECTION_END } },
  ];
}

const STOP: Packet = {
  placement: { turn_index: 2, tab_index: 0 },
  obj: { type: PacketType.STOP, stop_reason: StopReason.FINISHED },
};

function question(mentions: Message["mentions"]): Message {
  return {
    nodeId: 1,
    parentNodeId: null,
    type: "user",
    message: "@Budget @Travel plan it",
    files: [],
    toolCall: null,
    packets: [],
    mentions,
  };
}

async function renderAnswer(
  packets: Packet[],
  mentions: Message["mentions"],
  hideFooter = true
) {
  render(
    <AgentMessage
      rawPackets={packets}
      packetCount={packets.length}
      restoredPacketCount={packets.length}
      chatState={chatState}
      nodeId={2}
      messageId={12}
      parentMessage={question(mentions)}
      llmManager={null}
      hideFooter={hideFooter}
      disableTTS
    />
  );
  // The agents list loads after the first render.
  await act(async () => {});
}

let fetchMock: jest.SpyInstance;

beforeEach(() => {
  // The viewer can load none of the named agents, as in a shared chat.
  fetchMock = mockFetch({
    [SWR_KEYS.agents]: [],
    [SWR_KEYS.tools]: [],
    [SWR_KEYS.integrations]: [],
  });
});

afterEach(() => fetchMock.mockRestore());

function blocks() {
  return screen.getAllByTestId("mention-answer");
}

/** The names on the answer labels, in page order, without the avatars. */
function labelNames(root: HTMLElement = document.body) {
  return within(root)
    .getAllByTestId("answer-agent")
    .map((label) => label.querySelector("p")?.textContent);
}

test("a named agent's answer shows in full under its recorded name, not as a step", async () => {
  await renderAnswer(
    [...mentionCall(0, 7, "Spend at most 500 dollars."), STOP],
    [BUDGET]
  );
  const [block] = blocks();
  expect(labelNames(block)).toEqual(["Budget"]);
  expect(block).toHaveTextContent("Spend at most 500 dollars.");
  expect(screen.queryByText("Ask agent")).not.toBeInTheDocument();
  // With no own text, the chat's agent shows no empty answer of its own.
  expect(screen.getAllByTestId("answer-agent")).toHaveLength(1);
});

test("several agents answer in the question's order", async () => {
  await renderAnswer(
    [
      ...mentionCall(0, 7, "Spend at most 500 dollars."),
      ...mentionCall(1, 8, "Go in May."),
      STOP,
    ],
    [BUDGET, TRAVEL]
  );
  expect(labelNames()).toEqual(["Budget", "Travel"]);
  expect(blocks()[1]).toHaveTextContent("Go in May.");
});

test("a failed agent shows its error under its name, beside a good answer", async () => {
  await renderAnswer(
    [
      ...mentionCall(0, 7, "Spend at most 500 dollars."),
      ...mentionCall(1, 8, "", true),
      STOP,
    ],
    [BUDGET, TRAVEL]
  );
  const [good, failed] = blocks();
  expect(good).toHaveTextContent("Spend at most 500 dollars.");
  expect(within(failed!).getByTestId("mention-answer-error")).toHaveTextContent(
    "Travel could not finish its answer."
  );
});

test("an agent whose call a time limit closes before its result shows as stopped", async () => {
  const cut = mentionCall(0, 7, "").filter(
    ({ obj }) => obj.type !== PacketType.CUSTOM_TOOL_DELTA
  );
  await renderAnswer(
    [
      ...cut,
      {
        placement: { turn_index: 2, tab_index: 0 },
        obj: { type: PacketType.STOP, stop_reason: StopReason.TIMED_OUT },
      },
    ],
    [BUDGET]
  );
  const [block] = blocks();
  expect(block).toHaveTextContent("Stopped");
  expect(block).not.toHaveTextContent("Completed");
});

test("the chat's agent continues under its own name after the answers", async () => {
  await renderAnswer(
    [
      ...mentionCall(0, 7, "Spend at most 500 dollars."),
      ...ownText("Here is the plan."),
      STOP,
    ],
    [BUDGET]
  );
  const labels = screen.getAllByTestId("answer-agent");
  expect(labelNames()).toEqual(["Budget", "Planner"]);
  const own = screen.getByText("Here is the plan.");
  expect(
    labels[1]!.compareDocumentPosition(own) & Node.DOCUMENT_POSITION_FOLLOWING
  ).toBeTruthy();
  expect(blocks()[0]).not.toHaveTextContent("Here is the plan.");
});

test("the chat's agent keeps its name after input that the user sent below the answers", async () => {
  await renderAnswer(
    [
      ...mentionCall(0, 7, "Spend at most 500 dollars."),
      {
        placement: { turn_index: 1, tab_index: 0 },
        obj: {
          type: PacketType.USER_MESSAGE,
          id: "follow-up",
          message: "Thanks.",
          mentions: [],
        },
      },
      ...ownText("And book the hotel.", 2),
      STOP,
    ],
    [BUDGET]
  );
  expect(labelNames()).toEqual(["Budget", "Planner"]);
  const labels = screen.getAllByTestId("answer-agent");
  const own = screen.getByText("And book the hotel.");
  expect(
    labels[1]!.compareDocumentPosition(own) & Node.DOCUMENT_POSITION_FOLLOWING
  ).toBeTruthy();
});

test("an agent without a record or access still shows, with a fallback name", async () => {
  await renderAnswer([...mentionCall(0, 9, "Done."), STOP], []);
  expect(labelNames(blocks()[0])).toEqual(["Agent"]);
});

function ownThought(turn: number): Packet[] {
  const at = { turn_index: turn, tab_index: 0 };
  return [
    { placement: at, obj: { type: PacketType.REASONING_START } },
    {
      placement: at,
      obj: { type: PacketType.REASONING_DELTA, reasoning: "Nothing to add." },
    },
    { placement: at, obj: { type: PacketType.REASONING_DONE } },
    { placement: at, obj: { type: PacketType.SECTION_END } },
  ];
}

test("a chat agent that only thinks after the answers shows nothing of its own", async () => {
  await renderAnswer(
    [
      ...mentionCall(0, 7, "Spend at most 500 dollars."),
      ...ownThought(1),
      STOP,
    ],
    [BUDGET]
  );
  expect(labelNames()).toEqual(["Budget"]);
  expect(screen.queryByText("Thought")).not.toBeInTheDocument();
  expect(screen.queryByText("Planner")).not.toBeInTheDocument();
});

test("a chat agent that thinks and then answers shows its thought under its name", async () => {
  await renderAnswer(
    [
      ...mentionCall(0, 7, "Spend at most 500 dollars."),
      ...ownThought(1),
      ...ownText("And book the hotel.", 2),
      STOP,
    ],
    [BUDGET]
  );
  expect(labelNames()).toEqual(["Budget", "Planner"]);
  expect(screen.getByText("And book the hotel.")).toBeInTheDocument();
});

test("a named agent's answer has the toolbar of an answer under its text", async () => {
  await renderAnswer(
    [...mentionCall(0, 7, "Spend at most 500 dollars."), STOP],
    [BUDGET],
    false
  );
  const [block] = blocks();
  const footer = within(block!).getByTestId("mention-answer-footer");
  expect(
    within(footer).getByTestId("AgentMessage/copy-button")
  ).toBeInTheDocument();
  // The name has no controls of its own.
  expect(
    within(within(block!).getByTestId("answer-agent")).queryAllByRole("button")
  ).toHaveLength(0);
});

test.each([
  ["", []],
  [
    " also after input that the user sent during the turn",
    [
      {
        placement: { turn_index: 1, tab_index: 0 },
        obj: {
          type: PacketType.USER_MESSAGE,
          id: "follow-up",
          message: "Thanks.",
          mentions: [],
        },
      },
    ] satisfies Packet[],
  ],
])(
  "with a silent chat agent, Regenerate for the whole message is the last named answer's last control%s",
  async (_, input) => {
    const onRegenerate = jest.fn(() => async () => {});
    const llmManager = {
      currentLlm: { name: "p", provider: "openai", modelName: "gpt-5" },
    } as unknown as LlmManager;
    const packets = [
      ...mentionCall(0, 7, "Spend at most 500 dollars."),
      ...mentionCall(1, 8, "Go in May."),
      ...input,
      STOP,
    ];
    render(
      <AgentMessage
        rawPackets={packets}
        packetCount={packets.length}
        restoredPacketCount={packets.length}
        chatState={chatState}
        nodeId={2}
        messageId={12}
        parentMessage={question([BUDGET, TRAVEL])}
        llmManager={llmManager}
        onRegenerate={onRegenerate}
        disableTTS
      />
    );
    await act(async () => {});
    const [first, last] = blocks();
    expect(within(first!).queryByTestId("AgentMessage/regenerate")).toBeNull();
    const lastButtons = within(
      within(last!).getByTestId("mention-answer-footer")
    ).getAllByRole("button");
    expect(lastButtons.at(-1)).toBe(
      screen.getByTestId("AgentMessage/regenerate")
    );
    expect(lastButtons.at(-1)).toHaveAccessibleName(
      "Run the whole message again"
    );
    // One row of controls for the turn: the chat agent shows no footer.
    expect(screen.queryByTestId("AgentMessage/footer")).toBeNull();
  }
);

test("each named answer resolves its citations with its own run's numbers", () => {
  const cited = (tab: number, documentId: string): GroupedPacket => {
    const call = mentionCall(tab, 7 + tab, "See [1].");
    return {
      turn_index: 0,
      tab_index: tab,
      packets: call,
      nestedCalls: [],
      codeMode: null,
      // The agent's own packets nest under the call.
      streamPackets: [
        ...call,
        {
          placement: { turn_index: 0, tab_index: tab, sub_turn_index: 0 },
          obj: {
            type: PacketType.CITATION_INFO,
            citation_number: 1,
            document_id: documentId,
          },
        },
      ],
    };
  };
  expect(groupCitations(cited(0, "budget-doc"))).toEqual({ 1: "budget-doc" });
  expect(groupCitations(cited(1, "travel-doc"))).toEqual({ 1: "travel-doc" });
});

function ownStep(turn: number): Packet[] {
  const at = { turn_index: turn, tab_index: 0 };
  return [
    {
      placement: at,
      obj: {
        type: PacketType.CUSTOM_TOOL_START,
        tool_name: "memory",
        display_name: "Checked memory",
      },
    },
    {
      placement: at,
      obj: {
        type: PacketType.CUSTOM_TOOL_DELTA,
        tool_name: "memory",
        response_type: "text",
        data: "notes",
      },
    },
    { placement: at, obj: { type: PacketType.SECTION_END } },
  ];
}

test("a chat agent whose steps only read and that ends quietly shows nothing of its own", async () => {
  await renderAnswer(
    [
      ...mentionCall(0, 7, "Spend at most 500 dollars."),
      ...ownStep(1),
      { placement: { turn_index: 0 }, obj: { type: PacketType.QUIET_END } },
      STOP,
    ],
    [BUDGET]
  );
  expect(labelNames()).toEqual(["Budget"]);
  expect(screen.queryByText("Checked memory")).not.toBeInTheDocument();
});

test("a chat agent that ends its turn quietly shows none of the text it wrote then", async () => {
  await renderAnswer(
    [
      ...mentionCall(0, 7, "Spend at most 500 dollars."),
      ...ownText("The Budget agent answered fully."),
      { placement: { turn_index: 0 }, obj: { type: PacketType.QUIET_END } },
      STOP,
    ],
    [BUDGET]
  );
  expect(labelNames()).toEqual(["Budget"]);
  expect(
    screen.queryByText("The Budget agent answered fully.")
  ).not.toBeInTheDocument();
});

test("a chat agent's step stays when the turn does not end quietly", async () => {
  await renderAnswer(
    [...mentionCall(0, 7, "Spend at most 500 dollars."), ...ownStep(1), STOP],
    [BUDGET]
  );
  expect(labelNames()).toEqual(["Budget", "Planner"]);
});

test("a named answer shows no toolbar where the turn hides its footer", async () => {
  await renderAnswer(
    [...mentionCall(0, 7, "Spend at most 500 dollars."), STOP],
    [BUDGET]
  );
  expect(screen.queryByTestId("mention-answer-footer")).not.toBeInTheDocument();
});
