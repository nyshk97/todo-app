import SwiftUI

struct ToastOverlay: View {
    @Bindable var viewModel: ShelfViewModel

    var body: some View {
        VStack(spacing: 8) {
            Spacer()
            ForEach(viewModel.toasts) { toast in
                ToastBanner(toast: toast, onDismiss: {
                    withAnimation { viewModel.dismissToast(toast.id) }
                }, onAction: {
                    viewModel.dismissToast(toast.id)
                    if let action = toast.action {
                        Swift.Task { await action() }
                    }
                })
                .transition(.move(edge: .bottom).combined(with: .opacity))
            }
        }
        .padding(.bottom, 100)
        .padding(.horizontal, 16)
        .animation(.easeInOut(duration: 0.25), value: viewModel.toasts.count)
    }
}

private struct ToastBanner: View {
    let toast: ToastItem
    let onDismiss: () -> Void
    let onAction: () -> Void

    @State private var appeared = false
    /// 消えるまでの残り時間（1 → 0）。「元に戻す」を押せる間を見せる
    @State private var remaining: CGFloat = 1

    var body: some View {
        HStack(spacing: 10) {
            Text(toast.message)
                .font(.system(size: 13, weight: .medium))
                .foregroundStyle(toast.style == .error ? Color.red : Theme.textPrimary)
                .lineLimit(2)

            Spacer()

            if let label = toast.actionLabel {
                Button(label) { onAction() }
                    .font(.system(size: 12, weight: .semibold))
                    .foregroundStyle(Color(red: 0x71/255.0, green: 0x70/255.0, blue: 0xFF/255.0))
            }

            Button(action: onDismiss) {
                Image(systemName: "xmark")
                    .font(.system(size: 11, weight: .medium))
                    .foregroundStyle(.secondary)
            }
        }
        .padding(.horizontal, 14)
        .padding(.vertical, 10)
        .background(.ultraThinMaterial, in: RoundedRectangle(cornerRadius: 10))
        .overlay(alignment: .bottom) {
            if toast.style == .notice {
                Rectangle()
                    .fill(Color.white.opacity(0.35))
                    .frame(height: 2)
                    .scaleEffect(x: remaining, y: 1, anchor: .leading)
            }
        }
        .clipShape(RoundedRectangle(cornerRadius: 10))
        .onAppear {
            appeared = true
            if toast.style == .notice {
                withAnimation(.linear(duration: toast.duration)) { remaining = 0 }
            }
            DispatchQueue.main.asyncAfter(deadline: .now() + toast.duration) {
                if appeared { onDismiss() }
            }
        }
        .onDisappear { appeared = false }
    }
}
