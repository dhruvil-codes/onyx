import {
  agentFormValues,
  createRequest,
  invalidOverrides,
  agentPatch,
  changedTabs,
  draftAfterSave,
} from "@/sections/agents/editor/agentForm";
import type { AgentIntegrationDraft } from "@/lib/agents/integrations";

// The catalog lists no tool, so no switch shows: search is unavailable now,
// and the code tool never has a switch. The agent keeps both.
const stored = {
  ...agentFormValues(undefined, {}),
  enable_knowledge: true,
  kept_tools: [
    { id: 1, in_code_tool_id: "SearchTool" },
    { id: 9, in_code_tool_id: "PythonTool" },
  ],
};

test("Knowledge off removes an unavailable search tool and keeps the others", () => {
  const patch = agentPatch(
    { ...stored, enable_knowledge: false },
    stored,
    {},
    true
  );

  expect(patch.remove_tool_ids).toEqual([1]);
  expect(patch.add_tool_ids).toBeUndefined();
});

test("a save that keeps Knowledge on sends no tools", () => {
  const patch = agentPatch(
    { ...stored, document_set_ids: [3] },
    stored,
    {},
    true
  );

  expect(patch).toEqual({ document_set_ids: [3] });
});

test("a restored draft of the old editor creates the agent with all its fields", () => {
  const draft = {
    ...agentFormValues(undefined, {}),
    name: "Drafted agent",
    reminders: "Answer in English.",
    starter_messages: ["How do I reset my password?", "", "", ""],
  };

  expect(createRequest(draft, {}, true)).toMatchObject({
    name: "Drafted agent",
    task_prompt: "Answer in English.",
    starter_messages: [
      {
        message: "How do I reset my password?",
        name: "How do I reset my password?",
      },
    ],
  });
});

test("a change on two tabs marks both, and an override change marks Settings", () => {
  const integration = {
    integration_id: 5,
    integration_name: "Linear",
    default: "ask" as const,
    actions: {},
    argument_overrides: [],
  };
  const initial = { ...stored, integrations: [integration] };

  expect(
    changedTabs(
      { ...initial, description: "New", instructions: "New" },
      initial
    )
  ).toEqual(new Set(["overview", "instructions"]));
  expect(
    changedTabs(
      {
        ...initial,
        integrations: [
          {
            ...integration,
            argument_overrides: [{ action: 1, argument: "team", value: "A" }],
          },
        ],
      },
      initial
    )
  ).toEqual(new Set(["settings"]));
});

test("a link change sends only that link, and a removed link its id", () => {
  const link = (integration_id: number, value: "ask" | "allow") => ({
    integration_id,
    integration_name: `Integration ${integration_id}`,
    default: value,
    actions: {},
    argument_overrides: [],
  });
  const initial = {
    ...stored,
    integrations: [link(5, "ask"), link(6, "ask"), link(7, "ask")],
  };

  const patch = agentPatch(
    { ...initial, integrations: [link(5, "allow"), link(6, "ask")] },
    initial,
    {},
    true
  );

  expect(patch.set_integrations?.map((item) => item.integration_id)).toEqual([
    5,
  ]);
  expect(patch.remove_integration_ids).toEqual([7]);
  expect(patch.add_tool_ids).toBeUndefined();
});

test("an empty description turns delegation off, whatever the switch holds", () => {
  const on = {
    ...stored,
    description: "Answers billing",
    allow_delegation: true,
  };
  expect(
    agentPatch({ ...on, description: "" }, on, {}, true).allow_delegation
  ).toBe(false);
  const off = {
    ...stored,
    description: "Answers billing",
    allow_delegation: false,
  };
  expect(
    agentPatch(
      { ...off, description: "", allow_delegation: true },
      off,
      {},
      true
    )
  ).not.toHaveProperty("allow_delegation");
});

test("create leaves out a restored override that is not valid", () => {
  const draft = {
    ...agentFormValues(undefined, {}),
    name: "Drafted agent",
    integrations: [
      {
        integration_id: 5,
        integration_name: "Linear",
        default: "ask" as const,
        actions: {},
        argument_overrides: [
          { action: 1, argument: "team", value: "A" },
          { action: 1, argument: "", value: "B" },
          { action: 2, argument: "team", value: "{{foo}}" },
        ],
      },
    ],
  };

  const request = createRequest(draft, {}, true);

  expect(
    JSON.stringify(request.integrations[0]?.action_settings.argument_overrides)
  ).toBe(JSON.stringify({ 1: { team: "A" } }));
  expect(invalidOverrides(draft)).toEqual([
    "Linear:  = B",
    "Linear: team = {{foo}}",
  ]);
});

test("create carries the sharing and avatar of a restored draft", () => {
  const draft = {
    ...agentFormValues(undefined, {}),
    name: "Drafted agent",
    icon_name: "Info",
    is_public: true,
    shared_user_ids: ["user-1"],
    shared_group_ids: [4],
  };

  expect(createRequest(draft, {}, true)).toMatchObject({
    icon_name: "Info",
    is_public: true,
    users: ["user-1"],
    groups: [4],
  });
});

test("a save of an agent with documents and no search tool turns search on", () => {
  const tools = { search: { id: 1, in_code_tool_id: "SearchTool" } };
  const initial = agentFormValues(
    {
      attached_documents: [{ id: "doc-1" }],
      tools: [],
    } as unknown as Parameters<typeof agentFormValues>[0],
    tools as unknown as Parameters<typeof agentFormValues>[1]
  );
  expect(initial.enable_knowledge).toBe(true);

  const patch = agentPatch(
    { ...initial, instructions: "Answer briefly." },
    initial,
    tools as unknown as Parameters<typeof agentPatch>[2],
    true
  );

  expect(patch.add_tool_ids).toEqual([1]);
});

test("create turns delegation off for a restored draft with no description", () => {
  const draft = {
    ...agentFormValues(undefined, {}),
    name: "Drafted agent",
    description: "  ",
    allow_delegation: true,
  };

  expect(createRequest(draft, {}, true).allow_delegation).toBe(false);
});

// After a save, the editor compares against the agent as the server
// stored it (`agentFormValues` of the save response).
const fromServer = (
  agent: Record<string, unknown>,
  tools: Record<string, unknown> = {}
) =>
  agentFormValues(
    agent as unknown as Parameters<typeof agentFormValues>[0],
    tools as unknown as Parameters<typeof agentFormValues>[1]
  );

test("Knowledge off after a save that turned search on removes search", () => {
  const tools = { search: { id: 1, in_code_tool_id: "SearchTool" } };
  const after = fromServer(
    { tools: [{ id: 1, in_code_tool_id: "SearchTool" }] },
    tools
  );
  expect(after.has_search_tool).toBe(true);

  const second = agentPatch(
    { ...after, enable_knowledge: false },
    after,
    tools as unknown as Parameters<typeof agentPatch>[2],
    true
  );

  expect(second.remove_tool_ids).toEqual([1]);
});

test("a save that removed an unavailable search tool leaves nothing stale to add", () => {
  // The server kept only the code tool.
  const after = fromServer({
    tools: [{ id: 9, in_code_tool_id: "PythonTool" }],
  });
  expect(after.kept_tools.map((tool) => tool.id)).toEqual([9]);

  const second = agentPatch(
    { ...after, enable_knowledge: true },
    after,
    {},
    true
  );

  expect(second.add_tool_ids ?? []).not.toContain(1);
});

test("a save that turned delegation off lets a later save turn it on again", () => {
  // An empty description turned delegation off on the server.
  const after = fromServer({
    description: "",
    allow_delegation: false,
    tools: [],
  });
  expect(after.allow_delegation).toBe(false);

  const second = agentPatch(
    { ...after, description: "Answers billing", allow_delegation: true },
    after,
    {},
    true
  );

  expect(second.allow_delegation).toBe(true);
});

const link = (
  integration_id: number,
  over: Partial<AgentIntegrationDraft> = {}
): AgentIntegrationDraft => ({
  integration_id,
  integration_name: `Integration ${integration_id}`,
  default: "inherit",
  actions: {},
  argument_overrides: [],
  ...over,
});

test("after a save, a field the user left alone takes the stored value", () => {
  const sent = { ...stored, instructions: "Sent", description: "Old" };
  const after = { ...sent, instructions: "Stored by server" };
  const current = { ...sent, description: "New" };

  const draft = draftAfterSave(after, sent, current);

  expect(draft.instructions).toBe("Stored by server");
  expect(draft.description).toBe("New");
});

test("Knowledge turned on again while a save turned it off keeps its lists", () => {
  const sent = {
    ...stored,
    enable_knowledge: false,
    document_set_ids: [3],
    user_file_ids: ["f1"],
  };
  // The save turned Knowledge off, so the server kept no lists.
  const after = { ...sent, document_set_ids: [], user_file_ids: [] };
  const current = { ...sent, enable_knowledge: true };

  const draft = draftAfterSave(after, sent, current);

  expect(draft.enable_knowledge).toBe(true);
  expect(draft.document_set_ids).toEqual([3]);
  expect(draft.user_file_ids).toEqual(["f1"]);
});

test("after a save, another editor's new link stays and the user's own link changes apply", () => {
  const sent = { ...stored, integrations: [link(1), link(2)] };
  // Another editor added link 3 while the save ran.
  const after = { ...sent, integrations: [link(1), link(2), link(3)] };
  // The user edited link 1, removed link 2 and added link 4.
  const current = {
    ...sent,
    integrations: [link(1, { default: "ask" }), link(4)],
  };

  const draft = draftAfterSave(after, sent, current);

  expect(draft.integrations).toEqual([
    link(1, { default: "ask" }),
    link(3),
    link(4),
  ]);
  const next = agentPatch(draft, after, {}, true);
  expect(next.remove_integration_ids).toEqual([2]);
});
