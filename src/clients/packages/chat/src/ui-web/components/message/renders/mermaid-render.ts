import React from "react";

export type Diagram = { image?: { src: string; alt: string }; error?: string };
type FrameResult = { svg: string; title?: string } | { error: string };

const failure = "Unable to render Mermaid diagram";
let renderer: HTMLIFrameElement | undefined;
let queue = Promise.resolve();
let renderId = 0;

async function readAsset(url: URL) {
  const response = await fetch(url, { redirect: "error" });
  if (!response.ok) throw new Error(failure);
  return response.text();
}

// 子页面没有网络权限。宿主只加载打包的脚本，消息内容不进入 srcdoc。
// The frame cannot fetch resources. Only bundled scripts go into srcdoc, never message content.
async function createRenderer() {
  const [library, script] = await Promise.all([
    readAsset(new URL("mermaid/dist/mermaid.min.js", import.meta.url)),
    readAsset(new URL("./mermaid-frame.js", import.meta.url)),
  ]);
  const frame = document.createElement("iframe");
  frame.setAttribute("sandbox", "allow-scripts");
  frame.setAttribute("aria-hidden", "true");
  frame.tabIndex = -1;
  frame.style.cssText = "position:fixed;visibility:hidden;left:-1200px;width:1000px;height:800px";
  const nonce = btoa(String.fromCharCode(...crypto.getRandomValues(new Uint8Array(16))));
  const ready = new Promise<void>((resolve, reject) => {
    const timer = setTimeout(() => {
      frame.remove();
      reject(new Error(failure));
    }, 15000);
    frame.onload = () => {
      clearTimeout(timer);
      resolve();
    };
  });
  frame.srcdoc = `<!doctype html><meta http-equiv="Content-Security-Policy"
    content="default-src 'none'; script-src 'nonce-${nonce}'; style-src 'unsafe-inline'; base-uri 'none'; form-action 'none'">
    <script nonce="${nonce}">${library}</script><script nonce="${nonce}">${script}</script>`;
  document.body.append(frame);
  await ready;
  return frame;
}

async function render(
  code: string,
  theme: string,
  background: string,
  signal: AbortSignal,
): Promise<Diagram> {
  renderer ??= await createRenderer();
  signal.throwIfAborted();
  const frame = renderer;
  const { port1, port2 } = new MessageChannel();
  const result = await new Promise<FrameResult>((resolve, reject) => {
    const timer = setTimeout(() => {
      frame.remove();
      renderer = undefined;
      port1.close();
      reject(new Error(failure));
    }, 15000);
    port1.onmessage = (event) => {
      clearTimeout(timer);
      port1.close();
      resolve(event.data);
    };
    frame.contentWindow!.postMessage(
      { id: `chat-mermaid-${++renderId}`, code, theme, background },
      "*",
      [port2],
    );
  });
  if ("error" in result) return result;
  signal.throwIfAborted();
  const src = "data:image/svg+xml;charset=utf-8," + encodeURIComponent(result.svg);
  const image = new Image();
  image.src = src;
  await image.decode();
  return { image: { src, alt: result.title || "Mermaid diagram" } };
}

export function useMermaidDiagram(code: string): Diagram {
  const [result, setResult] = React.useState<Diagram>({});
  const tooLong = code.length > 50_000;
  React.useEffect(() => {
    if (tooLong) return;
    const root = document.documentElement;
    let current: AbortController | undefined;
    let appearance = "";
    const update = () => {
      const theme = root.classList.contains("dark") ? "dark" : "neutral";
      const background = getComputedStyle(root).getPropertyValue("--background").trim();
      if (appearance === theme + background) return;
      appearance = theme + background;
      current?.abort();
      current = new AbortController();
      const { signal } = current;
      // 同一页面依次应用主题和渲染，跳过等待期间已卸载的代码块。
      // Serialize theme changes with rendering and skip blocks unmounted while waiting.
      queue = queue.then(async () => {
        if (signal.aborted) return;
        try {
          const diagram = await render(code, theme, background, signal);
          if (!signal.aborted) setResult(diagram);
        } catch {
          if (!signal.aborted) setResult({ error: failure });
        }
      });
    };
    const observer = new MutationObserver(update);
    observer.observe(root, { attributes: true, attributeFilter: ["class", "style"] });
    update();
    return () => {
      current?.abort();
      observer.disconnect();
    };
  }, [code, tooLong]);
  if (tooLong) return { error: "Mermaid diagrams support up to 50,000 characters" };
  return result;
}
