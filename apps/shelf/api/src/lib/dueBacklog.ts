import type { Bindings } from "./db";
import { nowJST } from "./db";
import { MAIN_PROJECT_NAME } from "./recurrence";

export const BACKLOG_PROJECT_NAME = "Backlog";

export type MoveDueBacklogResult = {
  moved: { id: string; dueDate: string }[];
};

/**
 * 期日が today 以前の Backlog のタスクを、Shelf のセクションなしの先頭へ移す。毎朝の cron から呼ぶ。
 *
 * - 期日が過ぎたものも移す（5:00 を過ぎてから期日を今日にしたもの・過去の日付を付けたものを、翌朝に拾う）
 * - Backlog のセクションに入っていたものも、Shelf ではセクションなしに入れる
 * - 行はそのまま（id・期日・コメント・添付を変えない）。プロジェクト・セクション・位置だけを書き換える
 * - 先頭に、期日の古い順（同じ期日なら Backlog での並び順）で並べる
 * - 移す間にほかの操作で Backlog から出た・期日が変わったものは書き換えない
 */
export async function moveDueBacklog(env: Bindings, today: string): Promise<MoveDueBacklogResult> {
  const result: MoveDueBacklogResult = { moved: [] };
  const db = env.DB;

  const main = await db
    .prepare("SELECT id FROM projects WHERE name = ?")
    .bind(MAIN_PROJECT_NAME)
    .first<{ id: string }>();
  const backlog = await db
    .prepare("SELECT id FROM projects WHERE name = ?")
    .bind(BACKLOG_PROJECT_NAME)
    .first<{ id: string }>();
  if (!main || !backlog) {
    console.error(
      JSON.stringify({ dueBacklog: "skip", reason: "project not found", hasMain: !!main, hasBacklog: !!backlog })
    );
    return result;
  }

  const due = await db
    .prepare(
      `SELECT t.id, t.due_date
       FROM tasks t LEFT JOIN sections s ON t.section_id = s.id
       WHERE t.project_id = ? AND t.archived_at IS NULL
         AND t.due_date IS NOT NULL AND t.due_date <= ?
       ORDER BY t.due_date, t.section_id IS NOT NULL, s.position, t.position`
    )
    .bind(backlog.id, today)
    .all<{ id: string; due_date: string }>();
  if (due.results.length === 0) {
    console.log(JSON.stringify({ dueBacklog: "done", today, moved: 0 }));
    return result;
  }

  const top = await db
    .prepare(
      "SELECT COALESCE(MIN(position), 0) AS min_pos FROM tasks WHERE project_id = ? AND section_id IS NULL AND archived_at IS NULL"
    )
    .bind(main.id)
    .first<{ min_pos: number }>();
  const base = (top?.min_pos ?? 0) - due.results.length;
  const now = nowJST();

  const stmts = due.results.map((task, i) =>
    db
      .prepare(
        `UPDATE tasks SET project_id = ?, section_id = NULL, position = ?, updated_at = ?
         WHERE id = ? AND project_id = ? AND archived_at IS NULL AND due_date = ?`
      )
      .bind(main.id, base + i, now, task.id, backlog.id, task.due_date)
  );
  const results = await db.batch(stmts);

  results.forEach((r, i) => {
    if (r.meta.changes > 0) result.moved.push({ id: due.results[i].id, dueDate: due.results[i].due_date });
  });
  console.log(JSON.stringify({ dueBacklog: "done", today, moved: result.moved.length }));
  return result;
}
