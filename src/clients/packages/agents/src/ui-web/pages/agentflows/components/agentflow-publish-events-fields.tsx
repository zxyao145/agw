"use client";

import * as React from "react";
import { Input, Textarea } from "@agw/components";
import type { JsonValue } from "@agw/api";

import type { ModelProviderDto } from "../../../../types/agentflow";
import { AgentflowModelField } from "./agentflow-model-field";
import {
  getPublishEventsFieldMode,
  getPublishEventsFixedValue,
  isPublishEventsStringArray,
  PUBLISH_EVENTS_FIELDS,
  setPublishEventsFieldMode,
  setPublishEventsFixedValue,
  tryParsePublishEventsJson,
  type PublishEventsConfig,
  type PublishEventsField,
  type PublishEventsFieldMode,
} from "./agentflow-publish-events";

type PublishEventsFieldsProps = {
  config: PublishEventsConfig;
  modelProviders: ModelProviderDto[];
  nodeId: string;
  onChange(config: PublishEventsConfig, group?: string): void;
  onDraftProblemChange(field: PublishEventsField, message: string | null): void;
  commitHistoryGroup(): void;
};

export function AgentflowPublishEventsFields({
  config,
  modelProviders,
  nodeId,
  onChange,
  onDraftProblemChange,
  commitHistoryGroup,
}: PublishEventsFieldsProps) {
  const hasGeneratedFields = config.generatedFields.length > 0;
  const modelFieldId = `publish-events-model-${nodeId}`;

  return (
    <>
      <p className="text-xs text-muted-foreground">
        One shared template defines the fields for each published event.
      </p>
      {PUBLISH_EVENTS_FIELDS.map((field) => (
        <PublishEventsFieldEditor
          key={field.name}
          config={config}
          field={field.name}
          label={field.label}
          valueKind={field.valueKind}
          required={field.required}
          nodeId={nodeId}
          onChange={onChange}
          onDraftProblemChange={onDraftProblemChange}
          commitHistoryGroup={commitHistoryGroup}
        />
      ))}
      <p className="text-xs text-muted-foreground">
        {hasGeneratedFields
          ? "The model can return 0–20 events. An empty batch continues the flow."
          : "Publishes one event with the configured values."}
      </p>
      {hasGeneratedFields ? (
        <>
          <AgentflowModelField
            id={modelFieldId}
            label="Generation model"
            models={modelProviders}
            value={config.modelProviderId}
            required
            onChange={(modelProviderId) => onChange({ ...config, modelProviderId }, modelFieldId)}
          />
          <div className="grid gap-1.5">
            <label
              htmlFor={`publish-events-instructions-${nodeId}`}
              className="text-xs font-medium"
            >
              Instructions
            </label>
            <Textarea
              id={`publish-events-instructions-${nodeId}`}
              value={config.instructions ?? ""}
              onChange={(event) =>
                onChange(
                  { ...config, instructions: event.target.value || null },
                  `publish-events-instructions-${nodeId}`,
                )
              }
              onBlur={commitHistoryGroup}
              rows={4}
            />
          </div>
        </>
      ) : null}
    </>
  );
}

type PublishEventsFieldEditorProps = Pick<
  PublishEventsFieldsProps,
  "config" | "nodeId" | "onChange" | "onDraftProblemChange" | "commitHistoryGroup"
> & {
  field: PublishEventsField;
  label: string;
  valueKind: "text" | "string-array" | "json";
  required: boolean;
};

function PublishEventsFieldEditor({
  config,
  field,
  label,
  valueKind,
  required,
  nodeId,
  onChange,
  onDraftProblemChange,
  commitHistoryGroup,
}: PublishEventsFieldEditorProps) {
  const mode = getPublishEventsFieldMode(config, field);
  const group = `publish-events-${field}-${nodeId}`;
  return (
    <div className="grid gap-1.5">
      <div className="flex items-center justify-between gap-2">
        <span className="text-xs font-medium">
          {label}
          {required ? <span className="ml-1 text-destructive">Required</span> : null}
        </span>
        <select
          aria-label={`${label} mode`}
          className="h-8 rounded-md border border-input bg-background px-2 text-xs"
          value={mode}
          onChange={(event) =>
            onChange(
              setPublishEventsFieldMode(
                config,
                field,
                event.target.value as PublishEventsFieldMode,
              ),
              group,
            )
          }
        >
          <option value="fixed">Fixed</option>
          <option value="generated">Generated</option>
          {field !== "type" ? <option value="omitted">Omitted</option> : null}
        </select>
      </div>
      {mode === "fixed" ? (
        <FixedPublishEventsValue
          config={config}
          field={field}
          label={label}
          valueKind={valueKind}
          nodeId={nodeId}
          group={group}
          onChange={onChange}
          onDraftProblemChange={onDraftProblemChange}
          commitHistoryGroup={commitHistoryGroup}
        />
      ) : null}
    </div>
  );
}

type FixedPublishEventsValueProps = Pick<
  PublishEventsFieldsProps,
  "config" | "nodeId" | "onChange" | "onDraftProblemChange" | "commitHistoryGroup"
> & {
  field: PublishEventsField;
  label: string;
  valueKind: "text" | "string-array" | "json";
  group: string;
};

function FixedPublishEventsValue({
  config,
  field,
  label,
  valueKind,
  nodeId,
  group,
  onChange,
  onDraftProblemChange,
  commitHistoryGroup,
}: FixedPublishEventsValueProps) {
  if (valueKind === "text" && field !== "tags" && field !== "data") {
    const value = getTextValue(config, field);
    return (
      <Input
        aria-label={`Fixed ${label}`}
        aria-invalid={field === "type" && !value.trim()}
        value={value}
        onChange={(event) => updateTextValue(config, field, event.target.value, onChange, group)}
        onBlur={commitHistoryGroup}
      />
    );
  }

  const value = getPublishEventsFixedValue(config, field === "tags" ? "tags" : "data");
  return (
    <PublishEventsJsonField
      key={`${nodeId}-${field}`}
      label={label}
      value={value}
      field={field}
      expectsStringArray={valueKind === "string-array"}
      onValueChange={(nextValue) => {
        if (field === "tags" && isPublishEventsStringArray(nextValue))
          onChange(setPublishEventsFixedValue(config, "tags", nextValue), group);
        else if (field === "data")
          onChange(setPublishEventsFixedValue(config, "data", nextValue), group);
      }}
      onDraftProblemChange={onDraftProblemChange}
      onBlur={commitHistoryGroup}
    />
  );
}

function PublishEventsJsonField({
  label,
  value,
  field,
  expectsStringArray,
  onValueChange,
  onDraftProblemChange,
  onBlur,
}: {
  label: string;
  value: JsonValue;
  field: PublishEventsField;
  expectsStringArray: boolean;
  onValueChange(value: JsonValue): void;
  onDraftProblemChange(field: PublishEventsField, message: string | null): void;
  onBlur(): void;
}) {
  const lastValue = React.useRef(value);
  const reportedProblem = React.useRef<string | null>(null);
  const [text, setText] = React.useState(() => JSON.stringify(value, null, 2) ?? "null");
  const [invalid, setInvalid] = React.useState(false);

  React.useEffect(() => {
    if (Object.is(lastValue.current, value)) return;
    lastValue.current = value;
    setText(JSON.stringify(value, null, 2) ?? "null");
    setInvalid(false);
    if (reportedProblem.current !== null) {
      reportedProblem.current = null;
      onDraftProblemChange(field, null);
    }
  }, [field, onDraftProblemChange, value]);

  React.useEffect(
    () => () => {
      if (reportedProblem.current !== null) onDraftProblemChange(field, null);
    },
    [field, onDraftProblemChange],
  );

  const reportProblem = (message: string | null) => {
    if (reportedProblem.current === message) return;
    reportedProblem.current = message;
    onDraftProblemChange(field, message);
  };

  return (
    <div className="space-y-1.5">
      <Textarea
        aria-label={`Fixed ${label} JSON`}
        aria-invalid={invalid}
        value={text}
        onChange={(event) => {
          const nextText = event.target.value;
          setText(nextText);
          const parsed = tryParsePublishEventsJson(nextText);
          const message =
            parsed === undefined
              ? "Enter valid JSON."
              : expectsStringArray && !isPublishEventsStringArray(parsed)
                ? "Tags must be a JSON array of strings."
                : null;
          const valid = message === null;
          setInvalid(!valid);
          reportProblem(message);
          if (expectsStringArray && isPublishEventsStringArray(parsed)) {
            lastValue.current = parsed;
            onValueChange(parsed);
          } else if (!expectsStringArray && parsed !== undefined) {
            lastValue.current = parsed;
            onValueChange(parsed);
          }
        }}
        onBlur={onBlur}
        rows={4}
        className="font-mono"
      />
      {invalid ? (
        <p role="alert" className="text-xs text-destructive">
          {reportedProblem.current}
        </p>
      ) : null}
    </div>
  );
}

function getTextValue(
  config: PublishEventsConfig,
  field: Exclude<PublishEventsField, "tags" | "data">,
): string {
  return getPublishEventsFixedValue(config, field) ?? "";
}

function updateTextValue(
  config: PublishEventsConfig,
  field: Exclude<PublishEventsField, "tags" | "data">,
  value: string,
  onChange: PublishEventsFieldsProps["onChange"],
  group: string,
) {
  onChange(setPublishEventsFixedValue(config, field, value), group);
}
