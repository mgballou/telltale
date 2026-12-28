// What the Mac check asks of macOS itself.
//
//   swift screen.swift window <pid>   the app's largest window on screen: "<id> <width> <height>"
//   swift screen.swift text <png>     the text macOS reads in a picture, one line each

import AppKit
import Vision

func fail(_ message: String) -> Never {
    FileHandle.standardError.write((message + "\n").data(using: .utf8)!)
    exit(1)
}

let arguments = CommandLine.arguments
guard arguments.count == 3 else { fail("usage: screen.swift window <pid> | text <png>") }

switch arguments[1] {
case "window":
    let all = CGWindowListCopyWindowInfo([.optionOnScreenOnly], kCGNullWindowID) as? [[String: Any]] ?? []
    let mine = all.compactMap { info -> (Int, Int, Int)? in
        guard let pid = info[kCGWindowOwnerPID as String] as? Int, String(pid) == arguments[2],
            let id = info[kCGWindowNumber as String] as? Int,
            let bounds = info[kCGWindowBounds as String] as? [String: Double]
        else { return nil }
        return (id, Int(bounds["Width"] ?? 0), Int(bounds["Height"] ?? 0))
    }
    guard let largest = mine.max(by: { $0.1 * $0.2 < $1.1 * $1.2 }) else { fail("no window") }
    print("\(largest.0) \(largest.1) \(largest.2)")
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
