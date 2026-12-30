import { MessageContentType } from "@agw/api";
import { MessageNode } from "../types";
import { MarkdownView } from "./markdown-renderer";

export default function TextContent({ node }: { node: MessageNode }) {
  if (!node.content) {
    return null;
  }
  return (
    <div className="msg-content">
      <MarkdownView
        markdown={node.content}
        mermaid={
          node.type !== MessageContentType.FunctionCallContent &&
          node.type !== MessageContentType.FunctionResultContent
        }
      />
    </div>
  );
}
