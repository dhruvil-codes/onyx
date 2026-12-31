import type { layoutSeries, Series } from "@onyx-ai/dil/analysis";

export const palette = [
  "var(--theme-blue-05)",
  "var(--theme-purple-05)",
  "var(--theme-green-05)",
  "var(--theme-amber-05)",
  "var(--theme-magenta-05)",
  "var(--text-03)",
];

type Layer = NonNullable<ReturnType<typeof layoutSeries>>["layers"][number] & {
  /** The position of a value on the axis of the layer. */
  y: (value: number) => number;
};
type Position = (index: number) => number;

export function isBar({ kind }: Pick<Series, "kind">) {
  return kind === "column" || kind === "stack" || kind === "waterfall";
}

interface BarsProps {
  layer: Layer;
  x: Position;
  adjacent?: boolean;
  /** The width for the bars of one label, which `places` bars share. */
  band: number;
  position: number;
  places: number;
}
export function Bars({
  layer: s,
  x,
  adjacent,
  band,
  position,
  places,
}: BarsProps) {
  const y = s.y;
  const w = band / places;
  return (
    <g fill={palette[s.index]} opacity={0.74}>
      {s.points.map(
        (p, i) =>
          p && (
            <rect
              key={i}
              x={x(i) - band / 2 + position * w}
              y={Math.min(y(p.end), y(p.base))}
              width={
                adjacent
                  ? Math.max(1, w - 1)
                  : s.kind === "stack"
                    ? w
                    : w * 0.97
              }
              height={Math.abs(y(p.end) - y(p.base))}
              shapeRendering="crispEdges"
              fill={
                s.kind !== "waterfall" || ("total" in p && p.total)
                  ? undefined
                  : p.end >= p.base
                    ? "var(--theme-green-05)"
                    : "var(--status-error-05)"
              }
            />
          )
      )}
    </g>
  );
}

interface LineProps {
  layer: Layer;
  x: Position;
  current: number | null;
}
/** A line, an area or points. */
export function Line({ layer: s, x, current }: LineProps) {
  const color = palette[s.index];
  const y = s.y;
  let path = "",
    fill = "",
    start = 0;
  s.points.forEach((p, i) => {
    if (!p) return;
    if (!s.points[i - 1]) {
      start = i;
      fill += "M" + x(i) + " " + y(0);
    }
    const xy = x(i) + " " + y(p.end);
    path += (start === i ? "M" : "L") + xy;
    fill += "L" + xy;
    if (!s.points[i + 1]) fill += "L" + x(i) + " " + y(0) + "Z";
  });
  return (
    <g>
      {s.kind === "area" && <path d={fill} fill={color} fillOpacity={0.1} />}
      {s.kind !== "dot" && (
        <path
          fill="none"
          stroke={color}
          strokeWidth={2.25}
          strokeLinejoin="round"
          d={path}
        />
      )}
      {s.points.map(
        (p, i) =>
          p &&
          (s.points.length <= 18 ||
            s.kind === "dot" ||
            i === current ||
            (!s.points[i - 1] && !s.points[i + 1])) && (
            <circle
              key={i}
              cx={x(i)}
              cy={y(p.end)}
              r={s.kind === "dot" ? 5 : current === i ? 4 : 3}
              stroke={color}
              strokeWidth={2}
              fill={s.kind === "dot" ? color : "var(--background-neutral-00)"}
            />
          )
      )}
    </g>
  );
}

interface AxisLabelsProps {
  axis: string[];
  x: Position;
  left: number;
  end: number;
  centered: boolean;
}
/** As many labels as fit, always with the first and the last one. */
export function AxisLabels({ axis, x, left, end, centered }: AxisLabelsProps) {
  const n = axis.length;
  const space = Math.max(1, end - left);
  const longest = Math.max(...axis.map((a) => a.length));
  const width = Math.max(36, Math.min(110, longest * 7 + 12));
  const count = Math.min(n, Math.max(2, Math.floor(space / width)));
  return (
    <>
      {Array.from({ length: count }, (_, j) => {
        const i = count === 1 ? 0 : Math.round((j * (n - 1)) / (count - 1));
        const s = axis[i] ?? "";
        const limit = Math.max(3, Math.floor(space / count / 7));
        return (
          <text
            key={i}
            x={Math.min(end, Math.max(left, x(i)))}
            textAnchor={
              centered
                ? "middle"
                : j === 0
                  ? "start"
                  : j === count - 1
                    ? "end"
                    : "middle"
            }
            y={231}
            fill="var(--text-03)"
          >
            {s.length > limit ? s.slice(0, limit - 1) + "…" : s}
          </text>
        );
      })}
    </>
  );
}
