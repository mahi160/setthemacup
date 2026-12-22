// Run: swiftc installer/swift/PiActivity.swift installer/swift/tests/pi-activity.swift -o /tmp/pi-activity-test && /tmp/pi-activity-test
import Foundation

@main
struct PiActivityTest {
  static func main() throws {
    let fm = FileManager.default
    let directory = fm.temporaryDirectory.appendingPathComponent(UUID().uuidString)
    try fm.createDirectory(at: directory, withIntermediateDirectories: false)
    defer { try? fm.removeItem(at: directory) }

    let now = Date().timeIntervalSince1970 * 1_000
    let boot = PiActivity.systemBootTime()
    let reader = PiActivity(directory: directory, bootTime: boot)
    let cooldown: Double = 15 * 60_000
    let first = directory.appendingPathComponent("\(UUID()).json")
    let second = directory.appendingPathComponent("\(UUID()).json")
    let yesterday = directory.appendingPathComponent("\(UUID()).json")
    func record(_ file: URL, pid: pid_t = getpid(), start: Double, time: Double, active: Bool) throws {
      let data = try JSONSerialization.data(withJSONObject: ["pid": pid, "startedAt": start, "updatedAt": time, "active": active])
      try data.write(to: file)
    }

    precondition(reader.status(now: now) == .idle)
    try record(yesterday, start: boot - 10, time: boot - 5, active: true)
    precondition(reader.status(now: now) == .idle && !fm.fileExists(atPath: yesterday.path))

    try record(first, start: now, time: now, active: true)
    precondition(reader.status(now: now) == .working)
    try record(second, start: now + 1, time: now + 1, active: true)
    try record(first, start: now, time: now + 2, active: false)
    precondition(reader.status(now: now + 2) == .working)
    try record(second, start: now + 1, time: now + 3, active: false)
    let restarted = PiActivity(directory: directory, bootTime: boot)
    precondition(restarted.status(now: now + 3 + cooldown - 1) == .cooldown)
    precondition(restarted.status(now: now + 3 + cooldown) == .idle)

    // No shutdown event was written. Use the last heartbeat to bound crash recovery.
    try record(first, pid: Int32.max, start: now, time: now + 5_000, active: true)
    precondition(reader.status(now: now + 5_001) == .cooldown)
    try record(second, start: now + 6_000, time: now + 6_000, active: true)
    let crashDeadline = now + 10_000 + cooldown
    precondition(reader.status(now: crashDeadline) == .working && !fm.fileExists(atPath: first.path))
    try record(second, start: now + 6_000, time: crashDeadline, active: false)
    precondition(reader.status(now: crashDeadline + cooldown - 1) == .cooldown)
    precondition(reader.status(now: crashDeadline + cooldown) == .idle)
    print("Pi activity checks passed")
  }
}
