import {
  describe,
  it,
  expect,
  beforeAll,
} from "vitest";
import { env } from "cloudflare:test";
import app from "../index";
import { req, json, applySchema } from "./helpers";

// Apply migration before tests
beforeAll(async () => {
  await applySchema();
});

describe("Auth", () => {
  it("rejects requests without auth", async () => {
    const res = await app.fetch(
      new Request("http://localhost/projects"),
      env
    );
    expect(res.status).toBe(401);
  });

  it("allows health check without auth", async () => {
    const res = await app.fetch(
      new Request("http://localhost/"),
      env
    );
    expect(res.status).toBe(200);
    expect(await res.json()).toEqual({ status: "ok" });
  });
});

describe("Projects", () => {
  let projectId: string;

  it("creates a project", async () => {
    const res = await req("/projects", {
      method: "POST",
      body: { name: "TODO" },
    });
    expect(res.status).toBe(201);
    const data = await json<{ id: string; name: string; position: number }>(res);
    expect(data.name).toBe("TODO");
    expect(data.position).toBe(0);
    projectId = data.id;
  });

  it("lists projects", async () => {
    const res = await req("/projects");
    expect(res.status).toBe(200);
    const data = await json<unknown[]>(res);
    expect(data.length).toBeGreaterThanOrEqual(1);
  });

  it("updates a project", async () => {
    const res = await req(`/projects/${projectId}`, {
      method: "PATCH",
      body: { name: "TODO Updated" },
    });
    expect(res.status).toBe(200);
    const data = await json<{ name: string }>(res);
    expect(data.name).toBe("TODO Updated");
  });

  it("returns 404 for unknown project", async () => {
    const res = await req("/projects/nonexistent", { method: "PATCH", body: { name: "x" } });
    expect(res.status).toBe(404);
  });
});

describe("Sections", () => {
  let projectId: string;
  let sectionId: string;

  beforeAll(async () => {
    const res = await req("/projects", {
      method: "POST",
      body: { name: "Section Test Project" },
    });
    const data = await json<{ id: string }>(res);
    projectId = data.id;
  });

  it("creates a section", async () => {
    const res = await req(`/projects/${projectId}/sections`, {
      method: "POST",
      body: { name: "仕事" },
    });
    expect(res.status).toBe(201);
    const data = await json<{ id: string; name: string; position: number }>(res);
    expect(data.name).toBe("仕事");
    expect(data.position).toBe(0);
    sectionId = data.id;
  });

  it("lists sections", async () => {
    const res = await req(`/projects/${projectId}/sections`);
    const data = await json<unknown[]>(res);
    expect(data.length).toBe(1);
  });

  it("updates a section", async () => {
    const res = await req(`/sections/${sectionId}`, {
      method: "PATCH",
      body: { name: "プライベート" },
    });
    expect(res.status).toBe(200);
    const data = await json<{ name: string }>(res);
    expect(data.name).toBe("プライベート");
  });

  it("reorders sections", async () => {
    const res2 = await req(`/projects/${projectId}/sections`, {
      method: "POST",
      body: { name: "趣味" },
    });
    const s2 = await json<{ id: string }>(res2);

    const res = await req(`/projects/${projectId}/sections/reorder`, {
      method: "PATCH",
      body: {
        items: [
          { id: sectionId, position: 1 },
          { id: s2.id, position: 0 },
        ],
      },
    });
    expect(res.status).toBe(200);

    const listRes = await req(`/projects/${projectId}/sections`);
    const list = await json<{ id: string; position: number }[]>(listRes);
    expect(list[0].id).toBe(s2.id);
    expect(list[1].id).toBe(sectionId);
  });

  it("deletes a section", async () => {
    const res = await req(`/sections/${sectionId}`, { method: "DELETE" });
    expect(res.status).toBe(204);
  });
});

describe("Tasks", () => {
  let projectId: string;
  let sectionId: string;
  let taskId: string;

  beforeAll(async () => {
    const pRes = await req("/projects", {
      method: "POST",
      body: { name: "Task Test Project" },
    });
    projectId = (await json<{ id: string }>(pRes)).id;

    const sRes = await req(`/projects/${projectId}/sections`, {
      method: "POST",
      body: { name: "Work" },
    });
    sectionId = (await json<{ id: string }>(sRes)).id;
  });

  it("creates a task with section", async () => {
    const res = await req("/tasks", {
      method: "POST",
      body: { title: "タスク1", project_id: projectId, section_id: sectionId },
    });
    expect(res.status).toBe(201);
    const data = await json<{ id: string; section_id: string; title: string }>(res);
    expect(data.title).toBe("タスク1");
    expect(data.section_id).toBe(sectionId);
    taskId = data.id;
  });

  it("creates a task without section", async () => {
    const res = await req("/tasks", {
      method: "POST",
      body: { title: "セクションなし", project_id: projectId },
    });
    expect(res.status).toBe(201);
    const data = await json<{ section_id: string | null }>(res);
    expect(data.section_id).toBeNull();
  });

  it("lists tasks for project", async () => {
    const res = await req(`/projects/${projectId}/tasks`);
    const data = await json<unknown[]>(res);
    expect(data.length).toBe(2);
  });

  it("updates task with due_date", async () => {
    const res = await req(`/tasks/${taskId}`, {
      method: "PATCH",
      body: { due_date: "2026-04-20" },
    });
    expect(res.status).toBe(200);
    const data = await json<{ due_date: string }>(res);
    expect(data.due_date).toBe("2026-04-20");
  });

  it("clears task due_date with null", async () => {
    const res = await req(`/tasks/${taskId}`, {
      method: "PATCH",
      body: { due_date: null },
    });
    expect(res.status).toBe(200);
    const data = await json<{ due_date: string | null }>(res);
    expect(data.due_date).toBeNull();
  });

  it("moves task to different section (null)", async () => {
    const res = await req(`/tasks/${taskId}`, {
      method: "PATCH",
      body: { section_id: null },
    });
    expect(res.status).toBe(200);
    const data = await json<{ section_id: string | null }>(res);
    expect(data.section_id).toBeNull();
  });

  it("reorders tasks", async () => {
    const listRes = await req(`/projects/${projectId}/tasks`);
    const tasks = await json<{ id: string }[]>(listRes);

    const res = await req("/tasks/reorder", {
      method: "PATCH",
      body: {
        items: tasks.map((t, i) => ({ id: t.id, position: tasks.length - 1 - i })),
      },
    });
    expect(res.status).toBe(200);
  });

  it("returns upcoming tasks", async () => {
    await req(`/tasks/${taskId}`, {
      method: "PATCH",
      body: { due_date: "2026-04-16" },
    });

    const res = await req("/tasks/upcoming?days=3");
    expect(res.status).toBe(200);
    const data = await json<{ id: string; project_name: string }[]>(res);
    expect(data.length).toBeGreaterThanOrEqual(1);
    expect(data[0].project_name).toBe("Task Test Project");
  });

  it("deletes a task", async () => {
    const res = await req(`/tasks/${taskId}`, { method: "DELETE" });
    expect(res.status).toBe(204);
  });
});

describe("Restore", () => {
  // 1 セクションに A・B・C を並べ、B を「今日のTODOへ移動」（= アーカイブ）してから戻す
  async function setup() {
    const projectId = (await json<{ id: string }>(
      await req("/projects", { method: "POST", body: { name: `Restore ${crypto.randomUUID()}` } })
    )).id;
    const sectionId = (await json<{ id: string }>(
      await req(`/projects/${projectId}/sections`, { method: "POST", body: { name: "いつか" } })
    )).id;
    const ids: Record<string, string> = {};
    for (const title of ["A", "B", "C"]) {
      const res = await req("/tasks", {
        method: "POST",
        body: { title, project_id: projectId, section_id: sectionId },
      });
      ids[title] = (await json<{ id: string }>(res)).id;
    }
    const moved = await req(`/tasks/${ids.B}/move-to-today`, { method: "POST" });
    expect(moved.status).toBe(200);
    return { projectId, sectionId, ids };
  }

  async function titlesIn(projectId: string) {
    const tasks = await json<{ title: string; section_id: string | null }[]>(
      await req(`/projects/${projectId}/tasks`)
    );
    return tasks.map((t) => `${t.title}:${t.section_id === null ? "なし" : "いつか"}`);
  }

  it("in_place で戻すと、アーカイブ前の並び順の位置に戻る", async () => {
    const { projectId, ids } = await setup();
    expect(await titlesIn(projectId)).toEqual(["A:いつか", "C:いつか"]);

    const res = await req(`/tasks/${ids.B}/restore`, { method: "POST", body: { in_place: true } });
    expect(res.status).toBe(200);
    expect((await json<{ archived_at: string | null }>(res)).archived_at).toBeNull();
    expect(await titlesIn(projectId)).toEqual(["A:いつか", "B:いつか", "C:いつか"]);
  });

  it("指定なし（Archive からの復元）は、元のセクションの末尾に戻る", async () => {
    const { projectId, ids } = await setup();
    const res = await req(`/tasks/${ids.B}/restore`, { method: "POST" });
    expect(res.status).toBe(200);
    expect(await titlesIn(projectId)).toEqual(["A:いつか", "C:いつか", "B:いつか"]);
  });

  it("in_place でも、元のセクションが消えていたらセクションなしに戻る", async () => {
    const { projectId, sectionId, ids } = await setup();
    const del = await req(`/sections/${sectionId}`, { method: "DELETE" });
    expect(del.status).toBeLessThan(300);

    const res = await req(`/tasks/${ids.B}/restore`, { method: "POST", body: { in_place: true } });
    expect(res.status).toBe(200);
    expect((await json<{ section_id: string | null }>(res)).section_id).toBeNull();
    expect(await titlesIn(projectId)).toContain("B:なし");
  });

  it("戻し済みのタスクをもう一度戻すと 400（取り消しの再試行はこれを「済み」とみなす）", async () => {
    const { ids } = await setup();
    await req(`/tasks/${ids.B}/restore`, { method: "POST", body: { in_place: true } });
    const again = await req(`/tasks/${ids.B}/restore`, { method: "POST", body: { in_place: true } });
    expect(again.status).toBe(400);
  });
});

describe("Comments", () => {
  let taskId: string;
  let commentId: string;

  beforeAll(async () => {
    const pRes = await req("/projects", {
      method: "POST",
      body: { name: "Comment Test Project" },
    });
    const projectId = (await json<{ id: string }>(pRes)).id;

    const tRes = await req("/tasks", {
      method: "POST",
      body: { title: "Comment Task", project_id: projectId },
    });
    taskId = (await json<{ id: string }>(tRes)).id;
  });

  it("creates a comment", async () => {
    const form = new FormData();
    form.append("content", "テストコメント https://example.com");
    const res = await req(`/tasks/${taskId}/comments`, { method: "POST", form });
    expect(res.status).toBe(201);
    const data = await json<{ id: string; content: string }>(res);
    expect(data.content).toBe("テストコメント https://example.com");
    commentId = data.id;
  });

  it("lists comments", async () => {
    const res = await req(`/tasks/${taskId}/comments`);
    const data = await json<unknown[]>(res);
    expect(data.length).toBe(1);
  });

  it("updates a comment", async () => {
    const res = await req(`/comments/${commentId}`, {
      method: "PATCH",
      body: { content: "更新済み" },
    });
    expect(res.status).toBe(200);
    const data = await json<{ content: string }>(res);
    expect(data.content).toBe("更新済み");
  });

  it("deletes a comment", async () => {
    const res = await req(`/comments/${commentId}`, { method: "DELETE" });
    expect(res.status).toBe(204);
  });
});
