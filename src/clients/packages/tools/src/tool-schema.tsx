import { useState } from "react";
import { Braces, ChevronDown, ChevronRight } from "lucide-react";
import {
  Button,
  Collapsible,
  CollapsibleContent,
  CollapsibleTrigger,
  Tabs,
  TabsContent,
  TabsList,
  TabsTrigger,
} from "@agw/components";

type Schema = Record<string, unknown>;

function isSchema(value: unknown): value is Schema {
  return !!value && typeof value === "object" && !Array.isArray(value);
}

function resolve(schema: Schema, root: Schema): Schema {
  const ref = schema.$ref;
  if (typeof ref !== "string" || !ref.startsWith("#/")) return schema;
  let current: unknown = root;
  for (const key of ref.slice(2).split("/")) {
    const part = key.replaceAll("~1", "/").replaceAll("~0", "~");
    if (!isSchema(current) || !Object.hasOwn(current, part)) return schema;
    current = current[part];
  }
  return isSchema(current) ? current : schema;
}

type Field = {
  name: string;
  path: string;
  type: string;
  required: boolean;
  description: string;
  constraints: string[];
  children: Field[];
};

function describe(root: Schema): Field {
  const ancestors = new Set<Schema>();
  function visit(value: Schema, name: string, path: string, required: boolean): Field {
    const schema = resolve(value, root);
    const variants = ["oneOf", "anyOf", "allOf"].filter((key) => Array.isArray(schema[key]));
    const type =
      schema.type ??
      (schema.properties
        ? "object"
        : schema.items
          ? "array"
          : (variants[0] ?? schema.$ref ?? "any"));
    const constraints: string[] = [];
    if (Object.hasOwn(schema, "default"))
      constraints.push(`Default: ${JSON.stringify(schema.default)}`);
    if (Array.isArray(schema.enum)) constraints.push(`Values: ${schema.enum.join(", ")}`);
    if (typeof schema.format === "string") constraints.push(schema.format);
    const description = value.description ?? schema.description;
    const field: Field = {
      name,
      path,
      type: Array.isArray(type) ? type.join(" | ") : String(type),
      required,
      description: typeof description === "string" ? description : "",
      constraints,
      children: [],
    };
    if (ancestors.has(schema)) return field;
    ancestors.add(schema);
    const childPath = (key: string) => (path === "$" ? key : `${path}.${key}`);
    if (isSchema(schema.properties)) {
      for (const [key, child] of Object.entries(schema.properties)) {
        if (isSchema(child))
          field.children.push(
            visit(
              child,
              key,
              childPath(key),
              Array.isArray(schema.required) && schema.required.includes(key),
            ),
          );
      }
    }
    if (isSchema(schema.items)) {
      const item = visit(schema.items, "Item", `${path}[]`, false);
      field.type = field.type.replace(
        "array",
        item.type.includes("|") ? `(${item.type})[]` : `${item.type}[]`,
      );
      if (item.description || item.constraints.length) field.children.push(item);
      else field.children.push(...item.children);
    }
    if (isSchema(schema.additionalProperties))
      field.children.push(visit(schema.additionalProperties, "[key]", `${path}[key]`, false));
    for (const kind of variants) {
      (schema[kind] as unknown[]).forEach((child, index) => {
        const key = `${kind}[${index}]`;
        if (isSchema(child)) field.children.push(visit(child, key, childPath(key), false));
      });
    }
    ancestors.delete(schema);
    return field;
  }
  return visit(root, "$", "$", false);
}

function Parameter({ field, nested = false }: { field: Field; nested?: boolean }) {
  const expandable = field.children.length > 0;
  const label = (
    <code title={field.path} className="text-[13px] font-medium [overflow-wrap:anywhere]">
      {field.name}
    </code>
  );
  return (
    <Collapsible defaultOpen={!nested} className="py-2">
      <div className="flex min-w-0 flex-wrap items-center gap-x-2 gap-y-1">
        {expandable ? (
          <CollapsibleTrigger asChild>
            <Button
              variant="ghost"
              size="sm"
              className="group -ml-1 h-auto max-w-full gap-1 whitespace-normal px-1 py-0.5 text-left has-[>svg]:px-1"
            >
              <ChevronRight
                aria-hidden="true"
                className="size-3.5 text-muted-foreground group-data-[state=open]:rotate-90 motion-safe:transition-transform"
              />
              {label}
            </Button>
          </CollapsibleTrigger>
        ) : (
          <span className="pl-[1.125rem]">{label}</span>
        )}
        <code className="rounded bg-muted/70 px-1.5 py-0.5 text-xs text-muted-foreground [overflow-wrap:anywhere]">
          {field.type}
        </code>
        {field.required && <span className="text-xs font-medium">Required</span>}
      </div>
      {field.description && (
        <p className="mt-1 pl-[1.125rem] text-[13px] leading-5 text-muted-foreground [overflow-wrap:anywhere]">
          {field.description}
        </p>
      )}
      {field.constraints.map((text) => (
        <p
          key={text}
          className="mt-1 pl-[1.125rem] text-xs text-muted-foreground [overflow-wrap:anywhere]"
        >
          {text}
        </p>
      ))}
      {expandable && (
        <CollapsibleContent className="ml-1.5 mt-1 border-l border-border pl-3">
          {field.children.map((child) => (
            <Parameter key={child.path} field={child} nested />
          ))}
        </CollapsibleContent>
      )}
    </Collapsible>
  );
}

export function ToolSchema({
  inputSchema,
  outputSchema,
  extension,
}: {
  inputSchema: unknown;
  outputSchema: unknown;
  extension: boolean;
}) {
  const [tab, setTab] = useState("request");
  const schema = tab === "request" ? inputSchema : outputSchema;
  const root = isSchema(schema) ? describe(schema) : null;
  return (
    <Tabs value={tab} onValueChange={setTab} className="tabular-nums">
      <div className="flex flex-wrap items-center gap-2 pb-2">
        <h2 className="mr-1 font-semibold">Parameters</h2>
        <TabsList aria-label="Parameters" className="h-8 p-0.5">
          <TabsTrigger value="request" className="h-7 px-2.5 text-xs data-[state=active]:shadow-xs">
            Request
          </TabsTrigger>
          <TabsTrigger
            value="response"
            className="h-7 px-2.5 text-xs data-[state=active]:shadow-xs"
          >
            Response
          </TabsTrigger>
        </TabsList>
        {root && root.children.length > 0 && (
          <code className="text-xs text-muted-foreground">{root.type}</code>
        )}
      </div>
      <TabsContent
        key={tab}
        value={tab}
        className="mt-0 divide-y divide-border border-t border-border"
      >
        {!root ? (
          <p className="py-3 text-sm text-muted-foreground">
            {tab === "request"
              ? "No request schema declared."
              : extension
                ? "扩展未声明响应结构"
                : "No response schema declared."}
          </p>
        ) : root.children.length ? (
          root.children.map((field) => <Parameter key={field.path} field={field} />)
        ) : root.type === "object" && !root.description ? (
          <p className="py-3 text-sm text-muted-foreground">No parameters.</p>
        ) : (
          <Parameter field={{ ...root, name: tab === "request" ? "Input" : "Return value" }} />
        )}
        {root && (
          <Collapsible defaultOpen className="pt-2">
            <h3>
              <CollapsibleTrigger asChild>
                <Button
                  variant="ghost"
                  size="sm"
                  className="group -ml-2.5 h-7 text-xs font-medium text-muted-foreground hover:text-foreground"
                >
                  <Braces className="size-3.5" aria-hidden="true" />
                  JSON Schema
                  <ChevronDown
                    aria-hidden="true"
                    className="size-3.5 group-data-[state=open]:rotate-180 motion-safe:transition-transform"
                  />
                </Button>
              </CollapsibleTrigger>
            </h3>
            <CollapsibleContent>
              <pre className="mt-1 whitespace-pre-wrap rounded-lg bg-muted/50 p-3 text-xs leading-5 [overflow-wrap:anywhere]">
                {JSON.stringify(schema, null, 2)}
              </pre>
            </CollapsibleContent>
          </Collapsible>
        )}
      </TabsContent>
    </Tabs>
  );
}
