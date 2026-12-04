import type { SearchableSelectOption } from "@agw/components";
import type { AgentReasoningEffort } from "./types";

export const AGENT_REASONING_EFFORT_OPTIONS = [
  { value: "none", title: "None" },
  { value: "low", title: "Low" },
  { value: "medium", title: "Medium" },
  { value: "high", title: "High" },
  { value: "extraHigh", title: "Extra High" },
] satisfies Array<SearchableSelectOption & { value: AgentReasoningEffort }>;

export function toAgentReasoningEffort(value: string): AgentReasoningEffort | null {
  return value === "" ? null : (value as AgentReasoningEffort);
}
