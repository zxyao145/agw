export type ExecutionTraceStatus = "accepted" | "running" | "completed" | "failed" | "interrupted";

export type ExecutionTraceTargetType = "agent" | "agentflow";

export type ExecutionTraceSummary = {
  turnId: string;
  traceId: string;
  projectId: string;
  conversationId: string;
  targetType: ExecutionTraceTargetType;
  targetId: string;
  targetName?: string | null;
  status: ExecutionTraceStatus;
  startedAtUtc: string;
  finishedAtUtc?: string | null;
};

export type PagedExecutionTraceResult = {
  items: ExecutionTraceSummary[];
  total: number;
  pageIndex: number;
  pageSize: number;
};

export type ExecutionTraceTreeNode = {
  key: string;
  parentKey?: string | null;
  kind: string;
  label: string;
  detailKey?: string | null;
  status?: string | null;
  startedAtUtc?: string | null;
  durationMs?: number | null;
  aliases?: string[] | null;
};

export type ExecutionTraceDataState =
  | "available"
  | "partial"
  | "notFound"
  | "notConfigured"
  | "unavailable";

export type ExecutionTraceDetail = {
  summary: ExecutionTraceSummary;
  traceDataState: ExecutionTraceDataState;
  reason?: string | null;
  nodes: ExecutionTraceTreeNode[];
};

export type ExecutionTraceContent = {
  recorded: boolean;
  truncated: boolean;
  value?: string | null;
};

export type ExecutionTraceModelResponse = {
  key: string;
  inputKey: string;
  input: {
    source: string;
    systemInstructions: ExecutionTraceContent;
    systemMessages: ExecutionTraceContent;
    userMessages: ExecutionTraceContent;
  };
  model?: string | null;
  response: ExecutionTraceContent;
};

export type ExecutionTraceToolCall = {
  key: string;
  name: string;
  status: string;
  durationMs?: number | null;
  callId?: string | null;
  arguments: ExecutionTraceContent;
  response: ExecutionTraceContent;
  outcome?: string | null;
  errorCode?: string | null;
  errorDescription?: string | null;
};

export type ExecutionTraceNodeDetail = {
  node: ExecutionTraceTreeNode;
  modelResponses: ExecutionTraceModelResponse[];
  toolCalls: ExecutionTraceToolCall[];
  truncated: boolean;
};
