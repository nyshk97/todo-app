import { describe, it, expect, vi } from "vitest";
import { runCapture, type CaptureDeps } from "../capture";
import type { AiOutcome, AiResult, Created, Destination, Item } from "../types";

const TODAY = "2026-11-19"; // 木曜

function aiOk(result: AiResult): AiOutcome {
  return { ok: true, result, ms: 500, model: "test-model" };
}
const aiDown: AiOutcome = { ok: false, error: "timeout", ms: 8000, model: "test-model" };

function setup(ai: AiOutcome, failTitles: string[] = []) {
  const inserted: { destination: Destination; item: Item }[] = [];
  const classify = vi.fn(async () => ai);
  const deps: CaptureDeps = {
    today: TODAY,
    classify,
    insert: async (destination, item): Promise<Created> => {
      inserted.push({ destination, item });
      return failTitles.includes(item.title)
        ? { ...item, ok: false, error: "500 boom" }
        : { ...item, ok: true, id: `id-${inserted.length}` };
    },
  };
  return { deps, inserted, classify };
}

describe("runCapture", () => {
  it("型あり＋AIあり: 行き先は型で決まり、題と期日は AI が整える", async () => {
    const { deps, inserted, classify } = setup(
      aiOk({
        destination: "todo", // AI が外しても型が勝つ
        items: [{ title: "歯医者", due_date: "2026-11-23" }],
        reason: "来週の用事",
      })
    );
    const r = await runCapture("シェルフ、来週の月曜に歯医者", deps);
    expect(classify).toHaveBeenCalledWith({ text: "来週の月曜に歯医者", keyword: "shelf" });
    expect(inserted).toEqual([
      { destination: "shelf", item: { title: "歯医者", due_date: "2026-11-23" } },
    ]);
    expect(r.method).toBe("keyword");
    expect(r.message).toBe("Shelfに「歯医者」を期日11月23日（月）で入れました");
  });

  it("型なし＋AIあり: AI が行き先を決める", async () => {
    const { deps, inserted, classify } = setup(
      aiOk({ destination: "shoplist", items: [{ title: "牛乳", due_date: null }], reason: "買う物" })
    );
    const r = await runCapture("牛乳買わなきゃ", deps);
    expect(classify).toHaveBeenCalledWith({ text: "牛乳買わなきゃ", keyword: null });
    expect(inserted).toEqual([{ destination: "shoplist", item: { title: "牛乳", due_date: null } }]);
    expect(r.method).toBe("ai");
    expect(r.message).toBe("買い物リストに「牛乳」を入れました");
  });

  it("AIが落ちた（型あり）: 型の行き先に、型のあとの文をそのまま入れる", async () => {
    const { deps, inserted } = setup(aiDown);
    const r = await runCapture("買い物リスト、牛乳と卵。", deps);
    expect(inserted).toEqual([
      { destination: "shoplist", item: { title: "牛乳と卵", due_date: null } },
    ]);
    expect(r.method).toBe("fallback");
    expect(r.message).toBe("買い物リストに「牛乳と卵」を入れました（AIを使わず、言ったまま入れました）");
  });

  it("AIが落ちた（型なし）: shelf のセクションなしに原文で入れる", async () => {
    const { deps, inserted } = setup({ ok: false, error: "refusal", ms: 300, model: "m" });
    const r = await runCapture("あれをどうにかする", deps);
    expect(inserted).toEqual([
      { destination: "shelf", item: { title: "あれをどうにかする", due_date: null } },
    ]);
    expect(r.method).toBe("fallback");
    expect(r.destination).toBe("shelf");
  });

  it("AI が todo と言っても、今日より後の日付なら shelf に期日付きで入れる", async () => {
    const { deps, inserted } = setup(
      aiOk({ destination: "todo", items: [{ title: "歯医者に電話", due_date: "2026-11-20" }], reason: "" })
    );
    const r = await runCapture("明日歯医者に電話", deps);
    expect(inserted).toEqual([
      { destination: "shelf", item: { title: "歯医者に電話", due_date: "2026-11-20" } },
    ]);
    expect(r.destination).toBe("shelf");
  });

  it("型「今日」で言ったときは、日付が付いても todo の今日に入れる", async () => {
    const { deps, inserted } = setup(
      aiOk({ destination: "todo", items: [{ title: "歯医者に電話", due_date: "2026-11-20" }], reason: "" })
    );
    const r = await runCapture("今日、明日の歯医者に電話", deps);
    expect(inserted).toEqual([
      { destination: "todo", item: { title: "歯医者に電話", due_date: null } },
    ]);
    expect(r.message).toBe("今日のTODOに「歯医者に電話」を入れました");
  });

  it("todo で今日の日付が付いたら日付を外す", async () => {
    const { deps, inserted } = setup(
      aiOk({ destination: "todo", items: [{ title: "請求書を送る", due_date: TODAY }], reason: "" })
    );
    await runCapture("今日中に請求書を送る", deps);
    expect(inserted).toEqual([
      { destination: "todo", item: { title: "請求書を送る", due_date: null } },
    ]);
  });

  it("shoplist は品物ごとに言った順で分けて入れる", async () => {
    const { deps, inserted } = setup(
      aiOk({
        destination: "shoplist",
        items: [
          { title: "牛乳", due_date: null },
          { title: "卵", due_date: "2026-11-20" }, // shoplist の期日は捨てる
          { title: "バナナ", due_date: null },
        ],
        reason: "",
      })
    );
    const r = await runCapture("牛乳と卵とバナナ", deps);
    expect(inserted.map((i) => i.item)).toEqual([
      { title: "牛乳", due_date: null },
      { title: "卵", due_date: null },
      { title: "バナナ", due_date: null },
    ]);
    expect(r.message).toBe("買い物リストに「牛乳」「卵」「バナナ」を入れました");
  });

  it("todo・shelf で2件以上返ったら、言った文1件にまとめ直す", async () => {
    const { deps, inserted } = setup(
      aiOk({
        destination: "shelf",
        items: [
          { title: "本を返す", due_date: null },
          { title: "図書館に行く", due_date: "2026-11-21" },
        ],
        reason: "",
      })
    );
    await runCapture("図書館に行って本を返す", deps);
    expect(inserted).toEqual([
      { destination: "shelf", item: { title: "図書館に行って本を返す", due_date: "2026-11-21" } },
    ]);
  });

  it("過去の日付・形の崩れた日付は捨てる", async () => {
    const { deps, inserted } = setup(
      aiOk({ destination: "shelf", items: [{ title: "a", due_date: "2026-11-18" }], reason: "" })
    );
    await runCapture("a", deps);
    expect(inserted[0].item.due_date).toBeNull();

    const s2 = setup(aiOk({ destination: "shelf", items: [{ title: "b", due_date: "来週" }], reason: "" }));
    await runCapture("b", s2.deps);
    expect(s2.inserted[0].item.due_date).toBeNull();
  });

  it("AI の題が空なら言った文を題にする", async () => {
    const { deps, inserted } = setup(aiOk({ destination: "shelf", items: [{ title: " 。", due_date: null }], reason: "" }));
    await runCapture("何か", deps);
    expect(inserted).toEqual([{ destination: "shelf", item: { title: "何か", due_date: null } }]);
  });

  it("行き先の API が一部だけ失敗したら、できた分とできなかった分を分けて返す", async () => {
    const { deps } = setup(
      aiOk({
        destination: "shoplist",
        items: [
          { title: "牛乳", due_date: null },
          { title: "卵", due_date: null },
        ],
        reason: "",
      }),
      ["卵"]
    );
    const r = await runCapture("牛乳と卵", deps);
    expect(r.items.map((i) => i.ok)).toEqual([true, false]);
    expect(r.message).toBe("買い物リストに「牛乳」を入れました。「卵」は入れられませんでした");
  });

  it("全部失敗したら、入れられなかったと返す", async () => {
    const { deps } = setup(aiDown, ["本を返す"]);
    const r = await runCapture("本を返す", deps);
    expect(r.message).toBe("Shelfに「本を返す」を入れられませんでした（AIを使わず、言ったまま入れました）");
  });

  it("型の言葉だけで中身が無いときは AI も呼ばず何も入れない", async () => {
    const { deps, inserted, classify } = setup(aiDown);
    const r = await runCapture("今日。", deps);
    expect(classify).not.toHaveBeenCalled();
    expect(inserted).toEqual([]);
    expect(r.method).toBe("empty");
    expect(r.message).toBe("入れる内容が聞き取れませんでした");
  });
});
