import type { SuggestionOptions, SuggestionProps } from "@tiptap/suggestion";

type MenuState<T> = {
  readonly items: readonly T[];
  readonly query: string;
  readonly loading: boolean;
  readonly selected: number;
  choose(item: T): void;
};

export class SuggestionMenuStore<T> {
  /** 菜单的元素，由 suggestion 插件放进页面并定位。The menu element, mounted and positioned by the suggestion
   *  plugin. */
  public readonly element = document.createElement("div");
  private state: MenuState<T> | null = null;
  private readonly listeners = new Set<() => void>();

  public readonly subscribe = (listener: () => void): (() => void) => {
    this.listeners.add(listener);
    return () => this.listeners.delete(listener);
  };

  public readonly getSnapshot = (): MenuState<T> | null => this.state;

  public readonly render: NonNullable<SuggestionOptions<T, T>["render"]> = () => {
    let unmount: (() => void) | undefined;
    return {
      onStart: (props) => {
        unmount = props.mount(this.element);
        this.show(props);
      },
      onUpdate: (props) => this.show(props),
      onExit: () => {
        unmount?.();
        unmount = undefined;
        this.set(null);
      },
      onKeyDown: ({ event, view }) => !view.composing && !event.isComposing && this.keyDown(event),
    };
  };

  public show(props: Pick<SuggestionProps<T, T>, "items" | "query" | "loading" | "command">): void {
    const sameItems =
      this.state !== null &&
      this.state.items.length === props.items.length &&
      this.state.items.every((item, index) => item === props.items[index]);
    this.set({
      items: props.items,
      query: props.query,
      loading: props.loading,
      selected: sameItems ? this.state!.selected : 0,
      choose: props.command,
    });
  }

  /** 选中第 `index` 项（鼠标移到该项上）。Selects item `index` (the mouse moved over it). */
  public select(index: number): void {
    const state = this.state;
    if (state === null || state.selected === index) return;
    this.set({ ...state, selected: index });
  }

  /** 菜单打开并有项目时处理方向键与 Enter。Handles the arrow keys and Enter while the menu is open with items. */
  private keyDown(event: KeyboardEvent): boolean {
    const state = this.state;
    if (state === null || state.items.length === 0) return false;
    const count = state.items.length;
    if (event.key === "ArrowDown" || event.key === "ArrowUp") {
      const step = event.key === "ArrowDown" ? 1 : count - 1;
      this.set({ ...state, selected: (state.selected + step) % count });
      return true;
    }
    if (event.key === "Enter") {
      state.choose(state.items[state.selected]);
      return true;
    }
    return false;
  }

  private set(state: MenuState<T> | null): void {
    this.state = state;
    for (const listener of this.listeners) listener();
  }
}
