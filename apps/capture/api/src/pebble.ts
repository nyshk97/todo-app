// Pebble Index 01（指輪）の Webhook（Version 1）の署名の確認と、本文の読み取り。
// 仕様の正本は coredevices/mobileapp の
// experimental/src/commonMain/kotlin/coredevices/ring/external/indexwebhook/INDEX_WEBHOOK_API.md
// （送る側の実装は同じフォルダの IndexWebhookApi.kt・IndexWebhookSigning.kt）

/** 「長押しで話す」（Hold & talk）。capture が受けるのはこれだけ */
export const HOLD_TRIGGER = "single-click-hold";
export const TEST_TRIGGER = "test-event";

/** timestamp は前後5分まで（仕様のおすすめ） */
export const MAX_SKEW_SEC = 300;

export type WebhookMeta = {
  deliveryId: string;
  trigger: string;
  isTest: boolean;
};

export type Rejection = { status: 400 | 401; error: string; message: string };

const enc = new TextEncoder();

function hexToBytes(hex: string): Uint8Array {
  const out = new Uint8Array(hex.length / 2);
  for (let i = 0; i < out.length; i++) out[i] = parseInt(hex.slice(i * 2, i * 2 + 2), 16);
  return out;
}

/**
 * 署名を確かめる。署名する中身は
 *   UTF8("v1\n" + timestamp + "\n" + deliveryId + "\n" + trigger + "\n" + (isTest ? "1" : "0") + "\n") || 生の本文
 * 鍵は秘密の前後の空白を除いたもの。比べるのは crypto.subtle.verify（定数時間）
 */
export async function verifyWebhook(
  secret: string | undefined,
  headers: Headers,
  body: ArrayBuffer,
  nowSec: number
): Promise<{ ok: true; meta: WebhookMeta } | ({ ok: false } & Rejection)> {
  const key = secret?.trim() ?? "";
  if (key === "") {
    return { ok: false, status: 401, error: "not configured", message: "受け口の秘密が未設定です" };
  }

  const version = headers.get("X-Index-Webhook-Version") ?? "";
  if (version !== "1") {
    return {
      ok: false,
      status: 400,
      error: "unsupported version",
      message: `対応していない Webhook の版です（${version || "なし"}）`,
    };
  }

  const timestamp = headers.get("X-Index-Timestamp") ?? "";
  const signature = headers.get("X-Index-Signature") ?? "";
  if (signature === "" || timestamp === "") {
    return {
      ok: false,
      status: 401,
      error: "unsigned",
      message: "署名がありません（Sign requests をオンにしてください）",
    };
  }
  if (!/^\d{1,12}$/.test(timestamp)) {
    return { ok: false, status: 400, error: "invalid timestamp", message: "X-Index-Timestamp の形が違います" };
  }
  if (Math.abs(nowSec - Number(timestamp)) > MAX_SKEW_SEC) {
    return { ok: false, status: 401, error: "expired", message: "送った時刻が5分以上ずれています" };
  }

  const meta: WebhookMeta = {
    deliveryId: headers.get("X-Index-Delivery") ?? "",
    trigger: headers.get("X-Index-Trigger") ?? "",
    isTest: headers.get("X-Index-Test") === "true",
  };

  if (!/^[0-9a-fA-F]{64}$/.test(signature)) {
    return { ok: false, status: 401, error: "invalid signature", message: "署名が合いません" };
  }
  const prefix = enc.encode(
    `v${version}\n${timestamp}\n${meta.deliveryId}\n${meta.trigger}\n${meta.isTest ? "1" : "0"}\n`
  );
  const signed = new Uint8Array(prefix.length + body.byteLength);
  signed.set(prefix, 0);
  signed.set(new Uint8Array(body), prefix.length);

  const cryptoKey = await crypto.subtle.importKey(
    "raw",
    enc.encode(key),
    { name: "HMAC", hash: "SHA-256" },
    false,
    ["verify"]
  );
  const ok = await crypto.subtle.verify("HMAC", cryptoKey, hexToBytes(signature), signed);
  if (!ok) {
    return {
      ok: false,
      status: 401,
      error: "invalid signature",
      message: "署名が合いません（Sign requests の秘密を確かめてください）",
    };
  }
  return { ok: true, meta };
}

export type WebhookPayload = {
  /** 文字起こし。「Recording only」のときは null */
  transcription: string | null;
  /** 録った時刻（ミリ秒） */
  recordedAt: number | null;
  test: boolean;
};

/**
 * 本文を読む。既定の multipart/form-data のほか、設定の「Send as JSON」の JSON も受ける（同じフィールド名）。
 * 音声（audio）は使わない
 */
export async function readPayload(contentType: string, body: ArrayBuffer): Promise<WebhookPayload | null> {
  const type = contentType.toLowerCase();
  let transcription: unknown;
  let recordedAt: unknown;
  let test: unknown;
  try {
    if (type.startsWith("multipart/form-data")) {
      const form = await new Response(body, { headers: { "Content-Type": contentType } }).formData();
      transcription = form.get("transcription");
      recordedAt = form.get("recordedAt");
      test = form.get("test");
    } else if (type.startsWith("application/json")) {
      const json = JSON.parse(new TextDecoder().decode(body)) as Record<string, unknown>;
      ({ transcription, recordedAt, test } = json);
    } else {
      return null;
    }
  } catch {
    return null;
  }
  const ms = Number(recordedAt);
  return {
    transcription: typeof transcription === "string" ? transcription : null,
    recordedAt: recordedAt != null && Number.isFinite(ms) && ms > 0 ? ms : null,
    test: test === true || test === "true",
  };
}
