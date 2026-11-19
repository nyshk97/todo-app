import type { Destination } from "./types";

// 文の先頭の型の言葉。長いものから順に見る
const KEYWORDS: readonly [string, Destination][] = [
  ["買い物リスト", "shoplist"],
  ["ショップリスト", "shoplist"],
  ["シェルフ", "shelf"],
  ["今日", "todo"],
];

// 型の言葉の直後に来たときだけ型とみなす区切り。
// 「、」「。」と空白（半角・全角）。音声入力が半角・全角のカンマやピリオドを出すこともあるので含める。
// 「今日中に〜」「今日の夕飯」のように続けて言ったときは型にしない（AI に回す）
const DELIMITER = /^[、。,，.．\s　]/;

export type KeywordMatch = {
  destination: Destination;
  /** 型の言葉と区切りを除いた残り */
  rest: string;
};

export function detectKeyword(text: string): KeywordMatch | null {
  const trimmed = text.trim();
  for (const [word, destination] of KEYWORDS) {
    if (!trimmed.startsWith(word)) continue;
    const after = trimmed.slice(word.length);
    if (after !== "" && !DELIMITER.test(after)) continue;
    return { destination, rest: stripEdges(after) };
  }
  return null;
}

/** 先頭・末尾の区切りと空白を落とす（「牛乳。」→「牛乳」） */
export function stripEdges(s: string): string {
  return s
    .replace(/^[、。,，.．\s　]+/, "")
    .replace(/[、。,，.．\s　]+$/, "");
}
