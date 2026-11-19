import { formatJa, isValidDate } from "./date";
import { detectKeyword, stripEdges } from "./keyword";
import type { AiOutcome, AiResult, Created, Destination, Item, Method } from "./types";

export type CaptureDeps = {
  today: string;
  classify: (args: { text: string; keyword: Destination | null }) => Promise<AiOutcome>;
  insert: (destination: Destination, item: Item) => Promise<Created>;
};

export type CaptureResult = {
  message: string;
  method: Method;
  keyword: Destination | null;
  destination: Destination;
  items: Created[];
  ai: AiOutcome | null;
};

const NAMES: Record<Destination, string> = {
  todo: "今日のTODO",
  shelf: "Shelf",
  shoplist: "買い物リスト",
};

/**
 * 言った文を振り分けて入れる。
 * - 型（文の先頭の「今日」「シェルフ」「買い物リスト」「ショップリスト」）があれば行き先は型で決まり、AI は題・期日・分割だけ整える
 * - 型が無ければ AI が行き先も決める。迷ったら shelf
 * - AI が落ちたら、型の行き先（型が無ければ shelf）に原文で入れる
 */
export async function runCapture(text: string, deps: CaptureDeps): Promise<CaptureResult> {
  const kw = detectKeyword(text);
  const body = kw ? kw.rest : stripEdges(text.trim());

  if (body === "") {
    const destination = kw?.destination ?? "shelf";
    return {
      message: "入れる内容が聞き取れませんでした",
      method: "empty",
      keyword: kw?.destination ?? null,
      destination,
      items: [],
      ai: null,
    };
  }

  const ai = await deps.classify({ text: body, keyword: kw?.destination ?? null });

  let destination: Destination;
  let items: Item[];
  let method: Method;
  if (ai.ok) {
    ({ destination, items } = normalize(ai.result, kw?.destination ?? null, body, deps.today));
    method = kw ? "keyword" : "ai";
  } else {
    destination = kw?.destination ?? "shelf";
    items = [{ title: body, due_date: null }];
    method = "fallback";
  }

  // shoplist の複数品はリストの並びを言った順にしたいので1件ずつ順に入れる
  const created: Created[] = [];
  for (const item of items) {
    created.push(await deps.insert(destination, item));
  }

  return {
    message: buildMessage(destination, created, method),
    method,
    keyword: kw?.destination ?? null,
    destination,
    items: created,
    ai,
  };
}

/**
 * AI の返事を、入れられる形に直す。AI が決まりを外れても、ここで決まりどおりにする
 */
export function normalize(
  result: AiResult,
  keyword: Destination | null,
  body: string,
  today: string
): { destination: Destination; items: Item[] } {
  let destination: Destination = keyword ?? result.destination;

  let items: Item[] = result.items
    .map((i) => ({
      title: stripEdges(i.title.trim()),
      // 過去の日付・形の崩れた日付は捨てる
      due_date: isValidDate(i.due_date) && i.due_date >= today ? i.due_date : null,
    }))
    .filter((i) => i.title !== "");

  if (items.length === 0) items = [{ title: body, due_date: null }];

  // 分けるのは shoplist だけ。todo・shelf で2件以上返ったら言った文1件にまとめ直す
  if (destination !== "shoplist" && items.length > 1) {
    items = [{ title: body, due_date: items.find((i) => i.due_date)?.due_date ?? null }];
  }

  if (destination === "shoplist") {
    items = items.map((i) => ({ ...i, due_date: null }));
  } else if (destination === "todo") {
    const due = items[0].due_date;
    if (keyword !== "todo" && due && due > today) {
      // todo の API は今日より後を受けない。日付付きの用事は shelf に期日付きで入れる
      destination = "shelf";
    } else {
      // 型「今日」で言ったときは、日付を言っていても todo の今日に入れる
      items = [{ ...items[0], due_date: null }];
    }
  }

  return { destination, items };
}

function quote(items: Item[]): string {
  return items.map((i) => `「${i.title}」`).join("");
}

export function buildMessage(destination: Destination, created: Created[], method: Method): string {
  const name = NAMES[destination];
  const ok = created.filter((c) => c.ok);
  const failed = created.filter((c) => !c.ok);

  let message: string;
  if (ok.length === 0) {
    message = `${name}に${quote(failed)}を入れられませんでした`;
  } else {
    const due = destination === "shelf" && ok.length === 1 && ok[0].due_date;
    message = due
      ? `${name}に${quote(ok)}を期日${formatJa(due)}で入れました`
      : `${name}に${quote(ok)}を入れました`;
    if (failed.length > 0) message += `。${quote(failed)}は入れられませんでした`;
  }
  if (method === "fallback") message += "（AIを使わず、言ったまま入れました）";
  return message;
}
