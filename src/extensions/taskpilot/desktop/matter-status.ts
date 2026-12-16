import { MATTER_STATE, plural } from "./labels";
import type { TaskPilotMatterSummary } from "./types";

export type MatterGroup = "attention" | "working" | "paused" | "idle";
export type StatusTone = "danger" | "warning" | "success" | "muted";

export type MatterStatus = {
  group: MatterGroup;
  tone: StatusTone;
  label: string;
  /** 一句话说明当前状态与下一步。One sentence on the current state and what happens next. */
  description: string;
};

type MatterStateFields = Pick<
  TaskPilotMatterSummary,
  "state" | "consecutiveFailures" | "activeRoundId" | "queuedRounds"
>;

export function matterStatus(matter: MatterStateFields): MatterStatus {
  const failures = matter.consecutiveFailures;
  if (matter.state === MATTER_STATE.stopped)
    return {
      group: "attention",
      tone: "danger",
      label: "Stopped",
      description:
        failures > 0
          ? `Stopped after ${plural(failures, "failed round")} in a row. Resume to try again.`
          : "Stopped. Resume to try again.",
    };
  if (matter.state === MATTER_STATE.waitingHuman)
    return {
      group: "attention",
      tone: "warning",
      label: "Waiting for you",
      description: "The Agent asked a question. Answer it to start the next round.",
    };
  if (matter.state === MATTER_STATE.paused)
    return {
      group: "paused",
      tone: "muted",
      label: "Paused",
      description: "New events wait in the queue and run after you resume.",
    };
  if (failures > 0)
    return {
      group: "attention",
      tone: "danger",
      label: "Failing",
      description: `The last ${plural(failures, "round")} failed. TaskPilot retries automatically.`,
    };
  if (matter.activeRoundId)
    return {
      group: "working",
      tone: "success",
      label: "Running",
      description:
        matter.queuedRounds > 0
          ? `A round is running. ${plural(matter.queuedRounds, "more round")} queued.`
          : "A round is running.",
    };
  if (matter.queuedRounds > 0)
    return {
      group: "working",
      tone: "success",
      label: "Queued",
      description: `${plural(matter.queuedRounds, "round")} waiting to run.`,
    };
  return {
    group: "idle",
    tone: "muted",
    label: "Idle",
    description: "Nothing to do right now. The next matching event starts a new round.",
  };
}

export const MATTER_GROUPS: readonly { id: MatterGroup; label: string }[] = [
  { id: "attention", label: "Needs you" },
  { id: "working", label: "In progress" },
  { id: "paused", label: "Paused" },
  { id: "idle", label: "Idle" },
];

export type MatterGroupItems<T> = { id: MatterGroup; label: string; matters: T[] };

/** 按分组顺序返回非空分组，组内保持输入顺序。Returns non-empty groups in group order, keeping input order. */
export function groupMatters<T extends MatterStateFields>(
  matters: readonly T[],
): MatterGroupItems<T>[] {
  return MATTER_GROUPS.map((group) => ({
    ...group,
    matters: matters.filter((matter) => matterStatus(matter).group === group.id),
  })).filter((group) => group.matters.length > 0);
}
