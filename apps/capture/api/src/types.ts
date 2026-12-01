export type Destination = "todo" | "shelf" | "shoplist";

export const DESTINATIONS: readonly Destination[] = ["todo", "shelf", "shoplist"];

/** 入れる項目（AI が整えたもの、または原文） */
export type Item = {
  title: string;
  /** YYYY-MM-DD。shelf だけが使う */
  due_date: string | null;
};

/** 行き先の API に入れた結果 */
export type Created = Item & {
  ok: boolean;
  id?: string;
  error?: string;
};

/** AI の返事（zod で検証済みのもの） */
export type AiResult = {
  destination: Destination;
  items: Item[];
  reason: string;
};

export type AiOutcome =
  | { ok: true; result: AiResult; ms: number; model: string }
  | { ok: false; error: string; ms: number; model: string | null };

export type Method = "keyword" | "ai" | "fallback" | "empty";

export type Bindings = {
  DB: D1Database;
  TODO_API: Fetcher;
  SHELF_API: Fetcher;
  SHOP_API: Fetcher;
  /** ショートカット等から capture への認証 */
  CAPTURE_SECRET: string;
  /** Pebble Index 01 の Webhook の署名（Sign requests）の秘密。この入口専用 */
  PEBBLE_WEBHOOK_SECRET?: string;
  /** 各 API の API_SECRET（本番は todo と shelf が同じ値。ローカルの wrangler dev では別） */
  TODO_API_SECRET: string;
  SHELF_API_SECRET: string;
  SHOPLIST_API_SECRET: string;
  ANTHROPIC_API_KEY?: string;
  SHELF_PROJECT_ID: string;
  CLAUDE_MODEL: string;
  AI_TIMEOUT_MS: string;
};
