import CloudflareWorkers

/// Scopes for the selected subscriptions. Always include users.read for identity verification and
/// offline.access to refresh webhook authorization before expiry.
func scopes(for types: [NotificationType]) -> [String] {
  ["tweet.read", "users.read", "offline.access"] + (types.contains(.like) ? ["like.read"] : [])
    + (types.contains(.dm) ? ["dm.read"] : [])
}

/// Scopes for DM preview setup. Only reuse the connection login grant if it includes all of them.
let dmPreviewScopes = ["tweet.read", "users.read", "dm.read"]

private func isTokenValue(_ value: String) -> Bool { (1...4096).contains(value.length) }

private func lifetime(_ value: JSON?) -> Int64? { value?.integer.flatMap { (60...86_400).contains($0) ? $0 : nil } }

struct Identity: Sendable {
  let accessToken, userID: String
  let refreshToken: String?
  let expiresAt: Int64?
  let scopes: [String]

  /// Exchanges the authorization code immediately because it expires after 30 seconds. Nil for missing
  /// scopes. Let the token expire after two hours because revoking it might also remove subscriptions
  /// created with the user's grant.
  static func exchange(
    code: String, redirectURI: String, verifier: String, scopes: [String], _ config: SetupConfig, _ deps: Deps
  ) async -> Identity? {
    let request = try? Request.xToken(
      [
        ("grant_type", "authorization_code"),
        ("code", code),
        ("redirect_uri", redirectURI),
        ("code_verifier", verifier),
      ], clientID: config.clientID, clientSecret: config.clientSecret)
    guard let request, let response = try? await deps.fetch(request, .seconds(10)), response.status == .ok,
      let token = response.json(), let accessToken = token["access_token"]?.string, isTokenValue(accessToken),
      token["token_type"]?.string?.lowercased() == "bearer", let scope = token["scope"]?.string, scope.length <= 1024
    else { return nil }
    let refreshToken = token["refresh_token"]?.string
    if token["refresh_token"] != nil { guard let refreshToken, isTokenValue(refreshToken) else { return nil } }
    let expiresIn = lifetime(token["expires_in"])
    if token["expires_in"] != nil, expiresIn == nil { return nil }
    let granted = scope.split(separator: " ", omittingEmptySubsequences: false).map(String.init).unique
    guard scopes.allSatisfy(granted.contains) else { return nil }
    if scopes.contains("offline.access"), refreshToken == nil || expiresIn == nil { return nil }
    let expiresAt = expiresIn.map { JavaScript.now() + $0 * 1000 }

    guard let me = try? await deps.fetch(.x("/2/users/me", bearer: accessToken), .seconds(10)), me.status == .ok,
      let userID = me.json()?["data"]?["id"]?.string, userID.isSnowflake
    else { return nil }
    return Identity(
      accessToken: accessToken, userID: userID, refreshToken: refreshToken, expiresAt: expiresAt, scopes: granted)
  }
}

/// Result of refreshing the stored grant that keeps an account's webhook deliveries authorized.
package enum Refresh: Sendable {
  case refreshed(grant: JSON)
  case retry(status: Int?, reason: String)
  case reauthorize(status: Int, reason: String)

  package static func run(_ grant: JSON, _ settings: Settings, _ deps: Deps) async -> Refresh {
    guard let clientID = settings["X_OAUTH2_CLIENT_ID"], !clientID.isEmpty,
      let clientSecret = settings["X_OAUTH2_CLIENT_SECRET"], !clientSecret.isEmpty
    else { return .retry(status: nil, reason: "missing_config") }
    let request = try? Request.xToken(
      [("grant_type", "refresh_token"), ("refresh_token", grant["refreshToken"]?.string ?? "")], clientID: clientID,
      clientSecret: clientSecret)
    guard let request, let response = try? await deps.fetch(request, .seconds(10)) else {
      return .retry(status: nil, reason: "transport")
    }
    let status = response.status.code
    let body = response.json()
    guard status == 200 else { return failure(status, body) }
    // A successful response can invalidate the old refresh token. Never reuse it after a malformed
    // response.
    guard let body, let accessToken = body["access_token"]?.string, isTokenValue(accessToken),
      let refreshToken = body["refresh_token"]?.string, isTokenValue(refreshToken),
      body["token_type"]?.string?.lowercased() == "bearer", let expiresIn = lifetime(body["expires_in"]),
      body["scope"] == nil || (body["scope"]?.string).map({ $0.length <= 1024 }) == true
    else { return .reauthorize(status: status, reason: "invalid_response") }
    let previous = grant["scopes"]?.strings ?? []
    let scopes =
      body["scope"]?.string.map { $0.split(separator: " ", omittingEmptySubsequences: false).map(String.init) } ?? previous
    guard previous.allSatisfy(scopes.contains) else { return .reauthorize(status: status, reason: "missing_scope") }
    let now = JavaScript.now()
    return .refreshed(
      grant: [
        "refreshToken": .string(refreshToken),
        "scopes": JSON(scopes),
        "expiresAt": JSON(now + expiresIn * 1000),
        "next": JSON(now + min(90 * 60_000, expiresIn * 750)),
        "failures": 0,
      ])
  }

  private static let knownErrors = [
    "invalid_grant",
    "invalid_request",
    "invalid_client",
    "invalid_scope",
    "invalid_token",
    "unauthorized_client",
    "unsupported_grant_type",
    "temporarily_unavailable",
    "server_error",
  ]

  private static func failure(_ status: Int, _ body: JSON?) -> Refresh {
    if status == 429 { return .retry(status: status, reason: "rate_limited") }
    if status >= 500 { return .retry(status: status, reason: "server_error") }
    let error = body?["error"]?.string.flatMap { knownErrors.contains($0) ? $0 : nil }
    if status == 400, error == "invalid_grant" { return .reauthorize(status: status, reason: "invalid_grant") }
    // X can return invalid_request for invalid tokens too. Preserve grants on unrelated request
    // errors (#112).
    let invalidToken = "Value passed for the token was invalid"
    if status == 400, error == "invalid_request",
      [invalidToken, "\(invalidToken)."].contains(body?["error_description"]?.string?.trimmed)
    {
      return .reauthorize(status: status, reason: "invalid_request_token")
    }
    return .retry(status: status, reason: error ?? "http_error")
  }
}
