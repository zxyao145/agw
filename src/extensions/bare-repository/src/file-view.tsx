import type { ContextProject, ExtensionApi, RepositoryBlob } from "@agw/extension-sdk";
import { Eye } from "lucide-react";
import { Fragment, jsx, jsxs } from "react/jsx-runtime";
import { toJsxRuntime, type Jsx } from "hast-util-to-jsx-runtime";
import { useEffect, useMemo, useState } from "react";
import { Badge, RefChip, VirtualList } from "./ui";
import { errorMessage, startView, type FileParams, type OpenRequest } from "./view";
import { highlightLines } from "./git/highlight";
import "./ui/styles.css";

function isFileParams(value: unknown): value is FileParams {
  const params = value as Partial<FileParams> | null;
  return Boolean(params?.repository && params.ref && params.path);
}

function formatSize(bytes: number): string {
  return bytes < 1024
    ? `${bytes} B`
    : bytes < 1024 * 1024
      ? `${(bytes / 1024).toFixed(1)} KB`
      : `${(bytes / 1024 / 1024).toFixed(1)} MB`;
}

/** 仓库引用中的只读文件视图。A read-only file view at a repository ref. */
function RepositoryFile({
  api,
  project,
  request,
}: {
  api: ExtensionApi;
  project: ContextProject;
  request: OpenRequest;
}) {
  const [file, setFile] = useState<FileParams | null>(null);
  const [blob, setBlob] = useState<RepositoryBlob | null>(null);
  const [error, setError] = useState("");

  // 只有带文件参数的打开请求替换当前文件。Only open requests with file params replace the current file.
  useEffect(() => {
    if (isFileParams(request.params)) setFile(request.params);
  }, [request]);

  useEffect(() => {
    if (!file) return;
    let active = true;
    setBlob(null);
    setError("");
    api.repositories
      .blob({ projectId: project.id, ...file })
      .then((value) => active && setBlob(value))
      .catch((caught: unknown) => active && setError(errorMessage(caught)));
    return () => {
      active = false;
    };
  }, [api, project.id, file]);

  const content = blob?.content?.replace(/\r?\n$/u, "") ?? "";
  const lines = file && blob && !blob.isBinary && !blob.tooLarge ? content.split(/\r?\n/u) : [];
  const highlighted = useMemo(
    () =>
      file && blob && !blob.isBinary && !blob.tooLarge ? highlightLines(content, file.path) : null,
    [blob, content, file?.path],
  );

  if (!file)
    return (
      <main className="centered">
        <p>Select a file in the Repositories sidebar.</p>
      </main>
    );

  const pathParts = file.path.split("/");
  const fileName = pathParts.at(-1) ?? file.path;
  const directory = pathParts.slice(0, -1).join("/");
  const commitRef = /^(?:[0-9a-f]{40}|[0-9a-f]{64})$/iu.test(file.ref);
  return (
    <main className="file">
      <header className="file-head">
        <div className="file-title">
          <strong title={file.path}>{fileName}</strong>
          <span className="file-path">
            {directory ? `${file.repository}/${directory}` : file.repository}
          </span>
        </div>
        <div className="actions">
          <RefChip kind={commitRef ? "commit" : "local"}>
            {commitRef ? file.ref.slice(0, 7) : file.ref}
          </RefChip>
          <Badge tone="outline">
            <Eye size={12} /> Read-only
          </Badge>
          {blob && <Badge>{formatSize(blob.size)}</Badge>}
        </div>
      </header>
      {error ? (
        <p className="error inset" role="alert">
          {error}
        </p>
      ) : !blob ? (
        <p className="hint">Loading…</p>
      ) : blob.isBinary ? (
        <p className="hint">Binary file ({formatSize(blob.size)}); its contents are not shown.</p>
      ) : blob.tooLarge ? (
        <p className="hint">This file is too large to show ({formatSize(blob.size)}).</p>
      ) : (
        <div className="code" role="region" aria-label={`${file.path} at ${file.ref}`}>
          <VirtualList
            items={lines}
            getItemKey={(_, index) => index}
            estimateSize={22}
            label="File contents"
            className="file-lines"
            renderItem={(line, index) => (
              <div className="file-line" data-line-number={index + 1}>
                <span className="line-number" aria-hidden="true">
                  {index + 1}
                </span>
                <code className="line">
                  {highlighted
                    ? toJsxRuntime(
                        { type: "root", children: highlighted[index] ?? [] },
                        { Fragment, jsx: jsx as Jsx, jsxs: jsxs as Jsx },
                      )
                    : line || " "}
                </code>
              </div>
            )}
          />
        </div>
      )}
    </main>
  );
}

startView(({ api, project, request }) => (
  <RepositoryFile api={api} project={project} request={request} />
));
