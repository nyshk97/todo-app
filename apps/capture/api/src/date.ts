// 日付はすべて JST（UTC+9）で扱う。todo・shelf の API と同じ

const JST_OFFSET_MS = 9 * 60 * 60 * 1000;
const WEEKDAYS = ["日", "月", "火", "水", "木", "金", "土"];
const DATE_PATTERN = /^\d{4}-\d{2}-\d{2}$/;

export function jstToday(now: Date = new Date()): string {
  return new Date(now.getTime() + JST_OFFSET_MS).toISOString().slice(0, 10);
}

/** JST の "YYYY-MM-DD HH:MM:SS" */
export function jstNow(now: Date = new Date()): string {
  return new Date(now.getTime() + JST_OFFSET_MS)
    .toISOString()
    .slice(0, 19)
    .replace("T", " ");
}

function parse(date: string): Date {
  return new Date(`${date}T00:00:00Z`);
}

export function addDays(date: string, days: number): string {
  const d = parse(date);
  d.setUTCDate(d.getUTCDate() + days);
  return d.toISOString().slice(0, 10);
}

export function weekdayJa(date: string): string {
  return WEEKDAYS[parse(date).getUTCDay()];
}

/** 実在する YYYY-MM-DD か */
export function isValidDate(date: unknown): date is string {
  if (typeof date !== "string" || !DATE_PATTERN.test(date)) return false;
  return parse(date).toISOString().slice(0, 10) === date;
}

/** 「11月23日（月）」 */
export function formatJa(date: string): string {
  const d = parse(date);
  return `${d.getUTCMonth() + 1}月${d.getUTCDate()}日（${weekdayJa(date)}）`;
}

/**
 * AI に渡す日付の表。相対的な言い方（「明日」「来週の月曜」）を計算させずに表から選ばせる。
 * 週は月曜はじまりで「今週」「来週」「再来週」を付ける
 */
export function calendarTable(today: string, days = 21): string {
  const mondayOffset = (parse(today).getUTCDay() + 6) % 7; // 今日が週の何日目か（月曜=0）
  const lines: string[] = [];
  for (let i = 0; i < days; i++) {
    const date = addDays(today, i);
    const week = Math.floor((mondayOffset + i) / 7);
    const weekLabel = ["今週", "来週", "再来週"][week] ?? `${week}週後`;
    const dayLabel = i === 0 ? "今日" : i === 1 ? "明日" : i === 2 ? "明後日" : "";
    lines.push(
      `${date}（${weekdayJa(date)}） ${weekLabel}${dayLabel ? ` ${dayLabel}` : ""}`
    );
  }
  return lines.join("\n");
}
