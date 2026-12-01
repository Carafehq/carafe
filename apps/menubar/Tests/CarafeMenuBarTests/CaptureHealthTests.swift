import XCTest
@testable import CarafeMenuBar

final class CaptureHealthTests: XCTestCase {
  private let now = ISO8601DateFormatter().date(from: "2026-10-14T12:00:00Z")!

  private func status(processStarted: String, heartbeat: String, lock: String = "no live holder") -> String {
    """
    service file: present (/tmp/com.carafe.watch.plist)
    service loaded: yes
    service running: yes
    watch lock: \(lock)
    process started: \(processStarted)
    heartbeat: \(heartbeat)
    """
  }

  func testRunningWithoutLockDuringGraceIsStarting() {
    let health = CaptureHealth.classify(status(processStarted: "2026-10-14T11:59:00Z", heartbeat: "2026-10-14T11:58:00Z"), now: now)
    if case .starting = health { } else { XCTFail("expected starting, got \(health)") }
  }

  func testRunningWithoutLockAfterGraceIsDegraded() {
    let health = CaptureHealth.classify(status(processStarted: "2026-10-14T11:40:00Z", heartbeat: "2026-10-14T11:39:00Z"), now: now)
    if case .degraded(let reason) = health {
      XCTAssertEqual(reason, "watcher has no live lock")
    } else { XCTFail("expected degraded, got \(health)") }
  }

  func testLiveLockAndFreshHeartbeatIsCapturing() {
    let health = CaptureHealth.classify(status(processStarted: "2026-10-14T11:59:00Z", heartbeat: "2026-10-14T11:59:30Z", lock: "pid 123 alive") + "\nlast tick: 2s ago\nindex backlog: none", now: now)
    if case .capturing = health { } else { XCTFail("expected capturing, got \(health)") }
  }
}
