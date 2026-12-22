package import CloudflareWorkers

/// Identifies the X event for deduplication in the relay without exposing the account or post.
package func xEventID(secret: String, recipient: String, type: NotificationType, sourceID: String) async throws -> String {
  let fields =
    type == .mention || type == .reply
    ? ["twitter-studio/x-post/v2", recipient, sourceID]
    : ["twitter-studio/x-action/v1", recipient, type.rawValue, sourceID]
  return "x2_\(Base64.encodeURL(try await hmac(secret, fields.joined(separator: "\n"))))"
}

/// Binds a queued job to its destination. Jobs queued before the route or relay changed are dropped.
package func relayBinding(_ config: RelayConfig, recipient: String, routeID: String) async throws -> String {
  let fields = ["twitter-studio/x-relay/v2", recipient, config.endpoint, config.token, routeID]
  return Base64.encodeURL(try await sha256(fields.joined(separator: "\n")))
}

/// A validated queue message.
package struct XJob: Sendable {
  let relayBinding, routeID: String
  let dmPreviewKeyID: String?
  let type: NotificationType
  let occurredAt: Int64
  let event: JSON

  private static let eventKeys: Set<String> = [
    "event_id",
    "type",
    "post_id",
    "occurred_at",
    "route_id",
    "preview",
    "follower_username",
    "follower_name",
    "follower_image",
    "dm_preview",
  ]

  package init?(_ json: JSON) {
    func optional(_ json: JSON, _ name: String, _ isValid: (String) -> Bool) -> Bool {
      json[name] == nil || json[name]?.string.map(isValid) == true
    }
    guard json.hasOnly(["relay_binding", "dm_preview_key_id", "event"]), let event = json["event"],
      event.hasOnly(Self.eventKeys), let binding = json["relay_binding"]?.string, binding.isToken(""),
      optional(json, "dm_preview_key_id", { $0.isToken("") }), event["event_id"]?.string?.isToken("x2_") == true,
      let type = event["type"]?.string.flatMap(NotificationType.init), optional(event, "post_id", { $0.isSnowflake }),
      let occurredAt = event["occurred_at"]?.string.flatMap({ DateTime.parse($0, allowsOffset: false) }),
      let routeID = event["route_id"]?.string, routeID.isUUID, Self.isPreview(event["preview"]),
      optional(event, "follower_username", isHandle), optional(event, "follower_name", { displayName(of: $0) == $0 }),
      optional(event, "follower_image", { profileImage(of: $0) == $0 }), optional(event, "dm_preview", DMPreview.isSealed)
    else { return nil }
    let isPost = type != .follow && type != .dm
    guard isPost == (event["post_id"] != nil), event["preview"] == nil || isPost,
      event["dm_preview"] == nil || type == .dm,
      event["follower_username"] == nil
        ? event["follower_name"] == nil && event["follower_image"] == nil
        : type == .follow,
      (json["dm_preview_key_id"] == nil) == (event["dm_preview"] == nil)
    else { return nil }
    relayBinding = binding
    dmPreviewKeyID = json["dm_preview_key_id"]?.string
    self.routeID = routeID.lowercased()
    self.type = type
    self.occurredAt = occurredAt
    var normalized = event
    normalized["route_id"] = .string(routeID.lowercased())
    self.event = normalized
  }

  private static func isPreview(_ preview: JSON?) -> Bool {
    guard let preview else { return true }
    guard preview.hasOnly(["author", "excerpt", "author_name", "author_image"]),
      preview["author"]?.string.map(isHandle) == true,
      let excerpt = preview["excerpt"]?.string, (1...280).contains(excerpt.length)
    else { return false }
    let name = preview["author_name"], image = preview["author_image"]
    return (name == nil || name?.string.map { displayName(of: $0) == $0 } == true)
      && (image == nil || image?.string.map { profileImage(of: $0) == $0 } == true)
  }
}

/// Delivers queued jobs one at a time.
package func handleQueue(_ messages: [Message], _ settings: Settings, _ deps: Deps) async throws {
  try await UncaughtError.hidingDetails { try await deliver(messages, settings, deps) }
}

private func deliver(_ messages: [Message], _ settings: Settings, _ deps: Deps) async throws {
  for message in messages {
    let now = JavaScript.now()
    guard settings.isEnabled("ENABLE_X_ACTIVITY"), case .json(let text) = message.content,
      let job = (try? JSON.parse(text)).flatMap({ XJob($0) }), isDeliverable(job.occurredAt, now: now)
    else {
      Observation.discarded(reason: "inactive_invalid_or_expired").record()
      try message.acknowledge()
      continue
    }
    var delay = 60
    do {
      guard let target = try await target(for: job, settings) else {
        Observation.discarded(reason: "relay_changed").record()
        try message.acknowledge()
        continue
      }
      let outcome = await Relay.send(try await relayEvent(job, target, settings), to: target.config, deps)
      Observation.delivery(job.type, outcome: outcome.name).record()
      switch outcome {
      // Drop jobs on relay 401s because retries would only repeat failed authentication
      // (notification-service ADR-0007). The unauthorized delivery log tells users to rotate relay
      // credentials. Retry 403s because Cloudflare edge protection can return them temporarily,
      // while the relay never does.
      case .accepted, .duplicate, .rejected, .unauthorized(status: 401):
        try message.acknowledge()
        continue
      case .retryLater(let seconds): delay = max(1, seconds)
      case .unauthorized, .misdirected: break
      }
    } catch {
      Observation.delivery(job.type, outcome: "configuration_or_transport_error").record()
    }
    if message.attempts >= 6 {
      Observation.discarded(reason: "attempt_limit").record()
      try message.acknowledge()
    } else {
      try message.retry(delaySeconds: delay)
    }
  }
}

private func target(for job: XJob, _ settings: Settings) async throws -> RelayTarget? {
  guard let target = try await RelayTarget.all(settings).first(where: { $0.routeID == job.routeID }),
    target.types.contains(job.type)
  else { return nil }
  let binding = try await relayBinding(target.config, recipient: target.recipient, routeID: job.routeID)
  return binding == job.relayBinding ? target : nil
}

private func relayEvent(_ job: XJob, _ target: RelayTarget, _ settings: Settings) async throws -> JSON {
  var event = job.event
  if !settings.isEnabled("ENABLE_X_NOTIFICATION_PREVIEW") {
    event["follower_name"] = nil
    event["follower_image"] = nil
  }
  // Drop a preview encrypted for a key the device has since replaced.
  if event["dm_preview"] != nil {
    var isCurrent = false
    if let key = target.dmPreviewKey { isCurrent = try await DMPreview.keyID(key) == job.dmPreviewKeyID }
    if !isCurrent { event["dm_preview"] = nil }
  }
  return event
}
