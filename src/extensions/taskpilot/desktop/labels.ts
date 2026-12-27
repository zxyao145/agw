// Server 枚举的数值与界面文字。Numeric values of the Server enums and their display text.
import type { StatusTone } from "./matter-status";
import type { TaskPilotRuleSummary } from "./types";

export const RULE_KIND = { agent: 0, delivery: 1 } as const;
export const TARGET_KIND = { agent: 0, agentflow: 1 } as const;
export const MATTER_STATE = { active: 0, waitingHuman: 1, paused: 2, stopped: 3 } as const;
export const ROUND_STATE = {
  queued: 0,
  submitting: 1,
  running: 2,
  receiptRepair: 3,
  cancelling: 4,
  completed: 5,
  failed: 6,
  cancelled: 7,
} as const;
export const CARD_KIND = { ask: 0, notice: 1 } as const;
export const CARD_STATE = { open: 0, answered: 1, resolved: 2, closed: 3 } as const;
export const REVIEW_STATE = { scheduled: 0, due: 1, cancelled: 2 } as const;
export const DELIVERY_MODE = { full: 0, reviewOnly: 1 } as const;

export const ROUND_STATE_LABELS = [
  "Waiting to run",
  "Starting",
  "Running",
  "Fixing result format",
  "Cancelling",
  "Completed",
  "Failed",
  "Cancelled",
] as const;
export const ROUND_TRIGGER_LABELS = [
  "New event",
  "Your answer",
  "Scheduled check",
  "Automatic retry",
  "Run now",
] as const;
export const ROUND_INPUT_KIND_LABELS = [
  "Event",
  "Answer",
  "Scheduled check",
  "Retry",
  "Run now",
] as const;
export const ROUND_OUTCOME_LABELS = ["Done", "Nothing to do", "Could not run, will retry"] as const;
export const ATTEMPT_PURPOSE_LABELS = [
  "Run",
  "Result format repair",
  "Pull request review",
] as const;
export const ATTEMPT_STATE_LABELS = [
  "Starting",
  "Running",
  "Completed",
  "Failed",
  "Cancelled",
] as const;
export const CARD_STATE_LABELS = ["Open", "Answered", "Resolved", "Closed"] as const;
export const REVIEW_STATE_LABELS = ["Scheduled", "Due", "Cancelled"] as const;

export const PERMISSION_MODE_OPTIONS = [
  { value: 0, label: "Full access" },
  { value: 1, label: "Always ask" },
  { value: 2, label: "Ask once per argument set" },
] as const;
export const SESSION_POLICY_OPTIONS = [
  { value: 0, label: "Continue one conversation per matter" },
  { value: 1, label: "Start a new conversation each round" },
] as const;
export const ROUND_SUMMARY_OPTIONS = [
  { value: 0, label: "No summaries" },
  { value: 1, label: "Only for rounds with new questions or notices" },
  { value: 2, label: "After every round" },
] as const;

export function ruleState(rule: TaskPilotRuleSummary): { tone: StatusTone; label: string } {
  if (rule.deletedAt) return { tone: "muted", label: "Deleted" };
  if (rule.paused) return { tone: "muted", label: "Paused" };
  if (!rule.enabled) return { tone: "muted", label: "Off" };
  return { tone: "success", label: "Active" };
}

export function enumLabel(value: number | null, labels: readonly string[]): string {
  if (value === null) return "—";
  return labels[value] ?? `Unknown (${value})`;
}

export function plural(count: number, singular: string, pluralForm = `${singular}s`): string {
  return `${count} ${count === 1 ? singular : pluralForm}`;
}

/** PR 交付主流程的阶段。The stages on the main pull request delivery path. */
export const DELIVERY_STAGES = [
  { id: "Preflight", label: "Check PR" },
  { id: "ReadConfig", label: "Read config" },
  { id: "Sync", label: "Sync branch" },
  { id: "Snapshot", label: "Snapshot" },
  { id: "Review", label: "Review" },
  { id: "CheckWait", label: "Wait for checks" },
  { id: "PreMergeVerify", label: "Verify" },
  { id: "Merge", label: "Merge" },
  { id: "ShipWait", label: "Wait for ship" },
  { id: "HealthVerify", label: "Verify health" },
  { id: "Finalize", label: "Clean up" },
  { id: "Done", label: "Done" },
] as const;

export type DeliveryProgress = {
  /** 已到达的主流程阶段下标，-1 表示不标进度。Index of the reached main stage; -1 shows no progress. */
  reached: number;
  label: string;
  tone: "success" | "warning" | "danger" | "neutral";
};

export function deliveryProgress(stage: string): DeliveryProgress {
  const reviewIndex = DELIVERY_STAGES.findIndex((item) => item.id === "Review");
  if (stage === "ReviewOnlyDone")
    return { reached: reviewIndex, label: "Review finished", tone: "success" };
  if (stage === "FindingsReported")
    return { reached: reviewIndex, label: "Review found problems", tone: "warning" };
  if (stage === "Failed") return { reached: -1, label: "Failed", tone: "danger" };
  const index = DELIVERY_STAGES.findIndex((item) => item.id === stage);
  if (index < 0) return { reached: -1, label: stage, tone: "neutral" };
  return {
    reached: index,
    label: DELIVERY_STAGES[index]!.label,
    tone: stage === "Done" ? "success" : "neutral",
  };
}
