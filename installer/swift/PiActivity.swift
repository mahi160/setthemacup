import Foundation

struct PiActivity {
  enum Status: Equatable { case idle, working, cooldown }

  // Keep the wire format and heartbeat interval in sync with pi-caffeinate.ts.
  private struct Run: Decodable {
    let pid: pid_t
    let startedAt: Double
    let updatedAt: Double
    let active: Bool

    var processIsRunning: Bool {
      var info = proc_bsdinfo()
      let size = Int32(MemoryLayout<proc_bsdinfo>.size)
      guard proc_pidinfo(pid, PROC_PIDTBSDINFO, 0, &info, size) == size,
            info.pbi_status != UInt32(SZOMB) else { return false }
      // A different process may now own this PID.
      let processStart = Double(info.pbi_start_tvsec) * 1_000 + Double(info.pbi_start_tvusec) / 1_000
      return floor(processStart) <= startedAt
    }
  }

  let directory: URL
  let bootTime: Double

  static func systemBootTime() -> Double {
    var time = timeval()
    var size = MemoryLayout<timeval>.size
    guard sysctlbyname("kern.boottime", &time, &size, nil, 0) == 0 else { return 0 }
    return Double(time.tv_sec) * 1_000 + Double(time.tv_usec) / 1_000
  }

  func status(now: Double = Date().timeIntervalSince1970 * 1_000) -> Status {
    let fm = FileManager.default
    let files = (try? fm.contentsOfDirectory(at: directory, includingPropertiesForKeys: nil)) ?? []
    let decoder = JSONDecoder()
    var result = Status.idle
    for file in files where file.pathExtension == "json" && UUID(uuidString: file.deletingPathExtension().lastPathComponent) != nil {
      guard let data = try? Data(contentsOf: file),
            let run = try? decoder.decode(Run.self, from: data),
            run.pid > 0, run.updatedAt >= run.startedAt else { continue }
      if run.startedAt < floor(bootTime) {
        try? fm.removeItem(at: file)
      } else if run.active && run.processIsRunning {
        result = .working
      } else {
        // On crash there's no final record; allow for the time since the last heartbeat.
        let end = run.active ? min(now, run.updatedAt + 5_000) : run.updatedAt
        if now < end + 15 * 60_000 {
          if result == .idle { result = .cooldown }
        } else {
          // Finished records are immutable, and a dead process can't update its own record.
          try? fm.removeItem(at: file)
        }
      }
    }
    return result
  }
}
