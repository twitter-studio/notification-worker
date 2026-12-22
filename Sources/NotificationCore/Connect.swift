import CloudflareWorkers

/// /connect and GET /oauth/callback issue a pairing code for the authenticated X account (ADR-0008,
/// step 3).
struct Connect {
  /// ASWebAuthenticationSession delivers this callback to the app. HTTPS callbacks require associated
  /// domains, which cannot cover every user's Worker host (ADR-0008).
  private static let appCallback = "tweetbox-worker://connect"
  static let loginLifetime: Int64 = 10 * 60_000
  /// Protects the account's subscriptions from cleanup between identity verification and code issuance.
  /// Subscription creation ends one minute early to leave time to issue the code.
  private static let processingLease: Int64 = 5 * 60_000
  /// Set in the browser starting login. The __Host- prefix scopes it to this Worker host across all
  /// paths.
  private static let browserCookie = "__Host-tweetbox-connect"
  private static let clearCookie = setCookie(browserCookie, "", seconds: 0)

  let request: Request
  let url: WebURL
  let config: ConnectConfig
  let store: PairingClient
  let deps: Deps
  let isLimited: Bool

  static func handle(_ request: Request, _ settings: Settings, _ deps: Deps) async throws -> Response {
    guard let setup = SetupConfig(settings), let store = PairingClient(settings), let url = WebURL(request.url) else {
      return .text("Not Found", 404, .privatePage)
    }
    guard request.method == .get else { return .text("Method Not Allowed", 405, .privatePage) }
    // Rate-limit these public endpoints by source to prevent repeated token requests to the owner's X
    // app. Once limited, skip X requests and login writes. Still read the callback's login state so we
    // can return to the initiating app if known.
    let isLimited = try await !setup.limiter.allows("connect:\(request.source)")
    // Apply the rate limit before reading the webhook ID saved by /setup in the Durable Object.
    guard let config = try await ConnectConfig(settings, store) else { return .text("Not Found", 404, .privatePage) }
    let connect = Connect(request: request, url: url, config: config, store: store, deps: deps, isLimited: isLimited)
    return try await url.path == "/connect" ? connect.start() : connect.finish()
  }

  /// Returns to the app. The app verifies its state before redeeming the code.
  private static func toApp(state: String, _ name: String, _ value: String) -> Response {
    .redirect("\(appCallback)?\(FormEncoding.encode([("state", state), (name, value)]))", cookies: [clearCookie])
  }

  /// Returns /connect errors to the initiating app. A text page would force users to dismiss the sheet,
  /// which the app interprets as cancellation. Only one valid app_state can unambiguously identify the
  /// login.
  private func refuse(_ status: Int, _ message: String, _ error: String) -> Response {
    let states = url.query.all("app_state")
    return states.count == 1 && isRandom(states[0])
      ? Self.toApp(state: states[0], "error", error) : .text(message, status, .privatePage)
  }

  // MARK: Start

  private struct Parameters {
    let recipient, appState, managementHash: String
    let types: [NotificationType]
    /// Reuses the login grant for DM preview setup immediately after pairing. Only valid when the user
    /// selects DMs.
    let wantsDMPreview: Bool

    init?(_ query: Query) {
      let values = Dictionary(query.items.map { ($0.name, $0.value) }, uniquingKeysWith: { $1 })
      guard Set(values.keys).isSubset(of: ["x_user_id", "types", "app_state", "management_hash", "dm_preview"]),
        let recipient = values["x_user_id"], recipient.isSnowflake, let list = values["types"], list.length <= 100,
        let appState = values["app_state"], isRandom(appState), let managementHash = values["management_hash"],
        managementHash.matches(64...64, isLowercaseHex), values["dm_preview"] == nil || values["dm_preview"] == "1",
        let types = NotificationType.list(
          JSON(list.split(separator: ",", omittingEmptySubsequences: false).map(String.init))),
        values["dm_preview"] == nil || types.contains(.dm)
      else { return nil }
      self.recipient = recipient
      self.appState = appState
      self.managementHash = managementHash
      self.types = types.unique
      wantsDMPreview = values["dm_preview"] != nil
    }
  }

  /// GET /connect starts login and redirects directly to X.
  ///
  /// Skips the confirmation page (ADR-0008). If someone authorizes a URL with another person's
  /// management key hash and an app intercepts the tweetbox-worker callback, the other person could add a
  /// route (#51, risk accepted by the owner). Requires a matching management key header for dm_preview to
  /// prevent that same consent from exposing DM key material.
  private func start() async throws -> Response {
    if isLimited { return refuse(429, "Too Many Requests", "rate_limited") }
    // Invalid parameters often indicate incompatible app and Worker versions, e.g. an unknown event
    // type.
    guard let parameters = Parameters(url.query) else { return refuse(400, "Bad Request", "invalid_request") }
    // The actual user ID is verified after login. This early check keeps disallowed X accounts off the
    // owner's consent screen. The response difference reveals which IDs are allowed.
    guard config.setup.allowed.contains(parameters.recipient) else {
      return Self.toApp(state: parameters.appState, "error", "not_allowed")
    }
    // ASWebAuthenticationSession includes the management key header on the first browser request.
    // Anyone can build a /connect URL, but only an app with the key can supply this header.
    let presented = request.headers[.managementKey] ?? ""
    var holdsGrant = parameters.wantsDMPreview && presented.isToken("tpm_")
    if holdsGrant { holdsGrant = try await sha256Hex(presented) == parameters.managementHash }
    let state = try random(), verifier = try random(), browser = try random()
    let redirectURI = "\(url.origin)/oauth/callback"
    let requested = (scopes(for: parameters.types) + (try await store.authorizationScopes(parameters.recipient))).unique
    try await store.beginLogin([
      "oauthScopes": JSON(requested),
      "state": .string(state),
      "verifier": .string(verifier),
      "browserHash": .string(try await sha256Hex(browser)),
      "managementHash": .string(parameters.managementHash),
      "appState": .string(parameters.appState),
      "recipient": .string(parameters.recipient),
      "eventTypes": JSON(parameters.types),
      "redirectURI": .string(redirectURI),
      "expires": JSON(JavaScript.now() + Self.loginLifetime),
      "dmPreview": holdsGrant ? true : nil,
    ])
    let location = try await authorizeURL(
      clientID: config.setup.clientID, redirectURI: redirectURI, scopes: requested, state: state, verifier: verifier)
    return .redirect(
      location, cookies: [setCookie(Self.browserCookie, browser, seconds: Int(Self.loginLifetime / 1000))])
  }

  // MARK: Finish

  private func finish() async throws -> Response {
    // Only redirect to the app after verifying the initiating browser. Use 429 for text pages too when
    // rate-limited.
    func reject(_ message: String) -> Response {
      isLimited ? .text("Too Many Requests", 429, .privatePage) : .text(message, 400, .privatePage)
    }
    let state = url.query.first("state") ?? ""
    guard isRandom(state) else { return reject("Bad Request") }
    // Read the login even when rate-limited so we can redirect to the initiating app. Skip requests to
    // X.
    guard let taken = try await store.takeLogin(state) else { return reject("Start again from Tweetbox.") }
    let result: Result<Response, any Error>
    do {
      // Reject callbacks from other browsers (RFC 6749 section 10.12). Following another person's login
      // URL and granting consent must create neither subscriptions nor a code. Skip the app redirect and
      // only report expiry after this check.
      if let browser = request.randomCookie(Self.browserCookie),
        try await sha256Hex(browser) == taken.login["browserHash"]?.string
      {
        result = .success(await complete(state, taken.login, isExpired: taken.isExpired))
      } else {
        result = .success(reject("Start again from Tweetbox."))
      }
    } catch {
      result = .failure(error)
    }
    // Consume the login and clear the in-progress marker so cleanup can delete subscriptions. A valid
    // pairing code protects subscriptions once issued.
    try? await store.finishLogin(state)
    return try result.get()
  }

  private func complete(_ state: String, _ login: JSON, isExpired: Bool) async -> Response {
    let appState = login["appState"]?.string ?? ""
    func fail(_ error: String) -> Response { Self.toApp(state: appState, "error", error) }
    if isExpired { return fail("expired") }
    let query = url.query
    guard query.first("error") == nil, let code = query.first("code"), (1...512).contains(code.length) else {
      return fail("denied")
    }
    // X authorization codes expire quickly and work only once. End this attempt and ask the user to
    // start over.
    if isLimited { return fail("rate_limited") }
    do {
      return Self.toApp(state: appState, "code", try await connect(code, state, login))
    } catch let failure as Failure {
      return fail(failure.rawValue)
    } catch {
      return fail("unavailable")
    }
  }

  private enum Failure: String, Error {
    case expired, unavailable, busy
    case wrongAccount = "wrong_account"
    case subscriptionFailed = "subscription_failed"
  }

  /// Returns a pairing code.
  private func connect(_ code: String, _ state: String, _ login: JSON) async throws -> String {
    guard let requested = login["oauthScopes"]?.strings, !requested.isEmpty else { throw Failure.expired }
    guard let recipient = login["recipient"]?.string, let managementHash = login["managementHash"]?.string,
      let types = NotificationType.list(login["eventTypes"]),
      let identity = await Identity.exchange(
        code: code, redirectURI: login["redirectURI"]?.string ?? "", verifier: login["verifier"]?.string ?? "",
        scopes: requested, config.setup, deps),
      let refreshToken = identity.refreshToken, let expiresAt = identity.expiresAt
    else { throw Failure.unavailable }
    // Reject a login under a different X account to prevent misdirected notifications.
    guard identity.userID == recipient, config.setup.allowed.contains(recipient) else { throw Failure.wrongAccount }
    // Only mark a connection in progress after identity verification. Otherwise anyone could block
    // cleanup by opening the callback. Ask the user to retry if cleanup or another connection is already
    // in progress for this account.
    guard try await store.startProcessing(state, until: JavaScript.now() + Self.processingLease) else {
      throw Failure.busy
    }
    let grant: JSON = [
      "refreshToken": .string(refreshToken),
      "expiresAt": JSON(expiresAt),
      "scopes": JSON(identity.scopes),
    ]
    guard try await store.saveAuthorization(recipient, grant) else { throw Failure.unavailable }
    let store = store
    let subscriptions = Subscriptions(store: store, recipient: recipient, bearer: config.setup.bearer, deps: deps)
    let attempt = Subscriptions.Attempt(
      types: types, webhookID: config.webhookID, userToken: identity.accessToken, workerID: try await store.workerID(),
      id: String(try await sha256Hex(state).prefix(16)), deadline: JavaScript.now() + Self.processingLease - 60_000,
      extendLease: { try await store.extendProcessing(state, until: $0) })
    guard await subscriptions.ensure(attempt) else { throw Failure.subscriptionFailed }
    guard
      let issued = try await store.issuePairingCode(recipient: recipient, managementHash: managementHash, types: types)
    else { throw Failure.busy }
    // If the user requested DM previews and the grant includes all required scopes, briefly retain the
    // read token for setup. Pairing has already succeeded if storage fails, so the app can fall back to
    // browser login.
    if login["dmPreview"] == true, dmPreviewScopes.allSatisfy(scopes(for: types).contains) {
      let codeHash = try await sha256Hex(issued)
      try? await store.holdDMPreviewGrant(
        managementHash: managementHash, recipient: recipient,
        [
          "accessToken": .string(identity.accessToken),
          "userID": .string(identity.userID),
          "expires": JSON(JavaScript.now() + PairingStore.dmPreviewGrantLifetime),
          "codeHash": .string(codeHash),
        ])
    }
    return issued
  }
}

extension HTTPField.Name {
  static let managementKey = Self("X-Tweetbox-Management-Key")!
}

extension PairingClient {
  /// Nil while the account is being cleaned up or too many codes are pending.
  package func issuePairingCode(
    recipient: String, managementHash: String, types: [NotificationType]
  ) async throws -> String? {
    let code = "tpc_\(try random())"
    let issued = try await issue([
      "recipient": .string(recipient),
      "managementHash": .string(managementHash),
      "eventTypes": JSON(types),
      "hash": .string(try await sha256Hex(code)),
      "proofKey": .string(try await sha256Hex("tweetbox-pairing-proof-key-v1\n\(code)")),
      "expires": JSON(JavaScript.now() + 10 * 60_000),
    ])
    return issued ? code : nil
  }
}
