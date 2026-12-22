import CloudflareWorkers

/// Endpoints under /v1/pairing for the app and the owner.
enum Pairing {
  /// Bounds cleanup time during disconnection so the app need not wait for a slow X response. Scheduled
  /// cleanup handles the rest.
  private static let releaseInRequest: Int64 = 20_000

  /// The response to a request that must not proceed.
  static func limit(_ request: Request, _ settings: Settings) async throws -> Response? {
    guard PairingClient(settings) != nil else { return .empty(404, .noStore) }
    guard let limiter = settings.limiter() else { return .empty(503, .noStore) }
    return try await limiter.allows("pairing:\(request.source)")
      ? nil : .empty(429, .noStore.adding(.retryAfter, "60"))
  }

  static func handle(_ request: Request, _ settings: Settings, _ deps: Deps) async throws -> Response {
    guard let store = PairingClient(settings) else { return .empty(404, .noStore) }
    let path = request.path
    if path == "/v1/pairing", request.method == .get {
      // If reading the saved webhook ID fails, report X login as unavailable so version checks can still
      // succeed.
      let hasLogin = JSON.bool((try? await ConnectConfig(settings, store)) != nil)
      // The connection login grant can authorize DM preview setup immediately after pairing (/connect
      // dm_preview).
      return .json(
        ["version": 4, "dm_preview_setup": hasLogin, "tweetbox_login": hasLogin, "dm_preview_login": hasLogin], 200,
        .noStore)
    }
    guard request.method == .post else { return .empty(405, .noStore) }
    guard let action = Action(path) else { return .empty(404, .noStore) }
    let token = request.headers[.authorization]?.after("Bearer ") ?? ""
    switch action {
    case .challenge: break
    case .routes, .revoke:
      guard PairingClient.isAdminToken(token), constantTimeEqual(token, settings["PAIRING_ADMIN_TOKEN"] ?? "") else {
        return .empty(401, .noStore)
      }
    case .register, .settings, .disconnect, .test:
      guard token.isToken("tpm_") else { return .empty(401, .noStore) }
    }
    guard let json = JSON.parse(utf8: request.body) else { return .empty(400, .noStore) }
    let handler = Handler(request: request, settings: settings, deps: deps, store: store)
    let response: Response?
    switch action {
    case .challenge: response = try await handler.challenge(json)
    case .routes:
      response = json.hasOnly([]) ? .json(["routes": try await store.list()], 200, .noStore) : nil
    case .revoke: response = try await handler.disconnect(json, managementHash: nil)
    case .register: response = try await handler.register(json, managementHash: try await sha256Hex(token))
    case .settings: response = try await handler.update(json, managementHash: try await sha256Hex(token))
    case .disconnect: response = try await handler.disconnect(json, managementHash: try await sha256Hex(token))
    case .test: response = try await handler.test(json, managementHash: try await sha256Hex(token))
    }
    return response ?? .empty(422, .noStore)
  }

  private enum Action: String {
    case challenge, routes, revoke, settings, disconnect, test
    case register = ""

    init?(_ path: String) {
      guard path != "/v1/pairing/" else { return nil }
      guard let name = path == "/v1/pairing" ? "" : path.after("/v1/pairing/") else { return nil }
      self.init(rawValue: name)
    }
  }

  /// Each method returns nil for a body in the wrong format.
  private struct Handler {
    let request: Request
    let settings: Settings
    let deps: Deps
    let store: PairingClient

    func challenge(_ json: JSON) async throws -> Response? {
      func digest(_ name: String) -> String? {
        json[name]?.string.flatMap { $0.matches(64...64, isLowercaseHex) ? $0 : nil }
      }
      guard json.hasOnly(["x_user_id", "route_id", "lookup", "nonce", "management_hash"]),
        let recipient = json.accountID, let routeID = json.routeID, let lookup = digest("lookup"),
        let nonce = digest("nonce"), let managementHash = digest("management_hash")
      else { return nil }
      guard
        let secret = try await store.reserveCode(
          lookup, recipient: recipient, routeID: routeID, managementHash: managementHash)
      else { return .empty(401, .noStore) }
      let origin = WebURL(request.url)?.origin ?? ""
      let message = ["tweetbox-worker-pairing-v1", origin, recipient, routeID, managementHash, nonce]
      let proof = hex(try await hmac(secret, message.joined(separator: "\n")))
      return .json(["proof": .string(proof)], 200, .noStore)
    }

    func register(_ json: JSON, managementHash: String) async throws -> Response? {
      guard json.hasOnly(["x_user_id", "route_id", "relay_token", "code"]), let recipient = json.accountID,
        let routeID = json.routeID, let token = json["relay_token"]?.string, token.isToken("tsr_"),
        let code = json["code"]?.string, code.isToken("tpc_")
      else { return nil }
      let result = try await store.registerRoute(
        try await sha256Hex(code),
        [
          "recipient": .string(recipient),
          "routeID": .string(routeID),
          "token": .string(token),
          "managementHash": .string(managementHash),
        ])
      return .empty(result == "connected" ? 204 : result == "invalid" ? 401 : 409, .noStore)
    }

    /// Treats a request with no changes as a read so the app can fetch and update settings via one
    /// endpoint.
    func update(_ json: JSON, managementHash: String) async throws -> Response? {
      let types = json["event_types"], key = json["dm_preview_key"], token = json["relay_token"]
      guard json.hasOnly(["route_id", "event_types", "dm_preview_key", "relay_token"]), let routeID = json.routeID,
        types == nil || NotificationType.list(types) != nil,
        key == nil || key == .null || key?.string.map(DMPreview.isKey) == true,
        token == nil || token?.string?.isToken("tsr_") == true
      else { return nil }
      let result = try await store.updateRoute(
        routeID, managementHash: managementHash, ["eventTypes": types, "dmPreviewKey": key, "token": token])
      switch result["kind"]?.string {
      case "updated": return .json(result["settings"] ?? [:], 200, .noStore)
      case "missing": return .empty(404, .noStore)
      case "limited": return .empty(429, .noStore)
      default: return .empty(409, .noStore)
      }
    }

    func disconnect(_ json: JSON, managementHash: String?) async throws -> Response? {
      guard json.hasOnly(["route_id"]), let routeID = json.routeID else { return nil }
      if let released = try await store.disconnect(routeID, managementHash: managementHash) {
        // Complete disconnection even if deleting subscriptions fails. The IDs remain for scheduled
        // cleanup.
        let bearer = settings["X_APP_BEARER_TOKEN"] ?? ""
        try? await Subscriptions(store: store, recipient: released, bearer: bearer, deps: deps)
          .release(budget: releaseInRequest)
      }
      return .empty(204, .noStore)
    }

    func test(_ json: JSON, managementHash: String) async throws -> Response? {
      guard json.hasOnly(["route_id"]), let routeID = json.routeID else { return nil }
      let result = try await store.reserveTest(routeID, managementHash: managementHash)
      guard let route = result["route"], result["kind"] == "ready" else {
        return .empty(result["kind"] == "limited" ? 429 : 404, .noStore)
      }
      // Use the relay's generic notification text without fabricating an X event or a post link.
      let config = RelayConfig(
        endpoint: try RelayConfig.endpoint(settings["RELAY_URL"]), token: route["token"]?.string ?? "")
      var budget = SubrequestBudget(remaining: 1)
      let outcome = await Relay.send(
        [
          "event_id": "pairing_test_\(JavaScript.randomUUID())",
          "type": "follow",
          "route_id": route["routeID"],
          "occurred_at": .string(JavaScript.isoString(JavaScript.now())),
        ], to: config, deps, budget: &budget)
      switch outcome {
      case .accepted: return .empty(202, .noStore)
      case .unauthorized: return .empty(424, .noStore)
      default: return .empty(503, .noStore)
      }
    }
  }
}

extension JSON {
  var accountID: String? { self["x_user_id"]?.string.flatMap { $0.isSnowflake ? $0 : nil } }
  var routeID: String? { self["route_id"]?.string.flatMap { $0.isUUID ? $0.lowercased() : nil } }
}
