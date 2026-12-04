import type { GraphRow } from "./graph";

const LANE_WIDTH = 14;
const ROW_HEIGHT = 30;
const MIDPOINT = ROW_HEIGHT / 2;

function x(column: number): number {
  return column * LANE_WIDTH + LANE_WIDTH / 2;
}

/** 按分支线数量计算的列宽。The column width that fits the lanes. */
export function graphColumnWidth(columns: number): number {
  return Math.max(28, Math.min(168, columns * LANE_WIDTH));
}

export function GraphView({
  row,
  columns,
  visibleWidth,
}: {
  row: GraphRow;
  columns: number;
  visibleWidth: number;
}) {
  const width = columns * LANE_WIDTH;
  return (
    <div
      className="commit-graph"
      style={{
        width: visibleWidth,
        maskImage:
          width > visibleWidth ? "linear-gradient(90deg, #000 78%, transparent)" : undefined,
      }}
      aria-hidden="true"
    >
      <svg width={width} height={ROW_HEIGHT} viewBox={`0 0 ${width} ${ROW_HEIGHT}`}>
        {row.segments.map((segment, index) => {
          const start = segment.half === "top" ? 0 : MIDPOINT;
          const end = segment.half === "top" ? MIDPOINT : ROW_HEIGHT;
          const from = x(segment.from);
          const to = x(segment.to);
          const middle = (start + end) / 2;
          const color = `var(--graph-${(segment.color % 8) + 1})`;
          return segment.from === segment.to ? (
            <line
              key={index}
              x1={from}
              y1={start}
              x2={to}
              y2={end}
              stroke={color}
              strokeWidth="2"
            />
          ) : (
            <path
              key={index}
              d={`M ${from} ${start} C ${from} ${middle}, ${to} ${middle}, ${to} ${end}`}
              fill="none"
              stroke={color}
              strokeWidth="2"
            />
          );
        })}
        <circle
          cx={x(row.lane)}
          cy={MIDPOINT}
          r="4"
          fill={row.isMerge ? "var(--background)" : `var(--graph-${(row.color % 8) + 1})`}
          stroke={`var(--graph-${(row.color % 8) + 1})`}
          strokeWidth="2"
        />
      </svg>
    </div>
  );
}
