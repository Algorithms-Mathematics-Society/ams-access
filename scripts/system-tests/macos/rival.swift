// An ordinary app that takes the front and the keys, for the test of the way back to the
// exam. It sees from outside who is in front and writes that down; nothing else.
//
//   rival <file>                stays until it is ended
//   rival <file> full-screen    goes to full screen as soon as it is up
//
// One line of JSON for every change, see front.mjs.
import AppKit

final class Window: NSWindow {
    var keys = 0
    override var canBecomeKey: Bool { true }
    override func keyDown(with event: NSEvent) { keys += 1 }
}

final class Rival: NSObject, NSApplicationDelegate {
    let file: FileHandle
    let fullScreen: Bool
    let window = Window(
        contentRect: NSRect(x: 120, y: 120, width: 320, height: 160),
        styleMask: [.titled, .resizable], backing: .buffered, defer: false)
    var last = ""
    var hiddenSince: Date?

    init(file: FileHandle, fullScreen: Bool) {
        self.file = file
        self.fullScreen = fullScreen
    }

    func applicationDidFinishLaunching(_ notification: Notification) {
        window.title = "AMS Access system test"
        window.isReleasedWhenClosed = false
        if fullScreen {
            window.collectionBehavior = [.fullScreenPrimary]
        } else {
            // Above the exam window, so that a click can reach it.
            window.level = .popUpMenu
            window.collectionBehavior = [.canJoinAllSpaces]
        }
        window.makeKeyAndOrderFront(nil)
        let timer = Timer(timeInterval: 0.01, repeats: true) { _ in
            MainActor.assumeIsolated { self.look() }
        }
        RunLoop.main.add(timer, forMode: .common)
        look()
        if fullScreen { window.toggleFullScreen(nil) }
    }

    func applicationDidBecomeActive(_ notification: Notification) {
        window.makeKeyAndOrderFront(nil)
        look()
    }
    func applicationDidResignActive(_ notification: Notification) { look() }

    func look() {
        let state: [String: Any] = [
            "pid": Int(ProcessInfo.processInfo.processIdentifier),
            "active": NSApp.isActive,
            "hidden": NSApp.isHidden,
            "frontmost": Int(NSWorkspace.shared.frontmostApplication?.processIdentifier ?? 0),
            // What is switched off on this Mac at the moment, whichever app wants it so.
            "options": Int(NSApp.currentSystemPresentationOptions.rawValue),
            "keys": window.keys,
        ]
        let data = try! JSONSerialization.data(withJSONObject: state, options: [.sortedKeys])
        let line = String(decoding: data, as: UTF8.self)
        if line != last {
            last = line
            let at = Int(Date().timeIntervalSince1970 * 1000)
            file.write(Data("{\"at\":\(at),\"state\":\(line)}\n".utf8))
        }
        showAgain()
    }

    /// The exam may hide this app. For the next time its window has to be there again.
    func showAgain() {
        guard NSApp.isHidden else {
            hiddenSince = nil
            return
        }
        let since = hiddenSince ?? Date()
        hiddenSince = since
        if Date().timeIntervalSince(since) > 0.5 {
            NSApp.unhideWithoutActivation()
            window.orderFrontRegardless()
        }
    }
}

MainActor.assumeIsolated {
    let arguments = CommandLine.arguments
    guard arguments.count > 1,
        FileManager.default.createFile(atPath: arguments[1], contents: nil),
        let file = FileHandle(forWritingAtPath: arguments[1])
    else {
        FileHandle.standardError.write(Data("usage: rival <file> [full-screen]\n".utf8))
        exit(2)
    }
    let app = NSApplication.shared
    app.setActivationPolicy(.regular)
    let rival = Rival(file: file, fullScreen: arguments.contains("full-screen"))
    app.delegate = rival
    withExtendedLifetime(rival) { app.run() }  // The app does not hold on to its delegate.
}
