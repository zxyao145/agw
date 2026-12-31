import type { FileItem } from "@agw/projects-core";

import { buildFileTree, flattenFileTree } from "@/features/files/file-tree";

test("buildFileTree sorts entries and returns expanded directories during construction", () => {
  const tree = buildFileTree([
    { name: "z.ts", path: "src/z.ts", type: "file" },
    { name: "docs", path: "docs", type: "directory" },
    { name: "a.ts", path: "src/a.ts", type: "file" },
  ]);

  expect(tree.items.map((item) => item.path)).toEqual(["docs", "src"]);
  expect(tree.items[1].children?.map((item) => item.path)).toEqual(["src/a.ts", "src/z.ts"]);
  expect(tree.expandedPaths).toEqual(new Set(["docs", "src"]));
});

test("buildFileTree expands nested directories already present in a changed response", () => {
  const file: FileItem = { name: "main.ts", path: "src/nested/main.ts", type: "file" };
  const nested: FileItem = {
    name: "nested",
    path: "src/nested",
    type: "directory",
    children: [file],
  };
  const root: FileItem = { name: "src", path: "src", type: "directory", children: [nested] };

  const tree = buildFileTree([root]);

  expect(tree.expandedPaths).toEqual(new Set(["src", "src/nested"]));
  expect(
    flattenFileTree(tree.items, tree.expandedPaths).map(({ item, depth }) => [item.path, depth]),
  ).toEqual([
    ["src", 0],
    ["src/nested", 1],
    ["src/nested/main.ts", 2],
  ]);
  expect(
    flattenFileTree(tree.items, new Set(["src"])).map(({ item, depth }) => [item.path, depth]),
  ).toEqual([
    ["src", 0],
    ["src/nested", 1],
  ]);
});

test("files sharing a directory reuse the entries without changing the response", () => {
  const original: FileItem = { name: "a.ts", path: "src/app/a.ts", type: "file" };
  const directory: FileItem = {
    name: "app",
    path: "src/app",
    type: "directory",
    children: [original],
  };
  const file: FileItem = { name: "b.ts", path: "src/app/b.ts", type: "file" };
  const other: FileItem = { name: "c.ts", path: "src/app/c.ts", type: "file" };

  const tree = buildFileTree([other, directory, file]);

  const children = tree.items[0].children?.[0].children;
  expect(children).toEqual([original, file, other]);
  expect(children?.[1]).toBe(file);
  expect(children?.[2]).toBe(other);
  expect(directory.children).toEqual([original]);
});

test("file paths retain the device's locale ordering and leave the response untouched", () => {
  const paths = ["z-10", "Z-2", "ß", "中文", "Å", "alpha", "é", "e\u0301", "😀"];
  const items = paths.map((path): FileItem => ({ name: path, path, type: "file" }));
  const tree = buildFileTree(items);
  expect(tree.items.map((item) => item.path)).toEqual(
    [...paths].sort((a, b) => a.localeCompare(b)),
  );
  expect(items.map((item) => item.path)).toEqual(paths);
});

test("flattenFileTree preserves source items and omits collapsed descendants", () => {
  const file: FileItem = { name: "main.ts", path: "src/main.ts", type: "file" };
  const directory: FileItem = { name: "src", path: "src", type: "directory", children: [file] };

  expect(flattenFileTree([directory], new Set())).toEqual([{ item: directory, depth: 0 }]);
  const expanded = flattenFileTree([directory], new Set(["src"]));
  expect(expanded).toEqual([
    { item: directory, depth: 0 },
    { item: file, depth: 1 },
  ]);
  expect(expanded[0]?.item).toBe(directory);
  expect(expanded[1]?.item).toBe(file);
});
