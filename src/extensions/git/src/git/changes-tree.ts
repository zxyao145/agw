import type { OpenFileOptions, RepositoryChange } from "@agw/extension-sdk";

export type ChangeGroupScope = NonNullable<OpenFileOptions["diffScope"]>;

/** 文件和目录都使用首个匹配的状态。Keep the first matching status for each file and directory. */
export function indexChangeStatuses(changes: readonly RepositoryChange[]) {
  const statuses = new Map<string, RepositoryChange["status"]>();
  for (const { path, status } of changes) {
    if (!statuses.has(path)) statuses.set(path, status);
    for (let i = path.lastIndexOf("/"); i > 0; i = path.lastIndexOf("/", i - 1)) {
      const directory = path.slice(0, i + 1);
      if (statuses.has(directory)) break;
      statuses.set(directory, status);
    }
  }
  return statuses;
}

type ChangePath = { path: string };

type ChangesDirectory<T> = {
  kind: "directory";
  path: string;
  name: string;
  children: ChangesNode<T>[];
  fileCount: number;
};

export type ChangesNode<T> =
  | ChangesDirectory<T>
  | (Omit<ChangesDirectory<T>, "kind" | "path"> & { kind: "group"; path: ChangeGroupScope })
  | {
      kind: "file";
      path: string;
      name: string;
      file: T;
    };

export function changesNodePath(node: ChangesNode<unknown>) {
  return node.kind === "directory"
    ? node.path.slice(0, node.path.lastIndexOf("/") + 1) + node.name
    : node.path;
}

const naturalOrder = new Intl.Collator(undefined, { numeric: true, sensitivity: "base" });

export function buildChangesTree<T extends ChangePath>(files: readonly T[]): ChangesNode<T>[] {
  const roots: ChangesNode<T>[] = [];
  const directories = new Map<string, ChangesDirectory<T>>();
  for (const file of files) {
    const parts = file.path.split("/");
    const name = parts.pop()!;
    let children = roots;
    let path = "";
    for (const part of parts) {
      path = path ? `${path}/${part}` : part;
      let directory = directories.get(path);
      if (!directory) {
        directory = { kind: "directory", path, name: part, children: [], fileCount: 0 };
        directories.set(path, directory);
        children.push(directory);
      }
      directory.fileCount += 1;
      children = directory.children;
    }
    children.push({ kind: "file", path: file.path, name, file });
  }

  return compactChangesTree(roots);
}

function compactChangesTree<T>(nodes: ChangesNode<T>[]): ChangesNode<T>[] {
  nodes.sort((a, b) => {
    if (a.kind !== b.kind) return a.kind === "directory" ? -1 : 1;
    const order = naturalOrder.compare(a.name, b.name);
    if (order !== 0 || a.name === b.name) return order;
    return a.name < b.name ? -1 : 1;
  });
  for (const node of nodes) {
    if (node.kind !== "directory") continue;
    let child = node.children[0];
    while (node.children.length === 1 && child?.kind === "directory") {
      node.name += `/${child.name}`;
      node.children = child.children;
      child = node.children[0];
    }
    compactChangesTree(node.children);
  }
  return nodes;
}

export type ChangesTreeRow<T> = {
  node: ChangesNode<T>;
  depth: number;
  parent: number;
  position: number;
  siblingCount: number;
  pathKey: string;
  group: ChangeGroupScope | null;
};

export function changesTreeRows<T>(
  nodes: readonly ChangesNode<T>[],
  collapsed?: ReadonlySet<string>,
) {
  const rows: ChangesTreeRow<T>[] = [];
  function visit(
    siblings: readonly ChangesNode<T>[],
    depth: number,
    parent: number,
    group: ChangeGroupScope | null = null,
  ) {
    siblings.forEach((node, index) => {
      const rowIndex = rows.length;
      const pathKey = group ? `${group}/${node.path}` : node.path;
      rows.push({
        node,
        depth,
        parent,
        position: index + 1,
        siblingCount: siblings.length,
        pathKey,
        group: node.kind === "group" ? node.path : group,
      });
      if (node.kind !== "file" && !collapsed?.has(pathKey))
        visit(node.children, depth + 1, rowIndex, node.kind === "group" ? node.path : group);
    });
  }
  visit(nodes, 0, -1);
  return rows;
}
