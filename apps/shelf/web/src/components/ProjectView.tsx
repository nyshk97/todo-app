import { useEffect, useState, useRef } from "react";
import { useQuery, useQueryClient } from "@tanstack/react-query";
import {
  DndContext,
  closestCenter,
  pointerWithin,
  rectIntersection,
  PointerSensor,
  useSensor,
  useSensors,
  type DragEndEvent,
  type DragOverEvent,
  type DragStartEvent,
  type CollisionDetection,
} from "@dnd-kit/core";
import {
  SortableContext,
  verticalListSortingStrategy,
  arrayMove,
} from "@dnd-kit/sortable";
import type { Section, Task } from "@todo-shelf/shared";
import { api } from "../lib/api";
import { SectionView } from "./SectionView";
import { useToast } from "./Toast";
import { isImeKey } from "../lib/keyboard";

interface ProjectViewProps {
  projectId: string;
  onClickTask: (task: Task) => void;
}

function AddSectionDivider({
  isEditing,
  name,
  onNameChange,
  onStart,
  onSubmit,
  onCancel,
}: {
  isEditing: boolean;
  name: string;
  onNameChange: (value: string) => void;
  onStart: () => void;
  onSubmit: () => void;
  onCancel: () => void;
}) {
  const line = (
    <span
      aria-hidden="true"
      style={{
        height: 1,
        flex: 1,
        minWidth: 24,
        background: "var(--border-subtle)",
      }}
    />
  );

  if (isEditing) {
    return (
      <div style={{
        display: "flex",
        alignItems: "center",
        gap: 10,
        padding: "10px 12px",
      }}>
        {line}
        <div style={{
          display: "flex",
          alignItems: "center",
          gap: 8,
          flex: "0 1 280px",
          minWidth: 0,
        }}>
          <span style={{ color: "var(--text-quaternary)", fontSize: 14 }}>＋</span>
          <input
            autoFocus
            value={name}
            onChange={(e) => onNameChange(e.target.value)}
            onKeyDown={(e) => {
              if (isImeKey(e)) return;
              if (e.key === "Enter") onSubmit();
              if (e.key === "Escape") onCancel();
            }}
            onBlur={(e) => {
              if (!e.currentTarget.value.trim()) onCancel();
            }}
            placeholder="セクション名..."
            style={{
              width: "100%",
              minWidth: 0,
              background: "rgba(255,255,255,0.02)",
              border: "1px solid var(--border-standard)",
              borderRadius: "var(--radius-sm)",
              color: "var(--text-primary)",
              padding: "4px 8px",
              fontSize: 13,
              outline: "none",
            }}
          />
        </div>
        {line}
      </div>
    );
  }

  return (
    <button
      type="button"
      onClick={onStart}
      style={{
        display: "flex",
        alignItems: "center",
        gap: 10,
        width: "100%",
        padding: "10px 12px",
        border: "none",
        background: "transparent",
        color: "var(--text-quaternary)",
        fontSize: 12,
        fontWeight: 510,
        transition: "color 0.1s",
      }}
      onMouseEnter={(e) => (e.currentTarget.style.color = "var(--text-tertiary)")}
      onMouseLeave={(e) => (e.currentTarget.style.color = "var(--text-quaternary)")}
    >
      {line}
      <span style={{ display: "inline-flex", alignItems: "center", gap: 6, whiteSpace: "nowrap" }}>
        <span style={{ fontSize: 14 }}>＋</span>
        セクションを追加
      </span>
      {line}
    </button>
  );
}

function parseDragId(id: string): { type: "section" | "task" | "droppable"; rawId: string } {
  const s = String(id);
  if (s.startsWith("section-")) return { type: "section", rawId: s.slice(8) };
  if (s.startsWith("task-")) return { type: "task", rawId: s.slice(5) };
  return { type: "droppable", rawId: s };
}

function sectionIdFromDroppable(droppableId: string): string | null {
  if (droppableId === "droppable-unsectioned") return null;
  if (droppableId.startsWith("droppable-section-")) return droppableId.slice(18);
  return null;
}

// Custom collision detection: prioritize task items over droppable zones
const taskAwareCollision: CollisionDetection = (args) => {
  const activeId = String(args.active.id);
  const isTaskDrag = activeId.startsWith("task-");

  if (isTaskDrag) {
    // First try pointerWithin for precise detection among tasks
    const pointerCollisions = pointerWithin(args);
    // Filter to only task and droppable collisions (not section sortables)
    const taskCollisions = pointerCollisions.filter((c) => {
      const id = String(c.id);
      return id.startsWith("task-") || id.startsWith("droppable-");
    });
    // Prefer task collisions over droppable zones
    const taskOnly = taskCollisions.filter((c) => String(c.id).startsWith("task-"));
    if (taskOnly.length > 0) return taskOnly;
    // Fall back to droppable zones (for empty sections)
    const droppableOnly = taskCollisions.filter((c) => String(c.id).startsWith("droppable-"));
    if (droppableOnly.length > 0) return droppableOnly;
    // Final fallback: rectIntersection for edge cases
    const rectCollisions = rectIntersection(args);
    return rectCollisions.filter((c) => {
      const id = String(c.id);
      return id.startsWith("task-") || id.startsWith("droppable-");
    });
  }

  // Section drag: only consider other section sortables
  return closestCenter({
    ...args,
    droppableContainers: args.droppableContainers.filter((c) =>
      String(c.id).startsWith("section-")
    ),
  });
};

export function ProjectView({ projectId, onClickTask }: ProjectViewProps) {
  const queryClient = useQueryClient();

  // 取得・キャッシュは query に任せ、操作用の source of truth は local state に置くハイブリッド構成。
  // 楽観的更新・D&D は local state を直接書き換え、API 成功後の invalidate で query 側と収束させる
  const { data: allSections } = useQuery({
    queryKey: ["sections"],
    queryFn: () => api.get<Section[]>("/sections"),
  });
  const { data: tasksData } = useQuery({
    queryKey: ["tasks", projectId],
    queryFn: () => api.get<Task[]>(`/projects/${projectId}/tasks`),
  });

  const sectionsFor = (all: Section[] | undefined) =>
    (all ?? [])
      .filter((s) => s.project_id === projectId)
      .sort((a, b) => a.position - b.position);

  // 初期値はキャッシュから即席込み（親が key={projectId} で remount するので projectId は不変）
  const [sections, setSections] = useState<Section[]>(() => sectionsFor(allSections));
  const [tasks, setTasks] = useState<Task[]>(() => tasksData ?? []);
  const loading = tasksData === undefined || allSections === undefined;
  const [addingSectionName, setAddingSectionName] = useState("");
  const [showAddSection, setShowAddSection] = useState(false);
  const dragTypeRef = useRef<"section" | "task" | null>(null);
  // ドラッグ開始時のタスク一覧。onDragOver が楽観的に section_id を書き換えるため、
  // キャンセル時の巻き戻しと「実際に変化があったか」の判定に使う
  const dragSnapshotRef = useRef<Task[] | null>(null);
  const { showToast } = useToast();

  const sensors = useSensors(
    useSensor(PointerSensor, { activationConstraint: { distance: 5 } })
  );

  // refetch の結果を local state に反映（ドラッグ中は楽観的状態を上書きしない）
  useEffect(() => {
    if (!tasksData || dragTypeRef.current) return;
    setTasks(tasksData);
  }, [tasksData]);

  useEffect(() => {
    if (!allSections || dragTypeRef.current) return;
    setSections(sectionsFor(allSections));
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [allSections]);

  const handleAddTask = async (title: string, sectionId: string | null) => {
    const tempId = `temp-${Date.now()}`;
    const now = new Date().toISOString();
    const sectionTasks = tasks.filter((t) => t.section_id === sectionId);
    const optimistic: Task = {
      id: tempId,
      project_id: projectId,
      section_id: sectionId,
      title,
      due_date: null,
      position: sectionTasks.length,
      comment_count: 0,
      archived_at: null,
      repeat_unit: null,
      repeat_interval: null,
      repeat_anchor_day: null,
      created_at: now,
      updated_at: now,
    };
    setTasks((prev) => [...prev, optimistic]);
    try {
      const task = await api.post<Task>("/tasks", {
        title,
        project_id: projectId,
        section_id: sectionId,
      });
      setTasks((prev) => prev.map((t) => (t.id === tempId ? task : t)));
      queryClient.invalidateQueries({ queryKey: ["tasks", projectId] });
    } catch {
      setTasks((prev) => prev.filter((t) => t.id !== tempId));
      showToast("タスクの作成に失敗しました", () => handleAddTask(title, sectionId));
    }
  };

  const handleDeleteTask = async (id: string) => {
    const snapshot = tasks;
    setTasks((prev) => prev.filter((t) => t.id !== id));
    try {
      await api.delete(`/tasks/${id}`);
      queryClient.invalidateQueries({ queryKey: ["tasks", projectId] });
      queryClient.invalidateQueries({ queryKey: ["upcoming"] });
    } catch {
      setTasks(snapshot);
      showToast("タスクの削除に失敗しました", () => handleDeleteTask(id));
    }
  };

  const handleAddSection = async () => {
    const trimmed = addingSectionName.trim();
    if (!trimmed) return;
    const section = await api.post<Section>(`/projects/${projectId}/sections`, {
      name: trimmed,
    });
    setSections((prev) => [...prev, section]);
    setAddingSectionName("");
    setShowAddSection(false);
    queryClient.invalidateQueries({ queryKey: ["sections"] });
  };

  const handleRenameSection = async (id: string, name: string) => {
    const updated = await api.patch<Section>(`/sections/${id}`, { name });
    setSections((prev) => prev.map((s) => (s.id === id ? updated : s)));
    queryClient.invalidateQueries({ queryKey: ["sections"] });
  };

  const handleDeleteSection = async (id: string) => {
    await api.delete(`/sections/${id}`);
    setSections((prev) => prev.filter((s) => s.id !== id));
    setTasks((prev) =>
      prev.map((t) => (t.section_id === id ? { ...t, section_id: null } : t))
    );
    queryClient.invalidateQueries({ queryKey: ["sections"] });
    queryClient.invalidateQueries({ queryKey: ["tasks", projectId] });
  };

  // --- Drag handlers ---

  const handleDragStart = (event: DragStartEvent) => {
    const { type } = parseDragId(String(event.active.id));
    dragTypeRef.current = type === "section" || type === "task" ? type : null;
    dragSnapshotRef.current = type === "task" ? tasks : null;
  };

  const handleDragCancel = () => {
    dragTypeRef.current = null;
    if (dragSnapshotRef.current) setTasks(dragSnapshotRef.current);
    dragSnapshotRef.current = null;
  };

  const handleDragOver = (event: DragOverEvent) => {
    if (dragTypeRef.current !== "task") return;
    const { active, over } = event;
    if (!over) return;

    const activeInfo = parseDragId(String(active.id));
    const overInfo = parseDragId(String(over.id));
    if (activeInfo.type !== "task") return;

    const activeTask = tasks.find((t) => t.id === activeInfo.rawId);
    if (!activeTask) return;

    // Determine the target section_id
    let targetSectionId: string | null | undefined;
    if (overInfo.type === "task") {
      const overTask = tasks.find((t) => t.id === overInfo.rawId);
      if (!overTask) return;
      targetSectionId = overTask.section_id;
    } else if (overInfo.type === "droppable") {
      targetSectionId = sectionIdFromDroppable(overInfo.rawId);
    } else {
      return;
    }

    // Move task to a different section during drag (optimistic visual)
    if (targetSectionId !== undefined && activeTask.section_id !== targetSectionId) {
      setTasks((prev) =>
        prev.map((t) =>
          t.id === activeInfo.rawId ? { ...t, section_id: targetSectionId } : t
        )
      );
    }
  };

  const handleDragEnd = (event: DragEndEvent) => {
    const { active, over } = event;
    const currentDragType = dragTypeRef.current;
    dragTypeRef.current = null;
    const snapshot = dragSnapshotRef.current;
    dragSnapshotRef.current = null;

    if (currentDragType === "section") {
      if (!over || active.id === over.id) return;
      // Section reordering
      const activeInfo = parseDragId(String(active.id));
      const overInfo = parseDragId(String(over.id));
      if (activeInfo.type !== "section" || overInfo.type !== "section") return;

      const oldIndex = sections.findIndex((s) => s.id === activeInfo.rawId);
      const newIndex = sections.findIndex((s) => s.id === overInfo.rawId);
      if (oldIndex === -1 || newIndex === -1) return;

      const reordered = arrayMove(sections, oldIndex, newIndex);
      setSections(reordered);
      const items = reordered.map((s, i) => ({ id: s.id, position: i }));
      // 書き込み完了前に refetch すると古い並びで上書きされるので、成功後に invalidate する
      api
        .patch(`/projects/${projectId}/sections/reorder`, { items })
        .then(() => {
          queryClient.invalidateQueries({ queryKey: ["sections"] });
        })
        .catch(() => {
          setSections(sections);
          showToast("セクションの並べ替えに失敗しました");
        });
      return;
    }

    if (currentDragType === "task") {
      // ドロップ先なし: onDragOver の楽観的変更を巻き戻す。
      // over が自分自身のケースはセクション跨ぎ移動の確定であり得るため、ここで終わらず続行する
      if (!over) {
        if (snapshot) setTasks(snapshot);
        return;
      }

      const activeInfo = parseDragId(String(active.id));
      const overInfo = parseDragId(String(over.id));
      if (activeInfo.type !== "task") return;

      const activeTask = tasks.find((t) => t.id === activeInfo.rawId);
      if (!activeTask) return;

      // Target section was already updated in onDragOver
      const targetSectionId = activeTask.section_id;

      // Get all tasks in the target section (including active), sorted
      const allSectionTasks = tasks
        .filter((t) => t.section_id === targetSectionId)
        .sort((a, b) => a.position - b.position);

      let reordered: Task[];

      if (overInfo.type === "task") {
        // Use arrayMove for correct handling of drag direction
        const oldIndex = allSectionTasks.findIndex((t) => t.id === activeInfo.rawId);
        const newIndex = allSectionTasks.findIndex((t) => t.id === overInfo.rawId);
        if (oldIndex === -1 || newIndex === -1) return;
        reordered = arrayMove(allSectionTasks, oldIndex, newIndex);
      } else {
        // Dropped on empty section droppable — move to end
        const withoutActive = allSectionTasks.filter((t) => t.id !== activeInfo.rawId);
        reordered = [...withoutActive, activeTask];
      }

      // その場に置き直しただけ（セクションも並びも変化なし）なら API を呼ばない
      if (snapshot) {
        const before = snapshot
          .filter((t) => t.section_id === targetSectionId)
          .sort((a, b) => a.position - b.position)
          .map((t) => t.id);
        const after = reordered.map((t) => t.id);
        if (before.length === after.length && before.every((id, i) => id === after[i])) {
          return;
        }
      }

      // Build reorder items with section_id
      const reorderItems = reordered.map((t, i) => ({
        id: t.id,
        position: i,
        section_id: targetSectionId,
      }));

      // Optimistic update
      setTasks((prev) => {
        const others = prev.filter(
          (t) => t.section_id !== targetSectionId && t.id !== activeInfo.rawId
        );
        const updated = reordered.map((t, i) => ({
          ...t,
          position: i,
          section_id: targetSectionId,
        }));
        return [...others, ...updated];
      });

      api
        .patch("/tasks/reorder", { items: reorderItems })
        .then(() => {
          queryClient.invalidateQueries({ queryKey: ["tasks", projectId] });
        })
        .catch(() => {
          if (snapshot) setTasks(snapshot);
          showToast("タスクの移動に失敗しました");
        });
    }
  };

  if (loading) {
    return (
      <div style={{ padding: 32, color: "var(--text-quaternary)", textAlign: "center" }}>
        読み込み中...
      </div>
    );
  }

  const unsectionedTasks = tasks
    .filter((t) => !t.section_id)
    .sort((a, b) => a.position - b.position);
  const sectionIds = sections.map((s) => `section-${s.id}`);

  return (
    <div style={{ padding: "16px 0" }}>
      <DndContext
        sensors={sensors}
        collisionDetection={taskAwareCollision}
        onDragStart={handleDragStart}
        onDragOver={handleDragOver}
        onDragEnd={handleDragEnd}
        onDragCancel={handleDragCancel}
      >
        <SectionView
          section={null}
          tasks={unsectionedTasks}
          onAddTask={handleAddTask}
          onDeleteTask={handleDeleteTask}
          onClickTask={onClickTask}
        />

        <SortableContext items={sectionIds} strategy={verticalListSortingStrategy}>
          {sections.map((section) => (
            <SectionView
              key={section.id}
              sortableId={`section-${section.id}`}
              section={section}
              tasks={tasks
                .filter((t) => t.section_id === section.id)
                .sort((a, b) => a.position - b.position)}
              onAddTask={handleAddTask}
              onDeleteTask={handleDeleteTask}
              onClickTask={onClickTask}
              onRenameSection={handleRenameSection}
              onDeleteSection={handleDeleteSection}
            />
          ))}
        </SortableContext>
      </DndContext>

      <AddSectionDivider
        isEditing={showAddSection}
        name={addingSectionName}
        onNameChange={setAddingSectionName}
        onStart={() => setShowAddSection(true)}
        onSubmit={handleAddSection}
        onCancel={() => {
          setShowAddSection(false);
          setAddingSectionName("");
        }}
      />
    </div>
  );
}
