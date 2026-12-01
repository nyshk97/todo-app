#!/usr/bin/env python3
"""本番の POST /pebble に、Pebble のアプリと同じ形（multipart・HMAC の署名）で送って確かめ、入った項目を消す。

  python3 apps/capture/api/scripts/pebble-smoke.py ["シェルフ、captureのPebbleのテスト"]   （mise run capture:smoke:pebble -- ...）

- 送るもの: テストイベント（入れずに 200）→ 署名なし（401）→ 違う秘密（401）→ 文（200）→ 同じ delivery の再送（200・duplicate）
- 秘密は git 管理外の .env から読む（値は表示しない）:
    PEBBLE_WEBHOOK_SECRET    apps/capture/api/.env
    todo・shelf の API_SECRET  apps/todo/ios/.env（入った項目を消すため）
    shoplist の API_SECRET    ~/shoplist/apps/ios/.env
- 署名の作り方は公式アプリ（coredevices/mobileapp の IndexWebhookSigning.kt）と同じ
- urllib の既定の User-Agent は Cloudflare に 403（1010）で弾かれるので付ける
"""
import hashlib
import hmac
import json
import os
import sys
import time
import urllib.error
import urllib.request
import uuid

sys.dont_write_bytecode = True  # smoke.py を import しても __pycache__ を作らない
sys.path.insert(0, os.path.dirname(__file__))
from smoke import ROOT, env, request  # noqa: E402

PEBBLE = "https://capture-api.d0ne1s-todo.workers.dev/pebble"


def send(secret, transcription, *, test=False, delivery=None, signed=True):
    delivery = delivery or str(uuid.uuid4())
    trigger = "test-event" if test else "single-click-hold"
    boundary = str(uuid.uuid4())

    def part(name, value):
        return f'--{boundary}\r\nContent-Disposition: form-data; name="{name}"\r\n\r\n{value}\r\n'

    body = part("transcription", transcription)
    if test:
        body += part("test", "true")
    body += part("recordedAt", str(int(time.time() * 1000))) + part("client", "ring") + f"--{boundary}--\r\n"
    raw = body.encode()

    headers = {
        "User-Agent": "capture-pebble-smoke/1.0",
        "Content-Type": f"multipart/form-data; boundary={boundary}",
        "X-Index-Webhook-Version": "1",
        "X-Index-Trigger": trigger,
        "X-Index-Delivery": delivery,
    }
    if test:
        headers["X-Index-Test"] = "true"
    if signed:
        ts = str(int(time.time()))
        prefix = f"v1\n{ts}\n{delivery}\n{trigger}\n{1 if test else 0}\n".encode()
        headers["X-Index-Signature"] = hmac.new(secret.strip().encode(), prefix + raw, hashlib.sha256).hexdigest()
        headers["X-Index-Timestamp"] = ts
    req = urllib.request.Request(PEBBLE, data=raw, method="POST", headers=headers)
    try:
        with urllib.request.urlopen(req, timeout=30) as res:
            status, text = res.status, res.read().decode()
    except urllib.error.HTTPError as e:
        status, text = e.code, e.read().decode()
    try:
        return status, json.loads(text), delivery
    except json.JSONDecodeError:
        return status, {"message": text[:200]}, delivery


def main():
    secret = env(os.path.join(ROOT, "apps/capture/api/.env"), "PEBBLE_WEBHOOK_SECRET")
    todo_secret = env(os.path.join(ROOT, "apps/todo/ios/.env"), "API_SECRET")
    shop_secret = env("~/shoplist/apps/ios/.env", "API_SECRET")
    delete = {
        "todo": ("https://todo-app-api.d0ne1s-todo.workers.dev/todos/", todo_secret),
        "shelf": ("https://todo-shelf-api.d0ne1s-todo.workers.dev/tasks/", todo_secret),
        "shoplist": ("https://shoplist-api.d0ne1s-todo.workers.dev/items/", shop_secret),
    }
    text = sys.argv[1] if len(sys.argv) > 1 else "シェルフ、captureのPebbleのテスト"
    failed = False

    def check(label, ok, status, j):
        nonlocal failed
        failed |= not ok
        print(f"{'OK' if ok else 'NG'} {label} → [{status}] {j.get('message')}")

    s, j, _ = send(secret, "Index webhook test event", test=True)
    check("テストイベント（入れずに 200）", s == 200 and j.get("test") is True, s, j)
    s, j, _ = send(secret, text, signed=False)
    check("署名なし（401）", s == 401, s, j)
    s, j, _ = send("wrong-secret", text)
    check("違う秘密（401）", s == 401, s, j)

    s, j, delivery = send(secret, text)
    check(f"「{text}」（200）", s == 200, s, j)
    print(f"   method={j.get('method')} destination={j.get('destination')} delivery={delivery}")
    s2, j2, _ = send(secret, text, delivery=delivery)
    check("同じ delivery の再送（200・duplicate）", s2 == 200 and j2.get("duplicate") is True, s2, j2)

    for i in j.get("items", []):
        if i.get("ok") and i.get("id"):
            base, token = delete[j["destination"]]
            st, _ = request(base + i["id"], "DELETE", None, token)
            print(f"   消した: {i['title']}（{st}）")
    sys.exit(1 if failed else 0)


if __name__ == "__main__":
    main()
