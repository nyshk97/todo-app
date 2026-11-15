#!/bin/bash
# shelf の Web を、手元に立てた shelf API・todo API に向けて動かす（本番の DB には触らない）。
# 「今日のTODOへ移動」とその取り消しのように、shelf と todo の両方を書き換える操作を通しで試すためのもの。
#
#   bash scripts/shelf/local-stack/start.sh <状態を置くディレクトリ>   # 使い捨ての置き場（scratchpad 等）
#   python3 -I scripts/shelf/local-stack/seed.py                       # Shelf・Backlog とタスクを入れる（何度流してもよい）
#   → http://127.0.0.1:5174/projects/<seed.py が出す Backlog の id>
#
# ポート: shelf API 8799 / todo API 8798 / todo の中継 8797 / Web 5174。止めるときはこのスクリプトを止める。
# todo API の CORS は本番の Web のオリジンしか通さないので、todo には中継（todo-cors-proxy.mjs）を挟む。
set -u
STATE=${1:?状態を置くディレクトリを渡す}
R=$(cd "$(dirname "$0")/../../.." && pwd)
H=$(cd "$(dirname "$0")" && pwd)
mkdir -p "$STATE"
SHELF_SECRET=$(grep '^API_SECRET=' "$R/apps/shelf/api/.dev.vars" | cut -d= -f2- | sed 's/^"//; s/"$//')

(cd "$R/apps/shelf/api" && npx wrangler d1 migrations apply todo-shelf-db --local --persist-to "$STATE/shelf" >"$STATE/mig-shelf.log" 2>&1)
(cd "$R/apps/todo/api" && npx wrangler d1 migrations apply todo-app-db --local --persist-to "$STATE/todo" >"$STATE/mig-todo.log" 2>&1)

trap 'kill 0' EXIT
(cd "$R/apps/shelf/api" && npx wrangler dev --port 8799 --persist-to "$STATE/shelf" >"$STATE/shelf.log" 2>&1) &
(cd "$R/apps/todo/api" && npx wrangler dev --port 8798 --inspector-port 9330 --persist-to "$STATE/todo" >"$STATE/todo.log" 2>&1) &
node "$H/todo-cors-proxy.mjs" 8797 8798 "$R/apps/todo/api/.dev.vars" >"$STATE/proxy.log" 2>&1 &
(cd "$R/apps/shelf/web" && VITE_API_URL=http://localhost:8799 VITE_TODO_APP_API_URL=http://localhost:8797 \
  VITE_API_SECRET="$SHELF_SECRET" npx vite --host 127.0.0.1 --port 5174 --strictPort >"$STATE/web.log" 2>&1) &
echo "起動中（ログは $STATE/*.log）"
wait
