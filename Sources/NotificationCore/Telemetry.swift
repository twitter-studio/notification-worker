package import CloudflareWorkers

package enum Observation: Sendable {
  case enqueued(NotificationType)
  case enqueueFailed
  case delivery(NotificationType, outcome: String)
  case discarded(reason: String)
  case queueState(backlog: Int64, bytes: Int64, oldestAge: Int64, unknownAge: Bool)
  case metricsUnavailable

  package static let backlogAlertSeconds: Int64 = 15 * 60

  package func record() {
    var counts: [String: Int] = [:]
    var extra: JSON = [:]
    let stage: String
    switch self {
    case .enqueued(let type):
      stage = "enqueued"
      counts = ["\(type.rawValue)_count": 1, "enqueued_count": 1]
    case .enqueueFailed:
      stage = "enqueue_failed"
      counts["attention_count"] = 1
    case .delivery(let type, let outcome):
      stage = "delivery"
      counts["\(type.rawValue)_count"] = 1
      counts[["accepted", "duplicate"].contains(outcome) ? "\(outcome)_count" : "attention_count"] = 1
      extra = ["outcome": .string(outcome)]
    case .discarded(let reason):
      stage = "discarded"
      counts = ["discarded_count": 1, "attention_count": 1]
      extra = ["reason": .string(reason)]
    case .queueState(let backlog, let bytes, let oldestAge, let unknownAge):
      stage = "queue_state"
      let delayed = (backlog > 0 || bytes > 0) && (unknownAge || oldestAge >= Self.backlogAlertSeconds)
      counts = ["heartbeat_count": 1, "attention_count": delayed ? 1 : 0]
      extra = [
        "backlog_count": JSON(backlog),
        "backlog_bytes": JSON(bytes),
        "oldest_age_seconds": JSON(oldestAge),
        "unknown_age_count": unknownAge ? 1 : 0,
      ]
    case .metricsUnavailable:
      stage = "metrics_unavailable"
      counts["attention_count"] = 1
    }
    var fields: JSON = ["event": "x_worker_observation", "stage": .string(stage)]
    for name in Self.countNames { fields[name] = JSON(counts[name] ?? 0) }
    for (key, value) in extra.object?.entries ?? [] { fields[key] = value }
    Log.object(counts["attention_count"] == 1 ? .error : .info, fields)
  }

  private static let countNames =
    ["heartbeat_count", "attention_count", "enqueued_count"]
    + NotificationType.allCases.map { "\($0.rawValue)_count" }
    + ["accepted_count", "duplicate_count", "discarded_count"]
}

/// Unchecked because Workers run Wasm on one thread.
private struct UncheckedQueue: @unchecked Sendable { let queue: Queue }

package func recordQueueState(_ settings: Settings, now: Int64 = JavaScript.now()) async {
  do {
    let binding = UncheckedQueue(queue: try settings.env.queue("X_EVENTS"))
    let metrics = try await withTimeout(milliseconds: 10_000) { try await binding.queue.metrics() }
    let (backlog, bytes) = (metrics.backlogCount, metrics.backlogBytes)
    guard backlog >= 0, bytes >= 0 else { throw WorkersError.unexpectedValue("metrics") }
    let oldest = metrics.oldestMessageTimestampMilliseconds
    let unknown = oldest.map { $0 <= 0 || $0 > now } ?? true
    Observation.queueState(
      backlog: backlog, bytes: bytes, oldestAge: oldest.map { max(0, (now - $0) / 1000) } ?? 0,
      unknownAge: (backlog > 0 || bytes > 0) && unknown
    ).record()
  } catch {
    // Exceptions may contain settings or responses. Log only predefined categories.
    Observation.metricsUnavailable.record()
  }
}
