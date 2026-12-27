import assert from "node:assert/strict";
import { test, type TestContext } from "node:test";
import type { ConversationPage, ConversationSummary } from "@agw/projects";
import {
  conversationTime,
  groupConversationsByDate,
  insertActiveConversation,
  mergeConversationPages,
  nextLocalMidnight,
} from "./conversation-date-groups";
import { retainVisibleSelection, selectConversationRange } from "./conversation-range-selection";

function useTimeZone(t: TestContext, zone: string) {
  const previous = process.env.TZ;
  process.env.TZ = zone;
  t.after(() => {
    if (previous === undefined) delete process.env.TZ;
    else process.env.TZ = previous;
  });
}

function conversation(
  conversationId: string,
  updateTime: string | null,
  createTime = "2026-12-11T00:15:00Z",
): ConversationSummary {
  return {
    conversationId,
    createTime,
    updateTime,
    title: conversationId,
    projectId: "project",
    contextId: conversationId,
    kind: "native",
    extensionId: "host",
    openToExtensions: true,
    executionCount: 0,
    messageCount: 0,
  };
}

test("GroupConversationsByDate_LocalMidnight_GroupsByEffectiveTimeInServerOrder", (t) => {
  useTimeZone(t, "Asia/Singapore");
  const items = [
    conversation("1", "2026-12-12T16:00:00Z"),
    conversation("2", "2026-12-12T15:59:00Z"),
    conversation("3", "2026-12-11T09:30:00+08:00"),
    conversation("4", null),
  ];
  const groups = groupConversationsByDate(items, new Date("2026-12-13T08:00:00+08:00"));
  assert.deepEqual(
    groups.map(({ dateKey, label, items }) => [
      dateKey,
      label,
      items.map(({ conversation }) => conversation.conversationId),
    ]),
    [
      ["2026-12-13", "Today", ["1"]],
      ["2026-12-12", "Yesterday", ["2"]],
      ["2026-12-11", "2026-12-11", ["3", "4"]],
    ],
  );
  assert.equal(groups[2]!.items[1]!.time.toISOString(), "2026-12-11T00:15:00.000Z");
  assert.equal(
    conversationTime(conversation("5", "2026-12-13T00:00:00+08:00")).getTime(),
    groups[0]!.items[0]!.time.getTime(),
  );
  assert.throws(() => conversationTime(conversation("invalid", "")), /Invalid timestamp/);
});

test("GroupConversationsByDate_CalendarBoundaries_KeepsPaddedDateKeys", (t) => {
  useTimeZone(t, "Asia/Singapore");
  for (const [created, now, expected] of [
    ["2025-12-31T03:00Z", "2026-01-01T00:00+08:00", "2025-12-31"],
    ["2024-02-29T03:00Z", "2024-03-01T00:00+08:00", "2024-02-29"],
    ["2024-03-01T03:00Z", "2024-03-02T00:00+08:00", "2024-03-01"],
  ]) {
    const group = groupConversationsByDate([conversation("1", created!)], new Date(now!))[0]!;
    assert.equal(group.label, "Yesterday");
    assert.equal(group.dateKey, expected);
  }
});

test("NextLocalMidnight_DaylightSavingChanges_FollowsTheLocalCalendar", (t) => {
  useTimeZone(t, "America/New_York");
  for (const [date, next, hours] of [
    ["2026-03-08T00:00-05:00", "2026-03-09T00:00-04:00", 23],
    ["2026-11-01T00:00-04:00", "2026-11-02T00:00-05:00", 25],
  ] as const) {
    const now = new Date(date);
    const midnight = nextLocalMidnight(now);
    assert.equal(midnight.getTime(), new Date(next).getTime());
    assert.equal(midnight.getTime() - now.getTime(), hours * 3_600_000);
    assert.equal(
      groupConversationsByDate([conversation("1", date)], midnight)[0]?.label,
      "Yesterday",
    );
  }
});

test("MergeConversationPages_OverlappingPagesAndActiveDetail_PreservesFirstRecords", () => {
  const time = "2026-12-13T00:00:00Z";
  const page = (pageIndex: number, items: ConversationSummary[]): ConversationPage => ({
    pageIndex,
    items,
    total: 3,
    pageSize: 2,
  });
  const first = page(1, [conversation("3", time), conversation("1", time)]);
  const active = conversation("2", time);
  const withActive = insertActiveConversation(mergeConversationPages([first]), active);
  assert.deepEqual(
    withActive.map(({ conversationId }) => conversationId),
    ["3", "2", "1"],
  );
  const pageRecord = { ...active, title: "Paged title" };
  const second = page(2, [{ ...first.items[1]!, title: "Duplicate" }, pageRecord]);
  const merged = insertActiveConversation(mergeConversationPages([first, second]), active);
  assert.deepEqual(merged, [...first.items, pageRecord]);
  assert.equal(groupConversationsByDate(merged, new Date(time)).length, 1);
});

test("SelectConversationRange_CollapsedDates_SkipsHiddenRowsAndResetsHiddenAnchor", () => {
  const visible = ["a", "b", "e", "f"];
  const selection = selectConversationRange(visible, "b", "f");
  assert.deepEqual([...selection.selectedIds], ["b", "e", "f"]);
  const remaining = retainVisibleSelection(selection, ["e", "f"]);
  assert.deepEqual([...remaining.selectedIds], ["e", "f"]);
  assert.equal(remaining.anchorId, null);
  assert.deepEqual(selectConversationRange(["e", "f"], remaining.anchorId, "f"), {
    anchorId: "f",
    selectedIds: new Set(["f"]),
  });
});

test("SelectConversationRange_DuplicateRows_KeepsTheRowAnchorAndCountsEachConversationOnce", () => {
  const visible = ["favorites:c", "favorites:a", "history:a", "history:b", "history:c"];
  const selection = selectConversationRange(visible, "favorites:c", "history:c");
  assert.deepEqual([...selection.selectedIds], ["c", "a", "b"]);
  assert.deepEqual(retainVisibleSelection(selection, visible.slice(2)), {
    anchorId: null,
    selectedIds: new Set(["a", "b", "c"]),
  });
  assert.deepEqual(selectConversationRange(visible, "history:a", "history:b"), {
    anchorId: "history:a",
    selectedIds: new Set(["a", "b"]),
  });
});

test("InsertActiveConversation_SubMillisecondUpdates_UsesIdOnlyForEqualInstants", () => {
  const newer = conversation("1", "2026-12-13T00:00:00.1239000Z");
  const older = conversation("9", "2026-12-13T00:00:00.1231000Z");
  const active = conversation("5", null, "2026-12-13T08:00:00.1235000+08:00");
  const equal = conversation("6", "2026-12-13T00:00:00.1235Z");

  assert.deepEqual(insertActiveConversation([newer, equal, older], active), [
    newer,
    equal,
    active,
    older,
  ]);
});
