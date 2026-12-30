import { Button, Collapsible, CollapsibleContent, CollapsibleTrigger, cn } from "@agw/components";
import { ChevronRight, Copy, FileText, Folder } from "lucide-react";
import { toast } from "sonner";

const fieldLabels = new Map([
  ["projectRelativePath", "File"],
  ["projectId", "Project ID"],
  ["directoryName", "Directory Name"],
  ["directoryId", "Directory ID"],
  ["lineNumber", "Line"],
  ["lineText", "Line text"],
  ["selectionStartLine", "Start line"],
  ["selectionEndLine", "End line"],
  ["selectedText", "Selected text"],
  ["diffSide", "Diff side"],
]);

async function copyPath(path: string) {
  try {
    await navigator.clipboard.writeText(path);
    toast.success("File path copied");
  } catch {
    toast.error("Unable to copy file path");
  }
}

export function MessageContext({
  context,
  showDivider,
}: {
  context: Readonly<Record<string, string>>;
  showDivider: boolean;
}) {
  const { projectRelativePath: path, ...rest } = context;
  const fields = Object.entries(path ? { projectRelativePath: path, ...rest } : context);
  const name =
    path?.split(/[\\/]/u).at(-1) ||
    context.directoryName ||
    (fields.length === 1 ? "1 field" : fields.length + " fields");
  const Icon = path ? FileText : Folder;

  return (
    <Collapsible className={cn("text-xs", showDivider && "mt-4 border-t border-current/10 pt-1")}>
      <CollapsibleTrigger asChild>
        <Button
          type="button"
          variant="ghost"
          size="sm"
          aria-label={"Context " + name}
          className="group/context w-full min-w-0 cursor-pointer justify-start px-0 text-xs font-normal text-(--agw-user-message-foreground)/65 hover:bg-current/5 hover:text-(--agw-user-message-foreground) focus-visible:ring-inset has-[>svg]:px-0 dark:hover:bg-current/5"
        >
          <ChevronRight
            aria-hidden="true"
            className="size-3.5 motion-safe:transition-transform group-aria-expanded/context:rotate-90"
          />
          <span className="mr-1 font-semibold">Context</span>
          <Icon aria-hidden="true" className="size-3.5" />
          <span className="truncate" title={name}>
            {name}
          </span>
        </Button>
      </CollapsibleTrigger>
      <CollapsibleContent className="@container overflow-hidden motion-safe:data-[state=open]:animate-collapsible-down motion-safe:data-[state=closed]:animate-collapsible-up">
        <dl className="space-y-2 pt-2 wrap-anywhere">
          {fields.map(([key, value]) => (
            <div
              key={key}
              className="grid gap-x-3 gap-y-0.5 @min-[25rem]:grid-cols-[7rem_minmax(0,1fr)]"
            >
              <dt className="font-medium text-(--agw-user-message-foreground)/65">
                {fieldLabels.get(key) ?? key}
              </dt>
              <dd
                className={cn(
                  "flex min-w-0 items-start justify-between gap-1.5 whitespace-pre-wrap",
                  key.endsWith("Id") && "font-mono text-(--agw-user-message-foreground)/65",
                )}
              >
                <span className="min-w-0">{value}</span>
                {key === "projectRelativePath" && path && (
                  <Button
                    type="button"
                    variant="ghost"
                    size="icon-sm"
                    aria-label="Copy file path"
                    title="Copy file path"
                    className="-my-1 size-6 cursor-pointer text-(--agw-user-message-foreground)/65 hover:bg-current/5 hover:text-(--agw-user-message-foreground) focus-visible:ring-inset dark:hover:bg-current/5"
                    onClick={() => copyPath(path)}
                  >
                    <Copy className="size-3.5" aria-hidden="true" />
                  </Button>
                )}
              </dd>
            </div>
          ))}
        </dl>
      </CollapsibleContent>
    </Collapsible>
  );
}
