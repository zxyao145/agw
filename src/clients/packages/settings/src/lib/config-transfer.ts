import { isNonEmptyGuid, type components } from "@agw/api";
import type { ConfigTransferKind } from "@agw/components";

export const transferGroups: ReadonlyArray<{
  label: string;
  kinds: readonly ConfigTransferKind[];
}> = [
  { label: "Agents", kinds: ["Agent"] },
  { label: "Agentflows", kinds: ["Agentflow"] },
  { label: "Providers", kinds: ["Provider"] },
  { label: "Models", kinds: ["Model", "ModelProvider"] },
  { label: "MCP servers", kinds: ["McpServer"] },
  { label: "Skills", kinds: ["Skill"] },
  { label: "Integrations", kinds: ["Installation", "Connection"] },
];

type Schemas = components["schemas"];
type OptionalLists =
  | "requiredBy"
  | "allowedActions"
  | "candidates"
  | "differences"
  | "files"
  | "secrets";
export type TransferRef = Schemas["TransferSelection"];
export type TransferItem = Omit<Schemas["TransferPreviewItem"], OptionalLists> &
  Required<Pick<Schemas["TransferPreviewItem"], OptionalLists>>;
export type TransferPreview = Omit<Schemas["ConfigurationTransferPreview"], "items"> & {
  items: TransferItem[];
};
export type TransferDecision = {
  kind: string;
  key: string;
  action: string;
  targetId?: string;
  newName?: string;
};
export type ImportOptions = {
  selected?: string[];
  excluded: string[];
  decisions: TransferDecision[];
  confirmRemote: boolean;
  previewVersion?: string;
};
export type ExportSelection = { roots: string[]; excluded: string[] };
export type ImportResult = Schemas["ConfigurationImportResult"];

export function normalizeTransferPreview(
  preview: Schemas["ConfigurationTransferPreview"] | null | undefined,
): TransferPreview {
  if (!preview) throw new Error("The server did not return a configuration preview.");
  return {
    ...preview,
    items: preview.items.map((item) => ({
      ...item,
      requiredBy: item.requiredBy ?? [],
      allowedActions: item.allowedActions ?? [],
      candidates: item.candidates ?? [],
      differences: item.differences ?? [],
      files: item.files ?? [],
      secrets: item.secrets ?? [],
    })),
  };
}

export function transferKey(item: Pick<TransferItem, "kind" | "key">): string {
  return `${item.kind}/${item.key}`;
}

export function exportKey(item: Pick<TransferItem, "kind" | "key" | "id">): string {
  return `${item.kind}/${item.id ?? item.key}`;
}

export function exportRefs(keys: readonly string[]): TransferRef[] {
  return keys.map((key) => {
    const separator = key.indexOf("/");
    return { kind: key.slice(0, separator), id: key.slice(separator + 1) };
  });
}

export function getExportSeed(search: string): ExportSelection {
  const params = new URLSearchParams(search);
  const kind = params.get("kind");
  const id = params.get("id");
  const allowed = transferGroups.some((group) => group.kinds.some((value) => value === kind));
  return {
    roots: kind && id && allowed && isNonEmptyGuid(id) ? [`${kind}/${id.toLowerCase()}`] : [],
    excluded: [],
  };
}

export function toggleExportItem(
  selection: ExportSelection,
  item: TransferItem,
  checked: ReadonlySet<string>,
): ExportSelection {
  const key = exportKey(item);
  const required = item.requiredBy.some((parent) => checked.has(parent));
  const roots = selection.roots.filter((value) => value !== key);
  const excluded = selection.excluded.filter((value) => value !== key);
  if (checked.has(key) && required) excluded.push(key);
  if (!checked.has(key) && !required) roots.push(key);
  return { roots, excluded };
}

export function setExportItems(
  selection: ExportSelection,
  items: readonly TransferItem[],
  checked: boolean,
): ExportSelection {
  const keys = items.map(exportKey);
  const affected = new Set(keys);
  const roots = selection.roots.filter((key) => !affected.has(key));
  const excluded = selection.excluded.filter((key) => !affected.has(key));
  return {
    roots: checked ? [...roots, ...keys] : roots,
    excluded: checked ? excluded : [...excluded, ...keys],
  };
}

export function importRoots(options: ImportOptions, items: readonly TransferItem[]): string[] {
  return options.selected ?? items.filter((item) => item.root).map(transferKey);
}

export function importCheckedKeys(
  options: ImportOptions,
  items: readonly TransferItem[],
): Set<string> {
  return transferCheckedKeys(importRoots(options, items), options.excluded, items);
}

export function transferCheckedKeys(
  roots: readonly string[],
  excludedKeys: readonly string[],
  items: readonly TransferItem[],
): Set<string> {
  const excluded = new Set(excludedKeys);
  const checked = new Set(roots.filter((key) => !excluded.has(key)));
  const dependencies = new Map<string, string[]>();
  for (const item of items) {
    if (item.external || excluded.has(transferKey(item))) continue;
    for (const parent of item.requiredBy) {
      const children = dependencies.get(parent) ?? [];
      children.push(transferKey(item));
      dependencies.set(parent, children);
    }
  }
  const pending = [...checked];
  for (const parent of pending) {
    for (const child of dependencies.get(parent) ?? []) {
      if (checked.has(child)) continue;
      checked.add(child);
      pending.push(child);
    }
  }
  return checked;
}

export function setImportItems(
  options: ImportOptions,
  preview: TransferPreview,
  items: readonly TransferItem[],
  checked: boolean,
): ImportOptions {
  const keys = new Set(items.map(transferKey));
  const roots = importRoots(options, preview.items).filter((key) => !keys.has(key));
  const excluded = options.excluded.filter((key) => !keys.has(key));
  return {
    ...options,
    selected: checked ? [...roots, ...keys] : roots,
    excluded: checked ? excluded : [...excluded, ...keys],
    decisions: options.decisions.filter(
      (decision) => !keys.has(transferKey(decision)) || (checked && decision.action !== "map"),
    ),
    previewVersion: undefined,
  };
}

export function setTransferDecision(
  options: ImportOptions,
  decision: TransferDecision,
): ImportOptions {
  return {
    ...options,
    decisions: [
      ...options.decisions.filter((entry) => transferKey(entry) !== transferKey(decision)),
      decision,
    ],
    previewVersion: undefined,
  };
}

export function transferNameLimit(kind: string): number {
  if (kind === "Skill" || kind === "Provider") return 64;
  if (kind === "Connection") return 128;
  return 200;
}

export function validTransferName(kind: string, value: string): boolean {
  const name = value.trim();
  return (
    name.length > 0 &&
    name.length <= transferNameLimit(kind) &&
    (!(kind === "Skill" || kind === "Connection") || /^[a-z0-9]+(?:-[a-z0-9]+)*$/u.test(name))
  );
}

export function createTransferCopyName(kind: string, name: string, occupied: Set<string>): string {
  const slug = kind === "Skill" || kind === "Connection";
  const base = slug
    ? name
        .toLowerCase()
        .replace(/[^a-z0-9]+/gu, "-")
        .replace(/^-+|-+$/gu, "") || kind.toLowerCase()
    : name.trim() || kind;
  for (let index = 1; ; index++) {
    const suffix = slug
      ? index === 1
        ? "-copy"
        : `-copy-${index}`
      : index === 1
        ? " Copy"
        : ` Copy ${index}`;
    const stem = base
      .slice(0, transferNameLimit(kind) - suffix.length)
      .trimEnd()
      .replace(/-+$/u, "");
    const candidate = `${stem}${suffix}`;
    const key = `${kind}/${candidate.toLowerCase()}`;
    if (!occupied.has(key)) {
      occupied.add(key);
      return candidate;
    }
  }
}

export function createImportForm(
  file: File,
  options: ImportOptions,
  password: string,
  secretValues: Record<string, string>,
): FormData {
  const form = new FormData();
  form.append("file", file);
  form.append("options", JSON.stringify(options));
  if (password) form.append("password", password);
  const secrets = Object.fromEntries(Object.entries(secretValues).filter(([, value]) => value));
  if (Object.keys(secrets).length > 0) form.append("secretValues", JSON.stringify(secrets));
  return form;
}

export function saveTransferFile(blob: Blob, filename: string): void {
  const url = URL.createObjectURL(blob);
  const link = document.createElement("a");
  link.href = url;
  link.download = filename;
  link.click();
  window.setTimeout(() => URL.revokeObjectURL(url), 1000);
}
