const OUTLINE_LEVELS = [1, 2, 3, 4] as const;

/** 大纲中的标题。A heading in the outline. */
export type OutlineHeading = { level: (typeof OUTLINE_LEVELS)[number]; label: string };

export function isOutlineLevel(level: unknown): level is OutlineHeading["level"] {
  return OUTLINE_LEVELS.some((allowedLevel) => allowedLevel === level);
}

/** 合并连续空白并去掉首尾空白。Collapses runs of whitespace and trims. */
export function outlineLabel(text: string): string {
  return text.replace(/\s+/gu, " ").trim();
}

/** 两个大纲的每一项 level 与 label 都相同。Both outlines have equal level and label at every item. */
export function sameOutline(a: readonly OutlineHeading[], b: readonly OutlineHeading[]): boolean {
  return (
    a.length === b.length &&
    a.every(({ level, label }, index) => {
      const heading = b[index]!;
      return heading.level === level && heading.label === label;
    })
  );
}

// 16px 的 scroll-margin-top 加 8px。The 16px scroll-margin-top plus 8px.
const ACTIVE_HEADING_TOP = 24;

/**
 * 标题按页面中的垂直位置排列。`topAt` 返回标题相对滚动区域上沿的位置，`height` 为可见区域高度，单位均为 px。
 * Headings are ordered by their vertical position. `topAt` returns the position relative to the scroller's top,
 * and `height` is the visible height, both in px.
 */
export function activeHeadingIndex(
  count: number,
  topAt: (index: number) => number,
  { height, atBottom }: { height: number; atBottom: boolean },
): number | null {
  let start = 0;
  let end = count;
  while (start < end) {
    const index = start + Math.floor((end - start) / 2);
    const top = topAt(index);
    if (atBottom ? top < height : top <= ACTIVE_HEADING_TOP) start = index + 1;
    else end = index;
  }
  return start === 0 ? null : start - 1;
}
