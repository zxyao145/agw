import type { ContextTarget } from "@agw/extension-sdk";

import { RULE_KIND, TARGET_KIND } from "./labels";
import type {
  JsonValue,
  TaskPilotRetryPolicy,
  TaskPilotRuleDetails,
  TaskPilotRuleWriteRequest,
} from "./types";

export type RuleFormState = {
  editing?: { id: string; version: number };
  name: string;
  kind: number;
  enabled: boolean;
  sourceIds: string[];
  eventTypes: string;
  condition: string;
  matterKey: string;
  targetKind: number;
  targetId: string;
  projectId: string;
  instructions: string;
  permissionMode: number;
  unattended: boolean;
  /** 事件类型到 JSONPath 列表（每行一个）。Event type to JSONPath list, one per line. */
  dataScopePaths: Record<string, string>;
  shareConcurrency: boolean;
  groupKey: string;
  maxConcurrency: string;
  sessionPolicy: number;
  notifyPolicy: number;
  emitTypes: string;
  customRetry: boolean;
  retryDelayMinutes: string;
  retryNotificationThreshold: string;
  retryStopThreshold: string;
  deliveryConnectionId: string;
  deliveryRepository: string;
  deliveryCheckIntervalSeconds: string;
};

/** 字段名到错误文字；资料范围的键为 `dataScopePaths:<事件类型>`。Field to error; data scope keys are `dataScopePaths:<type>`. */
export type RuleFormErrors = Record<string, string>;

const DEFAULT_RETRY: TaskPilotRetryPolicy = {
  delayMinutes: [2, 4, 8, 16, 32],
  notificationThreshold: 3,
  stopThreshold: 5,
};
const DEFAULT_CHECK_INTERVAL_SECONDS = 60;

// 由 TaskPilot 自己发布的系统事件，规则不能声明。System events published by TaskPilot itself; rules cannot declare them.
const SYSTEM_EVENT_TYPES = new Set([
  "taskpilot.review.due",
  "taskpilot.round.retry",
  "taskpilot.delivery.tick",
]);
const GUID_PATTERN = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/iu;
const WHOLE_NUMBER_PATTERN = /^\d+$/u;

export const EMPTY_RULE_FORM: RuleFormState = {
  name: "",
  kind: RULE_KIND.agent,
  enabled: true,
  sourceIds: [],
  eventTypes: "",
  condition: "",
  matterKey: "",
  targetKind: TARGET_KIND.agent,
  targetId: "",
  projectId: "",
  instructions: "",
  permissionMode: 0,
  unattended: true,
  dataScopePaths: {},
  shareConcurrency: false,
  groupKey: "",
  maxConcurrency: "1",
  sessionPolicy: 0,
  notifyPolicy: 1,
  emitTypes: "",
  customRetry: false,
  retryDelayMinutes: DEFAULT_RETRY.delayMinutes.join(", "),
  retryNotificationThreshold: String(DEFAULT_RETRY.notificationThreshold),
  retryStopThreshold: String(DEFAULT_RETRY.stopThreshold),
  deliveryConnectionId: "",
  deliveryRepository: "",
  deliveryCheckIntervalSeconds: String(DEFAULT_CHECK_INTERVAL_SECONDS),
};

export function targetOptions(targets: ContextTarget[]) {
  return targets.map((target) => ({
    value: `${TARGET_KIND[target.type]}:${target.id}`,
    title: target.displayName || target.name,
    group: target.type === "agent" ? "Agents" : "Agentflows",
    keywords: [target.name],
    targetKind: TARGET_KIND[target.type],
    targetId: target.id,
  }));
}

/** 逗号或换行分隔的列表。A comma or newline separated list. */
export function splitList(value: string): string[] {
  return value
    .split(/[\n,]/u)
    .map((item) => item.trim())
    .filter(Boolean);
}

/** 每行一项；JSONPath 中可以有逗号。One item per line; JSONPath may contain commas. */
export function splitLines(value: string): string[] {
  return value
    .split("\n")
    .map((item) => item.trim())
    .filter(Boolean);
}

/** 不含通配的事件类型，资料范围按这些类型配置。Exact event types; the data scope is set per type. */
export function exactEventTypes(eventTypes: string): string[] {
  return [...new Set(splitList(eventTypes).filter((type) => !type.includes("*")))];
}

function jsonText(value: JsonValue | null): string {
  return value === null ? "" : JSON.stringify(value, null, 2);
}

function readDelivery(delivery: JsonValue | null): {
  connectionId: string;
  repository: string;
  checkIntervalSeconds: string;
} {
  const config =
    delivery !== null && typeof delivery === "object" && !Array.isArray(delivery) ? delivery : {};
  const text = (value: JsonValue | undefined) =>
    typeof value === "string" || typeof value === "number" ? String(value) : "";
  return {
    connectionId: text(config.connectionId),
    repository: text(config.repository),
    checkIntervalSeconds:
      text(config.checkIntervalSeconds) || String(DEFAULT_CHECK_INTERVAL_SECONDS),
  };
}

export function formFromRule(details: TaskPilotRuleDetails): RuleFormState {
  const delivery = readDelivery(details.delivery);
  const groupKey = details.groupKey === `rule:${details.rule.id}` ? "" : details.groupKey;
  const retry = details.retry;
  return {
    editing: { id: details.rule.id, version: details.rule.version },
    name: details.rule.name,
    kind: details.rule.kind,
    enabled: details.rule.enabled,
    sourceIds: details.sourceIds,
    eventTypes: details.eventTypes.join("\n"),
    condition: jsonText(details.condition),
    matterKey: jsonText(details.matterKey),
    targetKind: details.targetKind,
    targetId: details.targetId ?? "",
    projectId: details.projectId,
    instructions: details.instructions,
    permissionMode: details.permissionMode,
    unattended: details.unattended ?? true,
    dataScopePaths: Object.fromEntries(
      Object.entries(details.dataScope.eventPaths).map(([type, paths]) => [type, paths.join("\n")]),
    ),
    shareConcurrency: Boolean(groupKey),
    groupKey,
    maxConcurrency: String(details.maxConcurrency),
    sessionPolicy: details.sessionPolicy,
    notifyPolicy: details.notifyPolicy,
    emitTypes: details.emitTypes.join("\n"),
    customRetry:
      retry.delayMinutes.join(",") !== DEFAULT_RETRY.delayMinutes.join(",") ||
      retry.notificationThreshold !== DEFAULT_RETRY.notificationThreshold ||
      retry.stopThreshold !== DEFAULT_RETRY.stopThreshold,
    retryDelayMinutes: retry.delayMinutes.join(", "),
    retryNotificationThreshold: String(retry.notificationThreshold),
    retryStopThreshold: String(retry.stopThreshold),
    deliveryConnectionId: delivery.connectionId,
    deliveryRepository: delivery.repository,
    deliveryCheckIntervalSeconds: delivery.checkIntervalSeconds,
  };
}

function wholeNumber(value: string): number | null {
  const trimmed = value.trim();
  return WHOLE_NUMBER_PATTERN.test(trimmed) ? Number(trimmed) : null;
}

function isJson(value: string): boolean {
  if (!value.trim()) return true;
  try {
    JSON.parse(value);
    return true;
  } catch {
    return false;
  }
}

function isEventTypePattern(pattern: string): boolean {
  if (/\s/u.test(pattern)) return false;
  if (!pattern.includes("*")) return true;
  const prefix = pattern.slice(0, -1);
  return pattern.length > 2 && pattern.endsWith(".*") && !prefix.includes("*");
}

function rangeError(value: string, minimum: number, maximum: number): string | null {
  const number = wholeNumber(value);
  return number === null || number < minimum || number > maximum
    ? `Enter a whole number from ${minimum.toLocaleString("en-US")} to ${maximum.toLocaleString("en-US")}.`
    : null;
}

/** 与 Server 的规则校验一致的字段检查。Field checks matching the Server rule validation. */
export function validateRuleForm(form: RuleFormState): RuleFormErrors {
  const errors: RuleFormErrors = {};
  const add = (field: string, message: string | null) => {
    if (message && !errors[field]) errors[field] = message;
  };
  const isAgentRule = form.kind === RULE_KIND.agent;

  if (!form.name.trim()) add("name", "Enter a name.");
  if (form.sourceIds.some((id) => !GUID_PATTERN.test(id)))
    add("sourceIds", "Choose valid event sources.");
  const eventTypes = splitList(form.eventTypes);
  if (isAgentRule && eventTypes.length === 0) add("eventTypes", "Enter at least one event type.");
  const invalidType = eventTypes.find((type) => !isEventTypePattern(type));
  if (invalidType)
    add(
      "eventTypes",
      `“${invalidType}” is not valid. A wildcard may only end a type, as in github.issue.*.`,
    );
  if (!isJson(form.condition)) add("condition", "Enter valid JSON, or leave it empty.");
  if (!isJson(form.matterKey)) add("matterKey", "Enter valid JSON, or leave it empty.");
  if (!form.targetId)
    add("targetId", isAgentRule ? "Choose who does the work." : "Choose a reviewer.");
  if (!form.projectId) add("projectId", "Choose a Project.");
  add("maxConcurrency", rangeError(form.maxConcurrency, 1, 64));
  if (form.shareConcurrency && !form.groupKey.trim()) add("groupKey", "Enter a group name.");
  if (form.shareConcurrency && form.groupKey.trim().length > 200)
    add("groupKey", "Use at most 200 characters for the group name.");

  if (isAgentRule) {
    for (const type of exactEventTypes(form.eventTypes)) {
      const invalidPath = splitLines(form.dataScopePaths[type] ?? "").find(
        (path) => !path.startsWith("$"),
      );
      if (invalidPath)
        add(`dataScopePaths:${type}`, `“${invalidPath}” is not a JSONPath. Paths start with $.`);
    }
    const invalidEmit = splitList(form.emitTypes).find(
      (type) =>
        !type.startsWith("taskpilot.") || type.includes("*") || SYSTEM_EVENT_TYPES.has(type),
    );
    if (invalidEmit)
      add(
        "emitTypes",
        SYSTEM_EVENT_TYPES.has(invalidEmit)
          ? `“${invalidEmit}” is used by TaskPilot itself.`
          : `“${invalidEmit}” must start with taskpilot. and cannot contain *.`,
      );
  }

  if (form.customRetry) {
    const delays = splitList(form.retryDelayMinutes).map(wholeNumber);
    if (delays.length === 0 || delays.some((delay) => delay === null || delay < 1 || delay > 60))
      add("retryDelayMinutes", "Enter whole numbers from 1 to 60, separated by commas.");
    const notifyAfter = wholeNumber(form.retryNotificationThreshold);
    const stopAfter = wholeNumber(form.retryStopThreshold);
    if (notifyAfter === null || notifyAfter < 1)
      add("retryNotificationThreshold", "Enter a whole number of 1 or more.");
    if (stopAfter === null || (notifyAfter !== null && stopAfter < notifyAfter))
      add("retryStopThreshold", "Must be at least the notification threshold.");
  }

  if (!isAgentRule) {
    if (!GUID_PATTERN.test(form.deliveryConnectionId.trim()))
      add("deliveryConnectionId", "Choose a GitHub connection.");
    const parts = form.deliveryRepository.trim().split("/");
    if (parts.length !== 2 || parts.some((part) => !part.trim() || part === "." || part === ".."))
      add("deliveryRepository", "Enter the repository as owner/name.");
    add("deliveryCheckIntervalSeconds", rangeError(form.deliveryCheckIntervalSeconds, 10, 86400));
  }
  return errors;
}

function requiredNumber(value: string): number {
  const number = wholeNumber(value);
  if (number === null) throw new Error(`“${value}” is not a whole number.`);
  return number;
}

function optionalJson(value: string): JsonValue | null {
  return value.trim() ? (JSON.parse(value) as JsonValue) : null;
}

/** 由已通过校验的表单生成请求。Builds the request from a form that passed validation. */
export function requestFromRuleForm(form: RuleFormState): TaskPilotRuleWriteRequest {
  const isAgentRule = form.kind === RULE_KIND.agent;
  const eventPaths: Record<string, string[]> = {};
  if (isAgentRule)
    for (const type of exactEventTypes(form.eventTypes)) {
      const paths = splitLines(form.dataScopePaths[type] ?? "");
      if (paths.length > 0) eventPaths[type] = paths;
    }

  return {
    ...form.editing,
    name: form.name.trim(),
    kind: form.kind,
    enabled: form.enabled,
    sourceIds: form.sourceIds,
    eventTypes: splitList(form.eventTypes),
    condition: optionalJson(form.condition),
    matterKey: optionalJson(form.matterKey),
    targetKind: form.targetKind,
    targetId: form.targetId || null,
    projectId: form.projectId,
    instructions: form.instructions,
    // PR 交付规则不使用资料范围与允许发布的事件类型。
    // Delivery rules do not use the data scope or emitted event types.
    dataScope: { eventPaths },
    permissionMode: form.permissionMode,
    unattended: !isAgentRule || form.unattended,
    groupKey: form.shareConcurrency ? form.groupKey.trim() : null,
    maxConcurrency: requiredNumber(form.maxConcurrency),
    sessionPolicy: form.sessionPolicy,
    notifyPolicy: form.notifyPolicy,
    emitTypes: isAgentRule ? splitList(form.emitTypes) : [],
    retry: form.customRetry
      ? {
          delayMinutes: splitList(form.retryDelayMinutes).map(requiredNumber),
          notificationThreshold: requiredNumber(form.retryNotificationThreshold),
          stopThreshold: requiredNumber(form.retryStopThreshold),
        }
      : DEFAULT_RETRY,
    delivery: isAgentRule
      ? null
      : {
          connectionId: form.deliveryConnectionId.trim(),
          repository: form.deliveryRepository.trim(),
          checkIntervalSeconds: requiredNumber(form.deliveryCheckIntervalSeconds),
        },
  };
}
