import assert from "node:assert/strict";
import test from "node:test";
import { buildChangesTree, changesTreeRows, indexChangeStatuses } from "./changes-tree";

test("IndexChangeStatuses_RecreatedPaths_KeepFirstFileAndDirectoryStatusesSeparate", () => {
  const statuses = indexChangeStatuses([
    { path: "src", status: "deleted", stagedStatus: "deleted", unstagedStatus: null },
    { path: "src/a/one", status: "added", stagedStatus: "added", unstagedStatus: null },
    { path: "src/a/two", status: "modified", stagedStatus: null, unstagedStatus: "modified" },
    { path: "src", status: "untracked", stagedStatus: null, unstagedStatus: "untracked" },
  ]);
  assert.equal(statuses.get("src"), "deleted");
  assert.equal(statuses.get("src/"), "added");
  assert.equal(statuses.get("src/a/"), "added");
  assert.equal(statuses.get("src/a/two"), "modified");
  assert.equal(statuses.get("src/a"), undefined);
});

test("BuildChangesTree_ChangePaths_SortsCompactsAndCountsFiles", () => {
  const renamed = { path: "src/lib/deep/entry.ts", oldPath: "old/entry.ts", status: "renamed" };
  const tree = buildChangesTree([
    { path: "root.txt" },
    { path: "pkg10/entry.ts" },
    renamed,
    { path: "pkg2/entry.ts" },
    { path: "src/lib/deep/alternate.ts" },
  ]);
  assert.deepEqual(
    changesTreeRows(tree).map(({ node, depth }) => [
      node.kind,
      node.path,
      node.name,
      depth,
      node.kind === "directory" ? node.fileCount : undefined,
    ]),
    [
      ["directory", "pkg2", "pkg2", 0, 1],
      ["file", "pkg2/entry.ts", "entry.ts", 1, undefined],
      ["directory", "pkg10", "pkg10", 0, 1],
      ["file", "pkg10/entry.ts", "entry.ts", 1, undefined],
      ["directory", "src", "src/lib/deep", 0, 2],
      ["file", "src/lib/deep/alternate.ts", "alternate.ts", 1, undefined],
      ["file", renamed.path, "entry.ts", 1, undefined],
      ["file", "root.txt", "root.txt", 0, undefined],
    ],
  );
  const leaf = changesTreeRows(tree).find(({ node }) => node.path === renamed.path)?.node;
  assert.ok(leaf?.kind === "file");
  assert.equal(leaf.file, renamed);
  assert.deepEqual(
    changesTreeRows(tree, new Set(["src"])).map(({ node }) => node.path),
    ["pkg2", "pkg2/entry.ts", "pkg10", "pkg10/entry.ts", "src", "root.txt"],
  );
});

test("BuildChangesTree_CaseAndSpecialCharacters_KeepsFileAndDirectoryPathsDistinct", () => {
  const tree = buildChangesTree(
    ["src/file", "src", "a", "A", "foo\\bar"].map((path) => ({ path })),
  );
  assert.deepEqual(
    tree.map(({ kind, path }) => [kind, path]),
    [
      ["directory", "src"],
      ["file", "A"],
      ["file", "a"],
      ["file", "foo\\bar"],
      ["file", "src"],
    ],
  );
});

test("BuildChangesTree_FilteredPaths_OmitsUnmatchedDirectoriesAndHandlesEmptyInput", () => {
  const files = ["src/lib/entry.ts", "src/index.ts", "docs/readme.md"].map((path) => ({ path }));
  const tree = buildChangesTree(files.filter(({ path }) => path.includes("entry")));
  assert.deepEqual(
    changesTreeRows(tree).map(({ node }) => node.name),
    ["src/lib", "entry.ts"],
  );
  assert.deepEqual(buildChangesTree([]), []);
});
