import type { EventSourceOptionResponse } from "@agw/api";

import { MANAGED_BY_USER } from "../managed-record";
import { EVENT_SOURCE_KIND } from "../sources/source-name";

const USER_CUSTOM_SOURCE_NAME = "user.custom";

export function matchesEventTypePattern(pattern: string, type: string): boolean {
  if (pattern === "*") return true;
  if (pattern.endsWith(".*")) return type.startsWith(pattern.slice(0, -1));
  return pattern === type;
}

export function getEventTypeOptions(
  sources: EventSourceOptionResponse[],
  selectedIds: string[],
): string[] {
  const selected = new Set(selectedIds);
  return [
    ...new Set(
      sources.filter((source) => selected.has(source.id)).flatMap((source) => source.eventTypes),
    ),
  ];
}

export function allowsCustomEventTypes(
  sources: EventSourceOptionResponse[],
  selectedIds: string[],
): boolean {
  const selected = new Set(selectedIds);
  return sources.some(
    (source) =>
      selected.has(source.id) &&
      source.kind === EVENT_SOURCE_KIND.publisher &&
      source.managedBy === MANAGED_BY_USER &&
      source.name === USER_CUSTOM_SOURCE_NAME,
  );
}

export function isAllowedEventType(
  type: string,
  options: readonly string[],
  allowCustom = false,
): boolean {
  if (!type || /\s/.test(type)) return false;
  if (options.includes(type)) return true;
  if (type.includes("*")) return false;
  if (options.some((pattern) => matchesEventTypePattern(pattern, type))) return true;
  return allowCustom && !type.startsWith("agw.");
}
