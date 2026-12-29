import { Button } from "@agw/components";
import { getMessagePreview } from "@agw/chat-core";
import { ChevronDown, ChevronUp } from "lucide-react";
import { MarkdownView } from "./markdown-renderer";
import { useState } from "react";
import { MessageNode } from "../types";

export function getReasoningPreview(content: string): string {
  return getMessagePreview(content);
}

const Reasoning = ({ node }: { node: MessageNode }) => {
  const [expanded, setExpanded] = useState(false);
  const preview = getReasoningPreview(node.content);

  return (
    <div className="msg-content text-muted-foreground ">
      <div className="flex justify-between items-start gap-2">
        <Button
          type="button"
          variant="ghost"
          size="icon"
          className="h-lh w-fit bg-none hover:bg-transparent dark:hover:bg-transparent"
          aria-expanded={expanded}
          aria-label={expanded ? "Collapse reasoning" : "Expand reasoning"}
          onClick={() => setExpanded((current) => !current)}
        >
          {expanded ? <ChevronUp size={4} /> : <ChevronDown size={4} />}
        </Button>

        <div className="flex flex-1 flex-col">
          <MarkdownView markdown={expanded ? node.content : preview} mermaid={expanded} />
        </div>
      </div>
    </div>
  );
};

export default Reasoning;
