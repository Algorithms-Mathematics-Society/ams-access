// What the app shows, as macOS tells a screen reader, as JSON. Needs the Accessibility
// permission, like pointer.swift.
//
//   screen <process id>                       every element with its place
//   screen <process id> reveal <id> <name>    scrolls to the element with that id, or to
//                                             the button with that name, first
//   screen type <text>                        types it, wherever the keyboard goes
//
// Places are points of the whole desktop, from its top left.
import ApplicationServices
import Foundation

let arguments = Array(CommandLine.arguments.dropFirst())

func fail(_ text: String) -> Never {
    FileHandle.standardError.write(Data("\(text)\n".utf8))
    exit(1)
}

if arguments.first == "type", arguments.count == 2 {
    let source = CGEventSource(stateID: .hidSystemState)
    for letter in arguments[1] {
        let text = Array(String(letter).utf16)
        for down in [true, false] {
            let event = CGEvent(keyboardEventSource: source, virtualKey: 0, keyDown: down)
            event?.keyboardSetUnicodeString(stringLength: text.count, unicodeString: text)
            event?.post(tap: .cghidEventTap)
            usleep(15_000)
        }
    }
    exit(0)
}

guard let pid = arguments.first.flatMap({ pid_t($0) }) else { fail("usage: screen <process id>") }
guard AXIsProcessTrusted() else { fail("this program has no Accessibility permission") }

func read(_ element: AXUIElement, _ name: String) -> Any? {
    var value: CFTypeRef?
    return AXUIElementCopyAttributeValue(element, name as CFString, &value) == .success ? value : nil
}
func text(_ element: AXUIElement, _ names: String...) -> String {
    names.lazy.compactMap { read(element, $0) as? String }.first { !$0.isEmpty } ?? ""
}
func place(_ element: AXUIElement) -> CGRect {
    var origin = CGPoint.zero
    var size = CGSize.zero
    guard let position = read(element, kAXPositionAttribute), let extent = read(element, kAXSizeAttribute)
    else { return .zero }
    AXValueGetValue(position as! AXValue, .cgPoint, &origin)
    AXValueGetValue(extent as! AXValue, .cgSize, &size)
    return CGRect(origin: origin, size: size)
}

let roles = [
    "AXButton": "button", "AXTextField": "field", "AXHeading": "heading", "AXLink": "link",
    "AXStaticText": "text", "AXWebArea": "document",
]
var address: String?
var seen: [[String: Any]] = []
var elements: [AXUIElement] = []

/// The words below an element: a button and a heading have none of their own in WebKit.
func words(_ element: AXUIElement, _ depth: Int = 0) -> String {
    if depth > 6 { return "" }
    let children = read(element, kAXChildrenAttribute) as? [AXUIElement] ?? []
    return children.map { child in
        text(child, kAXRoleAttribute) == "AXStaticText"
            ? text(child, kAXValueAttribute) : words(child, depth + 1)
    }.filter { !$0.isEmpty }.joined(separator: " ")
}

func walk(_ element: AXUIElement, _ depth: Int = 0) {
    if elements.count > 4_000 || depth > 60 { return }
    let role = text(element, kAXRoleAttribute)
    if role == "AXWebArea", address == nil {
        address = (read(element, "AXURL") as? URL)?.absoluteString ?? (read(element, "AXURL") as? NSURL)?.absoluteString
    }
    let rect = place(element)
    var name = text(element, kAXTitleAttribute, kAXDescriptionAttribute)
    if name.isEmpty, role == "AXStaticText" { name = text(element, kAXValueAttribute) }
    if name.isEmpty, role == "AXButton" || role == "AXHeading" { name = words(element) }
    seen.append([
        "id": text(element, "AXDOMIdentifier"), "role": roles[role] ?? role, "name": name,
        "x": Double(rect.origin.x), "y": Double(rect.origin.y),
        "width": Double(rect.width), "height": Double(rect.height),
        "enabled": read(element, kAXEnabledAttribute) as? Bool ?? true,
    ])
    elements.append(element)
    for child in read(element, kAXChildrenAttribute) as? [AXUIElement] ?? [] { walk(child, depth + 1) }
}

func look() {
    address = nil
    seen = []
    elements = []
    let app = AXUIElementCreateApplication(pid)
    AXUIElementSetMessagingTimeout(app, 5)
    let windows = read(app, kAXWindowsAttribute) as? [AXUIElement] ?? []
    if windows.isEmpty { fail("process \(pid) shows no window to a screen reader") }
    for window in windows { walk(window) }
}

look()
if arguments.count == 4, arguments[1] == "reveal" {
    let wanted = seen.firstIndex {
        arguments[2].isEmpty
            ? $0["role"] as? String == "button" && $0["name"] as? String == arguments[3]
            : $0["id"] as? String == arguments[2]
    }
    if let wanted {
        AXUIElementPerformAction(elements[wanted], "AXScrollToVisible" as CFString)
        usleep(400_000)
        look()
    }
}
FileHandle.standardOutput.write(
    try! JSONSerialization.data(withJSONObject: ["address": address ?? "", "elements": seen]))
