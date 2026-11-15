import Foundation

struct ToastItem: Identifiable {
    enum Style {
        /// 失敗の知らせ（赤字）
        case error
        /// 操作の結果の知らせ（普通の色）。消えるまでの残り時間のバーを出す
        case notice
    }

    let id = UUID()
    let message: String
    let style: Style
    /// ボタンの文言（「再試行」「元に戻す」）。nil ならボタンを出さない
    let actionLabel: String?
    let action: (() async -> Void)?
    /// 自動で消えるまでの秒数
    let duration: TimeInterval
}

@Observable
@MainActor
final class ShelfViewModel {
    var projects: [Project] = []
    var sections: [String: [Section]] = [:]  // projectId -> sections
    var tasks: [String: [Task]] = [:]        // projectId -> tasks
    var upcomingCount: Int = 0
    var isLoading = false
    var errorMessage: String?
    var toasts: [ToastItem] = []
    var pendingCount: Int = 0
    var pendingTaskIds: Set<String> = []

    private let api = APIClient.shared
    private let cache = LocalCache.shared
    private let queue = SyncQueue.shared
    private var didLoadCache = false
    private var didLoadQueueState = false
    private var isSyncing = false

    private var isOnline: Bool {
        NetworkMonitor.shared.isOnline
    }

    private static let retryableURLErrorCodes: Set<URLError.Code> = [
        .timedOut,
        .cannotFindHost,
        .cannotConnectToHost,
        .networkConnectionLost,
        .dnsLookupFailed,
        .notConnectedToInternet,
        .internationalRoamingOff,
        .callIsActive,
        .dataNotAllowed,
    ]

    private static func isNetworkError(_ error: Error) -> Bool {
        if let urlError = error as? URLError {
            return retryableURLErrorCodes.contains(urlError.code)
        }
        let nsError = error as NSError
        if nsError.domain == NSURLErrorDomain {
            return retryableURLErrorCodes.contains(URLError.Code(rawValue: nsError.code))
        }
        return false
    }

    private func requireOnline(_ message: String = "この操作はオンライン時のみ使えます") -> Bool {
        guard isOnline else {
            showToast(message)
            return false
        }
        return true
    }

    private func refreshPendingState() async {
        let ids = await queue.pendingTaskIds()
        let count = await queue.count()
        pendingTaskIds = ids
        pendingCount = count
    }

    /// 失敗を知らせる（赤字）。retry を渡すと「再試行」を出す
    func showToast(_ message: String, retry: (() async -> Void)? = nil) {
        let item = ToastItem(
            message: message, style: .error,
            actionLabel: retry == nil ? nil : "再試行", action: retry, duration: 5
        )
        toasts.append(item)
    }

    /// 操作の結果を知らせる（普通の色）。action を渡すと「元に戻す」などのボタンを出す。
    /// 「元に戻す」を押せる時間なので、押し間違いに気づいてから手が届くまでの余裕を見てエラーより長くする
    func showNotice(_ message: String, actionLabel: String? = nil, action: (() async -> Void)? = nil) {
        let item = ToastItem(
            message: message, style: .notice,
            actionLabel: actionLabel, action: action, duration: 6
        )
        toasts.append(item)
    }

    func dismissToast(_ id: UUID) {
        toasts.removeAll { $0.id == id }
    }

    // MARK: - Initial Load

    func loadAll() async {
        if !didLoadCache {
            didLoadCache = true
            if let snapshot = await cache.load() {
                self.projects = snapshot.projects.sorted { $0.position < $1.position }
                self.sections = snapshot.sections
                self.tasks = snapshot.tasks
            }
        }
        if !didLoadQueueState {
            didLoadQueueState = true
            await refreshPendingState()
        }

        let hasCache = !projects.isEmpty
        guard isOnline else {
            isLoading = false
            errorMessage = nil
            return
        }

        // キューに溜まっているものを先に同期してからフェッチ。
        // こうしないと「未同期の追加」が直後のフェッチで消える。
        await sync()

        if !hasCache { isLoading = true }
        errorMessage = nil
        do {
            let projects = try await api.fetchProjects()
            self.projects = projects.sorted { $0.position < $1.position }

            async let upcomingResult = api.fetchUpcomingTasks()

            for project in projects {
                async let secs = api.fetchSections(projectId: project.id)
                async let tsks = api.fetchTasks(projectId: project.id)
                let (fetchedSections, fetchedTasks) = try await (secs, tsks)
                self.sections[project.id] = fetchedSections.sorted { $0.position < $1.position }
                self.tasks[project.id] = fetchedTasks.sorted { $0.position < $1.position }
            }

            let upcoming = try await upcomingResult
            self.upcomingCount = upcoming.count

            await persistCache()
        } catch {
            if !hasCache { errorMessage = error.localizedDescription }
        }
        isLoading = false
    }

    func persistCache() async {
        let snapshot = CacheSnapshot(projects: projects, sections: sections, tasks: tasks)
        await cache.save(snapshot)
    }

    // MARK: - Sync

    /// キューに溜まっている操作を順次サーバーへ送信する。
    /// オンライン時のみ実行。多重実行は防ぐ。
    func sync() async {
        guard isOnline, !isSyncing else { return }
        let ops = await queue.snapshot()
        guard !ops.isEmpty else { return }

        isSyncing = true
        defer { isSyncing = false }

        for op in ops {
            do {
                switch op {
                case .create(let localId, let projectId, let sectionId, let title):
                    let task = try await api.createTask(title: title, projectId: projectId, sectionId: sectionId)
                    // ローカルの temp-ID を本物 ID に差し替え
                    if let idx = tasks[projectId]?.firstIndex(where: { $0.id == localId }) {
                        tasks[projectId]?[idx] = task
                    }
                    // 後続キュー内の delete/updateTitle 対象 ID を解決
                    await queue.resolveLocalId(localId, to: task.id)
                case .delete(let taskId):
                    do {
                        try await api.deleteTask(id: taskId)
                    } catch APIError.httpError(let code) where code == 404 {
                        // 既に消えていれば成功扱い
                    }
                case .updateTitle(let taskId, let title):
                    let updated = try await api.updateTask(id: taskId, title: title)
                    // ローカル側にも反映（同期中に他の更新がなければ no-op）
                    if let projectId = findProjectId(for: taskId),
                       let idx = tasks[projectId]?.firstIndex(where: { $0.id == taskId }) {
                        tasks[projectId]?[idx] = updated
                    }
                }
                await queue.remove(op)
                await refreshPendingState()
            } catch {
                if Self.isNetworkError(error) {
                    // ネットが切れたら中断、次回トリガーで再開
                    break
                } else {
                    // サーバー側エラー: 該当 op をスキップ（無限リトライ防止）
                    await queue.remove(op)
                    await refreshPendingState()
                    showToast("同期に失敗した操作がありました")
                }
            }
        }

        await persistCache()
    }

    private func findProjectId(for taskId: String) -> String? {
        for (pid, list) in tasks {
            if list.contains(where: { $0.id == taskId }) { return pid }
        }
        return nil
    }

    // MARK: - Projects

    func createProject(name: String) async {
        guard requireOnline() else { return }
        do {
            let project = try await api.createProject(name: name)
            projects.append(project)
        } catch {
            errorMessage = error.localizedDescription
        }
    }

    func updateProject(_ project: Project, name: String) async {
        guard requireOnline() else { return }
        do {
            let updated = try await api.updateProject(id: project.id, name: name)
            if let idx = projects.firstIndex(where: { $0.id == project.id }) {
                projects[idx] = updated
            }
        } catch {
            errorMessage = error.localizedDescription
        }
    }

    func deleteProject(_ project: Project) async {
        guard requireOnline() else { return }
        do {
            try await api.deleteProject(id: project.id)
            projects.removeAll { $0.id == project.id }
            sections.removeValue(forKey: project.id)
            tasks.removeValue(forKey: project.id)
        } catch {
            errorMessage = error.localizedDescription
        }
    }

    // MARK: - Sections

    func sectionsFor(projectId: String) -> [Section] {
        sections[projectId] ?? []
    }

    func createSection(projectId: String, name: String) async {
        guard requireOnline("セクション操作はオンライン時のみ使えます") else { return }
        do {
            let section = try await api.createSection(projectId: projectId, name: name)
            sections[projectId, default: []].append(section)
        } catch {
            errorMessage = error.localizedDescription
        }
    }

    func updateSection(_ section: Section, name: String) async {
        guard requireOnline("セクション操作はオンライン時のみ使えます") else { return }
        do {
            let updated = try await api.updateSection(id: section.id, name: name)
            if let idx = sections[section.projectId]?.firstIndex(where: { $0.id == section.id }) {
                sections[section.projectId]?[idx] = updated
            }
        } catch {
            errorMessage = error.localizedDescription
        }
    }

    func deleteSection(_ section: Section) async {
        guard requireOnline("セクション操作はオンライン時のみ使えます") else { return }
        do {
            try await api.deleteSection(id: section.id)
            sections[section.projectId]?.removeAll { $0.id == section.id }
            // Tasks in this section become unsectioned
            if let projectTasks = tasks[section.projectId] {
                tasks[section.projectId] = projectTasks.map { task in
                    if task.sectionId == section.id {
                        var t = task
                        t.sectionId = nil
                        return t
                    }
                    return task
                }
            }
        } catch {
            errorMessage = error.localizedDescription
        }
    }

    func reorderSections(projectId: String, sectionIds: [String]) async {
        guard requireOnline("セクションの並び替えはオンライン時のみ使えます") else { return }
        let items = sectionIds.enumerated().map { (idx, id) in (id: id, position: idx) }
        // Optimistic update
        if var secs = sections[projectId] {
            secs.sort { a, b in
                let ai = sectionIds.firstIndex(of: a.id) ?? 0
                let bi = sectionIds.firstIndex(of: b.id) ?? 0
                return ai < bi
            }
            for i in secs.indices { secs[i].position = i }
            sections[projectId] = secs
        }
        do {
            try await api.reorderSections(projectId: projectId, items: items)
        } catch {
            errorMessage = error.localizedDescription
            await loadAll()
        }
    }

    // MARK: - Tasks

    func tasksFor(projectId: String, sectionId: String?) -> [Task] {
        (tasks[projectId] ?? []).filter { $0.sectionId == sectionId }.sorted { $0.position < $1.position }
    }

    func createTask(title: String, projectId: String, sectionId: String? = nil) async {
        let tempId = "temp-\(UUID().uuidString)"
        let now = ISO8601DateFormatter().string(from: Date())
        let sectionTasks = (tasks[projectId] ?? []).filter { $0.sectionId == sectionId }
        let optimistic = Task(
            id: tempId, projectId: projectId, sectionId: sectionId,
            title: title, dueDate: nil, position: sectionTasks.count,
            commentCount: 0, archivedAt: nil, createdAt: now, updatedAt: now
        )
        tasks[projectId, default: []].append(optimistic)

        if !isOnline {
            await queue.enqueueCreate(localId: tempId, projectId: projectId, sectionId: sectionId, title: title)
            await refreshPendingState()
            await persistCache()
            return
        }

        do {
            let task = try await api.createTask(title: title, projectId: projectId, sectionId: sectionId)
            if let idx = tasks[projectId]?.firstIndex(where: { $0.id == tempId }) {
                tasks[projectId]?[idx] = task
            }
            await persistCache()
        } catch {
            if Self.isNetworkError(error) {
                await queue.enqueueCreate(localId: tempId, projectId: projectId, sectionId: sectionId, title: title)
                await refreshPendingState()
                await persistCache()
            } else {
                tasks[projectId]?.removeAll { $0.id == tempId }
                showToast("タスクの作成に失敗しました") { [weak self] in
                    await self?.createTask(title: title, projectId: projectId, sectionId: sectionId)
                }
            }
        }
    }

    func updateTask(_ task: Task, title: String? = nil, dueDate: String?? = nil, projectId: String? = nil, sectionId: String?? = nil) async {
        let isTitleOnly = title != nil && dueDate == nil && projectId == nil && sectionId == nil
        if !isTitleOnly {
            guard requireOnline("このタスク操作はオンライン時のみ使えます") else { return }
        }

        // Optimistic update
        var optimistic = task
        if let t = title { optimistic.title = t }
        if let d = dueDate { optimistic.dueDate = d }
        replaceTask(old: task, new: optimistic)

        if isTitleOnly, !isOnline, let newTitle = title {
            await queue.enqueueUpdateTitle(taskId: task.id, title: newTitle)
            await refreshPendingState()
            await persistCache()
            return
        }

        do {
            let updated = try await api.updateTask(
                id: task.id,
                title: title,
                projectId: projectId,
                sectionId: sectionId,
                dueDate: dueDate
            )
            replaceTask(old: optimistic, new: updated)
            await persistCache()
        } catch {
            if isTitleOnly, Self.isNetworkError(error), let newTitle = title {
                await queue.enqueueUpdateTitle(taskId: task.id, title: newTitle)
                await refreshPendingState()
                await persistCache()
            } else {
                replaceTask(old: optimistic, new: task)
                showToast("タスクの更新に失敗しました") { [weak self] in
                    await self?.updateTask(task, title: title, dueDate: dueDate, projectId: projectId, sectionId: sectionId)
                }
            }
        }
    }

    var recurringProject: Project? {
        projects.first { $0.name == Recurrence.projectName }
    }

    var shelfProject: Project? {
        projects.first { $0.name == "Shelf" }
    }

    var backlogProject: Project? {
        projects.first { $0.name == "Backlog" }
    }

    func updateTaskRepeat(_ task: Task, unit: String?, interval: Int?) async -> Task? {
        guard requireOnline("繰り返しの変更はオンライン時のみ使えます") else { return nil }
        do {
            let updated = try await api.updateTaskRepeat(id: task.id, unit: unit, interval: interval)
            replaceTask(old: task, new: updated)
            await persistCache()
            return updated
        } catch {
            showToast("繰り返しの更新に失敗しました") { [weak self] in
                _ = await self?.updateTaskRepeat(task, unit: unit, interval: interval)
            }
            return nil
        }
    }

    func deleteTask(_ task: Task) async {
        let snapshot = tasks[task.projectId] ?? []
        tasks[task.projectId]?.removeAll { $0.id == task.id }

        // temp-ID（未送信 create）なら create を取り消すだけ
        if task.id.hasPrefix("temp-") {
            _ = await queue.enqueueDelete(taskId: task.id)
            await refreshPendingState()
            await persistCache()
            return
        }

        if !isOnline {
            await queue.enqueueDelete(taskId: task.id)
            await refreshPendingState()
            await persistCache()
            return
        }

        do {
            try await api.deleteTask(id: task.id)
            await persistCache()
        } catch {
            if Self.isNetworkError(error) {
                await queue.enqueueDelete(taskId: task.id)
                await refreshPendingState()
                await persistCache()
            } else if case APIError.httpError(let code) = error, code == 404 {
                // 既にサーバー側で消えている → 成功扱い
                await persistCache()
            } else {
                tasks[task.projectId] = snapshot
                showToast("タスクの削除に失敗しました") { [weak self] in
                    await self?.deleteTask(task)
                }
            }
        }
    }

    func moveTask(_ task: Task, toProjectId: String, sectionId: String?) async {
        guard requireOnline("移動はオンライン時のみ使えます") else { return }
        do {
            let updated = try await api.updateTask(
                id: task.id,
                projectId: toProjectId,
                sectionId: .some(sectionId)
            )
            tasks[task.projectId]?.removeAll { $0.id == task.id }
            tasks[toProjectId, default: []].append(updated)
            // ほかのプロジェクトへ送ると今の画面から消えるので、どこへ行ったかを出す
            if toProjectId != task.projectId, let destination = projects.first(where: { $0.id == toProjectId }) {
                showNotice("「\(updated.title)」を\(destination.name)へ移動しました")
            }
        } catch {
            errorMessage = error.localizedDescription
        }
    }

    func reorderTasks(projectId: String, sectionId: String?, taskIds: [String]) async {
        guard requireOnline("並び替えはオンライン時のみ使えます") else { return }
        let items = taskIds.enumerated().map { (idx, id) in (id: id, position: idx) }
        // Optimistic update
        if var projectTasks = tasks[projectId] {
            for i in projectTasks.indices {
                if let newPos = taskIds.firstIndex(of: projectTasks[i].id) {
                    projectTasks[i].position = newPos
                }
            }
            tasks[projectId] = projectTasks
        }
        do {
            try await api.reorderTasks(items: items)
        } catch {
            errorMessage = error.localizedDescription
            await loadAll()
        }
    }

    func moveTaskToToday(_ task: Task) async {
        guard requireOnline("今日のTODOへの移動はオンライン時のみ使えます") else { return }
        do {
            let sectionName = task.sectionId.flatMap { sid in
                sections[task.projectId]?.first { $0.id == sid }?.name
            }
            let title = sectionName.map { "[\($0)] \(task.title)" } ?? task.title
            let todoId = try await api.moveTaskToToday(id: task.id, title: title)
            tasks[task.projectId]?.removeAll { $0.id == task.id }
            // Refresh archived tasks if they were loaded
            if !archivedTasks.isEmpty {
                await fetchArchivedTasks()
            }
            showNotice("「\(task.title)」を今日のTODOへ移動しました", actionLabel: "元に戻す") { [weak self] in
                await self?.undoMoveToToday(task, todoId: todoId)
            }
        } catch {
            errorMessage = error.localizedDescription
        }
    }

    /// 「今日のTODOへ移動」の取り消し。shelf を元の位置に戻してから todo を消す
    /// （この順なら途中で失敗しても「両方から消えた」にはならず、悪くても両方に残る）。
    /// 再試行で、戻し済み（restore の 400）・削除済み（todo の 404）に当たっても先へ進む
    func undoMoveToToday(_ task: Task, todoId: String) async {
        guard requireOnline("元に戻すのはオンライン時のみ使えます") else { return }
        do {
            do {
                _ = try await api.restoreTask(id: task.id, inPlace: true)
            } catch APIError.httpError(statusCode: 400) {
                // 前回の取り消しで shelf 側はもう戻っている
            }
            // 元の並び順で出すため、そのプロジェクトを取り直す
            let fetched = try await api.fetchTasks(projectId: task.projectId)
            tasks[task.projectId] = fetched.sorted { $0.position < $1.position }
            if !archivedTasks.isEmpty {
                await fetchArchivedTasks()
            }
            await persistCache()

            try await api.deleteTodo(id: todoId)
        } catch {
            showToast("元に戻せませんでした") { [weak self] in
                await self?.undoMoveToToday(task, todoId: todoId)
            }
        }
    }

    // MARK: - Archive

    var archivedTasks: [ArchivedTask] = []

    func fetchArchivedTasks() async {
        guard requireOnline("アーカイブはオンライン時のみ読み込めます") else { return }
        do {
            archivedTasks = try await api.fetchArchivedTasks()
        } catch {
            errorMessage = error.localizedDescription
        }
    }

    func restoreTask(_ archivedTask: ArchivedTask) async {
        guard requireOnline("アーカイブ操作はオンライン時のみ使えます") else { return }
        do {
            let task = try await api.restoreTask(id: archivedTask.id)
            archivedTasks.removeAll { $0.id == archivedTask.id }
            tasks[task.projectId, default: []].append(task)
        } catch {
            errorMessage = error.localizedDescription
        }
    }

    func deleteArchivedTask(_ archivedTask: ArchivedTask) async {
        guard requireOnline("アーカイブ操作はオンライン時のみ使えます") else { return }
        do {
            try await api.deleteTask(id: archivedTask.id)
            archivedTasks.removeAll { $0.id == archivedTask.id }
        } catch {
            errorMessage = error.localizedDescription
        }
    }

    // MARK: - Comments

    func fetchComments(taskId: String) async -> [Comment] {
        guard isOnline else { return [] }
        do {
            return try await api.fetchComments(taskId: taskId)
        } catch {
            errorMessage = error.localizedDescription
            return []
        }
    }

    func createComment(taskId: String, content: String, files: [(data: Data, filename: String, mimeType: String)] = []) async -> Comment? {
        guard requireOnline("コメントはオンライン時のみ使えます") else { return nil }
        do {
            return try await api.createComment(taskId: taskId, content: content, files: files)
        } catch {
            errorMessage = error.localizedDescription
            return nil
        }
    }

    func updateComment(_ comment: Comment, content: String) async -> Comment? {
        guard requireOnline("コメントはオンライン時のみ使えます") else { return nil }
        do {
            return try await api.updateComment(id: comment.id, content: content)
        } catch {
            errorMessage = error.localizedDescription
            return nil
        }
    }

    func deleteComment(_ comment: Comment) async -> Bool {
        guard requireOnline("コメントはオンライン時のみ使えます") else { return false }
        do {
            try await api.deleteComment(id: comment.id)
            return true
        } catch {
            errorMessage = error.localizedDescription
            return false
        }
    }

    // MARK: - Attachments

    func deleteAttachment(id: String) async -> Bool {
        guard requireOnline("添付ファイル操作はオンライン時のみ使えます") else { return false }
        do {
            try await api.deleteAttachment(id: id)
            return true
        } catch {
            errorMessage = error.localizedDescription
            return false
        }
    }

    nonisolated func attachmentURL(id: String) -> URL {
        APIClient.shared.attachmentURL(id: id)
    }

    // MARK: - Cross-section move (drag & drop)

    func moveTaskToSection(
        taskId: String,
        projectId: String,
        toSectionId: String?,
        insertAt: Int
    ) async {
        guard requireOnline("移動はオンライン時のみ使えます") else { return }
        guard var projectTasks = tasks[projectId],
              let taskIdx = projectTasks.firstIndex(where: { $0.id == taskId }) else { return }
        let snapshot = projectTasks

        var task = projectTasks[taskIdx]
        projectTasks.remove(at: taskIdx)
        task.sectionId = toSectionId

        let targetSectionTasks = projectTasks.filter { $0.sectionId == toSectionId }
        let globalInsertIndex: Int
        if insertAt >= targetSectionTasks.count {
            if let lastInSection = targetSectionTasks.last,
               let lastIdx = projectTasks.firstIndex(where: { $0.id == lastInSection.id }) {
                globalInsertIndex = lastIdx + 1
            } else {
                globalInsertIndex = projectTasks.count
            }
        } else {
            let anchorTask = targetSectionTasks[insertAt]
            globalInsertIndex = projectTasks.firstIndex(where: { $0.id == anchorTask.id }) ?? projectTasks.count
        }
        projectTasks.insert(task, at: globalInsertIndex)

        var pos = 0
        for i in projectTasks.indices where projectTasks[i].sectionId == toSectionId {
            projectTasks[i].position = pos
            pos += 1
        }

        tasks[projectId] = projectTasks

        do {
            _ = try await api.updateTask(id: taskId, projectId: projectId, sectionId: .some(toSectionId))
            let orderedIds = projectTasks
                .filter { $0.sectionId == toSectionId }
                .map(\.id)
            let items = orderedIds.enumerated().map { (id: $1, position: $0) }
            try await api.reorderTasks(items: items)
        } catch {
            tasks[projectId] = snapshot
            errorMessage = error.localizedDescription
        }
    }

    // MARK: - Helpers

    func updateCommentCount(taskId: String, projectId: String, delta: Int) {
        if let idx = tasks[projectId]?.firstIndex(where: { $0.id == taskId }) {
            tasks[projectId]?[idx].commentCount += delta
        }
    }

    private func replaceTask(old: Task, new: Task) {
        if old.projectId != new.projectId {
            tasks[old.projectId]?.removeAll { $0.id == old.id }
            tasks[new.projectId, default: []].append(new)
        } else if let idx = tasks[old.projectId]?.firstIndex(where: { $0.id == old.id }) {
            tasks[old.projectId]?[idx] = new
        }
    }
}
