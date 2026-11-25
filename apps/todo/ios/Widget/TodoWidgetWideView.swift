import SwiftUI

/// 横長（systemExtraLarge、iPad だけ）の中身。左に未完了、右に完了済みを並べる。
///
/// iPad はウィジェットを大きめに描いてから約 0.85 倍に縮めて置く（iPad mini は 634.5×305.5pt → 約 540×260pt）。
/// 文字は縮んだあと iPhone で見るのと同じ大きさになるよう、大（systemLarge）より大きくしてある。
struct TodoWidgetWideView: View {
    let entry: TodoEntry
    private var colors: AppColors { Theme.current }

    /// 1 列に並べる行の上限。高さに入るぶんだけ出すので、これより多くは試さない
    private static let maxRows = 12

    private var pending: [WidgetTodo] { entry.todos.filter { !$0.completed } }
    private var done: [WidgetTodo] { entry.todos.filter { $0.completed } }

    var body: some View {
        VStack(alignment: .leading, spacing: 10) {
            header

            if let error = entry.errorMessage {
                message(error, color: .red)
            } else if entry.totalCount == 0 {
                message("タスクなし", color: colors.textSecondary)
            } else {
                HStack(alignment: .top, spacing: 20) {
                    column(
                        title: "未完了",
                        todos: pending,
                        total: entry.totalCount - entry.completedCount,
                        emptyText: "すべて完了",
                        // 題を 2 行まで出して全部入るならそれ。入らなければ 1 行にして入るぶんだけ
                        candidates: [Candidate(lines: 2, count: min(pending.count, Self.maxRows))]
                            + Self.descending(pending.count, lines: 1)
                    )
                    column(
                        title: "完了",
                        todos: done,
                        total: entry.completedCount,
                        emptyText: nil,
                        candidates: Self.descending(done.count, lines: 1)
                    )
                }
            }
        }
        .frame(maxWidth: .infinity, maxHeight: .infinity, alignment: .topLeading)
        .padding(.vertical, -4)
    }

    // MARK: - 列

    private struct Candidate: Hashable {
        let lines: Int
        let count: Int
    }

    private static func descending(_ count: Int, lines: Int) -> [Candidate] {
        stride(from: min(count, maxRows), through: 0, by: -1).map { Candidate(lines: lines, count: $0) }
    }

    /// 上から順に試して、高さに入った最初の並べ方を出す。出せなかった分は「ほか n件」にまとめる
    private func column(
        title: String,
        todos: [WidgetTodo],
        total: Int,
        emptyText: String?,
        candidates: [Candidate]
    ) -> some View {
        VStack(alignment: .leading, spacing: 6) {
            Text("\(title) \(total)")
                .font(.system(size: 12, weight: .semibold))
                .foregroundStyle(colors.textSecondary)

            if total == 0 {
                if let emptyText {
                    Text(emptyText)
                        .font(.system(size: 15))
                        .foregroundStyle(colors.textSecondary)
                }
            } else {
                ViewThatFits(in: .vertical) {
                    ForEach(candidates, id: \.self) { candidate in
                        rows(
                            Array(todos.prefix(candidate.count)),
                            lineLimit: candidate.lines,
                            rest: total - min(candidate.count, todos.count),
                            restLabel: title
                        )
                    }
                }
            }
        }
        .frame(maxWidth: .infinity, maxHeight: .infinity, alignment: .topLeading)
    }

    private func rows(_ todos: [WidgetTodo], lineLimit: Int, rest: Int, restLabel: String) -> some View {
        VStack(alignment: .leading, spacing: 7) {
            ForEach(todos) { todo in
                HStack(spacing: 9) {
                    checkbox(todo.completed)

                    Text(todo.title)
                        .font(.system(size: 15))
                        .strikethrough(todo.completed)
                        .foregroundStyle(todo.completed ? colors.textSecondary : colors.textPrimary)
                        .lineLimit(lineLimit)
                }
            }
            if rest > 0 {
                Text("\(todos.isEmpty ? "" : "ほか")\(restLabel) \(rest)件")
                    .font(.system(size: 12))
                    .foregroundStyle(colors.textSecondary)
                    .padding(.leading, todos.isEmpty ? 0 : 24)
            }
        }
    }

    private func checkbox(_ completed: Bool) -> some View {
        ZStack {
            RoundedRectangle(cornerRadius: 4, style: .continuous)
                .fill(completed ? colors.checkboxFill : colors.checkboxBackground)
                .frame(width: 15, height: 15)
            RoundedRectangle(cornerRadius: 4, style: .continuous)
                .stroke(completed ? Color.clear : colors.checkboxBorder, lineWidth: 1)
                .frame(width: 15, height: 15)
            if completed {
                Image(systemName: "checkmark")
                    .font(.system(size: 9, weight: .bold))
                    .foregroundStyle(colors.checkmarkColor)
            }
        }
    }

    // MARK: - 見出し

    private var header: some View {
        HStack {
            VStack(alignment: .leading, spacing: 2) {
                Text("Today")
                    .font(.system(size: 20, weight: .bold))
                    .foregroundStyle(colors.textPrimary)
                Text(dateString)
                    .font(.system(size: 12))
                    .foregroundStyle(colors.textSecondary)
            }
            Spacer()
            VStack(alignment: .trailing, spacing: 2) {
                Text("\(entry.completedCount)/\(entry.totalCount)")
                    .font(.system(size: 15, weight: .medium))
                    .foregroundStyle(colors.textSecondary)
                // いつの時点の中身かを出す（止まっていても古いと分かるように）
                Text("\(updatedTimeString) 更新")
                    .font(.system(size: 12))
                    .foregroundStyle(colors.textSecondary)
            }
        }
    }

    private func message(_ text: String, color: Color) -> some View {
        Text(text)
            .font(.system(size: 15))
            .foregroundStyle(color)
            .multilineTextAlignment(.center)
            .frame(maxWidth: .infinity, maxHeight: .infinity)
    }

    private var updatedTimeString: String {
        let formatter = DateFormatter()
        formatter.dateFormat = "HH:mm"
        return formatter.string(from: entry.date)
    }

    private var dateString: String {
        let formatter = DateFormatter()
        formatter.dateFormat = "yyyy-MM-dd (EEE)"
        formatter.locale = Locale(identifier: "en_US")
        return formatter.string(from: entry.date)
    }
}
