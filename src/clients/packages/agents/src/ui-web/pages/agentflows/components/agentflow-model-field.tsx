"use client";

import { SearchableSelect } from "@agw/components";

import type { ModelProviderDto } from "../../../../types/agentflow";

type AgentflowModelFieldProps = {
  id: string;
  label: string;
  models: readonly ModelProviderDto[];
  value: string | null | undefined;
  required?: boolean;
  onChange(value: string | null): void;
};

export function AgentflowModelField({
  id,
  label,
  models,
  value,
  required,
  onChange,
}: AgentflowModelFieldProps) {
  return (
    <div className="grid gap-1.5">
      <label htmlFor={id} className="text-xs font-medium">
        {label}
        {required ? <span className="text-destructive"> Required</span> : null}
      </label>
      <SearchableSelect
        id={id}
        ariaLabel={label}
        required={required}
        value={value ?? ""}
        options={models.map(({ id, modelName, providerName }) => ({
          value: id,
          title: `${modelName}(${providerName})`,
        }))}
        placeholder="Select a model"
        searchPlaceholder="Search models or providers..."
        onValueChange={(selected) => onChange(selected || null)}
      />
    </div>
  );
}
