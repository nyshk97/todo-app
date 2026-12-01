// 本番と同じ wrangler のバンドルを Miniflare（workerd）で動かし、
// AI（api.anthropic.com）と3つの API（Service Bindings）を差し替えて通しで確かめる
import { describe, it, expect, beforeAll, afterEach } from "vitest";
import { Miniflare, Response, type Request as MfRequest } from "miniflare";
import * as fs from "node:fs";
import * as path from "node:path";
import { execSync } from "node:child_process";
import { createHmac, randomUUID } from "node:crypto";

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

const MIGRATIONS = fs.readdirSync(path.join(ROOT, "migrations")).filter((f) => f.endsWith(".sql")).sort();

async function applyMigrations(db: D1Database, files: string[]) {
  for (const file of files) {
    const sql = fs.readFileSync(path.join(ROOT, "migrations", file), "utf8").replace(/--.*$/gm, "");
    for (const stmt of sql.split(";").map((s) => s.trim()).filter(Boolean)) {
      await db.prepare(stmt).run();
    }
  }
}

async function start(opts: {
  ai?: AiReply;
  apiKey?: string | null;
  failDestination?: "todo" | "shelf" | "shoplist";
  /** この題の項目は行き先の API が 500 を返す（途中で中身を変えると、再送で通るようにできる） */
  failTitles?: Set<string>;
  pebbleSecret?: string | null;
  /** 当てるマイグレーション（省くと全部） */
  migrations?: string[];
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
    if (opts.failTitles?.has(String(body.title ?? body.name))) return new Response("boom", { status: 500 });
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
  if (opts.pebbleSecret !== null) bindings.PEBBLE_WEBHOOK_SECRET = opts.pebbleSecret ?? "pebble-secret";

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
  await applyMigrations(db, opts.migrations ?? MIGRATIONS);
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

describe("マイグレーション", () => {
  it("0001 の記録がある DB に 0002 を当てても読め、ショートカットの記録（delivery_id が NULL）が何件でも入る", async () => {
    const { db } = await start({ apiKey: null, migrations: MIGRATIONS.slice(0, 1) });
    await db
      .prepare(
        "INSERT INTO captures (id, text, source, method, destination, items, created_at) VALUES ('old', '前からある記録', 'Watch8,4', 'ai', 'shelf', '[]', '2026-11-20 10:00:00')"
      )
      .run();
    await applyMigrations(db, MIGRATIONS.slice(1));

    expect((await capture({ text: "一つ目" })).status).toBe(200);
    expect((await capture({ text: "二つ目" })).status).toBe(200);
    const rows = await records(db);
    expect(rows.map((r) => [r.text, r.delivery_id, r.recorded_at])).toEqual([
      ["前からある記録", null, null],
      ["一つ目", null, null],
      ["二つ目", null, null],
    ]);
  });
});

// ---- POST /pebble（Pebble Index 01 の Webhook）----

type PebbleOpts = {
  transcription?: string | null;
  delivery?: string;
  trigger?: string;
  /** X-Index-Test: true と test フィールドを付ける（「Send test event」） */
  test?: boolean;
  secret?: string;
  timestamp?: number | string;
  version?: string | null;
  /** 署名したあとで本文を書き換える */
  tamper?: boolean;
  /** 「Send as JSON」 */
  json?: boolean;
  /** 署名を付けない */
  unsigned?: boolean;
  recordedAt?: number;
};

/** 公式アプリ（IndexWebhookApi.kt の buildWebhookMultipartBody・IndexWebhookSigning.kt）と同じ形で作って送る */
async function pebble(o: PebbleOpts = {}) {
  const delivery = o.delivery ?? randomUUID();
  const trigger = o.trigger ?? (o.test ? "test-event" : "single-click-hold");
  const transcription =
    o.transcription === undefined ? (o.test ? "Index webhook test event" : "買い物リスト、牛乳") : o.transcription;
  const recordedAt = o.recordedAt ?? Date.now() - 120_000;

  let body: Buffer;
  let contentType: string;
  if (o.json) {
    const j: Record<string, unknown> = {};
    if (transcription !== null) j.transcription = transcription;
    if (o.test) j.test = true;
    j.recordedAt = recordedAt;
    j.client = "ring";
    body = Buffer.from(JSON.stringify(j), "utf8");
    contentType = "application/json";
  } else {
    const boundary = randomUUID();
    const part = (name: string, value: string) =>
      `--${boundary}\r\nContent-Disposition: form-data; name="${name}"\r\n\r\n${value}\r\n`;
    let s = "";
    if (transcription !== null) s += part("transcription", transcription);
    if (o.test) s += part("test", "true");
    s += part("recordedAt", String(recordedAt)) + part("client", "ring") + `--${boundary}--\r\n`;
    body = Buffer.from(s, "utf8");
    contentType = `multipart/form-data; boundary=${boundary}`;
  }

  const timestamp = String(o.timestamp ?? Math.floor(Date.now() / 1000));
  const prefix = `v1\n${timestamp}\n${delivery}\n${trigger}\n${o.test ? "1" : "0"}\n`;
  const signature = createHmac("sha256", (o.secret ?? "pebble-secret").trim())
    .update(Buffer.concat([Buffer.from(prefix, "utf8"), body]))
    .digest("hex");
  if (o.tamper) body = Buffer.from(body.toString("utf8").replace("牛乳", "ビール"), "utf8");

  const headers: Record<string, string> = {
    "Content-Type": contentType,
    "X-Index-Trigger": trigger,
    "X-Index-Delivery": delivery,
  };
  if (o.version !== null) headers["X-Index-Webhook-Version"] = o.version ?? "1";
  if (o.test) headers["X-Index-Test"] = "true";
  if (!o.unsigned) {
    headers["X-Index-Signature"] = signature;
    headers["X-Index-Timestamp"] = timestamp;
  }
  const res = await mf!.dispatchFetch("http://localhost/pebble", { method: "POST", headers, body });
  return { status: res.status, json: (await res.json()) as Record<string, any>, delivery };
}

describe("POST /pebble", () => {
  it("署名が合えば文字起こしを /capture と同じ処理に通し、入口・delivery・録った時刻を記録する", async () => {
    const { calls, db } = await start({
      ai: () => aiJson({ destination: "shoplist", items: [{ title: "牛乳", due_date: null }], reason: "" }),
    });
    const recordedAt = Date.UTC(2026, 11, 1, 1, 2, 3); // JST 10:02:03
    const res = await pebble({ recordedAt });
    expect(res.status).toBe(200);
    expect(res.json.message).toBe("買い物リストに「牛乳」を入れました");
    expect((calls.ai[0].body as any).messages[0].content).toContain("行き先: shoplist（決まり）");
    expect(calls.shoplist.map((c) => c.body)).toEqual([{ name: "牛乳" }]);

    const [row] = await records(db);
    expect(row.text).toBe("買い物リスト、牛乳");
    expect(row.source).toBe("pebble");
    expect(row.delivery_id).toBe(res.delivery);
    expect(row.recorded_at).toBe("2026-12-01 10:02:03");
    expect(row.method).toBe("keyword");
  });

  it("「Send as JSON」の本文も受ける", async () => {
    const { calls } = await start({ apiKey: null });
    const res = await pebble({ json: true, transcription: "シェルフ、本を返す" });
    expect(res.status).toBe(200);
    expect(calls.shelf.map((c) => c.body.title)).toEqual(["本を返す"]);
  });

  it("テストイベントは署名を確かめて 2xx を返し、AI にも行き先にも記録にも入れない", async () => {
    const { calls, db } = await start({});
    for (const json of [false, true]) {
      const res = await pebble({ test: true, json });
      expect(res.status).toBe(200);
      expect(res.json.test).toBe(true);
    }
    expect(calls.ai.length + calls.todo.length + calls.shelf.length + calls.shoplist.length).toBe(0);
    expect(await records(db)).toHaveLength(0);
    // テストでも秘密が違えば 401（アプリの Send test event で秘密の打ち間違いがわかる）
    expect((await pebble({ test: true, secret: "wrong" })).status).toBe(401);
  });

  it("同じ delivery の再送は処理せずに 2xx（入れ直さない・AI も呼ばない）", async () => {
    const { calls, db } = await start({ apiKey: null });
    const first = await pebble({ delivery: "rec-1" });
    expect(first.status).toBe(200);
    const again = await pebble({ delivery: "rec-1" });
    expect(again.status).toBe(200);
    expect(again.json.duplicate).toBe(true);
    expect(again.json.id).toBe(first.json.id);
    expect(calls.shoplist).toHaveLength(1);
    expect(await records(db)).toHaveLength(1);
  });

  it("一部の項目が入れられなければ 502（再送させる）。再送では入れられなかった項目だけ入れ直す", async () => {
    const failTitles = new Set(["卵"]);
    const { calls, db } = await start({
      failTitles,
      ai: () =>
        aiJson({
          destination: "shoplist",
          items: [
            { title: "牛乳", due_date: null },
            { title: "卵", due_date: null },
          ],
          reason: "",
        }),
    });
    const first = await pebble({ delivery: "rec-2", transcription: "牛乳と卵" });
    expect(first.status).toBe(502);
    expect(first.json.message).toBe("買い物リストに「牛乳」を入れました。「卵」は入れられませんでした");
    expect(calls.shoplist.map((c) => c.body.name)).toEqual(["牛乳", "卵"]);

    // まだ落ちている間の再送: 卵だけ送り、また 502
    const second = await pebble({ delivery: "rec-2", transcription: "牛乳と卵" });
    expect(second.status).toBe(502);
    expect(calls.shoplist.map((c) => c.body.name)).toEqual(["牛乳", "卵", "卵"]);

    // 行き先が戻ったあとの再送: 卵だけ入り 200。AI は最初の1回だけ
    failTitles.clear();
    const third = await pebble({ delivery: "rec-2", transcription: "牛乳と卵" });
    expect(third.status).toBe(200);
    expect(third.json.message).toBe("買い物リストに「牛乳」「卵」を入れました");
    expect(calls.shoplist.map((c) => c.body.name)).toEqual(["牛乳", "卵", "卵", "卵"]);
    expect(calls.ai).toHaveLength(1);

    const rows = await records(db);
    expect(rows).toHaveLength(1);
    expect(JSON.parse(rows[0].items).map((i: any) => [i.title, i.ok])).toEqual([
      ["牛乳", true],
      ["卵", true],
    ]);

    // そのあとの再送は何もしない
    const fourth = await pebble({ delivery: "rec-2", transcription: "牛乳と卵" });
    expect(fourth.json.duplicate).toBe(true);
    expect(calls.shoplist).toHaveLength(4);
  });

  it("行き先が全部落ちていれば 502 で、本文の message が Recent runs に出る形", async () => {
    const { db } = await start({ apiKey: null, failDestination: "shoplist" });
    const res = await pebble({});
    expect(res.status).toBe(502);
    expect(res.json.message).toBe("買い物リストに「牛乳」を入れられませんでした（AIを使わず、言ったまま入れました）");
    expect(await records(db)).toHaveLength(1);
  });

  it("署名が無い・違う秘密・本文の書き換え・timestamp が5分より前／後は 401 で、何もしない", async () => {
    const { calls, db } = await start({ apiKey: null });
    const now = Math.floor(Date.now() / 1000);
    const cases: [string, PebbleOpts][] = [
      ["署名なし", { unsigned: true }],
      ["違う秘密", { secret: "wrong" }],
      ["本文の書き換え", { tamper: true }],
      ["6分前", { timestamp: now - 360 }],
      ["6分後", { timestamp: now + 360 }],
    ];
    for (const [label, o] of cases) {
      const res = await pebble(o);
      expect([label, res.status]).toEqual([label, 401]);
      expect(typeof res.json.message).toBe("string");
    }
    expect(calls.shoplist).toHaveLength(0);
    expect(await records(db)).toHaveLength(0);
  });

  it("4分前の timestamp・前後に空白のある秘密は通る（アプリは秘密の前後の空白を除いて署名する）", async () => {
    const { calls } = await start({ apiKey: null, pebbleSecret: "  pebble-secret\n" });
    const res = await pebble({ timestamp: Math.floor(Date.now() / 1000) - 240 });
    expect(res.status).toBe(200);
    expect(calls.shoplist).toHaveLength(1);
  });

  it("版が違う・timestamp の形が違う・長押し以外のジェスチャー・文字起こしなしは 400（再送されない）", async () => {
    const { calls, db } = await start({ apiKey: null });
    const cases: [string, PebbleOpts, string][] = [
      ["版なし", { version: null }, "unsupported version"],
      ["版2", { version: "2" }, "unsupported version"],
      ["timestamp の形", { timestamp: "12.5" }, "invalid timestamp"],
      ["ダブルクリックして長押し", { trigger: "double-click-hold" }, "unsupported trigger"],
      ["Recording only", { transcription: null }, "no transcription"],
    ];
    for (const [label, o, error] of cases) {
      const res = await pebble(o);
      expect([label, res.status, res.json.error]).toEqual([label, 400, error]);
    }
    expect(calls.shoplist).toHaveLength(0);
    expect(await records(db)).toHaveLength(0);
  });

  it("PEBBLE_WEBHOOK_SECRET が未設定なら何を送っても 401", async () => {
    const { calls } = await start({ apiKey: null, pebbleSecret: null });
    expect((await pebble({})).status).toBe(401);
    expect((await pebble({ secret: "" })).status).toBe(401);
    expect(calls.shoplist).toHaveLength(0);
  });

  it("/capture の秘密（Bearer）だけでは通らない", async () => {
    await start({ apiKey: null });
    const res = await mf!.dispatchFetch("http://localhost/pebble", {
      method: "POST",
      headers: { ...AUTH, "X-Index-Webhook-Version": "1" },
      body: JSON.stringify({ transcription: "牛乳" }),
    });
    expect(res.status).toBe(401);
  });
});
