import { RULE_KIND, TARGET_KIND } from "./labels";
import type {
  JsonValue,
  TaskPilotDataScope,
  TaskPilotRetryPolicy,
  TaskPilotRuleDetails,
  TaskPilotRuleWriteRequest,
} from "./types";

export type RuleFormState = {
  name: string;
  kind: number;
  enabled: boolean;
  sourceIds: string;
  eventTypes: string;
  condition: string;
  matterKey: string;
  targetKind: number;
  targetId: string;
  projectId: string;
  instructions: string;
  skill: string;
  permissionMode: number;
  askFirst: string;
  dataScopeMaximumBytes: string;
  /** 事件类型到 JSONPath 列表（每行一个）。Event type to JSONPath list, one per line. */
  dataScopePaths: Record<string, string>;
  groupKey: string;
  maxConcurrency: string;
  sessionPolicy: number;
  channels: string;
  notifyPolicy: number;
  emitTypes: string;
  retryDelayMinutes: string;
  retryMaximumDelayMinutes: string;
  retryNotificationThreshold: string;
  retryStopThreshold: string;
  deliveryConnectionId: string;
  deliveryRepository: string;
  deliveryCheckIntervalSeconds: string;
};

/** 字段名到错误文字；资料范围的键为 `dataScopePaths:<事件类型>`。Field to error; data scope keys are `dataScopePaths:<type>`. */
export type RuleFormErrors = Record<string, string>;

const DEFAULT_DATA_SCOPE: TaskPilotDataScope = { eventPaths: {}, maximumBytes: 16000 };
const DEFAULT_RETRY: TaskPilotRetryPolicy = {
  delayMinutes: [2, 4, 8, 16, 32],
  maximumDelayMinutes: 60,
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
  sourceIds: "",
  eventTypes: "",
  condition: "",
  matterKey: "",
  targetKind: TARGET_KIND.agent,
  targetId: "",
  projectId: "",
  instructions: "",
  skill: "",
  permissionMode: 0,
  askFirst: "",
  dataScopeMaximumBytes: String(DEFAULT_DATA_SCOPE.maximumBytes),
  dataScopePaths: {},
  groupKey: "",
  maxConcurrency: "1",
  sessionPolicy: 0,
  channels: "",
  notifyPolicy: 1,
  emitTypes: "",
  retryDelayMinutes: DEFAULT_RETRY.delayMinutes.join(", "),
  retryMaximumDelayMinutes: String(DEFAULT_RETRY.maximumDelayMinutes),
  retryNotificationThreshold: String(DEFAULT_RETRY.notificationThreshold),
  retryStopThreshold: String(DEFAULT_RETRY.stopThreshold),
  deliveryConnectionId: "",
  deliveryRepository: "",
  deliveryCheckIntervalSeconds: String(DEFAULT_CHECK_INTERVAL_SECONDS),
};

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
  return {
    name: details.rule.name,
    kind: details.rule.kind,
    enabled: details.rule.enabled,
    sourceIds: details.sourceIds.join(", "),
    eventTypes: details.eventTypes.join("\n"),
    condition: jsonText(details.condition),
    matterKey: jsonText(details.matterKey),
    targetKind: details.targetKind,
    targetId: details.targetId ?? "",
    projectId: details.projectId,
    instructions: details.instructions,
    skill: details.skill ?? "",
    permissionMode: details.permissionMode,
    askFirst: details.askFirst.join("\n"),
    dataScopeMaximumBytes: String(details.dataScope.maximumBytes),
    dataScopePaths: Object.fromEntries(
      Object.entries(details.dataScope.eventPaths).map(([type, paths]) => [type, paths.join("\n")]),
    ),
    // Server 把空分组保存为 `rule:<id>`，表单中显示为空（使用默认分组）。
    // The Server stores an empty group as `rule:<id>`; the form shows it empty (the default group).
    groupKey: details.groupKey === `rule:${details.rule.id}` ? "" : details.groupKey,
    maxConcurrency: String(details.maxConcurrency),
    sessionPolicy: details.sessionPolicy,
    channels: details.channels.join(", "),
    notifyPolicy: details.notifyPolicy,
    emitTypes: details.emitTypes.join("\n"),
    retryDelayMinutes: details.retry.delayMinutes.join(", "),
    retryMaximumDelayMinutes: String(details.retry.maximumDelayMinutes),
    retryNotificationThreshold: String(details.retry.notificationThreshold),
    retryStopThreshold: String(details.retry.stopThreshold),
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
  if (splitList(form.sourceIds).some((id) => !GUID_PATTERN.test(id)))
    add("sourceIds", "Each source ID must be an ID copied from the Events view.");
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

  if (isAgentRule) {
    add("dataScopeMaximumBytes", rangeError(form.dataScopeMaximumBytes, 1, 1_000_000));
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

  const delays = splitList(form.retryDelayMinutes).map(wholeNumber);
  if (delays.length === 0 || delays.some((delay) => delay === null || delay <= 0))
    add("retryDelayMinutes", "Enter one or more positive whole numbers, separated by commas.");
  add("retryMaximumDelayMinutes", rangeError(form.retryMaximumDelayMinutes, 1, 60));
  const notifyAfter = wholeNumber(form.retryNotificationThreshold);
  const stopAfter = wholeNumber(form.retryStopThreshold);
  if (notifyAfter === null || notifyAfter < 1)
    add("retryNotificationThreshold", "Enter a whole number of 1 or more.");
  if (stopAfter === null || (notifyAfter !== null && stopAfter < notifyAfter))
    add("retryStopThreshold", "Must be at least the notification threshold.");

  if (!isAgentRule) {
    if (!GUID_PATTERN.test(form.deliveryConnectionId.trim()))
      add("deliveryConnectionId", "Enter the ID of a GitHub connection.");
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
export function requestFromRuleForm(
  form: RuleFormState,
  details: TaskPilotRuleDetails | null,
): TaskPilotRuleWriteRequest {
  const isAgentRule = form.kind === RULE_KIND.agent;
  const eventPaths: Record<string, string[]> = {};
  if (isAgentRule)
    for (const type of exactEventTypes(form.eventTypes)) {
      const paths = splitLines(form.dataScopePaths[type] ?? "");
      if (paths.length > 0) eventPaths[type] = paths;
    }

  return {
    ...(details ? { id: details.rule.id, version: details.rule.version } : {}),
    name: form.name.trim(),
    kind: form.kind,
    enabled: form.enabled,
    sourceIds: splitList(form.sourceIds),
    eventTypes: splitList(form.eventTypes),
    condition: optionalJson(form.condition),
    matterKey: optionalJson(form.matterKey),
    targetKind: form.targetKind,
    targetId: form.targetId || null,
    projectId: form.projectId,
    instructions: form.instructions,
    skill: form.skill.trim() || null,
    // PR 交付规则不使用资料范围、Ask first 与允许发布的事件类型。
    // Delivery rules do not use the data scope, Ask first, or emitted event types.
    dataScope: {
      eventPaths,
      maximumBytes: isAgentRule
        ? requiredNumber(form.dataScopeMaximumBytes)
        : DEFAULT_DATA_SCOPE.maximumBytes,
    },
    permissionMode: form.permissionMode,
    askFirst: isAgentRule ? splitLines(form.askFirst) : [],
    groupKey: form.groupKey.trim() || null,
    maxConcurrency: requiredNumber(form.maxConcurrency),
    sessionPolicy: form.sessionPolicy,
    channels: splitList(form.channels),
    notifyPolicy: form.notifyPolicy,
    emitTypes: isAgentRule ? splitList(form.emitTypes) : [],
    retry: {
      delayMinutes: splitList(form.retryDelayMinutes).map(requiredNumber),
      maximumDelayMinutes: requiredNumber(form.retryMaximumDelayMinutes),
      notificationThreshold: requiredNumber(form.retryNotificationThreshold),
      stopThreshold: requiredNumber(form.retryStopThreshold),
    },
    delivery: isAgentRule
      ? null
      : {
          connectionId: form.deliveryConnectionId.trim(),
          repository: form.deliveryRepository.trim(),
          checkIntervalSeconds: requiredNumber(form.deliveryCheckIntervalSeconds),
        },
  };
}
