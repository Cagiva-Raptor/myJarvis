import Cocoa
import WebKit

final class HudPanel: NSPanel {
    override var canBecomeKey: Bool { true }
    override var canBecomeMain: Bool { false }
}

final class AppDelegate: NSObject, NSApplicationDelegate, WKScriptMessageHandler, WKNavigationDelegate, NSWindowDelegate {
    private var panel: HudPanel!
    private var webView: WKWebView!
    private var baseURL = "http://127.0.0.1:8000"
    private var apiKey = ""
    private var settingsJSON: String?
    private var sessionToken = ""
    private var initialRect: NSRect?
    private var loginExpanded = false
    private var orbFrame: NSRect?
    private var dragTimer: Timer?
    private var dragStartMouse = NSPoint.zero
    private var dragStartOrigin = NSPoint.zero
    private let windowStatePath = FileManager.default.homeDirectoryForCurrentUser
        .appendingPathComponent(".myjarvis/hud-native-window.json")

    func applicationDidFinishLaunching(_ notification: Notification) {
        parseArguments()
        setupWindow()
        notifyBackend(running: true)
    }

    func applicationWillTerminate(_ notification: Notification) {
        notifyBackend(running: false, waitForCompletion: true)
    }

    func applicationShouldTerminateAfterLastWindowClosed(_ sender: NSApplication) -> Bool {
        true
    }

    func windowWillClose(_ notification: Notification) {
        notifyBackend(running: false, waitForCompletion: true)
    }

    private func parseArguments() {
        let args = CommandLine.arguments
        var values: [String: String] = [:]
        var index = 1
        while index + 1 < args.count {
            let key = args[index]
            if key.hasPrefix("--") {
                values[String(key.dropFirst(2))] = args[index + 1]
                index += 2
            } else {
                index += 1
            }
        }
        baseURL = (values["api-base"] ?? baseURL).trimmingCharacters(in: CharacterSet(charactersIn: "/"))
        if let settingsPath = values["settings-file"],
           let data = FileManager.default.contents(atPath: settingsPath),
           let text = String(data: data, encoding: .utf8) {
            settingsJSON = text
            if let object = try? JSONSerialization.jsonObject(with: data) as? [String: Any],
               let key = object["apiKey"] as? String {
                apiKey = key
            }
            // The temporary file may contain an API key; do not keep it around.
            try? FileManager.default.removeItem(atPath: settingsPath)
        }
        sessionToken = values["session-token"] ?? ""
        let width = max(80, min(1600, Double(values["width"] ?? "120") ?? 120))
        let height = max(80, min(1600, Double(values["height"] ?? "120") ?? 120))
        var rect: NSRect
        if let saved = readSavedFrame(width: width, height: height) {
            rect = saved
        } else if let xText = values["x"], let yText = values["y"],
                  let x = Double(xText), let y = Double(yText) {
            let primaryHeight = NSScreen.screens.first?.frame.height
                ?? NSScreen.main?.frame.height ?? 0
            rect = NSRect(x: x, y: primaryHeight - y - height, width: width, height: height)
        } else {
            let screen = NSScreen.main ?? NSScreen.screens.first
            let visible = screen?.visibleFrame ?? NSRect(x: 0, y: 0, width: 1440, height: 900)
            rect = NSRect(
                x: visible.maxX - width - 16,
                y: visible.maxY - height - 16,
                width: width,
                height: height
            )
        }
        initialRect = rect
    }

    private func readSavedFrame(width: Double, height: Double) -> NSRect? {
        guard let data = try? Data(contentsOf: windowStatePath),
              let object = try? JSONSerialization.jsonObject(with: data) as? [String: Any],
              let x = object["x"] as? Double,
              let y = object["y"] as? Double,
              let w = object["width"] as? Double,
              let h = object["height"] as? Double else {
            return nil
        }
        let clampedW = max(80, min(1600, w))
        let clampedH = max(80, min(1600, h))
        return NSRect(x: x, y: y, width: clampedW, height: clampedH)
    }

    private func saveFrame(_ frame: NSRect) {
        let object: [String: Double] = [
            "x": frame.origin.x,
            "y": frame.origin.y,
            "width": frame.size.width,
            "height": frame.size.height,
        ]
        guard let data = try? JSONSerialization.data(withJSONObject: object) else { return }
        try? data.write(to: windowStatePath, options: .atomic)
    }

    private func setupWindow() {
        let configuration = WKWebViewConfiguration()
        let controller = WKUserContentController()
        controller.add(self, name: "jarvisHud")
        let bootstrap = """
        window.__JARVIS_HUD_NATIVE__ = true;
        window.__jarvisHudNativePost = function (message) {
          try { window.webkit.messageHandlers.jarvisHud.postMessage(String(message)); } catch (e) {}
        };
        """
        controller.addUserScript(WKUserScript(
            source: bootstrap,
            injectionTime: .atDocumentStart,
            forMainFrameOnly: true
        ))
        if !sessionToken.isEmpty {
            let literal = "\(sessionToken)"
                .replacingOccurrences(of: "\\", with: "\\\\")
                .replacingOccurrences(of: "\"", with: "\\\"")
            let seed = """
            try { localStorage.setItem('myjarvis-session', "\(literal)"); } catch (e) {}
            """
            controller.addUserScript(WKUserScript(
                source: seed,
                injectionTime: .atDocumentStart,
                forMainFrameOnly: true
            ))
        }
        if let settings = settingsJSON,
           let encoded = try? JSONSerialization.data(withJSONObject: settings, options: [.fragmentsAllowed]),
           let literal = String(data: encoded, encoding: .utf8) {
            let seed = """
            try { localStorage.setItem('myjarvis-settings', \(literal)); } catch (e) {}
            """
            controller.addUserScript(WKUserScript(
                source: seed,
                injectionTime: .atDocumentStart,
                forMainFrameOnly: true
            ))
        }
        configuration.userContentController = controller

        webView = WKWebView(frame: .zero, configuration: configuration)
        webView.navigationDelegate = self
        webView.setValue(false, forKey: "drawsBackground")
        webView.underPageBackgroundColor = .clear

        let frame = initialRect ?? NSRect(x: 100, y: 100, width: 120, height: 120)
        panel = HudPanel(
            contentRect: frame,
            styleMask: [.borderless, .nonactivatingPanel, .resizable],
            backing: .buffered,
            defer: false
        )
        panel.level = .floating
        panel.collectionBehavior = [.canJoinAllSpaces, .fullScreenAuxiliary, .ignoresCycle]
        panel.hidesOnDeactivate = false
        panel.isOpaque = false
        panel.backgroundColor = .clear
        panel.hasShadow = false
        panel.isMovableByWindowBackground = false
        panel.isReleasedWhenClosed = false
        panel.becomesKeyOnlyIfNeeded = true
        panel.minSize = NSSize(width: 80, height: 80)
        panel.delegate = self
        panel.contentView = webView
        webView.frame = panel.contentView?.bounds ?? frame
        webView.autoresizingMask = [.width, .height]
        panel.orderFrontRegardless()

        let urlString = "\(baseURL)/hud?native=1"
        if let url = URL(string: urlString) {
            webView.load(URLRequest(url: url))
        }
    }

    func webView(_ webView: WKWebView, didFinish navigation: WKNavigation!) {
        webView.setValue(false, forKey: "drawsBackground")
        webView.underPageBackgroundColor = .clear
    }

    func webView(_ webView: WKWebView, didFail navigation: WKNavigation!, withError error: Error) {
        // The backend may still be starting; retry shortly.
        DispatchQueue.main.asyncAfter(deadline: .now() + 1.0) { [weak self] in
            guard let self, let url = URL(string: "\(self.baseURL)/hud?native=1") else { return }
            self.webView.load(URLRequest(url: url))
        }
    }

    func webView(_ webView: WKWebView, didFailProvisionalNavigation navigation: WKNavigation!, withError error: Error) {
        DispatchQueue.main.asyncAfter(deadline: .now() + 1.0) { [weak self] in
            guard let self, let url = URL(string: "\(self.baseURL)/hud?native=1") else { return }
            self.webView.load(URLRequest(url: url))
        }
    }

    func userContentController(_ userContentController: WKUserContentController, didReceive message: WKScriptMessage) {
        guard let command = message.body as? String else { return }
        switch command {
        case "activate":
            post(path: "/v1/hud/native/events", body: ["type": "activate"])
        case "close":
            NSApp.terminate(nil)
        case "login":
            enterLoginMode()
        case "hud":
            exitLoginMode()
        case "drag":
            startDrag()
        default:
            if command.hasPrefix("resize:") {
                resizeOrb(from: command)
            }
        }
    }

    private func resizeOrb(from command: String) {
        let spec = command.dropFirst("resize:".count)
        let parts = spec.split(separator: "x")
        guard parts.count == 2,
              let width = Double(parts[0]),
              let height = Double(parts[1]),
              width.isFinite, height.isFinite,
              let panel else { return }
        let w = max(80, min(1600, width))
        let h = max(80, min(1600, height))
        if loginExpanded {
            if let orb = orbFrame {
                let cx = orb.midX
                let cy = orb.midY
                orbFrame = NSRect(x: cx - w / 2, y: cy - h / 2, width: w, height: h)
            }
            return
        }
        let frame = panel.frame
        let cx = frame.midX
        let cy = frame.midY
        var next = NSRect(x: cx - w / 2, y: cy - h / 2, width: w, height: h)
        if let screen = panel.screen ?? NSScreen.main ?? NSScreen.screens.first {
            let visible = screen.visibleFrame
            let x = min(max(next.minX, visible.minX), max(visible.minX, visible.maxX - w))
            let y = min(max(next.minY, visible.minY), max(visible.minY, visible.maxY - h))
            next.origin = NSPoint(x: x, y: y)
        }
        panel.setFrame(next, display: true)
        saveFrame(next)
    }

    private func enterLoginMode() {
        guard !loginExpanded, let panel else { return }
        orbFrame = panel.frame
        loginExpanded = true
        let screen = panel.screen ?? NSScreen.main ?? NSScreen.screens.first
        let visible = screen?.visibleFrame ?? NSRect(x: 0, y: 0, width: 1440, height: 900)
        let w = min(440, max(80, visible.width - 32))
        let h = min(640, max(80, visible.height - 32))
        let x = min(max(panel.frame.minX, visible.minX + 16), visible.maxX - w - 16)
        let y = min(max(panel.frame.minY, visible.minY + 16), visible.maxY - h - 16)
        panel.setFrame(NSRect(x: x, y: y, width: w, height: h), display: true)
    }

    private func exitLoginMode() {
        guard loginExpanded, let orb = orbFrame, let panel else { return }
        loginExpanded = false
        orbFrame = nil
        panel.setFrame(orb, display: true)
    }

    private func startDrag() {
        guard let panel else { return }
        dragStartMouse = NSEvent.mouseLocation
        dragStartOrigin = panel.frame.origin
        dragTimer?.invalidate()
        dragTimer = Timer.scheduledTimer(withTimeInterval: 1.0 / 60.0, repeats: true) { [weak self] timer in
            guard let self, let panel = self.panel else {
                timer.invalidate()
                return
            }
            if NSEvent.pressedMouseButtons & 1 == 0 {
                timer.invalidate()
                self.dragTimer = nil
                if !self.loginExpanded {
                    self.saveFrame(panel.frame)
                }
                return
            }
            let mouse = NSEvent.mouseLocation
            panel.setFrameOrigin(NSPoint(
                x: self.dragStartOrigin.x + (mouse.x - self.dragStartMouse.x),
                y: self.dragStartOrigin.y + (mouse.y - self.dragStartMouse.y)
            ))
        }
    }

    private func notifyBackend(running: Bool, waitForCompletion: Bool = false) {
        var body: [String: Any] = ["running": running]
        if running {
            body["pid"] = Int(getpid())
        }
        post(path: "/v1/hud/native/state", body: body, waitForCompletion: waitForCompletion)
    }

    private func post(path: String, body: [String: Any], waitForCompletion: Bool = false) {
        guard let url = URL(string: baseURL + path) else { return }
        var request = URLRequest(url: url)
        request.httpMethod = "POST"
        request.setValue("application/json", forHTTPHeaderField: "Content-Type")
        if !apiKey.isEmpty {
            request.setValue("Bearer \(apiKey)", forHTTPHeaderField: "Authorization")
        }
        request.httpBody = try? JSONSerialization.data(withJSONObject: body)
        if waitForCompletion {
            let semaphore = DispatchSemaphore(value: 0)
            let task = URLSession.shared.dataTask(with: request) { _, _, _ in semaphore.signal() }
            task.resume()
            _ = semaphore.wait(timeout: .now() + 0.8)
        } else {
            URLSession.shared.dataTask(with: request).resume()
        }
    }
}

let application = NSApplication.shared
let delegate = AppDelegate()
application.delegate = delegate
application.setActivationPolicy(.accessory)
application.run()
