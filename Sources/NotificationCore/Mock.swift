import WebCrypto

/// Events older than one day are dropped. The relay rejects events older than seven days.
let maximumEventAge: Int64 = 24 * 60 * 60 * 1000
/// Allowed clock skew between the sender and the event, matching the relay.
let clockSkew: Int64 = 5 * 60 * 1000

func isDeliverable(_ time: Int64, now: Int64) -> Bool { time >= now - maximumEventAge && time <= now + clockSkew }

/// Mock events (ADR-0001) in the relay API format (notification-service ADR-0009).
package struct MockWebhook {
  private struct Event {
    let id, routeID: String
    let kind: NotificationType
    let postID: String?
    let createdAt: Int64
  }

  /// Retries could turn 20 events into 60 outbound requests during an outage, so SubrequestBudget caps
  /// all attempts separately.
  private static let maximumEvents = 20

  private let events: [Event]

  package init?(_ json: JSON) {
    guard let root = json.object, root.keys == ["events"], let items = json["events"]?.array,
      (1...Self.maximumEvents).contains(items.count)
    else { return nil }
    let events = items.compactMap(Self.event)
    guard events.count == items.count else { return nil }
    self.events = events
  }

  private static func event(_ json: JSON) -> Event? {
    guard json.hasOnly(["id", "kind", "route_id", "post_id", "created_at"]), let id = json["id"]?.string,
      id.matches(1...100, { isBase64URL($0) || $0 == UInt8(ascii: ".") || $0 == UInt8(ascii: ":") }),
      let kind = json["kind"]?.string.flatMap(NotificationType.init), kind != .dm,
      let routeID = json["route_id"]?.string, routeID.isUUID,
      json["post_id"] == nil || json["post_id"]?.string?.isSnowflake == true,
      // Accept explicit offsets and convert timestamps to UTC for delivery.
      let createdAt = json["created_at"]?.string.flatMap({ DateTime.parse($0, allowsOffset: true) })
    else { return nil }
    return Event(
      id: id, routeID: routeID.lowercased(), kind: kind, postID: json["post_id"]?.string, createdAt: createdAt)
  }

  /// Skips events the relay would reject: too old, too far in the future, a follow with a post, or any
  /// other type without one.
  package func relayEvents(now: Int64) -> (events: [JSON], dropped: Int) {
    let kept = events.filter { isDeliverable($0.createdAt, now: now) && ($0.kind == .follow) == ($0.postID == nil) }
    let relayEvents = kept.map { event -> JSON in
      [
        // Prefix mock IDs to avoid collisions with X event IDs.
        "event_id": "mock:\(event.id)",
        "type": .string(event.kind.rawValue),
        "route_id": .string(event.routeID),
        "post_id": event.postID.map(JSON.string),
        "occurred_at": .string(JavaScript.isoString(event.createdAt)),
      ]
    }
    return (relayEvents, events.count - kept.count)
  }

  /// Verifies `sha256=<hex>` over `<Unix seconds>.<raw body>` (ADR-0001). Rejects signatures more than
  /// five minutes old as replays.
  static func isSigned(
    secret: String, timestamp: String?, signature: String?, body: [UInt8], now: Int64
  ) async throws -> Bool {
    guard let timestamp, timestamp.matches(1...12, isDigit), let seconds = Int64(timestamp),
      (now - seconds * 1000).magnitude <= 5 * 60 * 1000, let digits = signature?.after("sha256="),
      digits.matches(64...64, isLowercaseHex)
    else { return false }
    let nibbles = digits.utf8.compactMap(hexDigit)
    let mac = stride(from: 0, to: 64, by: 2).map { nibbles[$0] << 4 | nibbles[$0 + 1] }
    // Web Crypto's verify avoids leaking the expected HMAC through comparison timing.
    return try await HMAC<SHA256>.Key(data: Array(secret.utf8)).isValid(mac, for: Array("\(timestamp).".utf8) + body)
  }
}

extension JSON {
  /// An object without unknown keys.
  func hasOnly(_ keys: Set<String>) -> Bool { object?.keys.allSatisfy(keys.contains) == true }
}
