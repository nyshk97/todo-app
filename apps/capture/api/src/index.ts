import { Hono } from "hono";
import { buildMessage } from "./capture";
import { jstNow } from "./date";
import { HOLD_TRIGGER, TEST_TRIGGER, readPayload, verifyWebhook } from "./pebble";
import { captureAndRecord, findDelivery, retryFailed } from "./run";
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
// どの入口（Apple Watch のショートカット、のちの Alexa）からも同じ形で届く。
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

  const { id, result } = await captureAndRecord(c.env, text, { source });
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

// POST /pebble — Pebble Index 01（指輪）の「長押しで話す」の Webhook（Version 1、Transcription only）。
// 署名（X-Index-Signature）を確かめてから、文字起こしを /capture と同じ処理に通す。
// Pebble は 408・429・5xx とネットワークエラーのときだけ1分おきに10回まで再送する。ほかの 4xx は再送しない。
// 失敗のときの本文の先頭 200 文字は、Pebble のアプリの「Recent runs」に出る
app.post("/pebble", async (c) => {
  const env = c.env;
  // 署名は生の本文にかかっているので、multipart を読む前に取る
  const raw = await c.req.arrayBuffer();
  const verified = await verifyWebhook(
    env.PEBBLE_WEBHOOK_SECRET,
    c.req.raw.headers,
    raw,
    Math.floor(Date.now() / 1000)
  );
  if (!verified.ok) {
    console.log(JSON.stringify({ pebble: "rejected", error: verified.error }));
    return c.json({ error: verified.error, message: verified.message }, verified.status);
  }
  const { deliveryId, trigger, isTest } = verified.meta;

  const payload = await readPayload(c.req.header("Content-Type") ?? "", raw);
  if (!payload) {
    return c.json({ error: "invalid body", message: "本文を読めませんでした" }, 400);
  }

  // 「Send test event」は行き先に入れない
  if (isTest || trigger === TEST_TRIGGER || payload.test) {
    console.log(JSON.stringify({ pebble: "test", delivery: deliveryId }));
    return c.json({ message: "テストを受け取りました（どこにも入れていません）", test: true });
  }
  if (trigger !== HOLD_TRIGGER) {
    return c.json(
      { error: "unsupported trigger", message: `captureは長押しで話す（${HOLD_TRIGGER}）だけを受けます（${trigger}）` },
      400
    );
  }
  if (deliveryId === "" || deliveryId.length > 200) {
    return c.json({ error: "invalid delivery", message: "X-Index-Delivery がありません" }, 400);
  }
  if (payload.transcription === null) {
    return c.json(
      { error: "no transcription", message: "文字起こしがありません（Transcription only にしてください）" },
      400
    );
  }

  // 同じ録音の再送。前に全部入っていれば何もせず 2xx、入れられなかった項目があればそれだけ入れ直す
  let previous;
  try {
    previous = await findDelivery(env.DB, deliveryId);
  } catch (e) {
    // 記録を引けないと二重に入れるかもしれないので、入れずに再送してもらう
    console.log(JSON.stringify({ pebble: "lookup_error", delivery: deliveryId, message: String(e) }));
    return c.json({ error: "db unavailable", message: "記録を読めませんでした。再送を待ちます" }, 503);
  }
  if (previous) {
    if (previous.items.every((i) => i.ok)) {
      console.log(JSON.stringify({ pebble: "duplicate", delivery: deliveryId, capture: previous.id }));
      return c.json({ message: "受け取り済みです", id: previous.id, duplicate: true });
    }
    const items = await retryFailed(env, previous);
    const message = buildMessage(previous.destination, items, previous.method);
    return c.json(
      { message, id: previous.id, method: previous.method, destination: previous.destination, items },
      items.every((i) => i.ok) ? 200 : 502
    );
  }

  const { id, result } = await captureAndRecord(env, payload.transcription, {
    source: "pebble",
    deliveryId,
    recordedAt: payload.recordedAt ? jstNow(new Date(payload.recordedAt)) : undefined,
  });
  if (payload.recordedAt) {
    console.log(JSON.stringify({ pebble: "delay", capture: id, delay_ms: Date.now() - payload.recordedAt }));
  }
  // 一部でも入れられなかったら 5xx で再送してもらう（再送では入れられなかった項目だけ入れ直す）
  return c.json(
    {
      message: result.message,
      id,
      method: result.method,
      destination: result.destination,
      items: result.items,
    },
    result.items.some((i) => !i.ok) ? 502 : 200
  );
});

export default app;
