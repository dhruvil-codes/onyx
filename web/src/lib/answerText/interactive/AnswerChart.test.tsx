import { fireEvent, render, screen, within } from "@tests/setup/test-utils";
import { downloadFile } from "@/lib/download";
import type { ChartData } from "@onyx-ai/dil/dilRuntime";
import AnswerChart from "./AnswerChart";
jest.mock("@/lib/download", () => ({ downloadFile: jest.fn() }));
const chart = (
  axis: string[],
  rows: [string, ChartData["rows"][number]["kind"], number[]][],
  target?: ChartData["target"]
): ChartData => ({
  axis,
  rows: rows.map(([label, kind, data]) => ({
    label,
    kind,
    format: "number",
    data,
    right: false,
  })),
  target,
  histogram: false,
  numeric: false,
  extent: [],
});
const bars = () =>
  [...screen.getByRole("slider").querySelectorAll("rect")].map((b) => ({
    x: Number(b.getAttribute("x")),
    y: Number(b.getAttribute("y")),
    width: Number(b.getAttribute("width")),
    height: Number(b.getAttribute("height")),
  }));

test("the chart selection, table and CSV use the same rows and columns", () => {
  render(
    <AnswerChart
      title="Volume"
      chart={chart(
        ["Jan", "Feb", "Mar", "Apr"],
        [
          ["A", "trend", [4, NaN, 8, 7]],
          ["B", "trend", [6, 7, 9, 3]],
        ],
        { label: "Goal", value: 6 }
      )}
      format={(n) => (Number.isFinite(n) ? String(n) : "N/A")}
    />
  );
  fireEvent.click(screen.getByRole("button", { name: "B" }));
  const svg = screen.getByRole("slider");
  fireEvent.keyDown(svg, { key: "ArrowRight" });
  fireEvent.keyDown(svg, { key: "ArrowRight", shiftKey: true });
  fireEvent.keyUp(svg, { key: "Shift" });
  fireEvent.click(screen.getByRole("button", { name: "View data" }));
  const table = within(screen.getByRole("table"));
  expect(table.getAllByRole("row")).toHaveLength(3);
  expect(table.getByText("N/A")).toBeVisible();
  expect(table.queryByText("B")).toBeNull();
  fireEvent.click(screen.getByRole("button", { name: "Download CSV" }));
  expect(downloadFile).toHaveBeenCalledWith(
    "chart.csv",
    expect.objectContaining({
      content: '"","A (number)","Goal (number)"\r\n"Feb",,6\r\n"Mar",8,6',
    })
  );
  fireEvent.click(screen.getByRole("button", { name: "Reset zoom" }));
  expect(table.getAllByRole("row")).toHaveLength(5);
});

test("stacks have square edges and contiguous segments on each side of zero", () => {
  render(
    <AnswerChart
      title="Stacks"
      chart={chart(
        ["Jan", "Feb"],
        [
          ["A", "stack", [11, -21]],
          ["B", "stack", [32, -12]],
        ]
      )}
      format={String}
    />
  );
  const bars = screen.getByRole("slider").querySelectorAll("rect");
  expect(bars).toHaveLength(4);
  for (const b of bars) expect(b).not.toHaveAttribute("rx");
  const y = (i: number) => Number(bars[i]?.getAttribute("y"));
  const h = (i: number) => Number(bars[i]?.getAttribute("height"));
  expect(y(0)).toBeCloseTo(y(2) + h(2));
  expect(y(1) + h(1)).toBeCloseTo(y(3));
});

test("a right-axis series first leaves the left unit, table and CSV correct", () => {
  const mixed = chart(
    ["Q1", "Q2"],
    [
      ["Margin", "trend", [12, 14]],
      ["Sales", "column", [900, 950]],
    ],
    { label: "Goal", value: 1000 }
  );
  mixed.rows[0] = { ...mixed.rows[0]!, right: true, format: "percent" };
  mixed.rows[1] = { ...mixed.rows[1]!, format: "usd" };
  render(
    <AnswerChart
      title="Sales"
      chart={mixed}
      format={(n, unit) => `${n} ${unit}`}
    />
  );
  expect(screen.getByText(/Goal · 1000 usd/)).toBeVisible();
  fireEvent.click(screen.getByRole("button", { name: "View data" }));
  expect(screen.getByText("12 percent")).toBeVisible();
  expect(screen.getByText("900 usd")).toBeVisible();
  fireEvent.click(screen.getByRole("button", { name: "Download CSV" }));
  expect(downloadFile).toHaveBeenLastCalledWith(
    "chart.csv",
    expect.objectContaining({
      content: expect.stringContaining(
        '"Margin (percent)","Sales (usd)","Goal (usd)"'
      ),
    })
  );
});

test("a waterfall keeps the position of its bars when it zooms", () => {
  render(
    <AnswerChart
      title="Bridge"
      chart={chart(
        ["Start", "Up", "Down", "End"],
        [["Cash", "waterfall", [100, 20, -10, 110]]]
      )}
      format={String}
    />
  );
  const svg = screen.getByRole("slider");
  fireEvent.keyDown(svg, { key: "ArrowRight" });
  fireEvent.keyDown(svg, { key: "ArrowRight", shiftKey: true });
  fireEvent.keyUp(svg, { key: "Shift" });
  const [up, down] = bars();
  expect(bars()).toHaveLength(2);
  // 100 to 120, then 120 to 110: the bars meet at 120, far above zero.
  expect(up!.y).toBeCloseTo(down!.y);
  expect(up!.y + up!.height).toBeLessThan(100);
  expect(up!.height).toBeCloseTo(down!.height * 2);
});

test("a waterfall's total bar has its value in the table and the CSV", () => {
  render(
    <AnswerChart
      title="Bridge"
      chart={chart(
        ["A", "B", "Total"],
        [["Cash", "waterfall", [120, 45, NaN]]]
      )}
      format={String}
    />
  );
  fireEvent.click(screen.getByRole("button", { name: "View data" }));
  expect(screen.getByText("165")).toBeVisible();
  fireEvent.click(screen.getByRole("button", { name: "Download CSV" }));
  expect(downloadFile).toHaveBeenLastCalledWith(
    "chart.csv",
    expect.objectContaining({ content: expect.stringContaining('"Total",165') })
  );
});

test("columns and a stack stand next to each other", () => {
  render(
    <AnswerChart
      title="Mixed"
      chart={chart(
        ["Jan"],
        [
          ["Total", "column", [9]],
          ["A", "stack", [3]],
          ["B", "stack", [4]],
        ]
      )}
      format={String}
    />
  );
  const [total, a, b] = bars();
  expect(a!.x).toBe(b!.x);
  expect(a!.x).toBeGreaterThanOrEqual(total!.x + total!.width);
});

test("numeric labels place the points and the selection", () => {
  const points = chart(["0", "1", "100"], [["A", "dot", [1, 2, 3]]]);
  points.numeric = true;
  const { rerender } = render(
    <AnswerChart title="Points" chart={points} format={String} />
  );
  const svg = screen.getByRole("slider");
  const xs = () =>
    [...svg.querySelectorAll("circle")].map((c) =>
      Number(c.getAttribute("cx"))
    );
  fireEvent.focus(svg);
  fireEvent.keyDown(svg, { key: "ArrowRight", shiftKey: true });
  const [selection] = bars();
  expect(selection!.x).toBeCloseTo(xs()[0]!);
  expect(selection!.width).toBeCloseTo(xs()[1]! - xs()[0]!);
  const same = chart(["5", "5"], [["A", "dot", [1, 2]]]);
  same.numeric = true;
  rerender(<AnswerChart title="Points" chart={same} format={String} />);
  expect(xs()[0]).toBe(xs()[1]);
});
