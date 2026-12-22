package import CloudflareWorkers

/// Routes requests, cron runs, and queue batches.
package enum App {
  /// Maximum webhook body size.
  package static let maximumWebhookBody = 16 * 1024

  private static func isPairing(_ path: String) -> Bool {
    path == "/v1/pairing" || path.after("/v1/pairing/") != nil
  }

  /// The library reads the body before `handle` runs, so this limit applies before authentication and
  /// rate limits.
  package static func maximumBodySize(for path: String) -> Int {
    path == "/webhooks/x" || path == "/webhooks/mock" ? maximumWebhookBody : 1024
  }

  package static func responseToOversizedBody(for path: String) -> Response {
    if path == "/dm-preview" || path.after("/v1/pairing/dm-preview/") != nil { return .empty(413, .privatePage) }
    if isPairing(path) { return .empty(413, .noStore) }
    switch path {
    case "/setup": return .text("Payload Too Large", 413, .noStore)
    case "/health": return .problem(405, "Method Not Allowed", [.allow: "GET"])
    case "/connect", "/oauth/callback", "/webhooks/mock", "/webhooks/x": return .problem(413, "Content Too Large")
    default: return .problem(404, "Not Found")
    }
  }

  package static func handle(_ request: Request, _ settings: Settings, _ deps: Deps) async throws -> Response {
    try await UncaughtError.hidingDetails { try await route(request, settings, deps) }
  }

  private static func route(_ request: Request, _ settings: Settings, _ deps: Deps) async throws -> Response {
    let path = request.path
    if isPairing(path) {
      do {
        if let response = try await Pairing.limit(request, settings) { return response }
      } catch {
        return .problem(503, "Service Unavailable")
      }
    }
    let isDMPreviewCallback =
      path == "/oauth/callback" && WebURL(request.url)?.query.first("state")?.after("dmp_") != nil
    if path == "/dm-preview" || path.after("/v1/pairing/dm-preview/") != nil || isDMPreviewCallback {
      return (try? await DMPreviewSetup.handle(request, settings, deps)) ?? .empty(503, .noStore)
    }
    do {
      switch path {
      case "/connect": return try await Connect.handle(request, settings, deps)
      case "/oauth/callback": return try await Setup.handleCallback(request, settings, deps)
      case "/setup": return try await Setup.handle(request, settings)
      case _ where isPairing(path): return try await Pairing.handle(request, settings, deps)
      default: break
      }
    } catch {
      return .problem(503, "Service Unavailable")
    }
    switch path {
    case "/health":
      guard request.method == .get else { return .problem(405, "Method Not Allowed", [.allow: "GET"]) }
      // Return only status to avoid exposing the version, configuration, or presence of secrets.
      return .json(["status": "ok"])
    case "/webhooks/mock":
      // Hide disabled endpoints with a 404 for every method.
      guard settings.isEnabled("ENABLE_MOCK_EVENTS") else { return .problem(404, "Not Found") }
      guard request.method == .post else { return .problem(405, "Method Not Allowed", [.allow: "POST"]) }
      return try await Webhooks.mock(request, settings, deps)
    case "/webhooks/x":
      guard settings.isEnabled("ENABLE_X_ACTIVITY") else { return .problem(404, "Not Found") }
      switch request.method {
      case .get: return try await Webhooks.challenge(request, settings)
      case .post: return try await Webhooks.x(request, settings, deps)
      default: return .problem(405, "Method Not Allowed", [.allow: "GET, POST"])
      }
    default: return .problem(404, "Not Found")
    }
  }

  package static func runSchedule(_ settings: Settings, _ deps: Deps) async throws {
    await recordQueueState(settings)
    // Clean up Worker-created subscriptions without routes to stop X charges.
    guard let store = PairingClient(settings) else { return }
    do {
      try await store.refreshAuthorizations()
    } catch {
      Log.text(.error, ["event": "x_oauth_refresh_run_failed"])
    }
    try await UncaughtError.hidingDetails { try await Subscriptions.cleanUp(settings, store, deps) }
  }
}

enum Webhooks {
  private static func misconfigured(_ setting: String) -> Response {
    Log.text(.error, ["event": "invalid_configuration", "setting": .string(setting)])
    return .problem(500, "Internal Server Error")
  }

  private static func secret(_ name: String, _ settings: Settings) -> String? {
    settings[name].flatMap { $0.length >= minimumSecretLength ? $0 : nil }
  }

  static func mock(_ request: Request, _ settings: Settings, _ deps: Deps) async throws -> Response {
    guard let secret = secret("MOCK_WEBHOOK_SECRET", settings) else { return misconfigured("MOCK_WEBHOOK_SECRET") }
    let now = JavaScript.now()
    // Verify the raw body before parsing it or checking relay settings. Unsigned requests must not
    // trigger configuration error logs.
    guard
      try await MockWebhook.isSigned(
        secret: secret, timestamp: request.headers[.mockTimestamp], signature: request.headers[.mockSignature],
        body: request.body, now: now)
    else { return .problem(401, "Unauthorized") }
    let config: RelayConfig
    do {
      config = try RelayConfig(settings)
    } catch let error as ConfigError {
      return misconfigured(error.setting)
    }
    guard let json = JSON.parse(utf8: request.body) else { return .problem(400, "Bad Request") }
    guard let webhook = MockWebhook(json) else { return .problem(422, "Unprocessable Content") }

    let (events, dropped) = webhook.relayEvents(now: now)
    var counts = JSONObject()
    if dropped > 0 { counts["dropped"] = JSON(dropped) }
    var retryAfter: Int?
    var needsAttention = false
    var budget = SubrequestBudget()
    // Send events sequentially to avoid hitting the relay's per-account rate limit in a burst.
    deliveries: for (index, event) in events.enumerated() {
      let outcome = await Relay.send(event, to: config, deps, budget: &budget)
      counts[outcome.name] = JSON((counts[outcome.name]?.integer ?? 0) + 1)
      switch outcome {
      case .accepted, .duplicate: continue
      case .rejected:
        needsAttention = true
        continue
      case .retryLater(let seconds): retryAfter = seconds
      case .unauthorized, .misdirected: needsAttention = true
      }
      // Stop here. Remaining events would fail the same way or waste relay rate limits and D1 quota.
      let rest = events.count - index - 1
      if rest > 0 { counts["not_sent"] = JSON(rest) }
      break
    }
    // Invalid credentials and configuration errors persist until the user fixes them. Log at error level
    // so users can spot them.
    Log.text(needsAttention ? .error : .log, ["event": "relayed", "counts": .object(counts)])
    if let retryAfter {
      // Ask the webhook sender to retry after the full delay required by the relay. The relay
      // deduplicates successful deliveries.
      return .problem(503, "Service Unavailable", [.retryAfter: String(max(retryAfter, 1))])
    }
    return .json(["counts": .object(counts)])
  }

  /// Answers X's challenge-response check.
  static func challenge(_ request: Request, _ settings: Settings) async throws -> Response {
    guard let secret = secret("X_OAUTH2_CLIENT_SECRET", settings) else {
      return misconfigured("X_OAUTH2_CLIENT_SECRET")
    }
    let tokens = WebURL(request.url)?.query.all("crc_token") ?? []
    // Reject JSON structural characters so a challenge HMAC cannot double as a POST signature
    // (ADR-0002).
    guard tokens.count == 1,
      tokens[0].matches(1...1024, { isBase64URL($0) || isBase64($0) || $0 == UInt8(ascii: "=") })
    else { return .problem(400, "Bad Request") }
    let answer = try await XSignature.challengeResponse(secret, tokens[0])
    return .json(["response_token": .string(answer)], 200, .noStore)
  }

  static func x(_ request: Request, _ settings: Settings, _ deps: Deps) async throws -> Response {
    guard let secret = secret("X_OAUTH2_CLIENT_SECRET", settings) else {
      return misconfigured("X_OAUTH2_CLIENT_SECRET")
    }
    // Only verify the official OAuth 2.0 header. Do not fall back to OAuth 1.0 (ADR-0002).
    guard try await XSignature.isValid(secret, request.headers[.xSignature], request.body) else {
      return .problem(401, "Unauthorized")
    }
    guard let json = JSON.parse(utf8: request.body) else { return .problem(400, "Bad Request") }
    let previewEnabled = settings.isEnabled("ENABLE_X_NOTIFICATION_PREVIEW")
    switch XWebhook(json, now: JavaScript.now(), previewEnabled: previewEnabled) {
    case .replayStatus(let state):
      Log.text(.log, ["event": "x_webhook_replay_status", "state": .string(state)])
      return .empty(200)
    case .invalid(let stage, let fields, let shape):
      // Raw validation errors can contain input values, so log only known field names and categories.
      Log.text(
        .log,
        [
          "event": "x_webhook_validation_rejected",
          "stage": .string(stage),
          "fields": JSON(fields),
          "shape": shape,
        ])
      return .problem(422, "Unprocessable Content")
    case .dropped: return .json(["counts": ["dropped": 1]])
    case .events(let events, let recipient):
      return try await deliver(events, to: recipient, settings, deps)
    }
  }

  private static func deliver(
    _ received: [XEvent], to recipient: String, _ settings: Settings, _ deps: Deps
  ) async throws -> Response {
    let notBefore = settings["X_EVENT_NOT_BEFORE"].map(JavaScript.number)
    let targets: [RelayTarget]
    do {
      targets = try await RelayTarget.all(settings).filter { $0.recipient == recipient }
    } catch let error as ConfigError {
      return misconfigured(error.setting)
    }
    let events = received.filter { event in
      notBefore.map { Double(event.occurredAt) > $0 } != false && targets.contains { $0.types.contains(event.type) }
    }
    guard !events.isEmpty else { return .json(["counts": ["dropped": 1]]) }
    guard let idSecret = secret("X_EVENT_ID_SECRET", settings) else { return misconfigured("X_EVENT_ID_SECRET") }
    let builder = JobBuilder(
      recipient: recipient, targets: targets, idSecret: idSecret, settings: settings, deps: deps, events: events)
    let jobs = try await events.concurrentMap { try await builder.jobs(for: $0) }.flatMap { $0 }
    do {
      _ = try await withTimeout(milliseconds: 8000) { try await jobs.concurrentMap { try await deps.enqueue($0.json) } }
    } catch {
      Log.text(.error, ["event": "x_enqueue_failed"])
      Observation.enqueueFailed.record()
      return .problem(503, "Service Unavailable", [.retryAfter: "60"])
    }
    for job in jobs { Observation.enqueued(job.type).record() }
    return .json(["counts": ["queued": JSON(jobs.count)]])
  }
}

/// Turns events from one webhook into one queue message per device.
private struct JobBuilder: Sendable {
  let recipient: String
  let targets: [RelayTarget]
  let idSecret: String
  let previewEnabled, postLookupEnabled: Bool
  let bearer: String?
  let deps: Deps
  /// One lookup per sender even when a webhook includes multiple DMs from them.
  private let senders: [String: Task<JSON?, Never>]

  init(
    recipient: String, targets: [RelayTarget], idSecret: String, settings: Settings, deps: Deps, events: [XEvent]
  ) {
    self.recipient = recipient
    self.targets = targets
    self.idSecret = idSecret
    self.deps = deps
    previewEnabled = settings.isEnabled("ENABLE_X_NOTIFICATION_PREVIEW")
    postLookupEnabled = settings.isEnabled("ENABLE_X_POST_PREVIEW_LOOKUP")
    bearer = settings["X_PREVIEW_BEARER_TOKEN"].flatMap { $0.isEmpty ? nil : $0 }
    var senders: [String: Task<JSON?, Never>] = [:]
    // Only fetch the sender for devices that receive encrypted previews. Use the sender from the webhook
    // for regular DMs. Look up senders only for X Chat or missing sender data.
    if previewEnabled, let bearer, targets.contains(where: { $0.types.contains(.dm) && $0.dmPreviewKey != nil }) {
      let lookup = PreviewLookup(bearer: bearer, deps: deps)
      for event in events where event.dmPreviewSource != nil && event.dmPreviewSource?["sender"] == nil {
        guard let id = event.dmSenderID, senders[id] == nil else { continue }
        senders[id] = Task { await lookup.dmSender(id) }
      }
    }
    self.senders = senders
  }

  struct Job: Sendable {
    let type: NotificationType
    let json: JSON
  }

  func jobs(for event: XEvent) async throws -> [Job] {
    async let preview =
      previewEnabled
      ? PreviewLookup.resolve(event.previewSource, bearer: bearer, deps, allowPostLookup: postLookupEnabled) : nil
    let eventID = try await xEventID(
      secret: idSecret, recipient: recipient, type: event.type, sourceID: event.sourceID)
    let dmSource = await dmSource(for: event)
    let shownPreview = await preview
    return try await targets.filter { $0.types.contains(event.type) }.concurrentMap { target in
      var fields = JSON.object(event.fields)
      fields["event_id"] = .string(eventID)
      fields["preview"] = shownPreview
      var keyID: String?
      if let dmSource, let key = target.dmPreviewKey,
        let sealed = try? await DMPreview.seal(
          dmSource, key: key, recipient: recipient, routeID: target.routeID, eventID: eventID,
          occurredAt: event.occurredAtText)
      {
        fields["dm_preview"] = .string(sealed)
        keyID = try await DMPreview.keyID(key)
      }
      fields["route_id"] = .string(target.routeID)
      let binding = try await relayBinding(target.config, recipient: recipient, routeID: target.routeID)
      return Job(
        type: event.type,
        json: ["event": fields, "relay_binding": .string(binding), "dm_preview_key_id": keyID.map(JSON.string)])
    }
  }

  private func dmSource(for event: XEvent) async -> JSON? {
    guard var source = event.dmPreviewSource else { return nil }
    if source["sender"] == nil, let id = event.dmSenderID, let sender = await senders[id]?.value {
      source["sender"] = sender
    }
    // Skip regular DMs with neither text nor sender. Even after decryption, the device would have nothing
    // to display.
    return source["kind"] == "legacy" && source["excerpt"] == nil && source["sender"] == nil ? nil : source
  }
}

extension HTTPRequest {
  package var pathWithoutQuery: String { String((path ?? "/").prefix { $0 != "?" }) }
}

extension HTTPField.Name {
  static let mockTimestamp = Self("X-Mock-Timestamp")!
  static let mockSignature = Self("X-Mock-Signature")!
  static let xSignature = Self("X-Twitter-Webhooks-Signature-OAuth2")!
}
