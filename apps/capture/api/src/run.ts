import { runCapture, type CaptureResult } from "./capture";
import { classifyWithAI } from "./classify";
import { jstNow, jstToday } from "./date";
import { insertItem } from "./destinations";
import type { Bindings, Created, Destination, Method } from "./types";

/** 入口ごとに記録へ足すもの */
export type Origin = {
  source: string | null;
  /** Pebble の X-Index-Delivery */
  deliveryId?: string;
  /** 入口で録った時刻（JST の "YYYY-MM-DD HH:MM:SS"） */
  recordedAt?: string;
};

/** 振り分けて入れ、記録を書く。入口（ショートカット・Pebble）に共通の処理 */
export async function captureAndRecord(
  env: Bindings,
  text: string,
  origin: Origin
): Promise<{ id: string; result: CaptureResult }> {
  const today = jstToday();
  const result = await runCapture(text, {
    today,
    classify: ({ text, keyword }) =>
      classifyWithAI({
        apiKey: env.ANTHROPIC_API_KEY,
        model: env.CLAUDE_MODEL,
        timeoutMs: Number(env.AI_TIMEOUT_MS) || 8000,
        text,
        keyword,
        today,
      }),
    insert: (destination, item) => insertItem(env, destination, item),
  });

  const id = crypto.randomUUID();
  try {
    await record(env.DB, id, text, origin, result);
  } catch (e) {
    // 記録に失敗しても入れた結果は返す
    console.log(JSON.stringify({ capture: "record_error", id, message: String(e) }));
  }
  console.log(
    JSON.stringify({
      capture: id,
      source: origin.source,
      delivery: origin.deliveryId ?? null,
      method: result.method,
      destination: result.destination,
      ai_ms: result.ai?.ms ?? null,
      ai_error: result.ai && !result.ai.ok ? result.ai.error : null,
      items: result.items.map((i) => (i.ok ? "ok" : `ng: ${i.error}`)),
    })
  );
  return { id, result };
}

async function record(db: D1Database, id: string, text: string, origin: Origin, r: CaptureResult) {
  const ai = r.ai;
  // D1 の prepared statement は null をバインドしても値がクリアされないことがあるので、
  // NULL になり得る列は SQL に直接 NULL を書く
  const cols: [string, unknown][] = [
    ["id", id],
    ["text", text],
    ["source", origin.source],
    ["keyword", r.keyword],
    ["method", r.method],
    ["destination", r.destination],
    ["items", JSON.stringify(r.items)],
    ["ai_model", ai?.model ?? null],
    ["ai_reason", ai?.ok ? ai.result.reason : null],
    ["ai_ms", ai ? ai.ms : null],
    ["ai_error", ai && !ai.ok ? ai.error : null],
    ["delivery_id", origin.deliveryId ?? null],
    ["recorded_at", origin.recordedAt ?? null],
    ["created_at", jstNow()],
  ];
  const names = cols.map(([n]) => n).join(", ");
  const placeholders = cols.map(([, v]) => (v === null ? "NULL" : "?")).join(", ");
  const values = cols.map(([, v]) => v).filter((v) => v !== null);
  await db
    .prepare(`INSERT INTO captures (${names}) VALUES (${placeholders})`)
    .bind(...values)
    .run();
}

export type Delivered = {
  id: string;
  method: Method;
  destination: Destination;
  items: Created[];
};

/** 同じ録音を前に受けていれば、その記録を返す */
export async function findDelivery(db: D1Database, deliveryId: string): Promise<Delivered | null> {
  const row = await db
    .prepare("SELECT id, method, destination, items FROM captures WHERE delivery_id = ?")
    .bind(deliveryId)
    .first<{ id: string; method: Method; destination: Destination; items: string }>();
  if (!row) return null;
  return { id: row.id, method: row.method, destination: row.destination, items: JSON.parse(row.items) };
}

/**
 * 前の回で入れられなかった項目だけを入れ直す（AI は呼び直さない。行き先・題・期日は前の回のまま）。
 * 入った項目をもう一度入れないので、再送が何回来ても二重にならない
 */
export async function retryFailed(env: Bindings, d: Delivered): Promise<Created[]> {
  const items: Created[] = [];
  for (const i of d.items) {
    items.push(i.ok ? i : await insertItem(env, d.destination, { title: i.title, due_date: i.due_date }));
  }
  try {
    await env.DB.prepare("UPDATE captures SET items = ? WHERE id = ?")
      .bind(JSON.stringify(items), d.id)
      .run();
  } catch (e) {
    console.log(JSON.stringify({ capture: "record_error", id: d.id, message: String(e) }));
  }
  console.log(
    JSON.stringify({
      capture: d.id,
      retry: true,
      items: items.map((i) => (i.ok ? "ok" : `ng: ${i.error}`)),
    })
  );
  return items;
}
