// A small window that lies in front of everything and never takes the focus, for
// the test of the watch over the exam. It says what it is and does nothing else.
//
//   overlay            stays until it is ended
import AppKit

final class Panel: NSPanel {
    override var canBecomeKey: Bool { false }
}

let app = NSApplication.shared
app.setActivationPolicy(.accessory)
let panel = Panel(
    contentRect: NSRect(x: 120, y: 120, width: 320, height: 160),
    styleMask: [.borderless, .nonactivatingPanel], backing: .buffered, defer: false)
panel.level = .popUpMenu  // Above the exam window, which is just above the Dock.
panel.collectionBehavior = [.canJoinAllSpaces, .fullScreenAuxiliary, .stationary]
panel.hidesOnDeactivate = false
panel.backgroundColor = .systemYellow
let label = NSTextField(labelWithString: "AMS Access system test")
label.frame = NSRect(x: 20, y: 70, width: 280, height: 20)
panel.contentView?.addSubview(label)
panel.orderFrontRegardless()
app.run()
