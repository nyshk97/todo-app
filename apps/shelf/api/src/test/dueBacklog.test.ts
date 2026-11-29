import { describe, it, expect, beforeAll } from "vitest";
import { env, createExecutionContext, waitOnExecutionContext } from "cloudflare:test";
import { req, json, applySchema } from "./helpers";
import { moveDueBacklog } from "../lib/dueBacklog";
import worker from "../index";

type TaskRow = {
  id: string;
  project_id: string;
  section_id: string | null;
  title: string;
  due_date: string | null;
  position: number;
  archived_at: string | null;
};

async function createProject(name: string): Promise<string> {
  const res = await req("/projects", { method: "POST", body: { name } });
  return (await json<{ id: string }>(res)).id;
}

async function createSection(projectId: string, name: string): Promise<string> {
  const res = await req(`/projects/${projectId}/sections`, { method: "POST", body: { name } });
  return (await json<{ id: string }>(res)).id;
}

async function createTask(projectId: string, title: string, extra: Record<string, unknown> = {}) {
  const res = await req("/tasks", { method: "POST", body: { project_id: projectId, title, ...extra } });
  return json<TaskRow>(res);
}

async function getTask(id: string): Promise<TaskRow> {
  return (await env.DB.prepare("SELECT * FROM tasks WHERE id = ?").bind(id).first<TaskRow>())!;
}

describe("moveDueBacklog", () => {
  const TODAY = "2026-11-30";
  let shelfId: string;
  let backlogId: string;
  let shelfSectionId: string;
  let backlogSectionId: string;

  beforeAll(async () => {
    await applySchema();
    // プロジェクト名で引くので、ほかのテストの Shelf / Backlog と混ざらないようにする
    await env.DB.prepare("DELETE FROM projects").run();
    shelfId = await createProject("Shelf");
    backlogId = await createProject("Backlog");
    shelfSectionId = await createSection(shelfId, "Shelfのセクション");
    backlogSectionId = await createSection(backlogId, "Backlogのセクション");

    await createTask(shelfId, "もともと先頭のタスク");
    await createTask(shelfId, "もともと2番目のタスク");
    await createTask(shelfId, "Shelfのセクションの中", { section_id: shelfSectionId });
  });

  async function shelfUnsectioned(): Promise<TaskRow[]> {
    return (
      await env.DB.prepare(
        "SELECT * FROM tasks WHERE project_id = ? AND section_id IS NULL AND archived_at IS NULL ORDER BY position"
      )
        .bind(shelfId)
        .all<TaskRow>()
    ).results;
  }

  it("moves today's and overdue Backlog tasks to the top of Shelf, oldest due first", async () => {
    const today = await createTask(backlogId, "今日が期日", { due_date: TODAY });
    const overdue = await createTask(backlogId, "期日が過ぎた", { due_date: "2026-11-20" });
    const inSection = await createTask(backlogId, "セクションの中で今日が期日", {
      due_date: TODAY,
      section_id: backlogSectionId,
    });
    const tomorrow = await createTask(backlogId, "明日が期日", { due_date: "2026-12-01" });
    const noDue = await createTask(backlogId, "期日なし");
    const archived = await createTask(backlogId, "アーカイブ済み", { due_date: "2026-11-01" });
    await env.DB.prepare("UPDATE tasks SET archived_at = '2026-11-02 00:00:00' WHERE id = ?").bind(archived.id).run();

    // コメントは行に付いたまま動く
    const commentRes = await req(`/tasks/${today.id}/comments`, {
      method: "POST",
      form: (() => {
        const f = new FormData();
        f.append("content", "メモ");
        return f;
      })(),
    });
    expect(commentRes.status).toBe(201);

    const result = await moveDueBacklog(env, TODAY);
    expect(result.moved.map((m) => m.id)).toEqual([overdue.id, today.id, inSection.id]);

    expect((await shelfUnsectioned()).map((t) => t.title)).toEqual([
      "期日が過ぎた",
      "今日が期日",
      "セクションの中で今日が期日",
      "もともと先頭のタスク",
      "もともと2番目のタスク",
    ]);

    // 行はそのまま（id・期日・コメント）。Backlog のセクションからは外れる
    const moved = await getTask(inSection.id);
    expect(moved).toMatchObject({ project_id: shelfId, section_id: null, due_date: TODAY });
    expect((await getTask(overdue.id)).due_date).toBe("2026-11-20");
    const comments = await env.DB.prepare("SELECT task_id FROM comments WHERE content = 'メモ'").all<{ task_id: string }>();
    expect(comments.results.map((c) => c.task_id)).toEqual([today.id]);

    // 対象外は Backlog に残る
    for (const t of [tomorrow, noDue, archived]) {
      expect((await getTask(t.id)).project_id).toBe(backlogId);
    }
    // Shelf のセクションの中は動かない
    const sectioned = await env.DB.prepare("SELECT COUNT(*) AS n FROM tasks WHERE section_id = ?")
      .bind(shelfSectionId)
      .first<{ n: number }>();
    expect(sectioned!.n).toBe(1);
  });

  it("does nothing on a second run", async () => {
    const before = await shelfUnsectioned();
    expect(before.length).toBe(5);
    const result = await moveDueBacklog(env, TODAY);
    expect(result.moved).toEqual([]);
    expect((await shelfUnsectioned()).map((t) => [t.id, t.position])).toEqual(before.map((t) => [t.id, t.position]));
  });

  it("picks up tomorrow's task the next morning", async () => {
    const result = await moveDueBacklog(env, "2026-12-01");
    expect(result.moved.map((m) => m.dueDate)).toEqual(["2026-12-01"]);
    expect((await shelfUnsectioned())[0].title).toBe("明日が期日");
  });

  it("runs from the cron handler", async () => {
    const todayJST = new Date(Date.now() + 9 * 60 * 60 * 1000).toISOString().slice(0, 10);
    const task = await createTask(backlogId, "cronで動く", { due_date: todayJST });
    const ctx = createExecutionContext();
    await worker.scheduled({ cron: "0 20 * * *", scheduledTime: Date.now(), noRetry() {} }, env, ctx);
    await waitOnExecutionContext(ctx);
    expect((await getTask(task.id)).project_id).toBe(shelfId);
  });

  it("does nothing when the projects are missing", async () => {
    await env.DB.prepare("DELETE FROM projects WHERE name = 'Backlog'").run();
    const result = await moveDueBacklog(env, "2026-12-31");
    expect(result.moved).toEqual([]);
  });
});
