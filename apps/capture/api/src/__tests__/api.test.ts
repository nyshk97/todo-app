// 本番と同じ wrangler のバンドルを Miniflare（workerd）で動かし、
// AI（api.anthropic.com）と3つの API（Service Bindings）を差し替えて通しで確かめる
import { describe, it, expect, beforeAll, afterEach } from "vitest";
import { Miniflare, Response, type Request as MfRequest } from "miniflare";
import * as fs from "node:fs";
import * as path from "node:path";
import { execSync } from "node:child_process";

const ROOT = path.join(__dirname, "../..");
const AUTH = { Authorization: "Bearer capture-secret", "Content-Type": "application/json" };

let scriptPath: string;
let mf: Miniflare | undefined;

beforeAll(() => {
  const outdir = path.join(ROOT, "dist/_test");
  execSync(`npx wrangler deploy --dry-run --outdir ${outdir}`, { cwd: ROOT, stdio: "pipe" });
  scriptPath = path.join(outdir, "index.js");
}, 60_000);

afterEach(async () => {
  await mf?.dispose();
  mf = undefined;
});

type Call = { url: string; auth: string | null; body: Record<string, unknown> };
type AiReply = (body: Record<string, unknown>) => Promise<Response> | Response;

function aiJson(result: unknown, stop_reason = "end_turn") {
  return new Response(
    JSON.stringify({
      id: "msg_test",
      type: "message",
      role: "assistant",
      model: "claude-opus-5-5",
      content: stop_reason === "refusal" ? [] : [{ type: "text", text: JSON.stringify(result) }],
      stop_reason,
      stop_sequence: null,
      usage: { input_tokens: 100, output_tokens: 50 },
    }),
    { status: 200, headers: { "Content-Type": "application/json" } }
  );
}

async function start(opts: {
  ai?: AiReply;
  apiKey?: string | null;
  failDestination?: "todo" | "shelf" | "shoplist";
}) {
  const calls: Record<"todo" | "shelf" | "shoplist" | "ai", Call[]> = {
    todo: [],
    shelf: [],
    shoplist: [],
    ai: [],
  };
  const fake = (name: "todo" | "shelf" | "shoplist") => async (req: MfRequest) => {
    const body = (await req.json()) as Record<string, unknown>;
    calls[name].push({ url: req.url, auth: req.headers.get("Authorization"), body });
    if (opts.failDestination === name) return new Response("boom", { status: 500 });
    return new Response(JSON.stringify({ id: `${name}-${calls[name].length}`, ...body }), {
      status: 201,
      headers: { "Content-Type": "application/json" },
    });
  };

  const bindings: Record<string, string> = {
    CAPTURE_SECRET: "capture-secret",
    TODO_API_SECRET: "todo-secret",
    SHELF_API_SECRET: "shelf-secret",
    SHOPLIST_API_SECRET: "shop-secret",
    SHELF_PROJECT_ID: "shelf-project",
    CLAUDE_MODEL: "claude-opus-5-5",
    AI_TIMEOUT_MS: "1000",
  };
  if (opts.apiKey !== null) bindings.ANTHROPIC_API_KEY = opts.apiKey ?? "sk-ant-test";

  mf = new Miniflare({
    modules: true,
    scriptPath,
    compatibilityDate: "2026-07-01",
    d1Databases: { DB: "capture-test" },
    bindings,
    serviceBindings: {
      TODO_API: fake("todo"),
      SHELF_API: fake("shelf"),
      SHOP_API: fake("shoplist"),
    },
    outboundService: async (req: MfRequest) => {
      const body = (await req.json()) as Record<string, unknown>;
      // SDK 1.x は API キーを Authorization: Bearer で送る
      calls.ai.push({ url: req.url, auth: req.headers.get("Authorization"), body });
      if (!opts.ai) return new Response("no ai", { status: 500 });
      return opts.ai(body);
    },
  });

  const db = await mf.getD1Database("DB");
  const sql = fs
    .readFileSync(path.join(ROOT, "migrations/0001_create_captures.sql"), "utf8")
    .replace(/--.*$/gm, "");
  for (const stmt of sql.split(";").map((s) => s.trim()).filter(Boolean)) {
    await db.prepare(stmt).run();
  }
  return { calls, db };
}

async function capture(body: unknown, headers: Record<string, string> = AUTH) {
  const res = await mf!.dispatchFetch("http://localhost/capture", {
    method: "POST",
    headers,
    body: JSON.stringify(body),
  });
  return { status: res.status, json: (await res.json()) as Record<string, any> };
}

async function records(db: D1Database) {
  return (await db.prepare("SELECT * FROM captures ORDER BY created_at").all()).results as Record<
    string,
    any
  >[];
}

describe("認証", () => {
  it("トークンなし・違うトークンは 401", async () => {
    const { calls, db } = await start({});
    const none = await capture({ text: "牛乳" }, { "Content-Type": "application/json" });
    expect(none.status).toBe(401);
    expect(none.json.message).toBe("認証に失敗しました");
    const wrong = await capture({ text: "牛乳" }, { ...AUTH, Authorization: "Bearer nope" });
    expect(wrong.status).toBe(401);
    expect(calls.ai.length + calls.shelf.length + calls.shoplist.length).toBe(0);
    expect(await records(db)).toHaveLength(0);
  });

  it("CAPTURE_SECRET が未設定なら何を送っても 401（Bearer undefined を通さない）", async () => {
    await start({});
    await mf!.setOptions({
      modules: true,
      scriptPath,
      compatibilityDate: "2026-07-01",
      d1Databases: { DB: "capture-test" },
      bindings: { SHELF_PROJECT_ID: "x", CLAUDE_MODEL: "m", AI_TIMEOUT_MS: "1000" },
    });
    const res = await capture({ text: "牛乳" }, { ...AUTH, Authorization: "Bearer undefined" });
    expect(res.status).toBe(401);
  });
});

describe("POST /capture", () => {
  it("text が空なら 400 で message を返す", async () => {
    await start({});
    const res = await capture({ text: "  " });
    expect(res.status).toBe(400);
    expect(res.json.message).toBe("何も聞き取れませんでした");
  });

  it("AI が shoplist に分けたら1品ずつ入れ、記録を残す", async () => {
    const { calls, db } = await start({
      ai: () =>
        aiJson({
          destination: "shoplist",
          items: [
            { title: "牛乳", due_date: null },
            { title: "卵", due_date: null },
          ],
          reason: "買う物",
        }),
    });
    const res = await capture({ text: "牛乳と卵買わなきゃ", source: "Watch8,4" });
    expect(res.status).toBe(200);
    expect(res.json.message).toBe("買い物リストに「牛乳」「卵」を入れました");

    // AI へのリクエストの形
    expect(calls.ai).toHaveLength(1);
    expect(calls.ai[0].url).toBe("https://api.anthropic.com/v1/messages");
    expect(calls.ai[0].auth).toBe("Bearer sk-ant-test");
    const aiBody = calls.ai[0].body as any;
    expect(aiBody.model).toBe("claude-opus-5-5");
    expect(aiBody.output_config.effort).toBe("low");
    expect(aiBody.output_config.format.type).toBe("json_schema");
    expect(aiBody.thinking).toBeUndefined(); // Opus 5.5 は thinking を送らない（disabled は 400）
    expect(aiBody.messages[0].content).toContain("言った文: 牛乳と卵買わなきゃ");

    // shoplist へ1品ずつ、shoplist の秘密で
    expect(calls.shoplist.map((c) => c.body)).toEqual([{ name: "牛乳" }, { name: "卵" }]);
    expect(calls.shoplist[0].auth).toBe("Bearer shop-secret");
    expect(calls.shoplist[0].url).toBe("https://shoplist-api/items");

    const [row] = await records(db);
    expect(row.text).toBe("牛乳と卵買わなきゃ");
    expect(row.source).toBe("Watch8,4");
    expect(row.keyword).toBeNull();
    expect(row.method).toBe("ai");
    expect(row.destination).toBe("shoplist");
    expect(row.ai_model).toBe("claude-opus-5-5");
    expect(row.ai_reason).toBe("買う物");
    expect(row.ai_error).toBeNull();
    expect(typeof row.ai_ms).toBe("number");
    expect(JSON.parse(row.items).map((i: any) => [i.title, i.ok, i.id])).toEqual([
      ["牛乳", true, "shoplist-1"],
      ["卵", true, "shoplist-2"],
    ]);
  });

  it("型「シェルフ」＋期日: Shelf プロジェクトのセクションなしに期日付きで入れる", async () => {
    const { calls, db } = await start({
      ai: () =>
        aiJson({
          destination: "shelf",
          items: [{ title: "歯医者", due_date: "2099-01-05" }],
          reason: "",
        }),
    });
    const res = await capture({ text: "シェルフ、再来年の歯医者" });
    expect(res.status).toBe(200);
    expect(calls.ai[0].body.messages).toBeDefined();
    expect((calls.ai[0].body as any).messages[0].content).toContain("行き先: shelf（決まり）");
    expect(calls.shelf).toEqual([
      {
        url: "https://todo-shelf-api/tasks",
        auth: "Bearer shelf-secret",
        body: { title: "歯医者", project_id: "shelf-project", section_id: null, due_date: "2099-01-05" },
      },
    ]);
    const [row] = await records(db);
    expect(row.keyword).toBe("shelf");
    expect(row.method).toBe("keyword");
  });

  it("todo は title だけ送る（date を省いて今日）", async () => {
    const { calls } = await start({
      ai: () => aiJson({ destination: "todo", items: [{ title: "請求書を送る", due_date: null }], reason: "" }),
    });
    await capture({ text: "今日中に請求書を送る" });
    expect(calls.todo).toEqual([
      { url: "https://todo-app-api/todos", auth: "Bearer todo-secret", body: { title: "請求書を送る" } },
    ]);
  });

  it("AI が 500 を返したら shelf に原文で入れ、理由を記録する", async () => {
    const { calls, db } = await start({ ai: () => new Response("overloaded", { status: 500 }) });
    const res = await capture({ text: "あれをやる" });
    expect(res.status).toBe(200);
    expect(res.json.method).toBe("fallback");
    expect(calls.ai).toHaveLength(1); // 再試行しない
    expect(calls.shelf.map((c) => c.body.title)).toEqual(["あれをやる"]);
    const [row] = await records(db);
    expect(row.method).toBe("fallback");
    expect(row.ai_error).toMatch(/^api_error: 500/);
    expect(row.ai_reason).toBeNull();
  });

  it("AI が時間切れなら待たずに型の行き先へ原文で入れる", async () => {
    const { calls, db } = await start({
      ai: async (body) => {
        await new Promise((r) => setTimeout(r, 2500)); // AI_TIMEOUT_MS は 1000
        return aiJson({ destination: "shelf", items: [{ title: "x", due_date: null }], reason: "" });
      },
    });
    const started = Date.now();
    const res = await capture({ text: "買い物リスト、牛乳" });
    expect(Date.now() - started).toBeLessThan(2400);
    expect(res.json.method).toBe("fallback");
    expect(calls.shoplist.map((c) => c.body)).toEqual([{ name: "牛乳" }]);
    const [row] = await records(db);
    expect(row.ai_error).toBe("timeout");
    expect(row.keyword).toBe("shoplist");
  });

  it("refusal は AI が落ちたのと同じ扱い", async () => {
    const { db, calls } = await start({ ai: () => aiJson(null, "refusal") });
    const res = await capture({ text: "なにか" });
    expect(res.json.method).toBe("fallback");
    expect(calls.shelf).toHaveLength(1);
    expect((await records(db))[0].ai_error).toBe("refusal");
  });

  it("AI のキーが無ければ AI を呼ばずに原文で入れる", async () => {
    const { calls, db } = await start({ apiKey: null });
    const res = await capture({ text: "買い物リスト、テスト用の牛乳" });
    expect(res.status).toBe(200);
    expect(calls.ai).toHaveLength(0);
    expect(calls.shoplist.map((c) => c.body)).toEqual([{ name: "テスト用の牛乳" }]);
    const [row] = await records(db);
    expect(row.ai_error).toBe("no_key");
    expect(row.ai_model).toBeNull();
  });

  it("行き先の API が全部失敗したら 502 で message を返し、記録に残す", async () => {
    const { db } = await start({ apiKey: null, failDestination: "shelf" });
    const res = await capture({ text: "本を返す" });
    expect(res.status).toBe(502);
    expect(res.json.message).toBe("Shelfに「本を返す」を入れられませんでした（AIを使わず、言ったまま入れました）");
    const items = JSON.parse((await records(db))[0].items);
    expect(items[0].ok).toBe(false);
    expect(items[0].error).toMatch(/^500/);
  });
});
