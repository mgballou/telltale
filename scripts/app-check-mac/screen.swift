// What the Mac check asks of macOS itself.
//
//   swift screen.swift window <pid>   the app's largest window: "<id> <x> <y> <width> <height>"
//   swift screen.swift drag <pid>     pulls that window by its top bar, 60 right and 40 down
//   swift screen.swift text <png>     the text macOS reads in a picture, one line each

import AppKit
import Vision

func fail(_ message: String) -> Never {
    FileHandle.standardError.write((message + "\n").data(using: .utf8)!)
    exit(1)
}

struct Window {
    let id: Int
    let bounds: CGRect
}

func largestWindow(of owner: String) -> Window {
    let all = CGWindowListCopyWindowInfo([.optionOnScreenOnly], kCGNullWindowID) as? [[String: Any]] ?? []
    let mine = all.compactMap { info -> Window? in
        guard let pid = info[kCGWindowOwnerPID as String] as? Int, String(pid) == owner,
            let id = info[kCGWindowNumber as String] as? Int,
            let bounds = CGRect(dictionaryRepresentation: info[kCGWindowBounds as String] as! CFDictionary)
        else { return nil }
        return Window(id: id, bounds: bounds)
    }
    guard let largest = mine.max(by: { $0.bounds.width * $0.bounds.height < $1.bounds.width * $1.bounds.height })
    else { fail("no window") }
    return largest
}

func mouse(_ type: CGEventType, _ at: CGPoint) {
    CGEvent(mouseEventSource: nil, mouseType: type, mouseCursorPosition: at, mouseButton: .left)?.post(tap: .cghidEventTap)
    usleep(60_000)
}

let arguments = CommandLine.arguments
guard arguments.count == 3 else { fail("usage: screen.swift window|drag <pid> | text <png>") }

switch arguments[1] {
case "window":
    let window = largestWindow(of: arguments[2])
    let b = window.bounds
    print(([window.id] + [b.minX, b.minY, b.width, b.height].map { Int($0) }).map(String.init).joined(separator: " "))
case "drag":
    // An empty part of the bar: between the breadcrumb and the search button.
    let bounds = largestWindow(of: arguments[2]).bounds
    let from = CGPoint(x: bounds.minX + bounds.width * 0.28, y: bounds.minY + 22)
    mouse(.mouseMoved, from)
    mouse(.leftMouseDown, from)
    for step in 1...10 {
        mouse(.leftMouseDragged, CGPoint(x: from.x + CGFloat(step * 6), y: from.y + CGFloat(step * 4)))
    }
    mouse(.leftMouseUp, CGPoint(x: from.x + 60, y: from.y + 40))
case "text":
    guard let image = NSImage(contentsOfFile: arguments[2]),
        let picture = image.cgImage(forProposedRect: nil, context: nil, hints: nil)
    else { fail("no picture") }
    let request = VNRecognizeTextRequest()
    request.recognitionLevel = .accurate
    request.usesLanguageCorrection = false
    try VNImageRequestHandler(cgImage: picture).perform([request])
    for found in request.results ?? [] {
        if let best = found.topCandidates(1).first { print(best.string) }
    }
default:
    fail("unknown question")
}
