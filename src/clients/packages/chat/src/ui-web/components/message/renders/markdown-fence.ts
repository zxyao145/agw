import { fromMarkdown, type Extension } from "mdast-util-from-markdown";

// 第一个围栏开始收集源码，第二个才结束。文档末尾也会结束 code 节点。
// Only a second fence closes the block explicitly. EOF also ends the code node.
const fenceExtension: Extension = {
  enter: {
    codeFencedFence() {
      const code = this.stack.findLast((node) => node.type === "code");
      if (code) {
        code.data = {
          ...code.data,
          hProperties: { "data-fence": this.data.flowCodeInside ? "closed" : "open" },
        };
      }
    },
  },
};

export function remarkFence(this: { data(): object }) {
  const data: { fromMarkdownExtensions?: Extension[] } = this.data();
  (data.fromMarkdownExtensions ??= []).push(fenceExtension);
}

export function isClosedFence(raw: string): boolean {
  const block = fromMarkdown(raw, { mdastExtensions: [fenceExtension] }).children[0];
  return block?.type === "code" && block.data?.hProperties?.["data-fence"] === "closed";
}
