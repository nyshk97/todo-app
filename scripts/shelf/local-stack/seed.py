"""手元の shelf API（start.sh の :8799）に、Shelf・Backlog とタスクを入れる。

Shelf がもうあれば何もしない（何度流してもよい）。最後に Shelf・Backlog の id を JSON で出す。
  python3 -I scripts/shelf/local-stack/seed.py
"""
import json
import pathlib
import re
import urllib.request

ROOT = pathlib.Path(__file__).resolve().parents[3]
SECRET = re.search(r"^API_SECRET=(.*)$", (ROOT / "apps/shelf/api/.dev.vars").read_text(), re.M).group(1).strip().strip('"')


def call(method, path, body=None):
    req = urllib.request.Request(
        "http://localhost:8799" + path,
        method=method,
        data=None if body is None else json.dumps(body).encode(),
        headers={"Authorization": "Bearer " + SECRET, "Content-Type": "application/json", "User-Agent": "shelf-local-seed"},
    )
    with urllib.request.urlopen(req) as r:
        text = r.read()
        return json.loads(text) if text else None


projects = {p["name"]: p for p in call("GET", "/projects")}
if "Shelf" not in projects:
    shelf = call("POST", "/projects", {"name": "Shelf"})
    backlog = call("POST", "/projects", {"name": "Backlog"})
    section = call("POST", f"/projects/{backlog['id']}/sections", {"name": "いつか"})
    for title in ["確定申告の書類を集める", "自転車のタイヤを替える"]:
        call("POST", "/tasks", {"title": title, "project_id": backlog["id"]})
    for title in ["本棚を買い替える", "旅行の候補を3つに絞る", "家具の配置を考える"]:
        call("POST", "/tasks", {"title": title, "project_id": backlog["id"], "section_id": section["id"]})
    call("POST", "/tasks", {"title": "ゴミ袋を買う", "project_id": shelf["id"]})
    projects = {p["name"]: p for p in call("GET", "/projects")}

print(json.dumps({"shelf": projects["Shelf"]["id"], "backlog": projects["Backlog"]["id"]}))
