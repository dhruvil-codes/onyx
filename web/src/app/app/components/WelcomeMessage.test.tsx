import { render, screen, setupUser } from "@tests/setup/test-utils";
import WelcomeMessage from "@/app/app/components/WelcomeMessage";
import type { MinimalAgent } from "@/lib/agents/types";

jest.mock("@/lib/settings/hooks", () => ({ useSettings: () => ({}) }));
jest.mock("@/providers/IncognitoProvider", () => ({
  useIncognito: () => ({ incognitoEnabled: false }),
}));

const budget = { id: 5, name: "Budget" } as unknown as MinimalAgent;

test("a picked agent's greeting offers a control that stops the agent", async () => {
  const user = setupUser();
  const onStop = jest.fn();
  render(
    <WelcomeMessage agent={budget} isDefaultAgent={false} onStop={onStop} />
  );

  await user.click(screen.getByRole("button", { name: "Stop Using Budget" }));

  expect(onStop).toHaveBeenCalledTimes(1);
});

test("an agent that nobody picked has no stop control", () => {
  render(<WelcomeMessage agent={budget} isDefaultAgent={false} />);

  expect(screen.getByText("Budget")).toBeInTheDocument();
  expect(screen.queryByRole("button")).not.toBeInTheDocument();
});
