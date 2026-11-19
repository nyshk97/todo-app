// 振り分けのプロンプトを本物の Claude に通して、例文ごとに期待どおりかを見る（mise run capture:eval）。
// プロンプト（src/classify.ts の SYSTEM）・モデル・日付の表を変えたら回す。
// キーは apps/capture/api/.dev.vars の ANTHROPIC_API_KEY（共有の sandbox のキー）。行き先の API には何も入れない
//
//   mise run capture:eval            # 例文を2回ずつ
//   mise run capture:eval -- 3 claude-opus-5-5
import { readFileSync } from "node:fs";
import { classifyWithAI } from "../src/classify";
import { normalize } from "../src/capture";
import { detectKeyword } from "../src/keyword";

// 今日を固定する（期日の期待値がこの日付に依存する）。2026-11-19 は木曜
const TODAY = "2026-11-19";

// [言った文, 期待する行き先, 期待する題（"/" 区切り。null なら見ない）, 期待する期日（undefined なら見ない）]
const CASES: [string, string, string | null, (string | null)?][] = [
  ["牛乳買わなきゃ", "shoplist", "牛乳"],
  ["牛乳と卵とバナナ", "shoplist", "牛乳/卵/バナナ"],
  ["トイレットペーパーが切れそう", "shoplist", "トイレットペーパー"],
  ["買い物リスト、ティッシュと洗剤2本", "shoplist", "ティッシュ/洗剤2本"],
  ["買い物リストに牛乳", "shoplist", "牛乳"],
  ["飲み物を買う", "shoplist", null],
  ["明日歯医者に電話", "shelf", "歯医者に電話", "2026-11-20"],
  ["金曜までに経費精算", "shelf", "経費精算", "2026-11-20"],
  ["シェルフ、来週の月曜に歯医者", "shelf", "歯医者", "2026-11-23"],
  ["シェルフに本を返すを追加", "shelf", "本を返す"],
  ["あとでやることに確定申告の準備", "shelf", "確定申告の準備"],
  ["そういえばあの件どうなったっけ", "shelf", null],
  ["テストテスト", "shelf", null],
  ["あいうえお", "shelf", null],
  ["今日中に請求書を送る", "todo", "請求書を送る", null],
  ["今日、ジムに行く", "todo", "ジムに行く", null],
  // 2026-11-19 に Apple Watch から言って shoplist に入った言い方（行き先を名前で言ったら中身より優先）
  ["今日のタスクに飲み物を買う", "todo", "飲み物を買う"],
  ["今日のタスクに飲み物を買うを追加", "todo", "飲み物を買う"],
  ["今日のTODOに飲み物を買う", "todo", "飲み物を買う"],
  ["飲み物を買うを今日のタスクに追加して", "todo", "飲み物を買う"],
  ["今日やることに牛乳を買う", "todo", "牛乳を買う"],
  ["今日飲み物を買う", "todo", null],
  ["今日のタスクにテスト", "todo", "テスト"],
];

function devVar(name: string): string | undefined {
  try {
    const text = readFileSync(new URL("../.dev.vars", import.meta.url), "utf8");
    return text.match(new RegExp(`^${name}=(.*)$`, "m"))?.[1]?.trim();
  } catch {
    return undefined;
  }
}

const runs = Number(process.argv[2] || 2);
const model = process.argv[3] || "claude-haiku-5-5";
const apiKey = process.env.ANTHROPIC_API_KEY || devVar("ANTHROPIC_API_KEY");
if (!apiKey) throw new Error("ANTHROPIC_API_KEY が .dev.vars にも環境変数にもありません");

let ng = 0;
let total = 0;
const times: number[] = [];
for (const [text, wantDest, wantTitle, wantDue] of CASES) {
  for (let r = 0; r < runs; r++) {
    total++;
    const kw = detectKeyword(text);
    const body = kw ? kw.rest : text;
    const res = await classifyWithAI({
      apiKey,
      model,
      timeoutMs: 30_000,
      text: body,
      keyword: kw?.destination ?? null,
      today: TODAY,
    });
    if (!res.ok) {
      ng++;
      console.log(`NG ${text} | AI が落ちた: ${res.error}`);
      continue;
    }
    times.push(res.ms);
    const n = normalize(res.result, kw?.destination ?? null, body, TODAY);
    const title = n.items.map((i) => i.title).join("/");
    const due = n.items[0]?.due_date ?? null;
    const ok =
      n.destination === wantDest &&
      (wantTitle === null || title === wantTitle) &&
      (wantDue === undefined || due === wantDue);
    if (!ok) ng++;
    console.log(
      `${ok ? "ok" : "NG"} ${text} → ${n.destination}「${title}」${due ? ` ${due}` : ""} (${res.ms}ms)` +
        (ok ? "" : ` | ${res.result.reason}`)
    );
  }
}
times.sort((a, b) => a - b);
console.log(
  `== ${model}: NG ${ng}/${total}、AI の時間 中央値 ${times[Math.floor(times.length / 2)]}ms・最大 ${times[times.length - 1]}ms`
);
process.exit(ng === 0 ? 0 : 1);
