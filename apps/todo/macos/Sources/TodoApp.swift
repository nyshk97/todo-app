import ApplicationServices
import SwiftUI

@main
struct TodoApp: App {
    @NSApplicationDelegateAdaptor(AppDelegate.self) var appDelegate

    var body: some Scene {
        Settings {
            EmptyView()
        }
    }
}

class KeyablePanel: NSPanel {
    override var canBecomeKey: Bool { true }
    override var canBecomeMain: Bool { true }
}

class AppDelegate: NSObject, NSApplicationDelegate {
    private var statusItem: NSStatusItem!
    private var panel: NSPanel!

    private var globalKeyMonitor: Any?
    private var localKeyMonitor: Any?
    private var todoTap = ModifierDoubleTap(keyCode: 60, deviceMask: 0x4)    // 右Shift
    private var shelfTap = ModifierDoubleTap(keyCode: 61, deviceMask: 0x40)  // 右Option
    private var shelfPanel: ShelfPanelController!

    func applicationDidFinishLaunching(_ notification: Notification) {
        NSApp.setActivationPolicy(.accessory)
        // Sparkle を起動時に立ち上げる（自動チェックのスケジュールが走る）
        _ = Updater.shared

        // フローティングパネル
        let contentView = NSHostingView(rootView: PanelContentView(onClose: { [weak self] in
            self?.panel.orderOut(nil)
        }))

        panel = KeyablePanel(
            contentRect: NSRect(x: 0, y: 0, width: 360, height: 520),
            styleMask: [.nonactivatingPanel, .resizable],
            backing: .buffered,
            defer: false
        )
        panel.contentView = contentView
        panel.isFloatingPanel = true
        panel.level = .floating
        panel.collectionBehavior = [.canJoinAllSpaces, .fullScreenAuxiliary]
        panel.isMovableByWindowBackground = false
        panel.isOpaque = false
        panel.backgroundColor = .clear
        panel.hasShadow = true
        panel.minSize = NSSize(width: 300, height: 400)

        // 初回はカーソルを中心に配置
        positionAtCursor()
        panel.orderFront(nil)

        // メニューバーアイコン
        statusItem = NSStatusBar.system.statusItem(withLength: NSStatusItem.squareLength)
        if let button = statusItem.button {
            button.image = NSImage(systemSymbolName: "checklist", accessibilityDescription: "Todo")
            button.action = #selector(statusItemClicked)
            button.sendAction(on: [.leftMouseUp, .rightMouseUp])
        }

        // shelfのパネル（右Optionの2回押し）。起動直後はネットワークがまだないことがあるので少し待って読み込む
        shelfPanel = ShelfPanelController()
        DispatchQueue.main.asyncAfter(deadline: .now() + 3.0) { [weak self] in
            self?.shelfPanel.preload()
        }

        setupGlobalHotkey()

        #if DEBUG
        scheduleDebugReopen()
        scheduleDebugShelf()
        #endif
    }

    #if DEBUG
    // 検証用: TODOMAC_DEBUG_REOPEN=<隠す秒>,<開く秒> で、起動からの秒数でパネルを隠して開き直す
    // （ステータスアイテムの AXPress は NSApp.currentEvent が nil で素通りするため。手順は VERIFY.md）
    private func scheduleDebugReopen() {
        guard let spec = ProcessInfo.processInfo.environment["TODOMAC_DEBUG_REOPEN"] else { return }
        let times = spec.split(separator: ",").compactMap { TimeInterval($0) }
        guard times.count == 2 else { return }
        DispatchQueue.main.asyncAfter(deadline: .now() + times[0]) { [weak self] in
            self?.panel.orderOut(nil)
        }
        DispatchQueue.main.asyncAfter(deadline: .now() + times[1]) { [weak self] in
            self?.showPanel()
        }
    }

    // 検証用: TODOMAC_DEBUG_SHELF=<開く秒>[,<隠す秒>] で、起動からの秒数でshelfのパネルを開く・隠す
    private func scheduleDebugShelf() {
        guard let spec = ProcessInfo.processInfo.environment["TODOMAC_DEBUG_SHELF"] else { return }
        let times = spec.split(separator: ",").compactMap { TimeInterval($0) }
        guard let showAt = times.first else { return }
        DispatchQueue.main.asyncAfter(deadline: .now() + showAt) { [weak self] in
            self?.shelfPanel.show()
        }
        if times.count >= 2 {
            DispatchQueue.main.asyncAfter(deadline: .now() + times[1]) { [weak self] in
                self?.shelfPanel.hide()
            }
        }
    }
    #endif

    // MARK: - 右Shiftの2回押しでtodo、右Optionの2回押しでshelfのパネルを出し入れする

    private func setupGlobalHotkey() {
        // ローカルモニターは Accessibility 権限不要なので即座に登録
        // keyDownも見るのは、間にほかのキーが入った2回押しを取り消すため
        localKeyMonitor = NSEvent.addLocalMonitorForEvents(matching: [.flagsChanged, .keyDown]) { [weak self] event in
            self?.handleKeyEvent(event)
            return event
        }

        // 起動直後は TCC デーモンの初期化が完了していないことがあるため遅延させる
        DispatchQueue.main.asyncAfter(deadline: .now() + 1.0) { [weak self] in
            self?.registerGlobalMonitor()
        }
    }

    private func registerGlobalMonitor() {
        // 起動時は prompt を出さない。未権限でも登録はできる（コールバックが届かないだけ）
        globalKeyMonitor = NSEvent.addGlobalMonitorForEvents(matching: [.flagsChanged, .keyDown]) { [weak self] event in
            self?.handleKeyEvent(event)
        }
    }

    @objc private func requestAccessibilityPermission() {
        let promptKey = kAXTrustedCheckOptionPrompt.takeUnretainedValue() as String
        _ = AXIsProcessTrustedWithOptions([promptKey: true] as CFDictionary)
    }

    private func handleKeyEvent(_ event: NSEvent) {
        guard event.type == .flagsChanged else {
            todoTap.cancel()
            shelfTap.cancel()
            return
        }
        let flags = event.modifierFlags.rawValue
        if todoTap.handleFlagsChanged(keyCode: event.keyCode, flags: flags, timestamp: event.timestamp) {
            hotkeyToggle()
        }
        if shelfTap.handleFlagsChanged(keyCode: event.keyCode, flags: flags, timestamp: event.timestamp) {
            // イベントのモニターはメインスレッドで呼ばれる
            MainActor.assumeIsolated { shelfPanel.toggleFromHotkey() }
        }
    }

    private func hotkeyToggle() {
        if panel.isVisible && NSApp.isActive {
            panel.orderOut(nil)
        } else {
            showPanel()
        }
    }

    private func positionAtCursor() {
        panel.centerOnCursor()
    }

    @objc func statusItemClicked(_ sender: NSStatusBarButton) {
        // 右クリックのときだけメニュー、それ以外は左クリックとして扱う。
        // アクセシビリティからの「押す」（AXPress。MenuBar Tidy の一覧から開いたとき等）は
        // マウスイベントを伴わず、currentEvent が nil になるので、nil で弾くと何も起きない。
        if NSApp.currentEvent?.type == .rightMouseUp {
            let menu = NSMenu()
            let version = Bundle.main.object(forInfoDictionaryKey: "CFBundleShortVersionString") as? String ?? ""
            let versionItem = NSMenuItem(title: "v\(version)", action: nil, keyEquivalent: "")
            versionItem.isEnabled = false
            menu.addItem(versionItem)
            let updateItem = NSMenuItem(title: "アップデートを確認…", action: #selector(Updater.checkForUpdates), keyEquivalent: "")
            // メニューは項目を自動で有効化するので、target を nil にしてグレーアウトさせる
            updateItem.target = (Updater.isSupported && Updater.shared.canCheckForUpdates) ? Updater.shared : nil
            menu.addItem(updateItem)
            menu.addItem(NSMenuItem.separator())
            if !AXIsProcessTrusted() {
                menu.addItem(NSMenuItem(title: "アクセシビリティ権限を許可...", action: #selector(requestAccessibilityPermission), keyEquivalent: ""))
                menu.addItem(NSMenuItem.separator())
            }
            menu.addItem(NSMenuItem(title: "終了", action: #selector(NSApplication.terminate(_:)), keyEquivalent: "q"))
            statusItem.menu = menu
            statusItem.button?.performClick(nil)
            // メニューを消した後、左クリックが効くように menu を外す
            statusItem.menu = nil
        } else {
            togglePanel()
        }
    }

    func applicationShouldHandleReopen(_ sender: NSApplication, hasVisibleWindows flag: Bool) -> Bool {
        showPanel()
        return false
    }

    private func showPanel() {
        // 隠れている間に昼/夜を跨いでいても、古い色で一瞬表示されないよう表示前に合わせる
        MainActor.assumeIsolated { ThemeClock.shared.refresh() }
        positionAtCursor()
        panel.orderFront(nil)
        NSApp.activate(ignoringOtherApps: true)
        NotificationCenter.default.post(name: .panelDidShow, object: nil)
    }

    private func togglePanel() {
        if panel.isVisible {
            panel.orderOut(nil)
        } else {
            showPanel()
        }
    }
}

// MARK: - Panel Content View (with close button)

struct PanelContentView: View {
    var onClose: () -> Void

    private var colors: AppColors { Theme.current }

    var body: some View {
        ZStack(alignment: .topTrailing) {
            ContentView()
            Button {
                onClose()
            } label: {
                Image(systemName: "xmark")
                    .font(.system(size: 10, weight: .bold))
                    .foregroundStyle(colors.textSecondary)
                    .frame(width: 20, height: 20)
                    .background(colors.closeButtonBackground)
                    .clipShape(Circle())
            }
            .buttonStyle(.plain)
            .padding(8)
        }
    }
}

extension Notification.Name {
    static let panelDidShow = Notification.Name("panelDidShow")
    static let backgroundTapped = Notification.Name("backgroundTapped")
}
