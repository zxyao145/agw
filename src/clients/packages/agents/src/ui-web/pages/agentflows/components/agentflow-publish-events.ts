import type { JsonValue } from "@agw/api";
import type { AgentflowNode } from "../../../../types/agentflow";

export const PUBLISH_EVENTS_FIELDS = [
  { name: "type", label: "Event type", valueKind: "text", required: true },
  { name: "scope", label: "Scope", valueKind: "text", required: false },
  { name: "subject", label: "Subject", valueKind: "text", required: false },
  { name: "tags", label: "Tags", valueKind: "string-array", required: false },
  { name: "summary", label: "Summary", valueKind: "text", required: false },
  { name: "link", label: "Link", valueKind: "text", required: false },
  { name: "data", label: "Data", valueKind: "json", required: false },
] as const;

export type PublishEventsField = (typeof PUBLISH_EVENTS_FIELDS)[number]["name"];
export type PublishEventsFieldMode = "fixed" | "generated" | "omitted";

export type PublishEventsFixedFields = NonNullable<
  Extract<AgentflowNode, { kind: "publishEvents" }>["fixedFields"]
>;
export type PublishEventsFixedValues = Required<PublishEventsFixedFields>;

export type PublishEventsConfig = {
  fixedFields: PublishEventsFixedFields;
  generatedFields: string[];
  modelProviderId?: string | null;
  instructions?: string | null;
};

export function createPublishEventsConfig(): PublishEventsConfig {
  return {
    fixedFields: { type: "" },
    generatedFields: [],
  };
}

export function getPublishEventsFieldMode(
  config: PublishEventsConfig,
  field: PublishEventsField,
): PublishEventsFieldMode {
  if (config.generatedFields.includes(field)) return "generated";
  if (field === "data") return config.fixedFields.data !== undefined ? "fixed" : "omitted";
  if (config.fixedFields[field] != null || field === "type") return "fixed";
  return "omitted";
}

export function setPublishEventsFieldMode(
  config: PublishEventsConfig,
  field: PublishEventsField,
  mode: PublishEventsFieldMode,
): PublishEventsConfig {
  if (field === "type" && mode === "omitted") return config;

  const fixedFields = { ...config.fixedFields };
  delete fixedFields[field];
  const generatedFields = config.generatedFields.filter((item) => item !== field);

  if (mode === "fixed") Object.assign(fixedFields, { [field]: getDefaultFixedValue(field) });
  if (mode === "generated") generatedFields.push(field);

  const next: PublishEventsConfig = { ...config, fixedFields, generatedFields };
  if (generatedFields.length === 0) {
    next.modelProviderId = null;
    next.instructions = null;
  }
  return next;
}

export function setPublishEventsFixedValue<K extends PublishEventsField>(
  config: PublishEventsConfig,
  field: K,
  value: PublishEventsFixedValues[K],
): PublishEventsConfig {
  return { ...config, fixedFields: { ...config.fixedFields, [field]: value } };
}

export function getPublishEventsFixedValue<K extends PublishEventsField>(
  config: PublishEventsConfig,
  field: K,
): PublishEventsFixedValues[K] {
  if (Object.hasOwn(config.fixedFields, field))
    return config.fixedFields[field] as PublishEventsFixedValues[K];
  return getDefaultFixedValue(field);
}

export function tryParsePublishEventsJson(text: string): JsonValue | undefined {
  try {
    return JSON.parse(text) as JsonValue;
  } catch (error) {
    if (error instanceof SyntaxError) return undefined;
    throw error;
  }
}

export function isPublishEventsStringArray(value: JsonValue | undefined): value is string[] {
  return Array.isArray(value) && value.every((item) => typeof item === "string");
}

function getDefaultFixedValue<K extends PublishEventsField>(field: K): PublishEventsFixedValues[K] {
  switch (field) {
    case "tags":
      return [] as PublishEventsFixedValues[K];
    case "data":
      return {} as PublishEventsFixedValues[K];
    default:
      return "" as PublishEventsFixedValues[K];
  }
}
