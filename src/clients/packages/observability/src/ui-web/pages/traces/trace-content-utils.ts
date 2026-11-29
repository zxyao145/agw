import type { ExecutionTraceContent } from "./execution-trace-types";

export type TraceContentView = {
  state: "missing" | "empty" | "value";
  values: string[];
  truncated: boolean;
};

export function getTraceContentView(
  content: ExecutionTraceContent,
  emptyLabel: string,
  nullAsValue = false,
  messageArray = false,
  missingLabel = "Content not recorded",
): TraceContentView {
  if (!content.recorded) {
    return { state: "missing", values: [missingLabel], truncated: content.truncated };
  }

  if (content.value === null || content.value === undefined) {
    return {
      state: "empty",
      values: [nullAsValue ? "null" : emptyLabel],
      truncated: content.truncated,
    };
  }

  if (content.value === "") {
    return { state: "value", values: ['""'], truncated: content.truncated };
  }

  try {
    const parsed: unknown = JSON.parse(content.value);
    if (Array.isArray(parsed)) {
      if (!messageArray) {
        return {
          state: "value",
          values: [JSON.stringify(parsed, null, 2)],
          truncated: content.truncated,
        };
      }

      const messages = parsed
        .map(formatMessage)
        .filter((message): message is string => message !== undefined);
      return {
        state: "value",
        values: messages.length === 0 ? [emptyLabel] : messages,
        truncated: content.truncated,
      };
    }
    if (parsed === null && !nullAsValue) {
      return { state: "empty", values: [emptyLabel], truncated: content.truncated };
    }
    if (typeof parsed === "string") {
      return {
        state: "value",
        values: [parsed === "" ? '""' : parsed],
        truncated: content.truncated,
      };
    }
    return {
      state: "value",
      values: [JSON.stringify(parsed, null, 2)],
      truncated: content.truncated,
    };
  } catch {
    return { state: "value", values: [content.value], truncated: content.truncated };
  }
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
