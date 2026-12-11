import { mountFloatingChatButton } from "@agw/extension-sdk";
import { createElement, Languages } from "lucide";
import type {
  AgwFloatingChatButtonBridge,
  FloatingChatButtonDrag,
  FloatingChatButtonViewState,
} from "../shared/contracts/floating-chat";

declare global {
  interface Window {
    agwFloatingChatButton: AgwFloatingChatButtonBridge;
  }
}

const bridge = window.agwFloatingChatButton;
const parameters = new URL(location.href).searchParams;
const label = parameters.get("label");
if (label !== null) {
  document.title = label;
  document.documentElement.style.colorScheme = "light dark";
}

function renderState(state: FloatingChatButtonViewState): void {
  document.body.style.setProperty("--popover", state.background);
  document.body.style.setProperty("--popover-foreground", state.foreground);
  document.body.style.setProperty("--border", state.border);
  document.body.style.setProperty("--floating-chat-x", `${state.dragging ? state.x : 0}px`);
  document.body.style.setProperty("--floating-chat-y", `${state.dragging ? state.y : 0}px`);
  if (state.size) {
    button.style.width = `${state.size.width}px`;
    button.style.height = `${state.size.height}px`;
    button.style.overflow = "hidden";
  }
  if (state.expanded !== undefined) button.setAttribute("aria-expanded", String(state.expanded));
}

mountFloatingChatButton(document.body, {
  ...(label === null ? {} : { label }),
  onOpen: () => bridge.open(),
  onDrag: (drag: FloatingChatButtonDrag) => bridge.drag(drag),
});
const button = document.querySelector("button")!;
const text = parameters.get("text");
if (parameters.get("icon") === "Languages") {
  button.classList.add("floating-button-capsule");
  const icon = createElement(Languages, { width: 18, height: 18, "aria-hidden": "true" });
  if (text === null) {
    button.replaceChildren(icon);
  } else {
    const content = document.createElement("span");
    content.className = "floating-button-content";
    const caption = document.createElement("span");
    caption.className = "floating-button-caption";
    caption.textContent = text;
    content.append(icon, caption);
    button.replaceChildren(content);
  }
}
bridge.onState(renderState);

async function initialize(): Promise<void> {
  renderState(await bridge.getState());
  bridge.ready();
}

void initialize();
