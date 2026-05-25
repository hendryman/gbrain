// swift-tools-version:5.9
//
// ical-helper — Swift executable that reads macOS Calendar.app events via
// EventKit and emits NDJSON to stdout. The Node-side ical-collector spawns
// this binary, streams its output, and writes the gbrain digest.
//
// EventKit is Swift/Objective-C-only. This split exists because the rest of
// gbrain's collectors live in Node, and EventKit is the only path that
// correctly expands recurrence rules across every Calendar.app source
// (iCloud, On My Mac, delegated Exchange/Google).

import PackageDescription

let package = Package(
  name: "ical-helper",
  platforms: [
    // macOS 14 (Sonoma) is the minimum where EKEventStore.requestFullAccessToEvents
    // ships. Earlier macOS versions need the deprecated requestAccess(to:) API.
    .macOS(.v14)
  ],
  products: [
    // Exposing the executable as an explicit product gives us a stable
    // kebab-case binary name without renaming the source directory.
    .executable(name: "ical-helper", targets: ["ical-helper"])
  ],
  targets: [
    .executableTarget(
      name: "ical-helper",
      path: "Sources/ICalHelper",
      swiftSettings: []
    )
  ]
)
