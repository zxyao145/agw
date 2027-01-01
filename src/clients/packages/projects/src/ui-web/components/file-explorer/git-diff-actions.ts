import { apiGet, apiPost, type components } from "@agw/api";
import type { CodeDiffTarget } from "@agw/code-view";
import { downloadFile, writeFile, type GitDiffResponse } from "../../../services/files";

type Line = components["schemas"]["RepositoryDiffLine"];

function normalize(text: string) {
  return text.replace(/^\uFEFF/, "").replaceAll("\r\n", "\n");
}

function stale(): never {
  throw new Error("The file or index changed. Refresh the diff and try again.");
}

/** 将编辑器两侧的行号映射到 Server 返回的差异。Map both editor sides to the Server's diff. */
function selectedDiffLines(lines: Line[], target: CodeDiffTarget, diff: GitDiffResponse) {
  const original: string[] = [];
  const modified: string[] = [];
  const selected: number[] = [];
  const { changes, selection } = target;
  const cursor = { original: 0, modified: 0 };
  for (const [index, line] of lines.entries()) {
    if (line.kind !== "+") original.push(line.text);
    if (line.kind !== "-") modified.push(line.text);
    if (line.kind === " ") continue;
    const side = line.kind === "+" ? "modified" : "original";
    const number = side === "modified" ? modified.length : original.length;
    while (cursor[side] < changes.length && changes[cursor[side]]![`${side}EndLineNumber`] < number)
      cursor[side]++;
    const change = changes[cursor[side]];
    if (!change || number < change[`${side}StartLineNumber`]) continue;
    if (selection) {
      const first = change[`${selection.side}StartLineNumber`];
      const last = change[`${selection.side}EndLineNumber`];
      const paired = Math.min(last, first + number - change[`${side}StartLineNumber`]);
      if (paired < selection.start || paired > selection.end) continue;
    }
    selected.push(index);
  }
  if (
    normalize(original.join("")) !== normalize(diff.originalContent ?? "") ||
    normalize(modified.join("")) !== normalize(diff.modifiedContent ?? "")
  )
    stale();
  if (selected.length === 0) throw new Error("No changed lines in this selection.");
  return selected;
}

export async function applyDiffAction(
  projectId: string,
  filePath: string,
  diff: GitDiffResponse,
  target: CodeDiffTarget,
  action: "stage" | "unstage" | "discard",
) {
  const unstage = action === "unstage";
  const result = await apiGet("/api/files/repositories/file-line-diff", {
    params: { query: { projectId, path: filePath, unstage } },
  });
  if (!result) stale();
  const { repository, branch, path, diff: preview } = result;
  const input = { projectId, repository, branch, path, ...(unstage && { unstage }) };
  const lines = selectedDiffLines(preview.lines, target, diff);
  const selected = new Set(lines);
  if (action !== "discard") {
    await apiPost("/api/files/repositories/stage-lines", {
      body: { ...input, version: preview.version, lines },
    });
    // 只更新暂存区所在的一侧。Update only the pane showing the index.
    const complete = preview.lines.every((line, index) => line.kind === " " || selected.has(index));
    const selectedKind = unstage ? "-" : "+";
    const content = complete
      ? unstage
        ? diff.originalContent
        : diff.modifiedContent
      : preview.lines
          .filter(
            (line, index) =>
              line.kind === " " || (line.kind === selectedKind) === selected.has(index),
          )
          .map((line) => line.text)
          .join("");
    return {
      ...diff,
      [unstage ? "modifiedContent" : "originalContent"]: content,
      unchanged: complete,
    };
  }
  if (
    lines.length === preview.lines.length &&
    (diff.modifiedContent === null || diff.originalContent === null)
  ) {
    await apiPost("/api/files/repositories/discard-change", {
      body: { ...input, status: diff.modifiedContent === null ? "deleted" : "untracked" },
    });
    return;
  }
  const bytes = diff.modifiedContent === null ? null : await downloadFile(projectId, filePath);
  const current = new TextDecoder("utf-8", { fatal: true, ignoreBOM: true }).decode(
    bytes ?? undefined,
  );
  if (normalize(current) !== normalize(diff.modifiedContent ?? "")) stale();
  const working = current.split(/(?<=\n)/);
  let position = 0;
  const text = preview.lines
    .map((line, index) => {
      if (line.kind === "-") return selected.has(index) ? line.text : "";
      const existing = working[position++];
      return selected.has(index) ? "" : existing;
    })
    .join("");
  const expectedSha256 =
    bytes &&
    Array.from(new Uint8Array(await crypto.subtle.digest("SHA-256", bytes.slice())), (part) =>
      part.toString(16).padStart(2, "0"),
    ).join("");
  await writeFile(
    projectId,
    filePath,
    text,
    expectedSha256 ? { overwrite: true, expectedSha256 } : { createParents: true },
  );
}
