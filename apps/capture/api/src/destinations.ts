import type { Bindings, Created, Destination, Item } from "./types";

// 3つの API は同じ Cloudflare アカウントの Worker なので Service Bindings で直接呼ぶ。
// URL のホストは何でもよい（バインディング先の Worker の fetch に届く）。認証は各 API の Bearer のまま

async function post(
  fetcher: Fetcher,
  url: string,
  secret: string,
  body: unknown
): Promise<{ ok: true; id: string } | { ok: false; error: string }> {
  try {
    const res = await fetcher.fetch(url, {
      method: "POST",
      headers: {
        Authorization: `Bearer ${secret}`,
        "Content-Type": "application/json",
        "User-Agent": "capture-api",
      },
      body: JSON.stringify(body),
    });
    const text = await res.text();
    if (!res.ok) return { ok: false, error: `${res.status} ${text.slice(0, 200)}` };
    const json = JSON.parse(text) as { id?: unknown };
    return { ok: true, id: String(json.id ?? "") };
  } catch (e) {
    return { ok: false, error: e instanceof Error ? e.message : String(e) };
  }
}

export async function insertItem(
  env: Bindings,
  destination: Destination,
  item: Item
): Promise<Created> {
  let result;
  switch (destination) {
    case "todo":
      // date を省くと今日。todo の API は今日・昨日しか受けない（今日より後は shelf に回してある）
      result = await post(env.TODO_API, "https://todo-app-api/todos", env.TODO_API_SECRET, {
        title: item.title,
      });
      break;
    case "shelf":
      // Shelf プロジェクトのセクションなし（Alexa の「マイリスト」と同じ入れ先）
      result = await post(env.SHELF_API, "https://todo-shelf-api/tasks", env.SHELF_API_SECRET, {
        title: item.title,
        project_id: env.SHELF_PROJECT_ID,
        section_id: null,
        due_date: item.due_date,
      });
      break;
    case "shoplist":
      result = await post(env.SHOP_API, "https://shoplist-api/items", env.SHOPLIST_API_SECRET, {
        name: item.title,
      });
      break;
  }
  return result.ok
    ? { ...item, ok: true, id: result.id }
    : { ...item, ok: false, error: result.error };
}
