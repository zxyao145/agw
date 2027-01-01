const DAY_MS = 24 * 60 * 60 * 1000;
const RELATIVE_LIMIT_MS = 7 * DAY_MS;
const RELATIVE_UNITS = [
  [365 * DAY_MS, "year"],
  [30 * DAY_MS, "month"],
  [7 * DAY_MS, "week"],
  [DAY_MS, "day"],
  [60 * 60 * 1000, "hour"],
  [60 * 1000, "minute"],
  [1000, "second"],
] as const;

const calendarDate = new Intl.DateTimeFormat(undefined, {
  year: "numeric",
  month: "2-digit",
  day: "2-digit",
});
const relativeTime = new Intl.RelativeTimeFormat(undefined, { numeric: "auto" });
const commitTimestamp = new Intl.DateTimeFormat(undefined, {
  year: "numeric",
  month: "short",
  day: "numeric",
  hour: "2-digit",
  minute: "2-digit",
  second: "2-digit",
  timeZoneName: "shortOffset",
});
const compareTime = new Intl.DateTimeFormat(undefined, {
  hour: "2-digit",
  minute: "2-digit",
  hourCycle: "h23",
});

function localDateParts(value: Date): Record<string, string> {
  return Object.fromEntries(
    calendarDate
      .formatToParts(value)
      .filter(({ type }) => type !== "literal")
      .map(({ type, value: part }) => [type, part]),
  );
}

/** 格式化提交日期。Formats a commit date as relative or local calendar time. */
export function formatCommitDate(value: string, now = new Date()): string {
  const date = new Date(value);
  const difference = date.getTime() - now.getTime();
  if (Math.abs(difference) <= RELATIVE_LIMIT_MS) {
    const [unitMs, unit] =
      RELATIVE_UNITS.find(([size]) => Math.abs(difference) >= size) ?? RELATIVE_UNITS.at(-1)!;
    return relativeTime.format(Math.round(difference / unitMs), unit);
  }

  const parts = localDateParts(date);
  return `${parts.year}-${parts.month}-${parts.day}`;
}

/** 格式化本地提交时间。Formats a local commit timestamp with its UTC offset. */
export function formatCommitDateTooltip(value: string): string {
  return commitTimestamp.format(new Date(value));
}

export function formatHistoryListDate(value: string): string {
  const date = new Date(value);
  const year = String(date.getFullYear()).padStart(4, "0");
  const month = String(date.getMonth() + 1).padStart(2, "0");
  const day = String(date.getDate()).padStart(2, "0");
  const hours = String(date.getHours()).padStart(2, "0");
  const minutes = String(date.getMinutes()).padStart(2, "0");
  const seconds = String(date.getSeconds()).padStart(2, "0");
  return `${year}-${month}-${day} ${hours}:${minutes}:${seconds}`;
}

/** 格式化 Compare 列表日期。Formats the local date and time used in Compare lists. */
export function formatCompareDate(value: string): string {
  const date = new Date(value);
  const parts = localDateParts(date);
  const time = compareTime.format(date);
  return `${parts.year}-${parts.month}-${parts.day} ${time}`;
}
