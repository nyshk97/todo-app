import { Hono } from "hono";
import { runCapture, type CaptureResult } from "./capture";
import { classifyWithAI } from "./classify";
import { jstNow, jstToday } from "./date";
import { insertItem } from "./destinations";
import type { Bindings } from "./types";

const app = new Hono<{ Bindings: Bindings }>();

app.get("/", (c) => c.json({ status: "ok" }));

app.use("/capture", async (c, next) => {
  const secret = c.env.CAPTURE_SECRET;
  if (!secret || c.req.header("Authorization") !== `Bearer ${secret}`) {
    return c.json({ error: "Unauthorized", message: "認証に失敗しました" }, 401);
  }
  await next();
});

// POST /capture { text, source? }
// どの入口（Apple Watch のショートカット、のちの Pebble・Alexa）からも同じ形で届く。
// 返事の message は入口がそのまま表示・読み上げする
app.post("/capture", async (c) => {
  let body: { text?: unknown; source?: unknown };
  try {
    body = await c.req.json();
  } catch {
    return c.json({ error: "invalid json", message: "送られた内容を読めませんでした" }, 400);
  }
  const text = typeof body.text === "string" ? body.text : "";
  const source = typeof body.source === "string" ? body.source.slice(0, 100) : null;
  if (text.trim() === "") {
    return c.json({ error: "text is required", message: "何も聞き取れませんでした" }, 400);
  }

  const env = c.env;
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
    await record(env.DB, id, text, source, result);
  } catch (e) {
    // 記録に失敗しても入れた結果は返す
    console.log(JSON.stringify({ capture: "record_error", id, message: String(e) }));
  }
  console.log(
    JSON.stringify({
      capture: id,
      method: result.method,
      destination: result.destination,
      ai_ms: result.ai?.ms ?? null,
      ai_error: result.ai && !result.ai.ok ? result.ai.error : null,
      items: result.items.map((i) => (i.ok ? "ok" : `ng: ${i.error}`)),
    })
  );

  const allFailed = result.items.length > 0 && result.items.every((i) => !i.ok);
  return c.json(
    {
      id,
      message: result.message,
      method: result.method,
      destination: result.destination,
      items: result.items,
    },
    allFailed ? 502 : 200
  );
});

async function record(
  db: D1Database,
  id: string,
  text: string,
  source: string | null,
  r: CaptureResult
) {
  const ai = r.ai;
  // D1 の prepared statement は null をバインドしても値がクリアされないことがあるので、
  // NULL になり得る列は SQL に直接 NULL を書く
  const cols: [string, unknown][] = [
    ["id", id],
    ["text", text],
    ["source", source],
    ["keyword", r.keyword],
    ["method", r.method],
    ["destination", r.destination],
    ["items", JSON.stringify(r.items)],
    ["ai_model", ai?.model ?? null],
    ["ai_reason", ai?.ok ? ai.result.reason : null],
    ["ai_ms", ai ? ai.ms : null],
    ["ai_error", ai && !ai.ok ? ai.error : null],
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

export default app;
