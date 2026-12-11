export const EXTENSION_FLOATING_BUTTON_SWITCH = "--agw-extension-floating-button";
export const EXTENSION_FLOATING_BUTTON_CHANNEL = "agw:extension-floating-button";

export type FloatingChatButtonRequest = {
  owner: string | null;
  background: string;
  foreground: string;
  border: string;
  focus?: boolean;
};

export type FloatingChatButtonViewState = {
  background: string;
  foreground: string;
  border: string;
  x: number;
  y: number;
  dragging: boolean;
  size?: { width: number; height: number };
  expanded?: boolean;
};

export type FloatingChatButtonDrag = {
  phase: "start" | "move" | "end" | "cancel";
  screenX: number;
  screenY: number;
};

export type AgwFloatingChatButtonBridge = {
  getState(): Promise<FloatingChatButtonViewState>;
  ready(): void;
  drag(drag: FloatingChatButtonDrag): void;
  open(): void;
  onState(listener: (state: FloatingChatButtonViewState) => void): () => void;
};
