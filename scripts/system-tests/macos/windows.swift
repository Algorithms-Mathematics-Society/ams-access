// Print the windows on screen, the display and the app in front as JSON. Reading a window's
// owner and place needs no permission, unlike reading its title.
import AppKit
import CoreGraphics
import Foundation

let options: CGWindowListOption = [.optionOnScreenOnly, .excludeDesktopElements]
let list = CGWindowListCopyWindowInfo(options, kCGNullWindowID) as? [[String: Any]] ?? []

let windows: [[String: Any]] = list.compactMap { window in
    guard let bounds = window[kCGWindowBounds as String] as? [String: Any],
        let rect = CGRect(dictionaryRepresentation: bounds as CFDictionary)
    else { return nil }
    return [
        "id": window[kCGWindowNumber as String] as? Int ?? 0,
        "pid": window[kCGWindowOwnerPID as String] as? Int ?? 0,
        "layer": window[kCGWindowLayer as String] as? Int ?? 0,
        "x": Double(rect.origin.x), "y": Double(rect.origin.y),
        "width": Double(rect.width), "height": Double(rect.height),
    ]
}

let primary = CGDisplayBounds(CGMainDisplayID())
let state: [String: Any] = [
    "display": ["width": Double(primary.width), "height": Double(primary.height)],
    "frontmost": Int(NSWorkspace.shared.frontmostApplication?.processIdentifier ?? 0),
    "windows": windows,
]
let json = try JSONSerialization.data(withJSONObject: state)
FileHandle.standardOutput.write(json)
