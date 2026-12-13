export interface GraphCommit {
  id: string;
  parents: string[];
}

export interface GraphState {
  lanes: (string | null)[];
  colors: (number | null)[];
  nextColor: number;
}

export interface GraphSegment {
  from: number;
  to: number;
  color: number;
  half: "top" | "bottom";
}

export interface GraphRow {
  lane: number;
  color: number;
  isMerge: boolean;
  segments: GraphSegment[];
}

export interface GraphResult {
  rows: GraphRow[];
  state: GraphState;
}

/** 计算提交图的每一行。Calculates each row of the commit graph. */
export function graphCommits(commits: readonly GraphCommit[], current?: GraphState): GraphResult {
  const lanes = current ? [...current.lanes] : [];
  const colors = current ? [...current.colors] : [];
  let nextColor = current?.nextColor ?? 0;
  const rows: GraphRow[] = [];

  for (const commit of commits) {
    let lane = lanes.indexOf(commit.id);
    if (lane < 0) {
      lane = lanes.indexOf(null);
      if (lane < 0) {
        lane = lanes.length;
        lanes.push(null);
        colors.push(null);
      }
      colors[lane] = nextColor++;
    }

    const color = colors[lane] ?? nextColor++;
    colors[lane] = color;
    const segments: GraphSegment[] = [];

    for (let column = 0; column < lanes.length; column++) {
      if (lanes[column] === null) continue;
      const target = lanes[column] === commit.id ? lane : column;
      segments.push({
        from: column,
        to: target,
        color: colors[column] ?? color,
        half: "top",
      });
      if (column !== lane && lanes[column] === commit.id) {
        lanes[column] = null;
        colors[column] = null;
      }
    }

    lanes[lane] = commit.parents[0] ?? null;
    const continuingLanes = [...lanes];
    for (const parent of commit.parents.slice(1)) {
      const waitingLane = lanes.indexOf(parent);
      if (waitingLane >= 0) {
        segments.push({
          from: lane,
          to: waitingLane,
          color: colors[waitingLane] ?? color,
          half: "bottom",
        });
        continue;
      }

      let parentLane = lanes.indexOf(null);
      if (parentLane < 0) {
        parentLane = lanes.length;
        lanes.push(null);
        colors.push(null);
      }
      const parentColor = nextColor++;
      lanes[parentLane] = parent;
      colors[parentLane] = parentColor;
      segments.push({ from: lane, to: parentLane, color: parentColor, half: "bottom" });
    }

    for (let column = 0; column < continuingLanes.length; column++) {
      if (continuingLanes[column] !== null)
        segments.push({ from: column, to: column, color: colors[column] ?? color, half: "bottom" });
    }

    while (lanes.at(-1) === null) {
      lanes.pop();
      colors.pop();
    }
    rows.push({ lane, color, isMerge: commit.parents.length > 1, segments });
  }

  return { rows, state: { lanes, colors, nextColor } };
}
