import assert from "node:assert/strict";
import { test } from "node:test";

import { RULE_KIND } from "./labels";
import {
  EMPTY_RULE_FORM,
  exactEventTypes,
  formFromRule,
  requestFromRuleForm,
  validateRuleForm,
  type RuleFormState,
} from "./rule-form-model";
import type { TaskPilotRuleDetails } from "./types";

const RULE_ID = "019a4c17-5f00-7a80-8b3d-2b732f48a201";
const SOURCE_ID = "019a4c17-5f00-7a80-8b3d-2b732f48a202";
const TARGET_ID = "019a4c17-5f00-7a80-8b3d-2b732f48a203";
const PROJECT_ID = "019a4c17-5f00-7a80-8b3d-2b732f48a204";
const CONNECTION_ID = "019a4c17-5f00-7a80-8b3d-2b732f48a205";

function agentDetails(): TaskPilotRuleDetails {
  return {
    rule: {
      id: RULE_ID,
      name: "Issue triage",
      kind: RULE_KIND.agent,
      enabled: true,
      paused: false,
      deletedAt: null,
      version: 3,
      subscriptionId: null,
      subscriptionPending: false,
      subscriptionError: null,
    },
    sourceIds: [SOURCE_ID],
    eventTypes: ["github.issue.opened", "github.issue.*"],
    condition: { "==": [{ var: "data.action" }, "opened"] },
    matterKey: { var: "data.issue.number" },
    targetKind: 0,
    targetId: TARGET_ID,
    projectId: PROJECT_ID,
    instructions: "Triage the issue.",
    skill: null,
    dataScope: {
      eventPaths: { "github.issue.opened": ["$.issue.title", "$['issue']['body','user']"] },
      maximumBytes: 32000,
    },
    permissionMode: 1,
    askFirst: ["run_shell"],
    groupKey: `rule:${RULE_ID}`,
    maxConcurrency: 2,
    sessionPolicy: 1,
    channels: ["desktop"],
    notifyPolicy: 2,
    emitTypes: ["taskpilot.issue.triaged"],
    retry: {
      delayMinutes: [1, 5],
      maximumDelayMinutes: 30,
      notificationThreshold: 2,
      stopThreshold: 4,
    },
    delivery: null,
  };
}

function validForm(change: Partial<RuleFormState> = {}): RuleFormState {
  return {
    ...EMPTY_RULE_FORM,
    name: "Issue triage",
    eventTypes: "github.issue.opened",
    targetId: TARGET_ID,
    projectId: PROJECT_ID,
    ...change,
  };
}

test("formFromRule_AgentRule_RoundTripsToTheSameRequest", () => {
  const details = agentDetails();
  const form = formFromRule(details);

  assert.equal(form.groupKey, "");
  assert.equal(
    form.dataScopePaths["github.issue.opened"],
    "$.issue.title\n$['issue']['body','user']",
  );
  assert.deepEqual(validateRuleForm(form), {});
  assert.deepEqual(requestFromRuleForm(form, details), {
    id: RULE_ID,
    version: 3,
    name: "Issue triage",
    kind: RULE_KIND.agent,
    enabled: true,
    sourceIds: [SOURCE_ID],
    eventTypes: ["github.issue.opened", "github.issue.*"],
    condition: details.condition,
    matterKey: details.matterKey,
    targetKind: 0,
    targetId: TARGET_ID,
    projectId: PROJECT_ID,
    instructions: "Triage the issue.",
    skill: null,
    dataScope: details.dataScope,
    permissionMode: 1,
    askFirst: ["run_shell"],
    groupKey: null,
    maxConcurrency: 2,
    sessionPolicy: 1,
    channels: ["desktop"],
    notifyPolicy: 2,
    emitTypes: ["taskpilot.issue.triaged"],
    retry: details.retry,
    delivery: null,
  });
});

test("formFromRule_CustomGroupKey_KeepsTheGroupKey", () => {
  const details = { ...agentDetails(), groupKey: "github" };

  assert.equal(formFromRule(details).groupKey, "github");
  assert.equal(requestFromRuleForm(formFromRule(details), details).groupKey, "github");
});

test("requestFromRuleForm_DataScopePaths_KeepOnlyListedExactTypesWithPaths", () => {
  const form = validForm({
    eventTypes: "github.issue.opened\ngithub.pull_request.*",
    dataScopePaths: {
      "github.issue.opened": "$.issue.title\n\n",
      "github.issue.closed": "$.issue.state",
    },
  });

  assert.deepEqual(exactEventTypes(form.eventTypes), ["github.issue.opened"]);
  assert.deepEqual(requestFromRuleForm(form, null).dataScope, {
    eventPaths: { "github.issue.opened": ["$.issue.title"] },
    maximumBytes: 16000,
  });
});

test("requestFromRuleForm_DeliveryRule_WritesDeliveryConfigAndClearsAgentOnlyFields", () => {
  const form = validForm({
    kind: RULE_KIND.delivery,
    eventTypes: "",
    askFirst: "run_shell",
    emitTypes: "taskpilot.issue.triaged",
    dataScopePaths: { "github.issue.opened": "$.issue.title" },
    deliveryConnectionId: CONNECTION_ID,
    deliveryRepository: " acme/app ",
    deliveryCheckIntervalSeconds: "120",
  });

  assert.deepEqual(validateRuleForm(form), {});
  const request = requestFromRuleForm(form, null);
  assert.deepEqual(request.delivery, {
    connectionId: CONNECTION_ID,
    repository: "acme/app",
    checkIntervalSeconds: 120,
  });
  assert.deepEqual(request.askFirst, []);
  assert.deepEqual(request.emitTypes, []);
  assert.deepEqual(request.dataScope, { eventPaths: {}, maximumBytes: 16000 });
});

test("formFromRule_DeliveryRule_ReadsDeliveryConfig", () => {
  const details: TaskPilotRuleDetails = {
    ...agentDetails(),
    rule: { ...agentDetails().rule, kind: RULE_KIND.delivery },
    delivery: { connectionId: CONNECTION_ID, repository: "acme/app", checkIntervalSeconds: 90 },
  };

  const form = formFromRule(details);

  assert.equal(form.deliveryConnectionId, CONNECTION_ID);
  assert.equal(form.deliveryRepository, "acme/app");
  assert.equal(form.deliveryCheckIntervalSeconds, "90");
});

test("validateRuleForm_EmptyAgentRule_ReportsRequiredFields", () => {
  assert.deepEqual(Object.keys(validateRuleForm(EMPTY_RULE_FORM)).sort(), [
    "eventTypes",
    "name",
    "projectId",
    "targetId",
  ]);
});

test("validateRuleForm_InvalidValues_ReportsEachField", () => {
  const errors = validateRuleForm(
    validForm({
      sourceIds: "events-1",
      eventTypes: "github.*.opened",
      condition: "{",
      matterKey: "{ var: 1 }",
      maxConcurrency: "65",
      dataScopeMaximumBytes: "0",
      dataScopePaths: { "github.*.opened": "issue.title" },
      emitTypes: "taskpilot.round.retry",
      retryDelayMinutes: "2, 0",
      retryMaximumDelayMinutes: "61",
      retryNotificationThreshold: "4",
      retryStopThreshold: "3",
    }),
  );

  assert.deepEqual(Object.keys(errors).sort(), [
    "condition",
    "dataScopeMaximumBytes",
    "emitTypes",
    "eventTypes",
    "matterKey",
    "maxConcurrency",
    "retryDelayMinutes",
    "retryMaximumDelayMinutes",
    "retryStopThreshold",
    "sourceIds",
  ]);
  assert.match(errors.emitTypes!, /used by TaskPilot itself/u);
});

test("validateRuleForm_InvalidJsonPathAndEmitPrefix_ReportsThem", () => {
  const errors = validateRuleForm(
    validForm({
      dataScopePaths: { "github.issue.opened": "$.issue.title\nissue.body" },
      emitTypes: "github.issue.triaged",
    }),
  );

  assert.match(errors["dataScopePaths:github.issue.opened"]!, /issue\.body/u);
  assert.match(errors.emitTypes!, /must start with taskpilot\./u);
});

test("validateRuleForm_DeliveryRule_ChecksDeliveryFieldsOnly", () => {
  const errors = validateRuleForm(
    validForm({
      kind: RULE_KIND.delivery,
      eventTypes: "",
      emitTypes: "invalid",
      dataScopeMaximumBytes: "0",
      deliveryConnectionId: "github",
      deliveryRepository: "acme/app/extra",
      deliveryCheckIntervalSeconds: "5",
    }),
  );

  assert.deepEqual(Object.keys(errors).sort(), [
    "deliveryCheckIntervalSeconds",
    "deliveryConnectionId",
    "deliveryRepository",
  ]);
});
