import assert from "node:assert/strict";
import test from "node:test";
import { formatCommitDate, formatCommitDateTooltip, formatCompareDate } from "./time";

test("FormatCommitDate_WithinSevenDays_UsesRelativeTime", () => {
  const now = new Date("2026-11-10T12:00:00.000Z");
  const value = "2026-11-08T12:00:00.000Z";

  assert.equal(
    formatCommitDate(value, now),
    new Intl.RelativeTimeFormat(undefined, { numeric: "auto" }).format(-2, "day"),
  );
});

test("FormatCommitDate_OutsideSevenDays_UsesLocalIsoDate", () => {
  const value = new Date(2026, 9, 31, 12);

  assert.equal(
    formatCommitDate(value.toISOString(), new Date("2026-11-10T12:00:00.000Z")),
    "2026-10-31",
  );
});

test("FormatCommitDateTooltip_ValidTimestamp_IncludesLocalTimeAndOffset", () => {
  const value = formatCommitDateTooltip("2026-11-10T12:34:56.000Z");

  assert.match(value, /\d{2}:\d{2}:\d{2}/u);
  assert.match(value, /(?:GMT|UTC)[+-]/u);
});

test("FormatCompareDate_ValidTimestamp_UsesLocalIsoDateAndTime", () => {
  const value = formatCompareDate("2026-11-10T12:34:56.000Z");

  assert.match(value, /^\d{4}-\d{2}-\d{2} \d{2}:\d{2}$/u);
});
