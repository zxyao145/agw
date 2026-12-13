import type { ExecutionTraceContent } from "./execution-trace-types";

export type TraceContentFormat = "text" | "json";

export type TraceContentView = {
  values: string[];
  kind: TraceContentFormat | "placeholder";
  truncated: boolean;
};

type TraceContentOptions = {
  format?: TraceContentFormat;
  modelContent?: "instructions" | "messages";
  nullAsValue?: boolean;
  missingLabel?: string;
};

export function getTraceContentView(
  content: ExecutionTraceContent,
  emptyLabel: string,
  {
    format = "text",
    modelContent,
    nullAsValue = false,
    missingLabel = "Content not recorded",
  }: TraceContentOptions = {},
): TraceContentView {
  const view = (values: string[], kind: TraceContentView["kind"]): TraceContentView => ({
    values,
    kind,
    truncated: content.truncated,
  });

  if (!content.recorded) return view([missingLabel], "placeholder");

  const raw = content.value;
  if (raw == null) {
    return nullAsValue ? view(["null"], "json") : view([emptyLabel], "placeholder");
  }
  if (raw === "") return view(['""'], format);

  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch {
    return view([format === "json" && !content.truncated ? JSON.stringify(raw) : raw], format);
  }

  if (format === "json") return view([raw], "json");
  if (parsed === null && !nullAsValue) return view([emptyLabel], "placeholder");
  if (typeof parsed === "string") return view([parsed || '""'], "text");

  if (modelContent === "instructions") {
    const instructions = getTraceMessageText(parsed);
    if (instructions !== undefined) return view([instructions || '""'], "text");
  }

  if (modelContent && Array.isArray(parsed)) {
    const messages = parsed
      .map(formatMessage)
      .filter((message): message is string => message !== undefined);
    return messages.length > 0 ? view(messages, "text") : view([emptyLabel], "placeholder");
  }

  return view([JSON.stringify(parsed, null, 2)], "json");
}

export function getTraceMessageText(value: unknown): string | undefined {
  if (typeof value === "string") return value;
  if (Array.isArray(value)) {
    const parts = value
      .map(getTraceMessageText)
      .filter((part): part is string => part !== undefined);
    return parts.length > 0 ? parts.join("\n") : undefined;
  }
  if (typeof value !== "object" || value === null) return undefined;

  const record = value as Record<string, unknown>;
  const type = typeof record.type === "string" ? record.type.toLowerCase() : undefined;
  if (type === "blob" || type === "uri" || type === "file") {
    const descriptor = [record.mime_type, record.modality].find(
      (field): field is string => typeof field === "string" && field.length > 0,
    );
    return descriptor ? `[${descriptor} attachment]` : "[attachment]";
  }
  if (typeof record.text === "string") return record.text;

  for (const key of ["parts", "contents", "content"]) {
    if (key in record) return getTraceMessageText(record[key]);
  }

  return undefined;
}

function formatMessage(value: unknown): string | undefined {
  const text = getTraceMessageText(value);
  if (text !== undefined) return text;

  if (typeof value === "object" && value !== null && "role" in value) {
    const role = typeof value.role === "string" ? value.role.toLowerCase() : undefined;
    return role === "user" || role === "system" ? "No text in message" : undefined;
  }
  return JSON.stringify(value, null, 2);
}
