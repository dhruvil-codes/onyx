import { act, render, screen } from "@tests/setup/test-utils";
import { Formik } from "formik";
import { KnowledgeFields } from "@/sections/agents/editor/AgentFields";
import { agentFormValues } from "@/sections/agents/editor/agentForm";
import type { useProjectsContext } from "@/lib/projects/providers";

type BeginUpload = ReturnType<typeof useProjectsContext>["beginUpload"];

let mockBeginUpload: BeginUpload;
jest.mock("@/lib/projects/providers", () => ({
  useProjectsContext: () => ({
    allRecentFiles: [],
    beginUpload: (...args: Parameters<BeginUpload>) => mockBeginUpload(...args),
  }),
}));
jest.mock("@/lib/settings/hooks", () => ({
  useSettings: () => ({ vectorDbEnabled: true }),
}));
jest.mock("@/app/admin/documents/sets/hooks", () => ({
  useDocumentSets: () => ({ data: [] }),
}));
let mockUpload: (event: { target: { files: File[] } }) => void = () => {};
jest.mock("@/sections/knowledge/AgentKnowledgePane", () => ({
  __esModule: true,
  default: (props: {
    selectedFileIds: string[];
    onUploadChange: (event: { target: { files: File[] } }) => void;
  }) => {
    mockUpload = props.onUploadChange;
    return <p data-testid="file-ids">{props.selectedFileIds.join(",")}</p>;
  },
}));

test("a file whose upload ends before the next render stays in the form", async () => {
  let finish: () => void = () => {};
  mockBeginUpload = async (_files, _project, onSuccess) => {
    finish = () =>
      onSuccess?.({
        user_files: [{ id: "final-1", temp_id: "temp_1" }],
        rejected_files: [],
      } as unknown as Parameters<NonNullable<typeof onSuccess>>[0]);
    return [{ id: "temp_1" }] as unknown as Awaited<ReturnType<BeginUpload>>;
  };
  render(
    <Formik initialValues={agentFormValues(undefined, {})} onSubmit={jest.fn()}>
      <KnowledgeFields />
    </Formik>
  );

  // The upload ends in the same task as its start: no render in between.
  await act(async () => {
    mockUpload({ target: { files: [new File(["text"], "notes.txt")] } });
    await Promise.resolve();
    await Promise.resolve();
    finish();
  });

  expect(screen.getByTestId("file-ids")).toHaveTextContent("final-1");
});
