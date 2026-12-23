import * as React from "react";
import { LoaderCircle, Search, X } from "lucide-react";
import { Button, Input } from "@agw/components";
import { useInfiniteQuery } from "@agw/components/query";
import { searchFileContents, type FileContentMatch } from "../../../services/files";
import { ExplorerFileIcon } from "./explorer-icon";
import { useProjectFileScope } from "./project-file-scope";

function preview(text: string, keyword: string) {
  const at = text.toLowerCase().indexOf(keyword.toLowerCase());
  if (at < 0) return text;
  const start = Math.max(0, at - 20);
  return (
    <>
      {start > 0 && "…"}
      {text.slice(start, at)}
      <mark className="rounded-sm bg-primary/20 font-semibold text-foreground">
        {text.slice(at, at + keyword.length)}
      </mark>
      {text.slice(at + keyword.length)}
    </>
  );
}

export function ExplorerContentSearch({
  projectId,
  onOpen,
  onClose,
}: {
  projectId: string;
  onOpen(path: string, lineNumber: number): void;
  onClose(): void;
}) {
  const { directoryId } = useProjectFileScope();
  const [value, setValue] = React.useState("");
  const [keyword, setKeyword] = React.useState("");
  React.useEffect(() => {
    const timer = setTimeout(() => setKeyword(value), 300);
    return () => clearTimeout(timer);
  }, [value]);
  const search = useInfiniteQuery({
    queryKey: ["file-contents", projectId, directoryId, keyword],
    initialPageParam: undefined as FileContentMatch | undefined,
    queryFn: ({ pageParam, signal }) =>
      searchFileContents(projectId, directoryId, keyword, pageParam, signal),
    getNextPageParam: (page) => (page.hasMore ? page.matches.at(-1) : undefined),
    enabled: !!keyword.trim() && keyword === value,
    gcTime: 0,
    retry: false,
    refetchOnWindowFocus: false,
  });
  const matches = search.data?.pages.flatMap((page) => page.matches) ?? [];
  const ready = !!value.trim() && value === keyword;
  return (
    <div
      className="agw-file-search flex min-h-0 flex-1 flex-col"
      onKeyDown={(event) => {
        if (event.key === "Escape" && !event.nativeEvent.isComposing) {
          event.stopPropagation();
          onClose();
        }
      }}
    >
      <div className="relative mx-2 mb-1">
        <Search className="pointer-events-none absolute top-2 left-2 size-4 text-muted-foreground" />
        <Input
          aria-label="Search file contents"
          autoFocus
          className="h-8 pr-8 pl-8 text-13"
          maxLength={256}
          placeholder="Search file contents"
          value={value}
          onChange={(event) => setValue(event.target.value)}
          onKeyDown={(event) => {
            if (event.key === "Enter" && !event.nativeEvent.isComposing) {
              if (ready && !search.isFetching) void search.refetch();
              else setKeyword(value);
            }
          }}
        />
        <Button
          type="button"
          size="icon-sm"
          variant="ghost"
          className="absolute top-0 right-0 cursor-pointer"
          aria-label="Close search"
          onClick={onClose}
        >
          <X />
        </Button>
      </div>
      <div className="agw-scrollbar min-h-0 flex-1 overflow-y-auto px-2 pb-2">
        <p role="status" className="px-2 py-1.5 text-xs text-muted-foreground tabular-nums">
          {!value.trim()
            ? "Search text files up to 5 MiB in this project directory."
            : !ready || search.isPending
              ? "Searching…"
              : search.isError
                ? search.error.message
                : matches.length
                  ? matches.length +
                    (search.hasNextPage ? "+" : "") +
                    (matches.length === 1 ? " matching line" : " matching lines")
                  : "No matches"}
        </p>
        {ready &&
          matches.map((match, i) => (
            <React.Fragment key={match.path + ":" + match.lineNumber}>
              {matches[i - 1]?.path !== match.path && (
                <div
                  className="mt-1 flex items-center gap-1.5 px-2 py-1 text-13 font-medium"
                  title={match.path}
                >
                  <ExplorerFileIcon name={match.path.split("/").at(-1)!} />
                  <span dir="rtl" className="min-w-0 truncate text-left">
                    <bdi dir="ltr">{match.path}</bdi>
                  </span>
                </div>
              )}
              <Button
                type="button"
                variant="ghost"
                size="sm"
                className="w-full cursor-pointer justify-start gap-2 px-2 text-left font-normal"
                title={match.preview}
                onClick={() => onOpen(match.path, match.lineNumber)}
              >
                <span className="min-w-6 text-right text-11 text-muted-foreground tabular-nums">
                  {match.lineNumber}
                </span>
                <span className="truncate font-mono text-xs">
                  {preview(match.preview, keyword)}
                </span>
              </Button>
            </React.Fragment>
          ))}
        {ready && search.hasNextPage && (
          <Button
            size="sm"
            variant="ghost"
            className="w-full cursor-pointer"
            disabled={search.isFetching}
            onClick={() => void search.fetchNextPage()}
          >
            {search.isFetchingNextPage && <LoaderCircle className="animate-spin" />}Show more
          </Button>
        )}
      </div>
    </div>
  );
}
