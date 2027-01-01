import type { RepositoryTreeEntry } from "@agw/extension-sdk";
import { useMemo, type ReactNode } from "react";
import { VirtualList } from ".";

type FileRow = {
  entry: RepositoryTreeEntry;
  depth: number;
  open: boolean;
  position: number;
  siblings: number;
};

function fileKey(row: FileRow) {
  return row.entry.path;
}

export function FileTree({
  tree,
  expanded,
  label,
  children,
}: {
  tree: ReadonlyMap<string, RepositoryTreeEntry[]>;
  expanded: ReadonlySet<string>;
  label: string;
  children(entry: RepositoryTreeEntry, depth: number, open: boolean): ReactNode;
}) {
  const rows = useMemo(() => {
    const result: FileRow[] = [];
    function visit(path: string, depth: number) {
      const entries = tree.get(path);
      if (!entries) return;
      entries.forEach((entry, index) => {
        const open = entry.isDirectory && expanded.has(entry.path);
        result.push({ entry, depth, open, position: index + 1, siblings: entries.length });
        if (open) visit(entry.path, depth + 1);
      });
    }
    visit("", 0);
    return result;
  }, [tree, expanded]);

  return (
    <VirtualList
      role="tree"
      label={label}
      items={rows}
      getItemKey={fileKey}
      estimateSize={28}
      renderItem={({ entry, depth, open, position, siblings }) => (
        <div
          role="treeitem"
          aria-level={depth + 1}
          aria-posinset={position}
          aria-setsize={siblings}
          aria-expanded={entry.isDirectory ? open : undefined}
        >
          {children(entry, depth, open)}
          {open && !tree.has(entry.path) && (
            <p className="hint" style={{ paddingLeft: 8 + (depth + 1) * 12 }}>
              Loading…
            </p>
          )}
        </div>
      )}
    />
  );
}
