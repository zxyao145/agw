// 此脚本只在隔离页面运行。源码始终通过消息传入。
// This script runs only in the sandbox. Diagram text arrives exclusively by message.
mermaid.initialize({ startOnLoad: false });

function diagramImage(svg, background) {
  const template = document.createElement("template");
  template.innerHTML = svg;
  const image = template.content.querySelector("svg");
  const { width, height } = image.viewBox.baseVal;
  if (!(width > 0 && height > 0)) throw new Error("Invalid diagram dimensions");
  image.setAttribute("width", String(Math.ceil(width)));
  image.setAttribute("height", String(Math.ceil(height)));
  image.style.removeProperty("max-width");
  image.style.backgroundColor = background;
  // XMLSerializer 自动补充 foreignObject 子元素的命名空间。
  // XMLSerializer supplies the namespace of elements inside foreignObject.
  for (const node of image.querySelectorAll("[xmlns]")) node.removeAttributeNS(null, "xmlns");
  return {
    svg: new XMLSerializer().serializeToString(image),
    title: image.querySelector(":scope > title")?.textContent,
  };
}

window.addEventListener("message", async (event) => {
  if (event.source !== parent || !event.ports[0]) return;
  const port = event.ports[0];
  const { id, code, theme, background } = event.data;
  try {
    mermaid.initialize({
      startOnLoad: false,
      securityLevel: "strict",
      suppressErrorRendering: true,
      theme,
      maxEdges: 500,
      secure: [
        "secure",
        "securityLevel",
        "startOnLoad",
        "suppressErrorRendering",
        "maxTextSize",
        "maxEdges",
        "theme",
        "themeVariables",
        "themeCSS",
        "dompurifyConfig",
      ],
    });
    const { svg } = await mermaid.render(id, code);
    port.postMessage(diagramImage(svg, background));
  } catch (error) {
    const message = String(error?.message ?? error);
    const line = /(?:Parse|Lexical) error on line (\d+)/i.exec(message)?.[1];
    if (line) port.postMessage({ error: "Invalid Mermaid diagram at line " + line });
    else if (message.includes("Edge limit exceeded"))
      port.postMessage({ error: "Mermaid diagrams support up to 500 edges" });
    else if (error?.hash || error?.name === "UnknownDiagramError")
      port.postMessage({ error: "Invalid Mermaid diagram" });
    else port.postMessage({ error: "Unable to render Mermaid diagram" });
  } finally {
    port.close();
  }
});
