import { useEffect, useState } from "react";
import {
  BrowserRouter,
  Routes,
  Route,
  useParams,
  useNavigate,
  useLocation,
} from "react-router-dom";
import { useQuery, useQueryClient } from "@tanstack/react-query";
import type { Project, Task, Section, UpcomingTask } from "@todo-shelf/shared";
import { api, ApiError, recordSlowRequest } from "./lib/api";
import { Header } from "./components/Header";
import { Fab } from "./components/Fab";
import { ProjectView } from "./components/ProjectView";
import { TaskDetail } from "./components/TaskDetail";
import { ArchiveView } from "./components/ArchiveView";
import { RecurringView } from "./components/RecurringView";
import { RECURRING_PROJECT_NAME } from "./lib/recurrence";
import { ToastProvider, useToast } from "./components/Toast";

/** Find the "main" project (Shelf or Deck, or first project) */
function findMainProject(projects: Project[]): Project | undefined {
  return (
    projects.find((p) => p.name === "Shelf") ??
    projects.find((p) => p.name === "Deck") ??
    projects[0]
  );
}

/**
 * (タスクID, 日付) から決定的に UUID を導出する。
 * todo-app の POST /todos に冪等キーとして渡すことで、連打・リトライ・
 * 数時間後の再操作でも同じタスクの同日移動は1件しか登録されない
 */
async function moveIdempotencyId(taskId: string, date: string): Promise<string> {
  const digest = await crypto.subtle.digest(
    "SHA-256",
    new TextEncoder().encode(`move:${taskId}:${date}`)
  );
  const b = new Uint8Array(digest).slice(0, 16);
  b[6] = (b[6] & 0x0f) | 0x40;
  b[8] = (b[8] & 0x3f) | 0x80;
  const hex = Array.from(b, (x) => x.toString(16).padStart(2, "0")).join("");
  return `${hex.slice(0, 8)}-${hex.slice(8, 12)}-${hex.slice(12, 16)}-${hex.slice(16, 20)}-${hex.slice(20)}`;
}

const TODO_APP_URL = import.meta.env.VITE_TODO_APP_API_URL ?? "http://localhost:8788";
const TODO_APP_SECRET = import.meta.env.VITE_API_SECRET ?? "";

/** todo の API を直接叩く。遅延調査用に、1秒超・失敗したものを slow-requests に残す */
async function todoFetch(method: string, path: string, body?: unknown): Promise<Response> {
  const start = performance.now();
  const record = (status: number | string) =>
    recordSlowRequest({
      at: new Date().toISOString(),
      method,
      path: `todo-app:${path}`,
      ms: Math.round(performance.now() - start),
      status,
    });
  let res: Response;
  try {
    res = await fetch(`${TODO_APP_URL}${path}`, {
      method,
      headers: {
        ...(body === undefined ? {} : { "Content-Type": "application/json" }),
        Authorization: `Bearer ${TODO_APP_SECRET}`,
      },
      body: body === undefined ? undefined : JSON.stringify(body),
    });
  } catch (e) {
    record("network-error");
    throw e;
  }
  if (performance.now() - start > 1000) record(res.status);
  return res;
}

function Shell() {
  const { projectId } = useParams();
  const navigate = useNavigate();
  const location = useLocation();
  const queryClient = useQueryClient();
  const [selectedTask, setSelectedTask] = useState<Task | null>(null);
  const { showToast, showNotice } = useToast();

  const isArchive = location.pathname === "/archive";

  // フォーカス時の再取得は TanStack Query の refetchOnWindowFocus（デフォルト有効）に任せる
  const { data: projects = [], isPending: projectsPending } = useQuery({
    queryKey: ["projects"],
    queryFn: () => api.get<Project[]>("/projects"),
  });
  const { data: allSections = [] } = useQuery({
    queryKey: ["sections"],
    queryFn: () => api.get<Section[]>("/sections"),
  });
  const { data: upcoming = [] } = useQuery({
    queryKey: ["upcoming"],
    queryFn: () => api.get<UpcomingTask[]>("/tasks/upcoming?days=3"),
  });

  const backlogProject = projects.find((p) => p.name === "Backlog");
  const recurringProject = projects.find((p) => p.name === RECURRING_PROJECT_NAME);
  const backlogUpcomingCount = backlogProject
    ? upcoming.filter((t) => t.project_id === backlogProject.id).length
    : 0;

  // URL のプロジェクトが不在ならメインプロジェクトへリダイレクト
  useEffect(() => {
    if (isArchive || projects.length === 0) return;
    if (!projectId || !projects.find((p) => p.id === projectId)) {
      const main = findMainProject(projects);
      if (main) navigate(`/projects/${main.id}`, { replace: true });
    }
  }, [projects, projectId, isArchive, navigate]);

  const invalidateTaskQueries = () => {
    queryClient.invalidateQueries({ queryKey: ["tasks"] });
    queryClient.invalidateQueries({ queryKey: ["upcoming"] });
  };

  const handleNavigate = (path: string) => {
    navigate(path);
  };

  const handleProjectsChange = (ps: Project[]) => {
    queryClient.setQueryData(["projects"], ps);
    queryClient.invalidateQueries({ queryKey: ["projects"] });
    queryClient.invalidateQueries({ queryKey: ["sections"] });
  };

  const handleTaskUpdate = (updated: Task) => {
    setSelectedTask(updated);
    invalidateTaskQueries();
  };

  const handleTaskDelete = async (id: string) => {
    setSelectedTask(null);
    try {
      await api.delete(`/tasks/${id}`);
      invalidateTaskQueries();
    } catch {
      showToast("タスクの削除に失敗しました", () => handleTaskDelete(id));
    }
  };

  const handleMoveToToday = async (id: string) => {
    const task = selectedTask;
    if (!task) return;

    const today = new Date(Date.now() + 9 * 60 * 60 * 1000).toISOString().slice(0, 10);
    try {
      const todoId = await moveIdempotencyId(task.id, today);
      const res = await todoFetch("POST", "/todos", {
        id: todoId,
        title: task.section_id
          ? `[${allSections.find((s) => s.id === task.section_id)?.name}] ${task.title}`
          : task.title,
        date: today,
      });
      if (!res.ok) {
        throw new Error("Failed to create todo in todo-app");
      }

      await api.post(`/tasks/${id}/move-to-today`, {});
      setSelectedTask(null);
      invalidateTaskQueries();
      queryClient.invalidateQueries({ queryKey: ["archived"] });
      showNotice(`「${task.title}」を今日のTODOへ移動しました`, {
        label: "元に戻す",
        onClick: () => handleUndoMoveToToday(task.id, todoId),
      });
    } catch {
      // 冪等IDにより、途中まで成功していてもリトライで二重登録にはならない
      showToast("今日のTODOへの移動に失敗しました", () => handleMoveToToday(id));
    }
  };

  // 「今日のTODOへ移動」の取り消し。shelf を元の位置に戻してから todo を消す
  // （この順なら途中で失敗しても「両方から消えた」にはならず、悪くても両方に残る）。
  // 再試行で、戻し済み（restore の 400）・削除済み（todo の 404）に当たっても先へ進む
  const handleUndoMoveToToday = async (taskId: string, todoId: string) => {
    try {
      try {
        await api.post(`/tasks/${taskId}/restore`, { in_place: true });
      } catch (e) {
        if (!(e instanceof ApiError && e.status === 400)) throw e;
      }
      invalidateTaskQueries();
      queryClient.invalidateQueries({ queryKey: ["archived"] });

      const res = await todoFetch("DELETE", `/todos/${todoId}`);
      if (!res.ok && res.status !== 404) {
        throw new Error("Failed to delete todo in todo-app");
      }
    } catch {
      showToast("元に戻せませんでした", () => handleUndoMoveToToday(taskId, todoId));
    }
  };

  // キャッシュがあれば isPending は false になり、この画面は初回アクセス時のみ表示される
  if (projectsPending) {
    return (
      <div style={{
        height: "100%",
        display: "flex",
        alignItems: "center",
        justifyContent: "center",
        color: "var(--text-quaternary)",
      }}>
        読み込み中...
      </div>
    );
  }

  // Determine current view context
  const mainProject = findMainProject(projects);
  const currentProject = projects.find((p) => p.id === projectId);
  const isMainProject = currentProject?.id === mainProject?.id;
  const showFab = isMainProject && !isArchive;

  // Header props
  let headerTitle = "Shelf";
  let backTo: string | undefined;
  let backLabel: string | undefined;

  if (isArchive) {
    headerTitle = "Archive";
    backTo = mainProject ? `/projects/${mainProject.id}` : undefined;
    backLabel = mainProject?.name ?? "Shelf";
  } else if (currentProject && !isMainProject) {
    headerTitle = currentProject.name;
    backTo = mainProject ? `/projects/${mainProject.id}` : undefined;
    backLabel = mainProject?.name ?? "Shelf";
  } else if (currentProject) {
    headerTitle = currentProject.name;
  }

  return (
    <div style={{ height: "100%", display: "flex", flexDirection: "column" }}>
      <Header
        title={headerTitle}
        backTo={backTo}
        backLabel={backLabel}
      />
      <main style={{
        flex: 1,
        overflow: "auto",
        maxWidth: 720,
        width: "100%",
        margin: "0 auto",
        padding: "0 16px",
      }}>
        {isArchive ? (
          <ArchiveView
            projects={projects}
            sections={allSections}
          />
        ) : projectId && projectId === recurringProject?.id ? (
          <RecurringView
            key={projectId}
            projectId={projectId}
            onClickTask={setSelectedTask}
          />
        ) : projectId ? (
          <ProjectView
            key={projectId}
            projectId={projectId}
            onClickTask={setSelectedTask}
          />
        ) : (
          <div style={{
            padding: 64,
            textAlign: "center",
            color: "var(--text-quaternary)",
          }}>
            プロジェクトがありません
          </div>
        )}
      </main>

      {showFab && (
        <Fab
          projects={projects}
          backlogUpcomingCount={backlogUpcomingCount}
          onNavigate={handleNavigate}
          onProjectsChange={handleProjectsChange}
        />
      )}

      {selectedTask && !isArchive && (
        <TaskDetail
          task={selectedTask}
          projects={projects}
          sections={allSections}
          onUpdate={handleTaskUpdate}
          onDelete={handleTaskDelete}
          onMoveToToday={handleMoveToToday}
          onClose={() => setSelectedTask(null)}
          recurring={selectedTask.project_id === recurringProject?.id}
        />
      )}
    </div>
  );
}

export default function App() {
  return (
    <ToastProvider>
      <BrowserRouter>
        <Routes>
          <Route path="/projects/:projectId" element={<Shell />} />
          <Route path="/archive" element={<Shell />} />
          <Route path="*" element={<Shell />} />
        </Routes>
      </BrowserRouter>
    </ToastProvider>
  );
}
