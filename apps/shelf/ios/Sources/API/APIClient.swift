import Foundation
import CryptoKit

actor APIClient {
    static let shared = APIClient()

    private let baseURL = "https://todo-shelf-api.d0ne1s-todo.workers.dev"
    private let secret = Secrets.apiSecret

    private let decoder: JSONDecoder = {
        let d = JSONDecoder()
        return d
    }()

    private func request(_ path: String, method: String = "GET", body: (any Encodable)? = nil) async throws -> Data {
        let url = URL(string: "\(baseURL)\(path)")!
        var req = URLRequest(url: url)
        req.httpMethod = method
        req.setValue("Bearer \(secret)", forHTTPHeaderField: "Authorization")

        if let body {
            req.setValue("application/json", forHTTPHeaderField: "Content-Type")
            req.httpBody = try JSONEncoder().encode(body)
        }

        let (data, response) = try await URLSession.shared.data(for: req)
        guard let http = response as? HTTPURLResponse, (200...299).contains(http.statusCode) else {
            let http = response as? HTTPURLResponse
            throw APIError.httpError(statusCode: http?.statusCode ?? 0)
        }
        return data
    }

    private func multipartRequest(_ path: String, content: String, files: [(data: Data, filename: String, mimeType: String)]) async throws -> Data {
        let url = URL(string: "\(baseURL)\(path)")!
        var req = URLRequest(url: url)
        req.httpMethod = "POST"
        req.setValue("Bearer \(secret)", forHTTPHeaderField: "Authorization")

        let boundary = UUID().uuidString
        req.setValue("multipart/form-data; boundary=\(boundary)", forHTTPHeaderField: "Content-Type")

        var body = Data()

        // Content field
        body.append("--\(boundary)\r\n".data(using: .utf8)!)
        body.append("Content-Disposition: form-data; name=\"content\"\r\n\r\n".data(using: .utf8)!)
        body.append("\(content)\r\n".data(using: .utf8)!)

        // File fields
        for file in files {
            body.append("--\(boundary)\r\n".data(using: .utf8)!)
            body.append("Content-Disposition: form-data; name=\"files\"; filename=\"\(file.filename)\"\r\n".data(using: .utf8)!)
            body.append("Content-Type: \(file.mimeType)\r\n\r\n".data(using: .utf8)!)
            body.append(file.data)
            body.append("\r\n".data(using: .utf8)!)
        }

        body.append("--\(boundary)--\r\n".data(using: .utf8)!)
        req.httpBody = body

        let (data, response) = try await URLSession.shared.data(for: req)
        guard let http = response as? HTTPURLResponse, (200...299).contains(http.statusCode) else {
            let http = response as? HTTPURLResponse
            throw APIError.httpError(statusCode: http?.statusCode ?? 0)
        }
        return data
    }

    // MARK: - Projects

    func fetchProjects() async throws -> [Project] {
        let data = try await request("/projects")
        return try decoder.decode([Project].self, from: data)
    }

    func createProject(name: String) async throws -> Project {
        let data = try await request("/projects", method: "POST", body: ["name": name])
        return try decoder.decode(Project.self, from: data)
    }

    func updateProject(id: String, name: String? = nil, position: Int? = nil) async throws -> Project {
        var body: [String: AnyCodable] = [:]
        if let name { body["name"] = AnyCodable(name) }
        if let position { body["position"] = AnyCodable(position) }
        let data = try await request("/projects/\(id)", method: "PATCH", body: body)
        return try decoder.decode(Project.self, from: data)
    }

    func deleteProject(id: String) async throws {
        _ = try await request("/projects/\(id)", method: "DELETE")
    }

    // MARK: - Sections

    func fetchSections(projectId: String) async throws -> [Section] {
        let data = try await request("/projects/\(projectId)/sections")
        return try decoder.decode([Section].self, from: data)
    }

    func createSection(projectId: String, name: String) async throws -> Section {
        let data = try await request("/projects/\(projectId)/sections", method: "POST", body: ["name": name])
        return try decoder.decode(Section.self, from: data)
    }

    func updateSection(id: String, name: String? = nil, position: Int? = nil) async throws -> Section {
        var body: [String: AnyCodable] = [:]
        if let name { body["name"] = AnyCodable(name) }
        if let position { body["position"] = AnyCodable(position) }
        let data = try await request("/sections/\(id)", method: "PATCH", body: body)
        return try decoder.decode(Section.self, from: data)
    }

    func deleteSection(id: String) async throws {
        _ = try await request("/sections/\(id)", method: "DELETE")
    }

    func reorderSections(projectId: String, items: [(id: String, position: Int)]) async throws {
        let body = ReorderRequest(items: items.map { ReorderItem(id: $0.id, position: $0.position) })
        _ = try await request("/projects/\(projectId)/sections/reorder", method: "PATCH", body: body)
    }

    // MARK: - Tasks

    func fetchTasks(projectId: String) async throws -> [Task] {
        let data = try await request("/projects/\(projectId)/tasks")
        return try decoder.decode([Task].self, from: data)
    }

    func createTask(title: String, projectId: String, sectionId: String? = nil, dueDate: String? = nil) async throws -> Task {
        var body: [String: AnyCodable] = [
            "title": AnyCodable(title),
            "project_id": AnyCodable(projectId),
        ]
        if let sectionId { body["section_id"] = AnyCodable(sectionId) }
        if let dueDate { body["due_date"] = AnyCodable(dueDate) }
        let data = try await request("/tasks", method: "POST", body: body)
        return try decoder.decode(Task.self, from: data)
    }

    func updateTask(id: String, title: String? = nil, projectId: String? = nil, sectionId: String?? = nil, dueDate: String?? = nil, position: Int? = nil) async throws -> Task {
        var body: [String: AnyCodable] = [:]
        if let title { body["title"] = AnyCodable(title) }
        if let projectId { body["project_id"] = AnyCodable(projectId) }
        if let sectionId { body["section_id"] = sectionId.map { AnyCodable($0) } ?? AnyCodable.null }
        if let dueDate { body["due_date"] = dueDate.map { AnyCodable($0) } ?? AnyCodable.null }
        if let position { body["position"] = AnyCodable(position) }
        let data = try await request("/tasks/\(id)", method: "PATCH", body: body)
        return try decoder.decode(Task.self, from: data)
    }

    /// unit と interval は両方そろえて送る。どちらも nil なら繰り返しを外す
    func updateTaskRepeat(id: String, unit: String?, interval: Int?) async throws -> Task {
        let body: [String: AnyCodable] = [
            "repeat_unit": unit.map { AnyCodable($0) } ?? AnyCodable.null,
            "repeat_interval": interval.map { AnyCodable($0) } ?? AnyCodable.null,
        ]
        let data = try await request("/tasks/\(id)", method: "PATCH", body: body)
        return try decoder.decode(Task.self, from: data)
    }

    func deleteTask(id: String) async throws {
        _ = try await request("/tasks/\(id)", method: "DELETE")
    }

    func reorderTasks(items: [(id: String, position: Int)]) async throws {
        let body = ReorderRequest(items: items.map { ReorderItem(id: $0.id, position: $0.position) })
        _ = try await request("/tasks/reorder", method: "PATCH", body: body)
    }

    func fetchUpcomingTasks(days: Int = 3) async throws -> [UpcomingTask] {
        let data = try await request("/tasks/upcoming?days=\(days)")
        return try decoder.decode([UpcomingTask].self, from: data)
    }

    // MARK: - todo（今日のTODO）

    private let todoAppURL = "https://todo-app-api.d0ne1s-todo.workers.dev"

    /// todo の API を直接叩く
    @discardableResult
    private func todoRequest(_ path: String, method: String, body: (any Encodable)? = nil) async throws -> HTTPURLResponse {
        var req = URLRequest(url: URL(string: "\(todoAppURL)\(path)")!)
        req.httpMethod = method
        req.setValue("Bearer \(secret)", forHTTPHeaderField: "Authorization")
        if let body {
            req.setValue("application/json", forHTTPHeaderField: "Content-Type")
            req.httpBody = try JSONEncoder().encode(body)
        }
        let (_, response) = try await URLSession.shared.data(for: req)
        guard let http = response as? HTTPURLResponse else {
            throw APIError.httpError(statusCode: 0)
        }
        return http
    }

    /// 今日のTODOへ送り、shelf 側はアーカイブする。todo に作ったタスクの id を返す（取り消しで消すため）。
    /// id は (タスク, 日付) から決める（Web と同じ作り方）ので、押し直し・二重タップでも todo には1件しか入らない
    func moveTaskToToday(id: String, title: String) async throws -> String {
        let formatter = DateFormatter()
        formatter.calendar = Calendar(identifier: .gregorian)  // 和暦の端末でも西暦の日付にする
        formatter.locale = Locale(identifier: "en_US_POSIX")
        formatter.dateFormat = "yyyy-MM-dd"
        formatter.timeZone = TimeZone(identifier: "Asia/Tokyo")
        let today = formatter.string(from: Date())
        let todoId = Self.moveIdempotencyId(taskId: id, date: today)

        let http = try await todoRequest("/todos", method: "POST", body: ["id": todoId, "title": title, "date": today])
        guard (200...299).contains(http.statusCode) else {
            throw APIError.httpError(statusCode: http.statusCode)
        }

        // Shelf側でアーカイブ（サーバーも同じ処理をするが、iOS版はサーバーAPIを呼ぶ）
        _ = try await request("/tasks/\(id)/move-to-today", method: "POST")
        return todoId
    }

    /// todo のタスクを消す。もう無い（404）なら消せたものとみなす
    func deleteTodo(id: String) async throws {
        let http = try await todoRequest("/todos/\(id)", method: "DELETE")
        guard (200...299).contains(http.statusCode) || http.statusCode == 404 else {
            throw APIError.httpError(statusCode: http.statusCode)
        }
    }

    /// (タスクID, 日付) から決まる UUID。Web（apps/shelf/web/src/App.tsx の moveIdempotencyId）と同じ作り方で、
    /// 同じタスクを同じ日に送れば、どちらから送っても todo の冪等キーが一致する
    static func moveIdempotencyId(taskId: String, date: String) -> String {
        var b = Array(SHA256.hash(data: Data("move:\(taskId):\(date)".utf8)).prefix(16))
        b[6] = (b[6] & 0x0f) | 0x40
        b[8] = (b[8] & 0x3f) | 0x80
        let hex = b.map { String(format: "%02x", $0) }.joined()
        let c = Array(hex)
        return [c[0..<8], c[8..<12], c[12..<16], c[16..<20], c[20..<32]].map { String($0) }.joined(separator: "-")
    }

    // MARK: - Archive

    func fetchArchivedTasks() async throws -> [ArchivedTask] {
        let data = try await request("/tasks/archived")
        return try decoder.decode([ArchivedTask].self, from: data)
    }

    /// アーカイブから戻す。既定は元のセクションの末尾、inPlace はアーカイブ前の位置のまま（今日へ移動の取り消し用）
    func restoreTask(id: String, inPlace: Bool = false) async throws -> Task {
        let data: Data
        if inPlace {
            data = try await request("/tasks/\(id)/restore", method: "POST", body: ["in_place": true])
        } else {
            data = try await request("/tasks/\(id)/restore", method: "POST")
        }
        return try decoder.decode(Task.self, from: data)
    }

    // MARK: - Comments

    func fetchComments(taskId: String) async throws -> [Comment] {
        let data = try await request("/tasks/\(taskId)/comments")
        return try decoder.decode([Comment].self, from: data)
    }

    func createComment(taskId: String, content: String, files: [(data: Data, filename: String, mimeType: String)] = []) async throws -> Comment {
        let data = try await multipartRequest("/tasks/\(taskId)/comments", content: content, files: files)
        return try decoder.decode(Comment.self, from: data)
    }

    func updateComment(id: String, content: String) async throws -> Comment {
        let data = try await request("/comments/\(id)", method: "PATCH", body: ["content": content])
        return try decoder.decode(Comment.self, from: data)
    }

    func deleteComment(id: String) async throws {
        _ = try await request("/comments/\(id)", method: "DELETE")
    }

    // MARK: - Attachments

    func deleteAttachment(id: String) async throws {
        _ = try await request("/attachments/\(id)", method: "DELETE")
    }

    nonisolated func attachmentURL(id: String) -> URL {
        URL(string: "\(baseURL)/attachments/\(id)?token=\(secret)")!
    }
}

// MARK: - Error

enum APIError: LocalizedError {
    case httpError(statusCode: Int)

    var errorDescription: String? {
        switch self {
        case .httpError(let code):
            return "HTTP Error: \(code)"
        }
    }
}

// MARK: - Helpers

struct AnyCodable: Codable, Sendable {
    let value: any Sendable

    static let null = AnyCodable(NSNull())

    init(_ value: any Sendable) { self.value = value }

    func encode(to encoder: Encoder) throws {
        var container = encoder.singleValueContainer()
        if value is NSNull { try container.encodeNil() }
        else if let v = value as? Bool { try container.encode(v) }
        else if let v = value as? String { try container.encode(v) }
        else if let v = value as? Int { try container.encode(v) }
        else if let v = value as? Double { try container.encode(v) }
    }

    init(from decoder: Decoder) throws {
        let container = try decoder.singleValueContainer()
        if container.decodeNil() { value = NSNull() }
        else if let v = try? container.decode(Bool.self) { value = v }
        else if let v = try? container.decode(Int.self) { value = v }
        else if let v = try? container.decode(String.self) { value = v }
        else { value = "" }
    }
}

struct ReorderRequest: Codable {
    let items: [ReorderItem]
}

struct ReorderItem: Codable {
    let id: String
    let position: Int
}
