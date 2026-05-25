// ical-helper — EventKit → NDJSON.
//
// Reads macOS Calendar.app events in a date window across every event source
// (iCloud, On My Mac, delegated Exchange/Google) and emits one JSON object
// per event to stdout. Recurrences are expanded by EventKit, which is the
// whole reason this helper exists in Swift rather than scraping .ics files.
//
// USAGE
//   ical-helper --probe
//   ical-helper [--from <ISO8601>] [--to <ISO8601>]
//
// EXIT CODES
//   0   success (or --probe: full access granted)
//   1   --probe: access denied or restricted
//   2   bad arguments or runtime error
//
// SECURITY POSTURE
//   - Read-only via EventKit. The helper never writes back to Calendar.app.
//   - No network. No filesystem writes. stdout is the only side channel.
//   - TCC: needs Calendar Full Access (`com.apple.security.personal-information.calendars`
//     entitlement is not used; we ride the runtime TCC grant the user
//     approves on first launch via System Settings → Privacy & Security
//     → Calendars).

import Foundation
import EventKit

// MARK: - Argument parsing

struct Args {
  var probe: Bool = false
  var from: Date
  var to: Date

  init(argv: [String]) throws {
    let now = Date()
    var from = Calendar(identifier: .gregorian).date(byAdding: .day, value: -7, to: now)!
    var to = Calendar(identifier: .gregorian).date(byAdding: .day, value: 30, to: now)!
    var probe = false

    var i = 1
    while i < argv.count {
      let arg = argv[i]
      switch arg {
      case "--probe":
        probe = true
        i += 1
      case "--from":
        guard i + 1 < argv.count else { throw HelperError.badArgs("--from requires an ISO8601 value") }
        guard let d = parseISO8601Input(argv[i + 1]) else {
          throw HelperError.badArgs("--from must be ISO8601 (e.g. 2026-05-01T00:00:00Z), got: \(argv[i + 1])")
        }
        from = d
        i += 2
      case "--to":
        guard i + 1 < argv.count else { throw HelperError.badArgs("--to requires an ISO8601 value") }
        guard let d = parseISO8601Input(argv[i + 1]) else {
          throw HelperError.badArgs("--to must be ISO8601, got: \(argv[i + 1])")
        }
        to = d
        i += 2
      case "--help", "-h":
        print(helpText)
        exit(0)
      default:
        throw HelperError.badArgs("unknown argument: \(arg)")
      }
    }

    guard from <= to else {
      throw HelperError.badArgs("--from must be <= --to")
    }

    self.probe = probe
    self.from = from
    self.to = to
  }
}

let helpText = """
ical-helper — read macOS Calendar.app events and emit NDJSON.

USAGE
  ical-helper --probe
  ical-helper [--from <ISO8601>] [--to <ISO8601>]

OPTIONS
  --probe          request Calendar Full Access; exit 0 if granted, 1 otherwise
  --from <iso>     window start (default: -7 days from now)
  --to <iso>       window end (default: +30 days from now)
  -h, --help       this help

OUTPUT
  One JSON object per line on stdout. Errors on stderr.
"""

enum HelperError: Error, CustomStringConvertible {
  case badArgs(String)
  case accessDenied(String)
  case runtime(String)

  var description: String {
    switch self {
    case .badArgs(let s): return "bad arguments: \(s)"
    case .accessDenied(let s): return "Calendar access denied: \(s)"
    case .runtime(let s): return "runtime error: \(s)"
    }
  }
}

// MARK: - ISO8601 formatter (UTC, fractional seconds)

/// OUTPUT formatter — always emits fractional seconds + Z suffix for
/// deterministic round-trips downstream.
let isoFormatter: ISO8601DateFormatter = {
  let f = ISO8601DateFormatter()
  f.formatOptions = [.withInternetDateTime, .withFractionalSeconds]
  f.timeZone = TimeZone(secondsFromGMT: 0)
  return f
}()

/// INPUT parser — accept both fractional-seconds form and the more common
/// second-precision form. Callers (cron, humans) shouldn't have to remember
/// the difference.
func parseISO8601Input(_ s: String) -> Date? {
  let withFrac = ISO8601DateFormatter()
  withFrac.formatOptions = [.withInternetDateTime, .withFractionalSeconds]
  if let d = withFrac.date(from: s) { return d }
  let withoutFrac = ISO8601DateFormatter()
  withoutFrac.formatOptions = [.withInternetDateTime]
  return withoutFrac.date(from: s)
}

let isoDateOnlyFormatter: DateFormatter = {
  let f = DateFormatter()
  f.calendar = Calendar(identifier: .gregorian)
  f.locale = Locale(identifier: "en_US_POSIX")
  f.timeZone = TimeZone(secondsFromGMT: 0)
  f.dateFormat = "yyyy-MM-dd"
  return f
}()

// MARK: - Calendar Access

/// Request Calendar Full Access. macOS 14+ uses the new async API.
/// Returns true if access was granted.
func requestAccess(store: EKEventStore) async throws -> Bool {
  if #available(macOS 14.0, *) {
    return try await store.requestFullAccessToEvents()
  } else {
    // macOS 13 and older — Package.swift pins macOS 14 as minimum so this
    // branch is unreachable. Kept as a fallback for forks that lower the
    // deployment target.
    return try await withCheckedThrowingContinuation { cont in
      store.requestAccess(to: .event) { granted, err in
        if let err = err {
          cont.resume(throwing: err)
        } else {
          cont.resume(returning: granted)
        }
      }
    }
  }
}

// MARK: - NDJSON serialization

/// Per-event row in the NDJSON output. Field names mirror the columns the
/// Node ical-collector expects. New fields can be added — the collector
/// projects only known keys.
struct EventRow: Encodable {
  let uid: String
  let source_title: String
  let calendar_title: String
  let calendar_type: String
  let title: String
  let location: String?
  let notes: String?
  let url: String?
  /// ISO8601 UTC for timed events; `YYYY-MM-DD` for all-day events.
  let start: String
  let end: String
  let all_day: Bool
  let status: String
  let availability: String
  let organizer: ParticipantRow?
  let attendees: [ParticipantRow]
  let timezone: String?
  let recurrence_id: String?
  let last_modified: String?
  let creation_date: String?
}

struct ParticipantRow: Encodable {
  let name: String?
  let email: String?
  let status: String
  let role: String
  let is_current_user: Bool
}

func encodeRow(_ row: EventRow) throws -> String {
  let enc = JSONEncoder()
  enc.outputFormatting = []
  let data = try enc.encode(row)
  return String(data: data, encoding: .utf8) ?? ""
}

// MARK: - Event projection

func projectEvent(_ event: EKEvent) -> EventRow {
  let isAllDay = event.isAllDay
  let startStr: String
  let endStr: String
  if isAllDay {
    startStr = isoDateOnlyFormatter.string(from: event.startDate)
    endStr = isoDateOnlyFormatter.string(from: event.endDate)
  } else {
    startStr = isoFormatter.string(from: event.startDate)
    endStr = isoFormatter.string(from: event.endDate)
  }

  let organizer: ParticipantRow? = event.organizer.map(projectParticipant)
  let attendees: [ParticipantRow] = (event.attendees ?? []).map(projectParticipant)

  // recurrence_id distinguishes individual instances of a recurring series
  // from the parent. EventKit auto-expands the series, so each instance has
  // a distinct identifier the collector uses for dedup across days.
  let recurrenceId: String?
  if event.hasRecurrenceRules {
    // EKEvent.calendarItemExternalIdentifier is stable across re-fetches;
    // calendarItemIdentifier is process-local. We want the stable one.
    recurrenceId = event.calendarItemExternalIdentifier
  } else {
    recurrenceId = nil
  }

  let calendarType = sourceTypeString(event.calendar.source?.sourceType)

  return EventRow(
    uid: event.calendarItemExternalIdentifier ?? event.eventIdentifier ?? UUID().uuidString,
    source_title: event.calendar.source?.title ?? "Unknown source",
    calendar_title: event.calendar.title,
    calendar_type: calendarType,
    title: event.title ?? "(no title)",
    location: nilIfEmpty(event.location),
    notes: nilIfEmpty(event.notes),
    url: event.url?.absoluteString,
    start: startStr,
    end: endStr,
    all_day: isAllDay,
    status: eventStatusString(event.status),
    availability: availabilityString(event.availability),
    organizer: organizer,
    attendees: attendees,
    timezone: event.timeZone?.identifier,
    recurrence_id: recurrenceId,
    last_modified: event.lastModifiedDate.map { isoFormatter.string(from: $0) },
    creation_date: event.creationDate.map { isoFormatter.string(from: $0) }
  )
}

func projectParticipant(_ p: EKParticipant) -> ParticipantRow {
  // EKParticipant.url is typically `mailto:alice@example.com`. Extract the
  // email when the scheme is mailto:, otherwise leave email nil.
  let urlStr = p.url.absoluteString
  let email: String?
  if let scheme = p.url.scheme?.lowercased(), scheme == "mailto" {
    email = String(urlStr.dropFirst("mailto:".count))
  } else {
    email = nil
  }
  return ParticipantRow(
    name: p.name,
    email: email,
    status: participantStatusString(p.participantStatus),
    role: participantRoleString(p.participantRole),
    is_current_user: p.isCurrentUser
  )
}

// MARK: - Enum stringifiers

func eventStatusString(_ s: EKEventStatus) -> String {
  switch s {
  case .none: return "none"
  case .confirmed: return "confirmed"
  case .tentative: return "tentative"
  case .canceled: return "canceled"
  @unknown default: return "unknown"
  }
}

func availabilityString(_ a: EKEventAvailability) -> String {
  switch a {
  case .notSupported: return "not_supported"
  case .busy: return "busy"
  case .free: return "free"
  case .tentative: return "tentative"
  case .unavailable: return "unavailable"
  @unknown default: return "unknown"
  }
}

func participantStatusString(_ s: EKParticipantStatus) -> String {
  switch s {
  case .unknown: return "unknown"
  case .pending: return "pending"
  case .accepted: return "accepted"
  case .declined: return "declined"
  case .tentative: return "tentative"
  case .delegated: return "delegated"
  case .completed: return "completed"
  case .inProcess: return "in_process"
  @unknown default: return "unknown"
  }
}

func participantRoleString(_ r: EKParticipantRole) -> String {
  switch r {
  case .unknown: return "unknown"
  case .required: return "required"
  case .optional: return "optional"
  case .chair: return "chair"
  case .nonParticipant: return "non_participant"
  @unknown default: return "unknown"
  }
}

func sourceTypeString(_ t: EKSourceType?) -> String {
  guard let t = t else { return "unknown" }
  switch t {
  case .local: return "local"
  case .exchange: return "exchange"
  case .calDAV: return "caldav"
  case .mobileMe: return "mobileme"
  case .subscribed: return "subscribed"
  case .birthdays: return "birthdays"
  @unknown default: return "unknown"
  }
}

func nilIfEmpty(_ s: String?) -> String? {
  guard let s = s else { return nil }
  let trimmed = s.trimmingCharacters(in: .whitespacesAndNewlines)
  return trimmed.isEmpty ? nil : s
}

// MARK: - Main

func runProbe(store: EKEventStore) async {
  do {
    let granted = try await requestAccess(store: store)
    if granted {
      // Side-channel structured probe response — mirrors apple-mail-collector
      // for parity with `gbrain integrations doctor`.
      let calendarCount = store.calendars(for: .event).count
      let sourceCount = store.sources.count
      print("OK calendars=\(calendarCount) sources=\(sourceCount)")
      exit(0)
    } else {
      FileHandle.standardError.write(
        "FAIL access=denied. Grant Calendar Full Access in System Settings → Privacy & Security → Calendars.\n".data(using: .utf8)!
      )
      exit(1)
    }
  } catch {
    FileHandle.standardError.write("FAIL access=error error=\(error)\n".data(using: .utf8)!)
    exit(1)
  }
}

func runFetch(store: EKEventStore, from: Date, to: Date) async {
  // Authorization status: if not determined, ask. If denied, fail-fast.
  let status = EKEventStore.authorizationStatus(for: .event)
  switch status {
  case .notDetermined:
    do {
      let granted = try await requestAccess(store: store)
      if !granted {
        FileHandle.standardError.write("Calendar access not granted; exit 2\n".data(using: .utf8)!)
        exit(2)
      }
    } catch {
      FileHandle.standardError.write("requestAccess failed: \(error)\n".data(using: .utf8)!)
      exit(2)
    }
  case .denied, .restricted:
    FileHandle.standardError.write(
      "Calendar access denied or restricted. Open System Settings → Privacy & Security → Calendars and grant Full Access to this binary.\n".data(using: .utf8)!
    )
    exit(2)
  default:
    // .authorized (deprecated) / .fullAccess / .writeOnly — proceed.
    break
  }

  // Iterate every event calendar across every source. EventKit handles
  // recurrence expansion for us inside the predicate window.
  let calendars = store.calendars(for: .event)
  if calendars.isEmpty {
    // Nothing to emit; succeed silently.
    return
  }

  let predicate = store.predicateForEvents(withStart: from, end: to, calendars: calendars)
  let events = store.events(matching: predicate)

  let stdout = FileHandle.standardOutput
  for event in events {
    do {
      let row = projectEvent(event)
      let json = try encodeRow(row)
      stdout.write((json + "\n").data(using: .utf8)!)
    } catch {
      // Don't let one bad event abort the whole fetch — log to stderr and
      // continue. The collector tracks errors via stderr line count.
      FileHandle.standardError.write(
        "skip event uid=\(event.calendarItemExternalIdentifier ?? "?") error=\(error)\n".data(using: .utf8)!
      )
    }
  }
}

@main
struct ICalHelper {
  static func main() async {
    let argv = CommandLine.arguments
    let args: Args
    do {
      args = try Args(argv: argv)
    } catch {
      FileHandle.standardError.write("\(error)\nRun --help for usage.\n".data(using: .utf8)!)
      exit(2)
    }

    let store = EKEventStore()

    if args.probe {
      await runProbe(store: store)
    } else {
      await runFetch(store: store, from: args.from, to: args.to)
    }
  }
}
