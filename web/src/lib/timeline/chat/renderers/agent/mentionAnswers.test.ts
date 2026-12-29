import { chatNeedsAgentLabels } from "@/lib/timeline/chat/renderers/agent/mentionAnswers";

const CHAT_AGENT = 7;

test("a chat that only its own agent answers needs no agent labels", () => {
  expect(
    chatNeedsAgentLabels(
      [
        { type: "user" },
        { type: "assistant", agent: { id: CHAT_AGENT } },
        { type: "user" },
        // A live answer has no saved agent yet.
        { type: "assistant" },
      ],
      CHAT_AGENT
    )
  ).toBe(false);
});

test("a question that names another agent labels the chat's answers", () => {
  expect(
    chatNeedsAgentLabels(
      [
        {
          type: "user",
          mentions: [{ type: "agent", persona_id: 9, name: "Budget" }],
        },
        { type: "assistant", agent: { id: CHAT_AGENT } },
      ],
      CHAT_AGENT
    )
  ).toBe(true);
});

test("a question that names the chat's own agent needs no labels", () => {
  expect(
    chatNeedsAgentLabels(
      [
        {
          type: "user",
          mentions: [{ type: "agent", persona_id: CHAT_AGENT, name: "Travel" }],
        },
        { type: "assistant", agent: { id: CHAT_AGENT } },
      ],
      CHAT_AGENT
    )
  ).toBe(false);
});

test("answers from two agents label the chat's answers", () => {
  expect(
    chatNeedsAgentLabels(
      [
        { type: "user" },
        { type: "assistant", agent: { id: 9 } },
        { type: "user" },
        { type: "assistant", agent: { id: CHAT_AGENT } },
      ],
      CHAT_AGENT
    )
  ).toBe(true);
});

test("an answer by another agent than the chat's labels the answers", () => {
  expect(
    chatNeedsAgentLabels(
      [{ type: "user" }, { type: "assistant", agent: { id: 9 } }],
      CHAT_AGENT
    )
  ).toBe(true);
});
