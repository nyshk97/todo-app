import Anthropic from "@anthropic-ai/sdk";
import { zodOutputFormat } from "@anthropic-ai/sdk/helpers/zod";
import { z } from "zod/v4";
import { calendarTable, weekdayJa } from "./date";
import type { AiOutcome, Destination } from "./types";

const AiResultSchema = z.object({
  destination: z.enum(["todo", "shelf", "shoplist"]),
  items: z.array(
    z.object({
      title: z.string(),
      due_date: z.string().nullable(),
    })
  ),
  reason: z.string(),
});

const SYSTEM = `あなたは、声で言われた一言を3つのリストのどれに入れるかを決め、入れる項目の形に整える係です。

## 行き先を名前で言ったとき（いちばん優先）
文のどこかで行き先を名前で言っていたら、中身が何であってもその行き先にする。中身から決め直さない。
- todo:「今日のタスク」「今日のTODO」「今日やること」「TODO」
- shelf:「シェルフ」「Shelf」「あとでやること」
- shoplist:「買い物リスト」「ショップリスト」
題からは行き先を指す言い回し（「〜に」「〜に追加」「〜を追加して」）を外す。
例:「今日のタスクに飲み物を買う」→ todo「飲み物を買う」（買う物でも shoplist にしない）、「飲み物を買うを今日のタスクに追加して」→ todo「飲み物を買う」

## 行き先（名前で言っていないとき）
- todo: 今日やると分かるもの。「今日」「今日中に」と言っていれば、買い物でも todo にして動詞を残す（「今日飲み物を買う」→ todo「飲み物を買う」）
- shelf: あとでやること。今日より後の日付が付いた用事、いつやるか分からないもの、どれに入れるか迷うもの
- shoplist: 買う物（食料品・日用品など）。「〜買わなきゃ」「〜が切れた」

迷ったら shelf にする。意味が取れない文・テストのような文（「テストテスト」）も shelf。todo にするのは今日やると分かるときだけ。

## 題の整え方
- 言い回しを落として短くする:「牛乳買わなきゃ」→「牛乳」、「歯医者に電話しないと」→「歯医者に電話」
- shoplist は品名だけにする。todo と shelf は何をするかの動詞を残す
- 日付を表す言葉（「明日」「来週の月曜に」）は題から外して due_date に入れる
- 言っていない内容を足さない。固有名詞・数量はそのまま残す（「卵2パック」）

## 日付
- 渡す日付の表から選び、YYYY-MM-DD で due_date に入れる。日付を言っていなければ null
- 今日より後の日付が付いた用事は shelf
- 今日の日付・「今日中に」は todo（due_date は null）

## 項目の数
- shoplist だけ、品物ごとに分ける（「牛乳と卵とバナナ」→ 3件）
- todo と shelf は必ず1件

## 行き先が決まっているとき
「行き先: 〇〇（決まり）」と渡されたら、destination はそれにして、題と期日だけ整える。

reason には、その行き先と題にした理由を短く書く。`;

export function buildUserMessage(
  text: string,
  keyword: Destination | null,
  today: string
): string {
  const lines = [
    `今日: ${today}（${weekdayJa(today)}）`,
    "",
    "日付の表:",
    calendarTable(today),
    "",
  ];
  if (keyword) lines.push(`行き先: ${keyword}（決まり）`);
  lines.push(`言った文: ${text}`);
  return lines.join("\n");
}

export type ClassifyOptions = {
  apiKey: string | undefined;
  model: string;
  timeoutMs: number;
  text: string;
  keyword: Destination | null;
  today: string;
  /** テストで api.anthropic.com 以外へ向けるとき */
  baseURL?: string;
};

export async function classifyWithAI(opts: ClassifyOptions): Promise<AiOutcome> {
  const started = Date.now();
  const ms = () => Date.now() - started;
  if (!opts.apiKey) return { ok: false, error: "no_key", ms: 0, model: null };

  // 時間切れは待たずに原文で入れる（手首を上げたまま待たせない）。再試行もしない
  const client = new Anthropic({
    apiKey: opts.apiKey,
    maxRetries: 0,
    timeout: opts.timeoutMs,
    ...(opts.baseURL ? { baseURL: opts.baseURL } : {}),
  });

  try {
    const response = await client.messages.parse({
      model: opts.model,
      max_tokens: 4096,
      system: SYSTEM,
      messages: [
        { role: "user", content: buildUserMessage(opts.text, opts.keyword, opts.today) },
      ],
      // Haiku は考える処理を切れるので切って速くする。Opus 5.5 は切れない（400）ので effort で浅くする
      ...(opts.model.startsWith("claude-haiku")
        ? { thinking: { type: "disabled" as const } }
        : {}),
      output_config: {
        effort: "low",
        format: zodOutputFormat(AiResultSchema),
      },
    });

    if (response.stop_reason === "refusal") {
      return { ok: false, error: "refusal", ms: ms(), model: opts.model };
    }
    if (!response.parsed_output) {
      return {
        ok: false,
        error: `parse: stop_reason=${response.stop_reason}`,
        ms: ms(),
        model: opts.model,
      };
    }
    return { ok: true, result: response.parsed_output, ms: ms(), model: opts.model };
  } catch (e) {
    let error: string;
    if (e instanceof Anthropic.APIConnectionTimeoutError) {
      error = "timeout";
    } else if (e instanceof Anthropic.APIError) {
      error = `api_error: ${e.status ?? "-"} ${e.message}`.slice(0, 300);
    } else {
      error = `error: ${e instanceof Error ? `${e.name}: ${e.message}` : String(e)}`.slice(0, 300);
    }
    return { ok: false, error, ms: ms(), model: opts.model };
  }
}
