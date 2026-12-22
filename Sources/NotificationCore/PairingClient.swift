package import CloudflareWorkers

/// Calls the Durable Object that owns pairing state. The library reaches Durable Objects through
/// `fetch` only, so each call sends a method name and JSON arguments.
///
/// Unchecked because Workers run Wasm on one thread.
package struct PairingClient: @unchecked Sendable {
  private let object: Fetcher

  package static func isAdminToken(_ value: String?) -> Bool { value?.isToken("tpa_") == true }

  /// Nil hides every pairing endpoint until the owner sets an admin token.
  package init?(_ settings: Settings) {
    guard Self.isAdminToken(settings["PAIRING_ADMIN_TOKEN"]),
      let object = try? settings.env.durableObjects("PAIRING_ROUTES").object(named: "routes")
    else { return nil }
    self.object = object
  }

  @discardableResult
  private func call(_ method: PairingStore.Method, _ arguments: JSON?...) async throws -> JSON? {
    let body = JSON.array(arguments.map { $0 ?? .null })
    let request = try Request(method: .post, url: "https://pairing/\(method.rawValue)", body: Array(body.text.utf8))
    let response = try await object.fetch(request)
    guard response.status == .ok, let reply = JSON.parse(utf8: response.body) else {
      throw WorkersError.unexpectedValue(method.rawValue)
    }
    return reply["value"]
  }

  // MARK: Pairing

  func issue(_ code: JSON) async throws -> Bool { try await call(.issue, code) == true }

  func reserveCode(_ hash: String, recipient: String, routeID: String, managementHash: String) async throws -> String? {
    try await call(.reserveCode, .string(hash), .string(recipient), .string(routeID), .string(managementHash))?.string
  }

  func registerRoute(_ codeHash: String, _ route: JSON) async throws -> String? {
    try await call(.registerRoute, .string(codeHash), route)?.string
  }

  func list() async throws -> JSON { try await call(.list) ?? [] }

  /// Returns the account if no paired routes remain.
  func disconnect(_ routeID: String, managementHash: String? = nil) async throws -> String? {
    try await call(.disconnect, .string(routeID), managementHash.map(JSON.string))?.string
  }

  func updateRoute(_ routeID: String, managementHash: String, _ changes: JSON) async throws -> JSON {
    try await call(.updateRoute, .string(routeID), .string(managementHash), changes) ?? .null
  }

  func reserveTest(_ routeID: String, managementHash: String) async throws -> JSON {
    try await call(.reserveTest, .string(routeID), .string(managementHash)) ?? .null
  }

  func targets() async throws -> [JSON] { try await call(.targets)?.array ?? [] }

  // MARK: Logins

  func beginLogin(_ login: JSON) async throws { try await call(.beginLogin, login) }

  func takeLogin(_ state: String) async throws -> (login: JSON, isExpired: Bool)? {
    let taken = try await call(.takeLogin, .string(state))
    return taken?["login"].map { ($0, taken?["expired"] == true) }
  }

  func startProcessing(_ state: String, until: Int64) async throws -> Bool {
    try await call(.startProcessing, .string(state), JSON(until)) == true
  }

  func extendProcessing(_ state: String, until: Int64) async throws -> Bool {
    try await call(.extendProcessing, .string(state), JSON(until)) == true
  }

  func finishLogin(_ state: String) async throws { try await call(.finishLogin, .string(state)) }

  func beginSetup(_ login: JSON) async throws { try await call(.beginSetup, login) }

  func takeSetup(_ state: String) async throws -> (login: JSON, isExpired: Bool)? {
    let taken = try await call(.takeSetup, .string(state))
    return taken?["login"].map { ($0, taken?["expired"] == true) }
  }

  func webhookID() async throws -> String? { try await call(.webhookID)?.string }

  func saveWebhookID(_ id: String) async throws { try await call(.saveWebhookID, .string(id)) }

  func forgetWebhookID(_ id: String) async throws { try await call(.forgetWebhookID, .string(id)) }

  // MARK: Authorizations and subscriptions

  func authorizationScopes(_ recipient: String) async throws -> [String] {
    try await call(.authorizationScopes, .string(recipient))?.strings ?? []
  }

  func saveAuthorization(_ recipient: String, _ grant: JSON) async throws -> Bool {
    try await call(.saveAuthorization, .string(recipient), grant) == true
  }

  package func refreshAuthorizations() async throws { try await call(.refreshAuthorizations) }

  func workerID() async throws -> String {
    guard let id = try await call(.workerID)?.string else { throw WorkersError.unexpectedValue("workerID") }
    return id
  }

  func recordSubscriptions(_ recipient: String, _ ids: [String]) async throws {
    if !ids.isEmpty { try await call(.recordSubscriptions, .string(recipient), JSON(ids)) }
  }

  func adoptSubscriptions(_ recipient: String, _ ids: [String], listedAt: Int64) async throws -> Int64? {
    try await call(.adoptSubscriptions, .string(recipient), JSON(ids), JSON(listedAt))?.integer
  }

  func markUnsure(_ recipient: String) async throws { try await call(.markUnsure, .string(recipient)) }

  func forgetSubscriptions(_ recipient: String, _ ids: [String]) async throws {
    if !ids.isEmpty { try await call(.forgetSubscriptions, .string(recipient), JSON(ids)) }
  }

  struct Release: Sendable {
    let ids: [String]
    let isUnsure: Bool
  }

  func beginRelease(_ recipient: String, until: Int64) async throws -> Release? {
    guard let release = try await call(.beginRelease, .string(recipient), JSON(until)) else { return nil }
    return Release(ids: release["ids"]?.strings ?? [], isUnsure: release["unsure"] == true)
  }

  func endRelease(_ recipient: String, failed: Bool, retryAt: Int64?) async throws {
    try await call(.endRelease, .string(recipient), ["failed": .bool(failed), "retryAt": retryAt.map { JSON($0) }])
  }

  func cleanupCandidates() async throws -> [String] { try await call(.cleanupCandidates)?.strings ?? [] }

  // MARK: DM preview setup

  /// The account of a route managed by this key.
  func dmPreviewRecipient(_ routeID: String, managementHash: String) async throws -> String? {
    try await call(.dmPreviewRoute, .string(routeID), .string(managementHash))?["recipient"]?.string
  }

  func beginDMPreview(_ session: JSON) async throws -> Bool { try await call(.beginDMPreview, session) == true }

  func readDMPreview(_ state: String) async throws -> JSON? { try await call(.readDMPreview, .string(state)) }

  func startDMPreview(_ state: String, _ browser: JSON) async throws -> Bool {
    try await call(.startDMPreview, .string(state), browser) == true
  }

  func authorizeDMPreview(_ state: String, code: String) async throws -> Bool {
    try await call(.authorizeDMPreview, .string(state), .string(code)) == true
  }

  struct PreviewRequest: Sendable {
    let routeID, managementHash, requestID, appState: String

    fileprivate var arguments: [JSON] { [routeID, managementHash, requestID, appState].map(JSON.string) }
  }

  func takeDMPreview(_ request: PreviewRequest) async throws -> JSON? {
    let values = request.arguments
    return try await call(.takeDMPreview, values[0], values[1], values[2], values[3])
  }

  func takeDMPreviewGrant(_ request: PreviewRequest) async throws -> JSON? {
    let values = request.arguments
    return try await call(.takeDMPreviewGrant, values[0], values[1], values[2], values[3])
  }

  func holdDMPreviewGrant(managementHash: String, recipient: String, _ grant: JSON) async throws {
    try await call(.holdDMPreviewGrant, .string(managementHash), .string(recipient), grant)
  }

  func claimDMPreviewGrant(_ request: PreviewRequest, recipient: String) async throws -> Bool {
    try await call(
      .claimDMPreviewGrant,
      [
        "managementHash": .string(request.managementHash),
        "recipient": .string(recipient),
        "routeID": .string(request.routeID),
        "requestID": .string(request.requestID),
        "appState": .string(request.appState),
      ]) == true
  }
}

/// One paired device that receives an account's notifications.
package struct RelayTarget: Sendable {
  package let recipient, routeID: String
  package let config: RelayConfig
  package let types: [NotificationType]
  package let dmPreviewKey: String?

  package static func all(_ settings: Settings) async throws -> [RelayTarget] {
    guard let store = PairingClient(settings) else {
      let isBound = (try? settings.env.durableObjects("PAIRING_ROUTES")) != nil
      throw ConfigError(setting: isBound ? "PAIRING_ADMIN_TOKEN" : "PAIRING_ROUTES")
    }
    let endpoint = try RelayConfig.endpoint(settings["RELAY_URL"])
    var targets: [RelayTarget] = []
    for route in try await store.targets() {
      guard let recipient = route["recipient"]?.string, let routeID = route["routeID"]?.string,
        let token = route["token"]?.string, let types = NotificationType.list(route["eventTypes"])
      else { continue }
      let sameRecipient = targets.filter { $0.recipient == recipient }
      let accounts = Set(targets.map { $0.recipient })
      guard !targets.contains(where: { $0.routeID == routeID }), !sameRecipient.contains(where: { $0.config.token == token }),
        sameRecipient.count < 4, accounts.contains(recipient) || accounts.count < 8
      else { continue }
      targets.append(
        RelayTarget(
          recipient: recipient, routeID: routeID, config: RelayConfig(endpoint: endpoint, token: token), types: types,
          dmPreviewKey: route["dmPreviewKey"]?.string))
    }
    return targets
  }
}
