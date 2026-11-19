#!/usr/bin/env python3
"""本番の capture に文を送って結果を表示し、入った項目を行き先の API で消す。

  python3 apps/capture/api/scripts/smoke.py "買い物リスト、テスト用の牛乳" "明日歯医者に電話"   （mise run capture:smoke -- ...）

- 引数を省くと、型・AI・日付・分割の代表の例文を送る
- 秘密は git 管理外の .env から読む（値は表示しない）:
    CAPTURE_SECRET           apps/capture/api/.env
    todo・shelf の API_SECRET  apps/todo/ios/.env
    shoplist の API_SECRET    ~/shoplist/apps/ios/.env
- 本物のリストに一瞬入る（iPhone のウィジェットにも届く）。消すのは作った項目の ID だけ
- urllib の既定の User-Agent は Cloudflare に 403（1010）で弾かれるので付ける
"""
import json
import os
import re
import sys
import urllib.error
import urllib.request

ROOT = os.path.join(os.path.dirname(__file__), "..", "..", "..", "..")
CAPTURE = "https://capture-api.d0ne1s-todo.workers.dev/capture"
DEFAULT_CASES = [
    "牛乳買わなきゃ",
    "牛乳と卵とバナナ",
    "明日歯医者に電話",
    "今日中に請求書を送る",
    "シェルフ、来週の月曜に歯医者",
    "そういえばあの件どうなったっけ",
]


def env(path, key):
    text = open(os.path.expanduser(path)).read()
    m = re.search(rf"^{key}=(.*)$", text, re.M)
    if not m or not m.group(1).strip():
        sys.exit(f"{path} に {key} がありません")
    return m.group(1).strip().strip('"').strip("'")


def request(url, method="GET", body=None, token=None):
    headers = {"User-Agent": "capture-smoke/1.0"}
    if token:
        headers["Authorization"] = f"Bearer {token}"
    data = None
    if body is not None:
        headers["Content-Type"] = "application/json"
        data = json.dumps(body).encode()
    req = urllib.request.Request(url, data=data, method=method, headers=headers)
    try:
        with urllib.request.urlopen(req, timeout=30) as res:
            return res.status, res.read().decode()
    except urllib.error.HTTPError as e:
        return e.code, e.read().decode()


def main():
    capture_secret = env(os.path.join(ROOT, "apps/capture/api/.env"), "CAPTURE_SECRET")
    todo_secret = env(os.path.join(ROOT, "apps/todo/ios/.env"), "API_SECRET")
    shop_secret = env("~/shoplist/apps/ios/.env", "API_SECRET")
    delete = {
        "todo": ("https://todo-app-api.d0ne1s-todo.workers.dev/todos/", todo_secret),
        "shelf": ("https://todo-shelf-api.d0ne1s-todo.workers.dev/tasks/", todo_secret),
        "shoplist": ("https://shoplist-api.d0ne1s-todo.workers.dev/items/", shop_secret),
    }

    status, _ = request(CAPTURE, "POST", {"text": "牛乳", "source": "smoke"}, "wrong")
    print(f"秘密違い → {status}（401 なら OK）")

    failed = False
    for text in sys.argv[1:] or DEFAULT_CASES:
        status, body = request(CAPTURE, "POST", {"text": text, "source": "smoke"}, capture_secret)
        try:
            j = json.loads(body)
        except json.JSONDecodeError:
            print(f"[{status}] {text} → 読めない返事: {body[:200]}")
            failed = True
            continue
        items = [(i["title"], i.get("due_date"), i["ok"]) for i in j.get("items", [])]
        print(f"[{status}] {text} → {j.get('message')}")
        print(f"       method={j.get('method')} destination={j.get('destination')} items={items}")
        if status != 200:
            failed = True
        for i in j.get("items", []):
            if i.get("ok") and i.get("id"):
                base, token = delete[j["destination"]]
                st, _ = request(base + i["id"], "DELETE", None, token)
                print(f"       消した: {i['title']}（{st}）")
    sys.exit(1 if failed else 0)


if __name__ == "__main__":
    main()
