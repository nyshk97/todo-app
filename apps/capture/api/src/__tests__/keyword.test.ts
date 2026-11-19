import { describe, it, expect } from "vitest";
import { detectKeyword } from "../keyword";
import { addDays, calendarTable, isValidDate, jstToday } from "../date";

describe("detectKeyword", () => {
  it.each([
    ["今日、歯医者に電話", "todo", "歯医者に電話"],
    ["今日 歯医者に電話", "todo", "歯医者に電話"],
    ["今日　歯医者に電話", "todo", "歯医者に電話"],
    ["今日。歯医者に電話。", "todo", "歯医者に電話"],
    ["シェルフ、来週の月曜に歯医者", "shelf", "来週の月曜に歯医者"],
    ["買い物リスト、牛乳と卵", "shoplist", "牛乳と卵"],
    ["ショップリスト、牛乳", "shoplist", "牛乳"],
    ["  買い物リスト 牛乳", "shoplist", "牛乳"],
    ["シェルフ,本を返す", "shelf", "本を返す"],
  ])("「%s」は型（%s）", (text, destination, rest) => {
    expect(detectKeyword(text)).toEqual({ destination, rest });
  });

  it.each([
    "今日中に請求書を送る",
    "今日の夕飯の買い出し",
    "今日歯医者",
    "シェルフに本を置く",
    "買い物リストに牛乳",
    "明日、今日の続き",
    "牛乳買わなきゃ",
  ])("「%s」は型ではない", (text) => {
    expect(detectKeyword(text)).toBeNull();
  });

  it("型の言葉だけで中身が無いときは rest が空", () => {
    expect(detectKeyword("今日")).toEqual({ destination: "todo", rest: "" });
    expect(detectKeyword("買い物リスト。")).toEqual({ destination: "shoplist", rest: "" });
  });
});

describe("date", () => {
  it("JST の日付を返す（UTC 15:00 は翌日）", () => {
    expect(jstToday(new Date("2026-11-19T14:59:59Z"))).toBe("2026-11-19");
    expect(jstToday(new Date("2026-11-19T15:00:00Z"))).toBe("2026-11-20");
  });

  it("月またぎ・年またぎ", () => {
    expect(addDays("2026-11-30", 1)).toBe("2026-12-01");
    expect(addDays("2026-12-31", 1)).toBe("2027-01-01");
  });

  it("isValidDate は実在しない日付を弾く", () => {
    expect(isValidDate("2026-11-23")).toBe(true);
    expect(isValidDate("2026-02-30")).toBe(false);
    expect(isValidDate("2026/11/23")).toBe(false);
    expect(isValidDate(null)).toBe(false);
  });

  it("日付の表は月曜はじまりで今週・来週を付ける", () => {
    // 2026-11-19 は木曜
    const lines = calendarTable("2026-11-19").split("\n");
    expect(lines[0]).toBe("2026-11-19（木） 今週 今日");
    expect(lines[1]).toBe("2026-11-20（金） 今週 明日");
    expect(lines[3]).toBe("2026-11-22（日） 今週");
    expect(lines[4]).toBe("2026-11-23（月） 来週");
    expect(lines[11]).toBe("2026-11-30（月） 再来週");
  });
});
