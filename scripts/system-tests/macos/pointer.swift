// Use the pointer as a hand on a trackpad does. Core Graphics posts the events
// where those of a device enter, so filters, windows and the app treat them alike.
//
//   pointer allowed                       may this program make input at all?
//   pointer move|click|right-click x y
//   pointer back|forward x y              the buttons on the side of a mouse
//   pointer drag x y toX toY
//   pointer type                          one letter, wherever the keyboard goes
//   pointer scroll x y                    twelve small turns, as two fingers send them
//
// Positions are points of the whole desktop, from its top left. Prints JSON.
import CoreGraphics
import Foundation

func answer(_ value: [String: Any]) -> Never {
    FileHandle.standardOutput.write(try! JSONSerialization.data(withJSONObject: value))
    exit(0)
}

let arguments = CommandLine.arguments.dropFirst()
let action = arguments.first ?? ""
if action == "allowed" { answer(["allowed": CGPreflightPostEventAccess()]) }

if action == "type" {
    let source = CGEventSource(stateID: .hidSystemState)
    for down in [true, false] {
        CGEvent(keyboardEventSource: source, virtualKey: 0, keyDown: down)?.post(tap: .cghidEventTap)
        usleep(60_000)
    }
    answer(["typed": "a"])
}

let numbers = arguments.dropFirst().compactMap(Double.init)
guard numbers.count == (action == "drag" ? 4 : 2) else {
    FileHandle.standardError.write(Data("usage: pointer <action> x y [toX toY]\n".utf8))
    exit(2)
}
let source = CGEventSource(stateID: .hidSystemState)
let start = CGPoint(x: numbers[0], y: numbers[1])

func now() -> CGPoint { CGEvent(source: nil)?.location ?? .zero }
func post(_ event: CGEvent?) {
    guard let event else {
        FileHandle.standardError.write(Data("macOS made no event\n".utf8))
        exit(1)
    }
    event.post(tap: .cghidEventTap)
    usleep(15_000)
}
func mouse(_ type: CGEventType, _ place: CGPoint, _ button: CGMouseButton = .left) {
    let event = CGEvent(
        mouseEventSource: source, mouseType: type, mouseCursorPosition: place, mouseButton: button)
    let isPress = type != .mouseMoved && type != .leftMouseDragged
    if isPress { event?.setIntegerValueField(.mouseEventClickState, value: 1) }
    post(event)
}
/// Many small steps, like a finger. A single jump would start no drag.
func glide(_ type: CGEventType, to end: CGPoint) {
    let from = now()
    for step in 1...10 {
        let part = Double(step) / 10
        mouse(type, CGPoint(x: from.x + (end.x - from.x) * part, y: from.y + (end.y - from.y) * part))
    }
}

let before = now()
glide(.mouseMoved, to: start)
switch action {
case "move":
    break
case "click":
    mouse(.leftMouseDown, start)
    usleep(60_000)
    mouse(.leftMouseUp, start)
case "right-click":
    mouse(.rightMouseDown, start, .right)
    usleep(60_000)
    mouse(.rightMouseUp, start, .right)
case "back", "forward":
    // The first three buttons are left, right and the wheel.
    let side = CGMouseButton(rawValue: action == "back" ? 3 : 4)!
    mouse(.otherMouseDown, start, side)
    usleep(60_000)
    mouse(.otherMouseUp, start, side)
case "drag":
    let end = CGPoint(x: numbers[2], y: numbers[3])
    mouse(.leftMouseDown, start)
    glide(.leftMouseDragged, to: end)
    mouse(.leftMouseUp, end)
case "scroll":
    for _ in 1...12 {
        post(
            CGEvent(
                scrollWheelEvent2Source: source, units: .pixel, wheelCount: 1, wheel1: -15, wheel2: 0,
                wheel3: 0))
    }
default:
    FileHandle.standardError.write(Data("unknown action \(action)\n".utf8))
    exit(2)
}
usleep(100_000)
let end = now()
answer(["from": ["x": before.x, "y": before.y], "at": ["x": end.x, "y": end.y]])
