import AppKit
import WebKit

/// shelfのWeb版（apps/shelf/web）をそのまま表示するパネル。右Optionの2回押しで出し入れする。
/// Web版はAPIの秘密をビルド時に埋め込んでいるので、ログインは不要。
/// パネルを隠してもWKWebViewは読み込んだまま残すので、2回目からはすぐ出る
@MainActor
final class ShelfPanelController: NSObject, WKNavigationDelegate, WKUIDelegate, NSWindowDelegate {
    private static let productionURL = URL(string: "https://todo-shelf-web.pages.dev/")!
    private static let sizeKey = "ShelfPanelSize"
    private static let defaultSize = NSSize(width: 640, height: 670)
    /// Web版をデプロイし直しても、読み込んだままのページは古いままなので、これより古ければ開くときに読み直す
    private static let maxPageAge: TimeInterval = 12 * 60 * 60
    /// Web版の --bg-panel（ヘッダーの背景）と同じ色。上の帯がヘッダーとつながって見える
    private static let stripColor = NSColor(srgbRed: 15 / 255, green: 16 / 255, blue: 17 / 255, alpha: 1)

    private let homeURL: URL
    private let panel: ShelfPanel
    private let webView: WKWebView
    private var loadedAt: Date?
    private var loadFailed = false

    override init() {
        var url = Self.productionURL
        #if DEBUG
        if let spec = ProcessInfo.processInfo.environment["TODOMAC_DEBUG_SHELF_URL"], let debugURL = URL(string: spec) {
            url = debugURL
        }
        #endif
        homeURL = url

        let config = WKWebViewConfiguration()
        config.applicationNameForUserAgent = "TodoMac"
        webView = WKWebView(frame: .zero, configuration: config)
        webView.underPageBackgroundColor = Self.stripColor
        webView.allowsBackForwardNavigationGestures = false
        #if DEBUG
        webView.isInspectable = true
        #endif

        let size = UserDefaults.standard.string(forKey: Self.sizeKey).map(NSSizeFromString) ?? Self.defaultSize
        panel = ShelfPanel(
            contentRect: NSRect(origin: .zero, size: size),
            styleMask: [.nonactivatingPanel, .resizable],
            backing: .buffered,
            defer: false
        )
        super.init()

        panel.isFloatingPanel = true
        panel.level = .floating
        panel.collectionBehavior = [.canJoinAllSpaces, .fullScreenAuxiliary]
        panel.isMovableByWindowBackground = false
        panel.isOpaque = false
        panel.backgroundColor = .clear
        panel.hasShadow = true
        panel.minSize = NSSize(width: 340, height: 420)
        panel.delegate = self
        panel.onReload = { [weak self] in self?.load() }
        panel.contentView = makeContentView()

        webView.navigationDelegate = self
        webView.uiDelegate = self
    }

    // MARK: - 表示

    var isVisible: Bool { panel.isVisible }

    /// 表示中なら、ほかのアプリが前面でも閉じる（前面かどうかを条件にすると、閉じずにカーソルの位置へ動く）
    func toggle() {
        if panel.isVisible {
            hide()
        } else {
            show()
        }
    }

    func show() {
        debugLog("show")
        refreshForShow()
        panel.centerOnCursor()
        // keyになる前に渡す。あとから渡すと、ウィンドウがTabの順で最初の要素を選び、
        // ページの最初のボタンにフォーカスの枠が付く
        panel.makeFirstResponder(webView)
        panel.makeKeyAndOrderFront(nil)
        NSApp.activate(ignoringOtherApps: true)
    }

    func hide() {
        debugLog("hide")
        panel.orderOut(nil)
    }

    /// 起動時に裏で読み込んでおく（最初に開いたときに待たせない）
    func preload() {
        if loadedAt == nil { load() }
    }

    private func refreshForShow() {
        if loadFailed || loadedAt == nil {
            load()
        } else if let loadedAt, Date().timeIntervalSince(loadedAt) > Self.maxPageAge {
            load()
        } else {
            // Web版はfocusイベントで、取得から30秒（staleTime）を過ぎたデータを取り直す
            // （apps/shelf/web/src/main.tsxのfocusManager）
            webView.evaluateJavaScript("window.dispatchEvent(new Event('focus'))", completionHandler: nil)
        }
    }

    private func load() {
        loadFailed = false
        loadedAt = Date()
        if homeURL.isFileURL {
            webView.loadFileURL(homeURL, allowingReadAccessTo: homeURL.deletingLastPathComponent())
        } else {
            webView.load(URLRequest(url: homeURL))
        }
    }

    // MARK: - パネルの中身

    private func makeContentView() -> NSView {
        let container = NSView()
        container.wantsLayer = true
        container.layer?.cornerRadius = 12
        container.layer?.masksToBounds = true
        container.layer?.backgroundColor = Self.stripColor.cgColor

        // 上の帯: ドラッグでパネルを動かす。右端に閉じるボタン
        let strip = ShelfDragStripView()
        strip.wantsLayer = true
        strip.layer?.backgroundColor = Self.stripColor.cgColor

        let closeImage = NSImage(systemSymbolName: "xmark", accessibilityDescription: "閉じる")?
            .withSymbolConfiguration(.init(pointSize: 9, weight: .bold))
        let close = NSButton(image: closeImage ?? NSImage(), target: self, action: #selector(closeClicked))
        close.isBordered = false
        close.contentTintColor = NSColor(white: 0.55, alpha: 1)
        close.setAccessibilityLabel("閉じる")

        for view in [strip, webView, close] {
            view.translatesAutoresizingMaskIntoConstraints = false
        }
        container.addSubview(strip)
        container.addSubview(webView)
        strip.addSubview(close)

        NSLayoutConstraint.activate([
            strip.topAnchor.constraint(equalTo: container.topAnchor),
            strip.leadingAnchor.constraint(equalTo: container.leadingAnchor),
            strip.trailingAnchor.constraint(equalTo: container.trailingAnchor),
            strip.heightAnchor.constraint(equalToConstant: 36),

            close.trailingAnchor.constraint(equalTo: strip.trailingAnchor, constant: -12),
            close.centerYAnchor.constraint(equalTo: strip.centerYAnchor),
            close.widthAnchor.constraint(equalToConstant: 20),
            close.heightAnchor.constraint(equalToConstant: 20),

            webView.topAnchor.constraint(equalTo: strip.bottomAnchor),
            webView.leadingAnchor.constraint(equalTo: container.leadingAnchor),
            webView.trailingAnchor.constraint(equalTo: container.trailingAnchor),
            webView.bottomAnchor.constraint(equalTo: container.bottomAnchor),
        ])
        return container
    }

    @objc private func closeClicked() {
        hide()
    }

    // MARK: - NSWindowDelegate

    func windowDidEndLiveResize(_ notification: Notification) {
        UserDefaults.standard.set(NSStringFromSize(panel.frame.size), forKey: Self.sizeKey)
    }

    // MARK: - WKNavigationDelegate

    func webView(
        _ webView: WKWebView,
        decidePolicyFor navigationAction: WKNavigationAction,
        decisionHandler: @escaping (WKNavigationActionPolicy) -> Void
    ) {
        guard let url = navigationAction.request.url else {
            decisionHandler(.cancel)
            return
        }
        // パネルの中に出すのはWeb版のページだけ。新しいタブで開くリンク（コメントのURL・画像以外の添付）と、
        // ほかのサイトへの移動は、普段のブラウザに渡す
        let opensNewWindow = navigationAction.targetFrame == nil
        let leavesSite = navigationAction.targetFrame?.isMainFrame == true && !isHomeSite(url)
        if opensNewWindow || leavesSite {
            openExternally(url)
            decisionHandler(.cancel)
            return
        }
        decisionHandler(.allow)
    }

    func webView(_ webView: WKWebView, didFinish navigation: WKNavigation!) {
        loadFailed = false
        debugLog("didFinish \(webView.url?.absoluteString ?? "")")
        #if DEBUG
        runDebugScript()
        #endif
    }

    func webView(_ webView: WKWebView, didFailProvisionalNavigation navigation: WKNavigation!, withError error: Error) {
        debugLog("didFailProvisionalNavigation \(error.localizedDescription)")
        // ログイン直後でまだネットワークがないとき等。次に開いたときに読み直す
        markLoadFailed(error)
    }

    func webView(_ webView: WKWebView, didFail navigation: WKNavigation!, withError error: Error) {
        debugLog("didFail \(error.localizedDescription)")
        markLoadFailed(error)
    }

    /// 読み込みの途中で⌘Rを押すと、前の読み込みがキャンセルのエラーで終わる。これは失敗に数えない
    /// （数えると、次に開いたときにページごと読み直して、開いていた詳細や書きかけのコメントが消える）
    private func markLoadFailed(_ error: Error) {
        if (error as NSError).code == NSURLErrorCancelled { return }
        loadFailed = true
    }

    func webViewWebContentProcessDidTerminate(_ webView: WKWebView) {
        loadFailed = true
        if panel.isVisible { load() }
    }

    private func isHomeSite(_ url: URL) -> Bool {
        if homeURL.isFileURL { return url.isFileURL }
        return url.scheme == homeURL.scheme && url.host == homeURL.host && url.port == homeURL.port
    }

    private func openExternally(_ url: URL) {
        debugLog("openExternally \(url.absoluteString)")
        #if DEBUG
        // 自走検証のときは、普段のブラウザを開かずにログだけ残す
        if ProcessInfo.processInfo.environment["TODOMAC_DEBUG_SHELF_JS"] != nil { return }
        #endif
        NSWorkspace.shared.open(url)
    }

    // MARK: - WKUIDelegate

    func webView(
        _ webView: WKWebView,
        createWebViewWith configuration: WKWebViewConfiguration,
        for navigationAction: WKNavigationAction,
        windowFeatures: WKWindowFeatures
    ) -> WKWebView? {
        // 新しいウィンドウは作らない。decidePolicyForを通らなかったものだけここに来る
        if let url = navigationAction.request.url { openExternally(url) }
        return nil
    }

    /// 添付のファイル選択。実装しないと<input type="file">を押しても何も出ない
    func webView(
        _ webView: WKWebView,
        runOpenPanelWith parameters: WKOpenPanelParameters,
        initiatedByFrame frame: WKFrameInfo,
        completionHandler: @escaping ([URL]?) -> Void
    ) {
        debugLog("runOpenPanel multiple=\(parameters.allowsMultipleSelection)")
        let open = NSOpenPanel()
        open.allowsMultipleSelection = parameters.allowsMultipleSelection
        open.canChooseDirectories = parameters.allowsDirectories
        // runModalにして、常に手前にあるshelfのパネルより前に出す
        completionHandler(open.runModal() == .OK ? open.urls : nil)
    }

    func webView(
        _ webView: WKWebView,
        runJavaScriptAlertPanelWithMessage message: String,
        initiatedByFrame frame: WKFrameInfo,
        completionHandler: @escaping () -> Void
    ) {
        let alert = NSAlert()
        alert.messageText = message
        alert.runModal()
        completionHandler()
    }

    /// 実装しないとconfirm()が常にfalseを返す
    func webView(
        _ webView: WKWebView,
        runJavaScriptConfirmPanelWithMessage message: String,
        initiatedByFrame frame: WKFrameInfo,
        completionHandler: @escaping (Bool) -> Void
    ) {
        let alert = NSAlert()
        alert.messageText = message
        alert.addButton(withTitle: "OK")
        alert.addButton(withTitle: "キャンセル")
        completionHandler(alert.runModal() == .alertFirstButtonReturn)
    }

    // MARK: - 検証用（手順はVERIFY.md「shelfのパネル」）

    private func debugLog(_ message: String) {
        #if DEBUG
        guard let path = ProcessInfo.processInfo.environment["TODOMAC_DEBUG_LOG"] else { return }
        let line = "\(Date().timeIntervalSince1970) \(message)\n"
        if let handle = FileHandle(forWritingAtPath: path) {
            handle.seekToEndOfFile()
            handle.write(line.data(using: String.Encoding.utf8)!)
            handle.closeFile()
        } else {
            FileManager.default.createFile(atPath: path, contents: line.data(using: String.Encoding.utf8))
        }
        #endif
    }

    #if DEBUG
    /// TODOMAC_DEBUG_SHELF_JS=<JSのファイル>を、ページを読み込み終えた2秒後に実行して結果をログに残す
    private func runDebugScript() {
        guard let path = ProcessInfo.processInfo.environment["TODOMAC_DEBUG_SHELF_JS"],
              let script = try? String(contentsOfFile: path, encoding: .utf8) else { return }
        DispatchQueue.main.asyncAfter(deadline: .now() + 2) { [weak self] in
            guard let self else { return }
            self.webView.evaluateJavaScript(script) { result, error in
                let key = self.panel.isKeyWindow
                let first = self.panel.firstResponder.map { String(describing: type(of: $0)) } ?? "nil"
                let editMenu = NSApp.mainMenu?.items.compactMap(\.submenu).first { $0.items.contains { $0.action == #selector(NSText.paste(_:)) } }
                let shortcuts = editMenu?.items.filter { !$0.keyEquivalent.isEmpty }.map { "\($0.keyEquivalent)" }.joined() ?? "none"
                self.debugLog("js result=\(String(describing: result)) error=\(String(describing: error)) key=\(key) firstResponder=\(first) frame=\(self.panel.frame) editMenuShortcuts=\(shortcuts)")
            }
        }
    }
    #endif
}

/// ⌘Rで読み直せるパネル
final class ShelfPanel: KeyablePanel {
    var onReload: (() -> Void)?

    override func performKeyEquivalent(with event: NSEvent) -> Bool {
        let flags = event.modifierFlags.intersection(.deviceIndependentFlagsMask)
        if flags == .command, event.charactersIgnoringModifiers == "r" {
            onReload?()
            return true
        }
        return super.performKeyEquivalent(with: event)
    }
}

/// 上の帯。ドラッグでパネルを動かす
final class ShelfDragStripView: NSView {
    override func mouseDown(with event: NSEvent) {
        window?.performDrag(with: event)
    }
}

extension NSWindow {
    /// カーソルを中心に置く。画面からはみ出るときは内側に寄せる
    func centerOnCursor() {
        let mouse = NSEvent.mouseLocation
        let screen = NSScreen.screens.first { $0.frame.contains(mouse) }
            ?? NSScreen.main
            ?? NSScreen.screens.first
        guard let screen else { return }

        let visible = screen.visibleFrame
        let size = frame.size
        let x = max(visible.minX, min(mouse.x - size.width / 2, visible.maxX - size.width))
        let y = max(visible.minY, min(mouse.y - size.height / 2, visible.maxY - size.height))
        setFrameOrigin(NSPoint(x: x, y: y))
    }
}
