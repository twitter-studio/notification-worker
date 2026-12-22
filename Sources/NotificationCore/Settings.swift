package import CloudflareWorkers

/// Worker variables, secrets and bindings.
///
/// Unchecked because Workers run Wasm on one thread.
package struct Settings: @unchecked Sendable {
  package let env: Env

  package init(_ env: Env) { self.env = env }

  package subscript(name: String) -> String? { try? env.string(name) }

  /// Only the exact value "true" enables a feature. Typos must leave it disabled.
  package func isEnabled(_ name: String) -> Bool { self[name] == "true" }

  /// Limits requests by client. Every deployment needs its own namespace ID, so the binding is optional.
  func limiter() -> RateLimiter? { try? env.rateLimiter("CONNECT_LIMITER") }
}

/// Reports an invalid setting by name only. Never include the value.
package struct ConfigError: Error {
  package let setting: String
}

/// Treat short signing keys as configuration errors because they are easier to guess.
let minimumSecretLength = 32

package struct RelayConfig: Sendable {
  /// `<RELAY_URL>/v1/notifications`
  package let endpoint: String
  package let token: String

  package init(endpoint: String, token: String) {
    self.endpoint = endpoint
    self.token = token
  }

  /// Only the user's configuration can select the destination. Requests cannot override it.
  init(_ settings: Settings) throws {
    endpoint = try Self.endpoint(settings["RELAY_URL"])
    guard let token = settings["RELAY_TOKEN"], token.isToken("tsr_") else { throw ConfigError(setting: "RELAY_TOKEN") }
    self.token = token
  }

  /// Requires HTTPS and rejects URLs with credentials, paths, or queries.
  package static func endpoint(_ origin: String?) throws -> String {
    guard let url = WebURL(origin ?? ""), url.scheme == "https:", url.username.isEmpty, url.password.isEmpty,
      url.path == "/", url.search.isEmpty, url.hash.isEmpty
    else { throw ConfigError(setting: "RELAY_URL") }
    return "\(url.origin)/v1/notifications"
  }
}

package enum NotificationType: String, CaseIterable, Sendable {
  case mention, reply, quote, retweet, like, follow, dm

  /// Requires a list of known types without more entries than there are types.
  static func list(_ value: JSON?) -> [NotificationType]? {
    guard let values = value?.strings, values.count <= allCases.count else { return nil }
    let types = values.compactMap(NotificationType.init)
    return types.count == values.count ? types : nil
  }
}

extension JSON {
  init(_ types: [NotificationType]) { self.init(types.map { $0.rawValue }) }
}

/// Configuration for X login and webhook registration at /setup.
struct SetupConfig: @unchecked Sendable {
  let clientID, clientSecret, bearer: String
  let allowed: Set<String>
  let limiter: RateLimiter

  /// Nil hides /setup and /connect whenever a setting is missing. Requires ENABLE_X_ACTIVITY. A Worker
  /// that cannot receive webhooks cannot answer X's CRC challenges and would incur subscription
  /// charges without receiving events.
  init?(_ settings: Settings) {
    allowed = Set(settings.allowedAccounts.filter { $0.isSnowflake })
    clientID = settings["X_OAUTH2_CLIENT_ID"] ?? ""
    clientSecret = settings["X_OAUTH2_CLIENT_SECRET"] ?? ""
    bearer = settings["X_APP_BEARER_TOKEN"] ?? ""
    guard settings.isEnabled("ENABLE_X_ACTIVITY"), !clientID.isEmpty, clientSecret.length >= minimumSecretLength,
      !bearer.isEmpty, !allowed.isEmpty, let limiter = settings.limiter()
    else { return nil }
    self.limiter = limiter
  }
}

extension Settings {
  var allowedAccounts: [String] {
    (self["ALLOWED_X_USER_IDS"] ?? "").split(separator: ",").map { String($0).trimmed }
  }
}

func isWebhookID(_ value: String) -> Bool { value.matches(1...19, isDigit) }

package struct ConnectConfig: Sendable {
  let setup: SetupConfig
  package let webhookID: String

  package init?(_ settings: Settings, _ store: PairingClient?) async throws {
    guard let setup = SetupConfig(settings) else { return nil }
    let configured = settings["X_WEBHOOK_ID"] ?? ""
    let webhookID = configured.isEmpty ? try await store?.webhookID() : configured
    guard let webhookID, isWebhookID(webhookID) else { return nil }
    self.setup = setup
    self.webhookID = webhookID
  }
}
