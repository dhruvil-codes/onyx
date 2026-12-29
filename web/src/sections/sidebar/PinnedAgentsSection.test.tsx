import { KeyboardSensor, useSensor, useSensors } from "@dnd-kit/core";
import { sortableKeyboardCoordinates } from "@dnd-kit/sortable";
import {
  cleanup,
  fireEvent,
  render,
  screen,
  waitFor,
} from "@tests/setup/test-utils";
import { SidebarStateProvider, toast } from "@opal/layouts";
import type { MinimalAgent } from "@/lib/agents/types";
import { agents } from "@/lib/dev/catalogExamples";
import PinnedAgentsSection, {
  inOrder,
  pinsAfterDrag,
} from "@/sections/sidebar/PinnedAgentsSection";

const [example] = agents;
if (!example) throw new Error("The local examples have no agent.");
const agent = (id: number, name: string): MinimalAgent => ({
  ...example,
  owner: null,
  owner_group: null,
  id,
  name,
});
const [assistant, first, second, current] = [
  agent(0, "Assistant"),
  agent(11, "First"),
  agent(12, "Second"),
  agent(13, "Current"),
];

let mockPinned: MinimalAgent[] = [];
let mockHighlighted: number | null = null;
const mockUpdatePins = jest.fn();
const mockTogglePin = jest.fn();
const mockLinkClick = jest.fn();

jest.mock("@opal/layouts", () => ({
  ...jest.requireActual("@opal/layouts"),
  toast: { error: jest.fn() },
}));

jest.mock("@/lib/agents/hooks", () => ({
  resetNewChatChip: jest.fn(),
  useSidebarHighlight: () => ({
    pinnedAgentId: mockHighlighted,
    newSession: mockHighlighted === null,
  }),
  usePinnedAgents: () => ({
    pinnedAgents: mockPinned,
    updatePinnedAgents: mockUpdatePins,
    togglePinnedAgent: mockTogglePin,
    canWritePins: true,
    isLoading: false,
  }),
}));

jest.mock("@/lib/navigation/hooks", () => ({
  useAppPosition: () => ({
    isAgent: () => false,
    isNewSession: () => true,
    isChat: () => false,
    isSharedChat: () => false,
    linkToAgent: (id: number) => ({
      href: `/app?agentId=${id}`,
      onClick: mockLinkClick,
    }),
  }),
}));

function rowNames(pinned: MinimalAgent[], highlighted: number | null = null) {
  mockPinned = pinned;
  mockHighlighted = highlighted;
  render(
    <SidebarStateProvider>
      <PinnedAgentsSection sensors={[]} />
    </SidebarStateProvider>
  );
  return screen
    .queryAllByTestId("PinnedAgentRow")
    .map((row) => row.textContent);
}

test.each([
  ["hides the Assistant", [assistant, first, second], ["First", "Second"]],
  // The chat's title names an agent in use that is not pinned.
  ["shows only pins, in their order", [second, first], ["Second", "First"]],
  ["shows nothing with no pins", [], []],
])("%s", (_, pinned, names) => {
  expect(rowNames(pinned)).toEqual(
    names.map((name) => expect.stringContaining(name))
  );
  expect(screen.queryByTestId("AppSidebar/pinned-agents") !== null).toBe(
    names.length > 0
  );
});

function KeyboardSection() {
  const sensors = useSensors(
    useSensor(KeyboardSensor, {
      coordinateGetter: sortableKeyboardCoordinates,
    })
  );
  return <PinnedAgentsSection sensors={sensors} />;
}

test("a drag does not block a later keyboard click on a row", () => {
  mockPinned = [first, second];
  render(
    <SidebarStateProvider>
      <KeyboardSection />
    </SidebarStateProvider>
  );
  const [row] = screen.getAllByTestId("PinnedAgentRow");
  if (!row) throw new Error("No row.");
  row.focus();
  fireEvent.keyDown(row, { code: "Space" });
  fireEvent.keyDown(row, { code: "Space" });
  fireEvent.click(screen.getByRole("link", { name: /First/ }), { detail: 0 });
  expect(mockLinkClick).toHaveBeenCalledTimes(1);
});

test("a failed unpin shows an error", async () => {
  mockTogglePin.mockRejectedValueOnce(new Error("PATCH failed"));
  rowNames([first, second]);
  const [unpin] = screen
    .getAllByRole("button")
    .filter((element) => element.tagName === "BUTTON");
  if (!unpin) throw new Error("No unpin button.");
  fireEvent.click(unpin);
  await waitFor(() => expect(toast.error).toHaveBeenCalledTimes(1));
  expect(mockTogglePin).toHaveBeenCalledWith(first, false);
});

test("only the highlighted agent's row is selected", () => {
  rowNames([first, second], second.id);
  const selected = screen
    .getAllByRole("link")
    .filter((link) => link.getAttribute("aria-current") === "true")
    .map((link) => link.closest('[data-testid="PinnedAgentRow"]')?.textContent);
  expect(selected).toEqual([expect.stringContaining("Second")]);
});

test("every row is a pin, with its unpin button", () => {
  rowNames([first, second], first.id);
  expect(
    screen
      .queryAllByRole("button")
      .filter((element) => element.tagName === "BUTTON")
  ).toHaveLength(2);
});

test("drag writes run in the order the drags were made", async () => {
  const queue = { current: Promise.resolve() as Promise<unknown> };
  const order: string[] = [];
  const slow = Promise.withResolvers<void>();
  const first = inOrder(queue, async () => {
    await slow.promise;
    order.push("first");
  });
  const second = inOrder(queue, async () => {
    order.push("second");
  });

  slow.resolve();
  await Promise.all([first, second]);
  expect(order).toEqual(["first", "second"]);
});

test("a drag that waited keeps an unpin made meanwhile", () => {
  // The drag put Current above First while Second was unpinned elsewhere.
  expect(
    pinsAfterDrag([current, first, second], [first], current.id).map(
      (agent) => agent.id
    )
  ).toEqual([current.id, first.id]);
});

test("a drag that waited keeps a pin made meanwhile, last", () => {
  expect(
    pinsAfterDrag([current, first], [first, second], current.id).map(
      (agent) => agent.id
    )
  ).toEqual([current.id, first.id, second.id]);
});
