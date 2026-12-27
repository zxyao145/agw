import * as React from "react";
import {
  Button,
  Input,
  RadioGroup,
  RadioGroupItem,
  SearchableSelect,
  Select,
  SelectItem,
  SelectTrigger,
  SelectValue,
  Switch,
  Textarea,
} from "@agw/extension-sdk/ui";
import { ChevronRight, CircleAlert, Pause, Play, Save, Trash2 } from "lucide-react";

import { cx, Field, FormSection, SelectMenu } from "./components";
import {
  PERMISSION_MODE_OPTIONS,
  plural,
  ROUND_SUMMARY_OPTIONS,
  RULE_KIND,
  ruleState,
  SESSION_POLICY_OPTIONS,
} from "./labels";
import {
  EMPTY_RULE_FORM,
  exactEventTypes,
  formFromRule,
  requestFromRuleForm,
  targetOptions,
  validateRuleForm,
  type RuleFormErrors,
  type RuleFormState,
} from "./rule-form-model";
import type { TaskPilotViewContext } from "./taskpilot-app";
import type { TaskPilotRuleDetails, TaskPilotRuleOptions } from "./types";

const FORM_ID = "taskpilot-rule-form";
const INPUT_CLASS = "h-8 text-sm";
const CODE_CLASS = "min-h-20 font-mono text-xs";

type Option = { value: string; label: string };

function SelectField({
  id,
  value,
  options,
  onChange,
}: {
  id: string;
  value: string;
  options: readonly Option[];
  onChange: (value: string) => void;
}) {
  return (
    <Select value={value} onValueChange={onChange}>
      <SelectTrigger id={id} size="sm" className="w-full text-sm">
        <SelectValue />
      </SelectTrigger>
      <SelectMenu>
        {options.map((option) => (
          <SelectItem key={option.value} value={option.value}>
            {option.label}
          </SelectItem>
        ))}
      </SelectMenu>
    </Select>
  );
}

function numberOptions(options: readonly { value: number; label: string }[]): Option[] {
  return options.map((option) => ({ value: String(option.value), label: option.label }));
}

function subscriptionText(details: TaskPilotRuleDetails): string {
  const rule = details.rule;
  if (rule.deletedAt) return "Its matters and history are still available.";
  if (rule.subscriptionError) return "Not receiving events: the event subscription failed.";
  if (rule.subscriptionPending) return "Connecting to the event center…";
  if (rule.subscriptionId) return "Receiving matching events.";
  return "Not connected to the event center yet.";
}

export function RuleEditor({
  view,
  options,
  ruleId,
  onSaved,
  onCancel,
}: {
  view: TaskPilotViewContext;
  options: TaskPilotRuleOptions | null;
  ruleId: string | null;
  onSaved: (id: string) => void;
  onCancel: () => void;
}) {
  const { api, revision, showError } = view;
  const [details, setDetails] = React.useState<TaskPilotRuleDetails | null>(null);
  const [form, setForm] = React.useState<RuleFormState>(EMPTY_RULE_FORM);
  const [errors, setErrors] = React.useState<RuleFormErrors>({});
  const [dirty, setDirty] = React.useState(false);
  const [advancedOpen, setAdvancedOpen] = React.useState(false);
  const dirtyRef = React.useRef(false);

  React.useEffect(() => {
    if (!ruleId) return;
    let mounted = true;
    void api
      .getRule(ruleId)
      .then((next) => {
        if (!mounted) return;
        setDetails(next);
        if (!dirtyRef.current) setForm(formFromRule(next));
      })
      .catch(showError);
    return () => {
      mounted = false;
    };
  }, [api, ruleId, revision, showError]);

  if (ruleId && !details)
    return (
      <p role="status" className="px-4 py-3 text-muted-foreground">
        Loading rule…
      </p>
    );

  const rule = details?.rule ?? null;
  const deleted = Boolean(rule?.deletedAt);
  const conflict = dirty && rule !== null && rule.version !== form.editing?.version;
  const isAgentRule = form.kind === RULE_KIND.agent;
  const errorCount = Object.keys(errors).length;
  const targets = targetOptions(view.targets);
  const sources = Object.entries(options?.eventSources ?? {}).map(([value, title]) => ({
    value,
    title,
  }));
  for (const id of form.sourceIds) {
    if (options && !options.eventSources[id])
      sources.push({ value: id, title: `Unavailable source (${id})` });
  }
  const connections = Object.entries(options?.gitHubConnections ?? {}).map(([value, title]) => ({
    value,
    title,
  }));
  const missingConnection =
    options && form.deliveryConnectionId && !options.gitHubConnections[form.deliveryConnectionId];
  const projectOptions = view.projects.map((project) => ({
    value: project.id,
    title: project.name,
  }));
  const dataScopeTypes = exactEventTypes(form.eventTypes);

  const change = (next: Partial<RuleFormState>) => {
    dirtyRef.current = true;
    setDirty(true);
    setForm((current) => ({ ...current, ...next }));
    const cleared = Object.keys(next);
    if (next.shareConcurrency === false) cleared.push("groupKey");
    if (next.customRetry === false)
      cleared.push("retryDelayMinutes", "retryNotificationThreshold", "retryStopThreshold");
    setErrors((current) =>
      Object.fromEntries(
        Object.entries(current).filter(
          ([field]) =>
            !cleared.includes(field) &&
            !(cleared.includes("dataScopePaths") && field.startsWith("dataScopePaths:")),
        ),
      ),
    );
  };
  const textProps = (field: keyof RuleFormState) => ({
    id: `rule-${field}`,
    value: form[field] as string,
    "aria-invalid": errors[field] ? true : undefined,
    "aria-describedby": errors[field] ? `rule-${field}-error` : undefined,
    onChange: (event: React.ChangeEvent<HTMLInputElement | HTMLTextAreaElement>) =>
      change({ [field]: event.target.value } as Partial<RuleFormState>),
  });

  // 沙箱会在 submit 事件前阻止提交，点击和按 Enter 都会激活提交按钮。
  // The sandbox blocks submission before the submit event. Both clicks and Enter activate the submit button.
  async function save(event: React.MouseEvent<HTMLButtonElement>): Promise<void> {
    event.preventDefault();
    const nextErrors = validateRuleForm(form);
    setErrors(nextErrors);
    if (hasAdvancedError(nextErrors)) setAdvancedOpen(true);
    if (Object.keys(nextErrors).length > 0) return;
    const request = requestFromRuleForm(form);
    const result = details
      ? await view.run("Rule saved", () => api.updateRule(request))
      : await view.run("Rule created", () => api.createRule(request));
    if (!result) return;
    dirtyRef.current = false;
    setDirty(false);
    setDetails(result);
    setForm(formFromRule(result));
    onSaved(result.rule.id);
  }

  async function ruleAction(action: "pause" | "resume" | "delete"): Promise<void> {
    if (!rule) return;
    if (
      action === "delete" &&
      !(await view.confirm(
        `Delete “${rule.name}”? Its running rounds are cancelled. Matters and history stay available.`,
        "Delete rule",
      ))
    )
      return;
    const request = { id: rule.id, version: rule.version };
    const result = await view.run(
      action === "delete" ? "Rule deleted" : action === "pause" ? "Rule paused" : "Rule resumed",
      () =>
        action === "delete"
          ? api.deleteRule(request)
          : action === "pause"
            ? api.pauseRule(request)
            : api.resumeRule(request),
    );
    if (result) setDetails(result);
  }

  async function purgeRule(): Promise<void> {
    if (!rule?.deletedAt) return;
    const confirmed = await view.confirm(
      `Permanently delete “${rule.name}”? This will delete the rule, all its matters and their entire TaskPilot history. This cannot be undone.`,
      "Delete permanently",
    );
    if (confirmed)
      await view.run("Rule permanently deleted", () =>
        api.purgeRule({ id: rule.id, version: rule.version }),
      );
  }

  const state = rule ? ruleState(rule) : null;

  return (
    <div className="flex min-h-0 flex-1 flex-col">
      <div className="flex shrink-0 flex-wrap items-center gap-x-3 gap-y-2 border-b border-border px-4 py-2">
        <div className="grid min-w-0 flex-1 basis-48 gap-0.5">
          <h2 className="truncate text-sm font-semibold">
            {rule ? rule.name : form.name.trim() || "New rule"}
          </h2>
          <p className="truncate text-xs text-muted-foreground">
            {details && state
              ? `${state.label} · ${subscriptionText(details)}`
              : "Fill in the steps below, then create the rule."}
          </p>
        </div>
        <div className="flex flex-wrap items-center gap-1.5">
          {dirty ? <span className="text-xs text-muted-foreground">Unsaved changes</span> : null}
          {deleted ? (
            <Button
              variant="ghost"
              size="sm"
              className="h-7 text-xs text-destructive hover:text-destructive"
              disabled={view.busy}
              onClick={() => void purgeRule()}
            >
              <Trash2 />
              Delete permanently
            </Button>
          ) : rule ? (
            <>
              <Button
                variant="outline"
                size="sm"
                className="h-7 text-xs"
                disabled={view.busy}
                onClick={() => void ruleAction(rule.paused ? "resume" : "pause")}
              >
                {rule.paused ? <Play /> : <Pause />}
                {rule.paused ? "Resume" : "Pause"}
              </Button>
              <Button
                variant="ghost"
                size="sm"
                className="h-7 text-xs text-destructive hover:text-destructive"
                disabled={view.busy}
                onClick={() => void ruleAction("delete")}
              >
                <Trash2 />
                Delete
              </Button>
            </>
          ) : null}
          {!rule ? (
            <Button variant="ghost" size="sm" className="h-7 text-xs" onClick={onCancel}>
              Cancel
            </Button>
          ) : null}
          {!deleted ? (
            <Button
              type="submit"
              form={FORM_ID}
              onClick={(event) => void save(event)}
              size="sm"
              className="h-7 text-xs"
              disabled={view.busy || conflict}
            >
              <Save />
              {rule ? "Save" : "Create rule"}
            </Button>
          ) : null}
        </div>
      </div>
      {conflict && details && !deleted ? (
        <div
          role="alert"
          className="flex items-center gap-2 border-b border-border px-4 py-2 text-xs"
        >
          This rule changed while you were editing. Copy any edits you want to keep before
          reloading.
          <Button
            size="sm"
            variant="outline"
            className="h-7 cursor-pointer text-xs"
            onClick={() => {
              dirtyRef.current = false;
              setDirty(false);
              setErrors({});
              setForm(formFromRule(details));
            }}
          >
            Discard edits and reload
          </Button>
        </div>
      ) : null}
      {rule?.subscriptionError && !deleted ? (
        <p className="flex shrink-0 items-start gap-2 border-b border-border bg-destructive/10 px-4 py-2 text-xs text-destructive">
          <CircleAlert className="mt-px size-3.5 shrink-0" />
          <span className="wrap-anywhere">{rule.subscriptionError}</span>
        </p>
      ) : null}
      {errorCount > 0 ? (
        <p
          role="alert"
          className="flex shrink-0 items-center gap-2 border-b border-border bg-destructive/10 px-4 py-2 text-xs text-destructive"
        >
          <CircleAlert className="size-3.5 shrink-0" />
          Fix {plural(errorCount, "field")} before saving.
        </p>
      ) : null}

      <form id={FORM_ID} noValidate className="relative min-h-0 flex-1 overflow-auto">
        <fieldset disabled={deleted} className="grid max-w-3xl gap-4 px-4 py-4">
          <FormSection title="1. Basics" description="Name the rule and choose what it does.">
            <div className="grid gap-3 sm:grid-cols-[minmax(0,1fr)_auto] sm:items-end">
              <Field id="rule-name" label="Name" error={errors.name}>
                <Input
                  {...textProps("name")}
                  className={INPUT_CLASS}
                  placeholder="Triage new GitHub issues"
                />
              </Field>
              <div className="flex h-8 items-center gap-2">
                <Switch
                  id="rule-enabled"
                  checked={form.enabled}
                  onCheckedChange={(enabled) => change({ enabled })}
                />
                <label htmlFor="rule-enabled" className="text-sm">
                  Rule is on
                </label>
              </div>
            </div>
            <RadioGroup
              value={String(form.kind)}
              onValueChange={(value) => change({ kind: Number(value) })}
              aria-label="Rule type"
              className="grid gap-2 sm:grid-cols-2"
            >
              {[
                {
                  value: RULE_KIND.agent,
                  title: "Agent follow-up",
                  text: "Run an Agent for each matter, answer its questions, and let it follow up later.",
                },
                {
                  value: RULE_KIND.delivery,
                  title: "PR delivery",
                  text: "Review, wait for checks, merge and verify pull requests labelled deliver.",
                },
              ].map((option) => (
                <label
                  key={option.value}
                  htmlFor={`rule-kind-${option.value}`}
                  className={cx(
                    "flex cursor-pointer items-start gap-2.5 rounded-md border px-3 py-2",
                    form.kind === option.value
                      ? "border-foreground/40 bg-muted/50"
                      : "border-border",
                  )}
                >
                  <RadioGroupItem
                    id={`rule-kind-${option.value}`}
                    value={String(option.value)}
                    className="mt-0.5"
                  />
                  <span className="grid gap-0.5">
                    <span className="text-sm font-medium">{option.title}</span>
                    <span className="text-xs text-muted-foreground">{option.text}</span>
                  </span>
                </label>
              ))}
            </RadioGroup>
          </FormSection>

          <FormSection
            title="2. Trigger"
            description="Which events start work. Events come from the sources you add in the Events view."
          >
            <div className="grid gap-3 sm:grid-cols-2">
              <Field
                id="rule-sourceIds"
                label="Event sources"
                error={errors.sourceIds}
                hint="Leave empty to accept matching events from any of your sources."
              >
                <SearchableSelect
                  id="rule-sourceIds"
                  size="sm"
                  multiple
                  value={form.sourceIds}
                  options={sources}
                  selectionText={
                    sources
                      .filter((source) => form.sourceIds.includes(source.value))
                      .map((source) => source.title)
                      .join(", ") || undefined
                  }
                  placeholder={options ? "All event sources" : "Loading sources…"}
                  searchPlaceholder="Search event sources…"
                  disabled={!options}
                  invalid={Boolean(errors.sourceIds)}
                  onValueChange={(sourceIds) => change({ sourceIds })}
                />
              </Field>
              <Field
                id="rule-eventTypes"
                label={isAgentRule ? "Event types" : "Event types (optional)"}
                error={errors.eventTypes}
                hint="One per line. End with .* to match a group, such as github.issue.*."
              >
                <Textarea
                  {...textProps("eventTypes")}
                  rows={3}
                  className={CODE_CLASS}
                  placeholder="github.issue.opened"
                />
              </Field>
            </div>
          </FormSection>

          <FormSection
            title={isAgentRule ? "3. Agent" : "3. Reviewer"}
            description={
              isAgentRule
                ? "Who does the work, and in which Project."
                : "The Agent that reviews each pull request. Reviews run without tools."
            }
          >
            <div className="grid gap-3 sm:grid-cols-2">
              <Field
                id="rule-targetId"
                label={isAgentRule ? "Agent or Agentflow" : "Reviewer"}
                className={isAgentRule ? "sm:col-span-2" : ""}
                error={errors.targetId}
                hint="It must support runs without tools; TaskPilot uses them to fix the result format."
              >
                <SearchableSelect
                  id="rule-targetId"
                  size="sm"
                  clearable={false}
                  value={form.targetId ? `${form.targetKind}:${form.targetId}` : ""}
                  options={targets}
                  placeholder={targets.length > 0 ? "Choose…" : "None available"}
                  searchPlaceholder="Search agents and agentflows…"
                  invalid={Boolean(errors.targetId)}
                  onValueChange={(value) => {
                    const target = targets.find((item) => item.value === value);
                    if (target)
                      change({ targetKind: target.targetKind, targetId: target.targetId });
                  }}
                />
              </Field>
              <Field
                id="rule-projectId"
                label="Project"
                error={errors.projectId}
                hint="The working directory for each run."
              >
                <SearchableSelect
                  id="rule-projectId"
                  size="sm"
                  clearable={false}
                  value={form.projectId}
                  options={projectOptions}
                  placeholder="Choose…"
                  searchPlaceholder="Search projects…"
                  invalid={Boolean(errors.projectId)}
                  onValueChange={(projectId) => change({ projectId })}
                />
              </Field>
              {isAgentRule ? (
                <Field id="rule-permissionMode" label="Tool permissions">
                  <SelectField
                    id="rule-permissionMode"
                    value={String(form.permissionMode)}
                    options={numberOptions(PERMISSION_MODE_OPTIONS)}
                    onChange={(value) => change({ permissionMode: Number(value) })}
                  />
                </Field>
              ) : null}
              {isAgentRule ? (
                <div className="grid gap-1 sm:col-span-2">
                  <div className="flex items-center gap-2">
                    <Switch
                      id="rule-unattended"
                      checked={form.unattended}
                      aria-describedby="rule-unattended-hint"
                      onCheckedChange={(unattended) => change({ unattended })}
                    />
                    <label htmlFor="rule-unattended" className="text-xs font-medium">
                      Run unattended
                    </label>
                  </div>
                  <p id="rule-unattended-hint" className="text-xs text-muted-foreground">
                    {form.unattended
                      ? "Review questions in TaskPilot after each round. Tools that need approval will stop the run."
                      : "The run can pause for questions and approvals. Respond in the project conversation."}
                  </p>
                </div>
              ) : null}
            </div>
          </FormSection>

          <FormSection
            title="4. Instructions"
            description={
              isAgentRule
                ? "What the Agent should do for each matter. Event content is given to it as reference material."
                : "Extra guidance added to every pull request review."
            }
          >
            <Field id="rule-instructions" label="Instructions">
              <Textarea
                {...textProps("instructions")}
                rows={6}
                className="min-h-28 text-sm"
                placeholder={
                  isAgentRule
                    ? "Triage the issue: reproduce it, label it, and ask me before closing it."
                    : "Focus on security and data migrations."
                }
              />
            </Field>
          </FormSection>

          {!isAgentRule ? (
            <FormSection
              title="5. Repository"
              description="TaskPilot reads .agw/delivery.json from the pull request's target branch for checks, ship and health settings."
            >
              <div className="grid gap-3 sm:grid-cols-2">
                <Field
                  id="rule-deliveryConnectionId"
                  label="GitHub connection"
                  error={errors.deliveryConnectionId}
                  hint={
                    missingConnection
                      ? "The saved connection is unavailable. Choose another or check Integrations."
                      : "Manage GitHub connections in Integrations."
                  }
                >
                  <SearchableSelect
                    id="rule-deliveryConnectionId"
                    size="sm"
                    clearable={false}
                    disabled={!options}
                    value={form.deliveryConnectionId}
                    options={connections}
                    placeholder={
                      !options
                        ? "Loading connections…"
                        : missingConnection
                          ? "Saved connection unavailable"
                          : connections.length > 0
                            ? "Choose…"
                            : "No GitHub connections available"
                    }
                    searchPlaceholder="Search GitHub connections…"
                    invalid={Boolean(errors.deliveryConnectionId)}
                    onValueChange={(deliveryConnectionId) => change({ deliveryConnectionId })}
                  />
                </Field>
                <Field
                  id="rule-deliveryRepository"
                  label="Repository"
                  error={errors.deliveryRepository}
                  hint="owner/name"
                >
                  <Input
                    {...textProps("deliveryRepository")}
                    className={INPUT_CLASS}
                    placeholder="acme/app"
                  />
                </Field>
                <Field
                  id="rule-deliveryCheckIntervalSeconds"
                  label="Check every (seconds)"
                  error={errors.deliveryCheckIntervalSeconds}
                  hint="How often TaskPilot checks progress while waiting. 10 to 86,400."
                >
                  <Input
                    {...textProps("deliveryCheckIntervalSeconds")}
                    inputMode="numeric"
                    className={cx(INPUT_CLASS, "tabular-nums")}
                  />
                </Field>
              </div>
            </FormSection>
          ) : null}

          <FormSection
            title={isAgentRule ? "5. Notifications" : "6. Notifications"}
            description="TaskPilot uses the Approval Channels configured in Settings."
          >
            <Field
              id="rule-notifyPolicy"
              label={isAgentRule ? "Round summaries" : "Delivery alerts"}
              hint={
                isAgentRule
                  ? "You still receive questions, notices, and failure alerts when summaries are off."
                  : "You still receive approval requests when alerts are off."
              }
            >
              <SelectField
                id="rule-notifyPolicy"
                value={String(form.notifyPolicy)}
                options={
                  isAgentRule
                    ? numberOptions(ROUND_SUMMARY_OPTIONS)
                    : [
                        { value: "0", label: "Off" },
                        {
                          value: String(form.notifyPolicy || 1),
                          label: "Review findings and delivery errors",
                        },
                      ]
                }
                onChange={(value) => change({ notifyPolicy: Number(value) })}
              />
            </Field>
          </FormSection>

          <details
            className="group"
            open={advancedOpen}
            onToggle={(event) => setAdvancedOpen(event.currentTarget.open)}
          >
            <summary className="flex cursor-pointer items-center gap-1.5 text-sm font-semibold select-none">
              <ChevronRight className="size-4 text-muted-foreground transition-transform group-open:rotate-90" />
              Advanced
              <span className="text-xs font-normal text-muted-foreground">
                Conditions, matter grouping, data, concurrency and retries.
              </span>
            </summary>
            <div className="grid gap-4 pt-3 pl-5.5">
              <Field
                id="rule-matterKey"
                label="Matter key (JSONLogic, optional)"
                error={errors.matterKey}
                hint={
                  <>
                    Events with the same key share a matter. Leave empty to use the event subject.
                    Example: <code className="font-mono">{'{"var": "data.issue.number"}'}</code>
                  </>
                }
              >
                <Textarea
                  {...textProps("matterKey")}
                  rows={2}
                  className={CODE_CLASS}
                  spellCheck={false}
                />
              </Field>
              <Field
                id="rule-condition"
                label="Condition (JSONLogic, optional)"
                error={errors.condition}
                hint={
                  <>
                    Only events that match start work. Example:{" "}
                    <code className="font-mono">
                      {'{"==": [{"var": "data.action"}, "opened"]}'}
                    </code>
                  </>
                }
              >
                <Textarea
                  {...textProps("condition")}
                  rows={3}
                  className={CODE_CLASS}
                  spellCheck={false}
                />
              </Field>

              {isAgentRule ? (
                <div className="grid gap-2">
                  <p className="text-xs font-medium">Event data given to the Agent</p>
                  <p className="text-xs text-muted-foreground">
                    For each event type, list the JSONPath fields the Agent receives, one per line.
                    Without paths the Agent only sees the event type, subject, summary and link.
                  </p>
                  {dataScopeTypes.length === 0 ? (
                    <p className="text-xs text-muted-foreground">
                      Add an event type without a wildcard under Trigger to choose its fields.
                    </p>
                  ) : (
                    <div className="grid gap-3 sm:grid-cols-2">
                      {dataScopeTypes.map((type) => {
                        const field = `dataScopePaths:${type}`;
                        const id = `rule-data-${type.replaceAll(/[^a-zA-Z0-9_-]/gu, "-")}`;
                        return (
                          <Field key={type} id={id} label={type} error={errors[field]}>
                            <Textarea
                              id={id}
                              rows={3}
                              className={CODE_CLASS}
                              spellCheck={false}
                              placeholder="$.issue.title"
                              aria-invalid={errors[field] ? true : undefined}
                              value={form.dataScopePaths[type] ?? ""}
                              onChange={(event) =>
                                change({
                                  dataScopePaths: {
                                    ...form.dataScopePaths,
                                    [type]: event.target.value,
                                  },
                                })
                              }
                            />
                          </Field>
                        );
                      })}
                    </div>
                  )}
                </div>
              ) : null}

              <div className="grid gap-3 sm:grid-cols-3">
                <Field
                  id="rule-sessionPolicy"
                  label="Conversation"
                  className="sm:col-span-3 sm:max-w-sm"
                >
                  <SelectField
                    id="rule-sessionPolicy"
                    value={String(form.sessionPolicy)}
                    options={numberOptions(SESSION_POLICY_OPTIONS)}
                    onChange={(value) => change({ sessionPolicy: Number(value) })}
                  />
                </Field>
                <Field
                  id="rule-maxConcurrency"
                  label="Matters running at once"
                  error={errors.maxConcurrency}
                  hint="1 to 64."
                >
                  <Input
                    {...textProps("maxConcurrency")}
                    inputMode="numeric"
                    className={cx(INPUT_CLASS, "tabular-nums")}
                  />
                </Field>
                <div className="grid content-start gap-2 sm:col-span-2">
                  <div className="flex items-center gap-2">
                    <Switch
                      id="rule-shareConcurrency"
                      checked={form.shareConcurrency}
                      onCheckedChange={(shareConcurrency) => change({ shareConcurrency })}
                    />
                    <label htmlFor="rule-shareConcurrency" className="text-xs font-medium">
                      Share the concurrency limit with other rules
                    </label>
                  </div>
                  {form.shareConcurrency ? (
                    <Field
                      id="rule-groupKey"
                      label="Group name"
                      error={errors.groupKey}
                      hint="Rules in the same group must use the same limit."
                    >
                      <Input {...textProps("groupKey")} className={INPUT_CLASS} />
                    </Field>
                  ) : null}
                </div>
              </div>

              {isAgentRule ? (
                <Field
                  id="rule-emitTypes"
                  label="Events the Agent may publish (optional)"
                  error={errors.emitTypes}
                  hint="One per line, starting with taskpilot., such as taskpilot.issue.triaged."
                >
                  <Textarea
                    {...textProps("emitTypes")}
                    rows={2}
                    className={CODE_CLASS}
                    spellCheck={false}
                  />
                </Field>
              ) : null}

              <div className="grid gap-2">
                <div className="flex items-center gap-2">
                  <Switch
                    id="rule-customRetry"
                    checked={form.customRetry}
                    onCheckedChange={(customRetry) => change({ customRetry })}
                  />
                  <label htmlFor="rule-customRetry" className="text-xs font-medium">
                    Customize retry policy
                  </label>
                </div>
                {form.customRetry ? (
                  <div className="grid gap-3 sm:grid-cols-2">
                    <Field
                      id="rule-retryDelayMinutes"
                      label="Retry after (minutes)"
                      error={errors.retryDelayMinutes}
                      className="sm:col-span-2"
                      hint="Enter 1 to 60 minutes per retry, separated by commas. The last delay repeats."
                    >
                      <Input
                        {...textProps("retryDelayMinutes")}
                        className={cx(INPUT_CLASS, "tabular-nums")}
                      />
                    </Field>
                    <Field
                      id="rule-retryNotificationThreshold"
                      label="Notify after"
                      error={errors.retryNotificationThreshold}
                      hint="failures in a row"
                    >
                      <Input
                        {...textProps("retryNotificationThreshold")}
                        inputMode="numeric"
                        className={cx(INPUT_CLASS, "tabular-nums")}
                      />
                    </Field>
                    <Field
                      id="rule-retryStopThreshold"
                      label="Stop after"
                      error={errors.retryStopThreshold}
                      hint="failures in a row"
                    >
                      <Input
                        {...textProps("retryStopThreshold")}
                        inputMode="numeric"
                        className={cx(INPUT_CLASS, "tabular-nums")}
                      />
                    </Field>
                  </div>
                ) : (
                  <p className="text-xs text-muted-foreground tabular-nums">
                    Retry after 2, 4, 8, and 16 minutes. Notify after 3 consecutive failures and
                    stop after 5.
                  </p>
                )}
              </div>
            </div>
          </details>
        </fieldset>
      </form>
    </div>
  );
}

const ADVANCED_FIELDS = new Set([
  "condition",
  "matterKey",
  "groupKey",
  "maxConcurrency",
  "emitTypes",
  "retryDelayMinutes",
  "retryNotificationThreshold",
  "retryStopThreshold",
]);

function hasAdvancedError(errors: RuleFormErrors): boolean {
  return Object.keys(errors).some(
    (field) => ADVANCED_FIELDS.has(field) || field.startsWith("dataScopePaths:"),
  );
}
