import {
  deferred,
  render,
  screen,
  waitFor,
  within,
} from "@tests/setup/test-utils";
import { toast } from "@opal/layouts";
import { uploadFile } from "@/lib/agents/svc";
import { act } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { mockFetch, requestBody } from "@tests/setup/integrationTestUtils";
import {
  makeAccess,
  makeMemberIntegration,
} from "@tests/setup/memberIntegrationTestUtils";
import CustomizeAgentPage from "@/sections/customize/CustomizeAgentPage";
import messages from "@/i18n/messages/en.json";

const copy = messages.agents.page;

jest.mock("@/lib/agents/svc", () => {
  const actual =
    jest.requireActual<typeof import("@/lib/agents/svc")>("@/lib/agents/svc");
  return { ...actual, uploadFile: jest.fn(actual.uploadFile) };
});

jest.mock("next/navigation", () => ({
  ...jest.requireActual<typeof import("@tests/setup/mocks/nextNavigation")>(
    "@tests/setup/mocks/nextNavigation"
  ).nextNavigationMock,
  usePathname: () => "/app/customize/agents/7",
  useSearchParams: () => new URLSearchParams(),
}));

const agent = {
  id: 7,
  name: "Support agent",
  description: "Answers support questions",
  is_public: true,
  installation_policy: "AVAILABLE",
  builtin_persona: false,
  owner: { id: "user-1", email: "owner@example.com" },
  owner_group: null,
  document_sets: [],
  tools: [],
  user_file_ids: [],
  hierarchy_nodes: [],
  attached_documents: [],
  starter_messages: [],
  system_prompt: null,
  integrations: [
    { integration_id: 1, integration_name: "Linear", action_settings: {} },
    { integration_id: 2, integration_name: "Jira", action_settings: {} },
  ],
};

afterEach(() => jest.restoreAllMocks());

test("names the agent's integrations the viewer cannot use", async () => {
  mockFetch({
    "/api/persona/7": agent,
    "/api/integrations": [
      makeMemberIntegration({ id: 1, name: "Linear" }),
      makeMemberIntegration({
        id: 2,
        name: "Jira",
        access: makeAccess({ reason: "no_access" }),
      }),
    ],
  });
  render(<CustomizeAgentPage agentId={7} />);

  expect(await screen.findByText(copy.unusable.label)).toBeVisible();
  expect(
    screen.getByText(copy.unusable.value.replace("{names}", "Jira"))
  ).toBeVisible();
});

test("shows no warning when the viewer can use every integration", async () => {
  mockFetch({
    "/api/persona/7": agent,
    "/api/integrations": [
      makeMemberIntegration({ id: 1, name: "Linear" }),
      makeMemberIntegration({ id: 2, name: "Jira" }),
    ],
  });
  render(<CustomizeAgentPage agentId={7} />);

  expect(await screen.findByText("Linear, Jira")).toBeVisible();
  expect(screen.queryByText(copy.unusable.label)).not.toBeInTheDocument();
});

const linear = [makeMemberIntegration({ id: 1, name: "Linear" })];

test("has no API tab", async () => {
  mockFetch({ "/api/persona/7": agent, "/api/integrations": linear });
  render(<CustomizeAgentPage agentId={7} />);

  expect(await screen.findByRole("tab", { name: "Overview" })).toBeVisible();
  expect(
    screen.queryByRole("tab", { name: "Use with the API" })
  ).not.toBeInTheDocument();
});

test("shows the avatar read-only to a user who cannot edit the agent", async () => {
  mockFetch({ "/api/persona/7": agent, "/api/integrations": linear });
  render(<CustomizeAgentPage agentId={7} />);

  const title = await screen.findByLabelText("admin-page-title");
  // The default avatar shows the name's first letter.
  expect(within(title).getByText("S")).toBeVisible();
  expect(
    screen.queryByRole("button", { name: copy.avatar.change })
  ).not.toBeInTheDocument();
});

test("an editor picks an icon in the header and it saves at once", async () => {
  const fetchMock = mockFetch({
    "/api/persona/7": { ...agent, permissions: { edit: true } },
    "/api/integrations": linear,
    "PATCH /api/persona/7/avatar": null,
  });
  render(<CustomizeAgentPage agentId={7} />);

  await userEvent.click(
    await screen.findByRole("button", { name: copy.avatar.change })
  );
  await userEvent.click(await screen.findByRole("button", { name: "Info" }));

  await waitFor(() =>
    expect(requestBody(fetchMock, "PATCH", "/api/persona/7/avatar")).toEqual({
      uploaded_image_id: null,
      icon_name: "Info",
    })
  );
  // Only the avatar route: a whole-agent save could clear hidden fields.
  expect(
    fetchMock.mock.calls.some(
      ([input, init]) =>
        String(input) === "/api/persona/7" && init?.method === "PATCH"
    )
  ).toBe(false);
});

test("a newer icon pick saves after an earlier save ends, so the newer icon stays", async () => {
  const first = deferred<null>();
  const bodies: unknown[] = [];
  let calls = 0;
  mockFetch({
    "/api/persona/7": { ...agent, permissions: { edit: true } },
    "/api/integrations": linear,
    "PATCH /api/persona/7/avatar": (init?: RequestInit) => {
      bodies.push(JSON.parse(String(init?.body)));
      calls += 1;
      return calls === 1 ? first.promise : null;
    },
  });
  render(<CustomizeAgentPage agentId={7} />);
  const pick = async (icon: string) => {
    await userEvent.click(
      await screen.findByRole("button", { name: copy.avatar.change })
    );
    await userEvent.click(await screen.findByRole("button", { name: icon }));
  };

  await pick("Info");
  await waitFor(() => expect(bodies).toHaveLength(1));
  await pick("QuestionMark");
  // The second save waits for the first.
  expect(bodies).toHaveLength(1);

  await act(async () => first.resolve(null));
  await waitFor(() => expect(bodies).toHaveLength(2));
  expect(bodies).toEqual([
    { uploaded_image_id: null, icon_name: "Info" },
    { uploaded_image_id: null, icon_name: "QuestionMark" },
  ]);
});

test("a failed load says so and is not a missing agent", async () => {
  mockFetch({
    "/api/persona/7": new Response(JSON.stringify({ detail: "boom" }), {
      status: 500,
    }),
    "/api/integrations": linear,
  });
  render(<CustomizeAgentPage agentId={7} />);

  expect(await screen.findByText(copy.loadFailed)).toBeVisible();
  expect(screen.queryByText(/is not available to you/)).not.toBeInTheDocument();
});

test("an agent the server does not find is not available", async () => {
  mockFetch({
    "/api/persona/7": new Response(JSON.stringify({ detail: "gone" }), {
      status: 404,
    }),
    "/api/integrations": linear,
  });
  render(<CustomizeAgentPage agentId={7} />);

  expect(await screen.findByText(/is not available to you/)).toBeVisible();
});

function imageFile(): File {
  return new File(["png"], "avatar.png", { type: "image/png" });
}

test("an upload that ends after a newer icon pick saves only the icon", async () => {
  const upload = deferred<string | null>();
  jest.mocked(uploadFile).mockReturnValueOnce(upload.promise);
  const fetchMock = mockFetch({
    "/api/persona/7": { ...agent, permissions: { edit: true } },
    "/api/integrations": linear,
    "PATCH /api/persona/7/avatar": null,
  });
  const { container } = render(<CustomizeAgentPage agentId={7} />);
  await screen.findByRole("button", { name: copy.avatar.change });

  await userEvent.upload(
    container.querySelector<HTMLInputElement>('input[type="file"]')!,
    imageFile()
  );
  await userEvent.click(
    screen.getByRole("button", { name: copy.avatar.change })
  );
  await userEvent.click(await screen.findByRole("button", { name: "Info" }));
  await waitFor(() =>
    expect(requestBody(fetchMock, "PATCH", "/api/persona/7/avatar")).toEqual({
      uploaded_image_id: null,
      icon_name: "Info",
    })
  );
  // The upload's handler goes on as soon as the upload resolves.
  await act(async () => upload.resolve("image-1"));

  expect(
    fetchMock.mock.calls.filter(
      ([input, init]) =>
        String(input) === "/api/persona/7/avatar" && init?.method === "PATCH"
    )
  ).toHaveLength(1);
});

test("an upload that fails on the network says so and saves nothing", async () => {
  const toastError = jest.spyOn(toast, "error").mockReturnValue("toast-id");
  const fetchMock = mockFetch({
    "/api/persona/7": { ...agent, permissions: { edit: true } },
    "/api/integrations": linear,
    "POST /api/admin/persona/upload-image": () => {
      throw new TypeError("Failed to fetch");
    },
  });
  const { container } = render(<CustomizeAgentPage agentId={7} />);
  await screen.findByRole("button", { name: copy.avatar.change });

  await userEvent.upload(
    container.querySelector<HTMLInputElement>('input[type="file"]')!,
    imageFile()
  );

  await waitFor(() =>
    expect(toastError).toHaveBeenCalledWith(copy.avatar.saveFailed)
  );
  expect(
    fetchMock.mock.calls.some(
      ([input]) => String(input) === "/api/persona/7/avatar"
    )
  ).toBe(false);
});

const skillsCopy = messages.skills;

test.each([
  [
    "an organization agent",
    { is_public: true, sharing_status: "PUBLIC" },
    skillsCopy.installationPolicy.AVAILABLE.label,
  ],
  [
    "a private agent shared with people",
    {
      is_public: false,
      sharing_status: "SHARED",
      users: [{ id: "u2", email: "b@example.com" }],
      groups: [],
    },
    skillsCopy.adminTable.shared,
  ],
  [
    "a private agent that a group owns",
    {
      is_public: false,
      sharing_status: "SHARED",
      owner: null,
      owner_group: { id: 3, name: "Support" },
      users: [],
      groups: [],
    },
    skillsCopy.adminTable.shared,
  ],
  [
    "a private agent shared with no one",
    { is_public: false, sharing_status: "PRIVATE", users: [], groups: [] },
    skillsCopy.adminTable.private,
  ],
])(
  "names the audience of %s as a skill's page does",
  async (_, fields, label) => {
    mockFetch({
      "/api/persona/7": { ...agent, users: [], groups: [], ...fields },
      "/api/integrations": linear,
    });
    render(<CustomizeAgentPage agentId={7} />);

    expect(
      await screen.findByText(skillsCopy.adminTable.columns.audience)
    ).toBeVisible();
    expect(screen.getByText(label)).toBeVisible();
  }
);
