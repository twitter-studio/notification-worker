import CloudflareWorkers

/// Lets the app fetch its user's DM keys once, encrypted for that device (ADR-0009).
struct DMPreviewSetup {
  private static let callback = "tweetbox-worker://dm-preview"
  private static let browserCookie = "__Host-tweetbox-dm-preview"
  private static let clearCookie = setCookie(browserCookie, "", seconds: 0)
  private static let api = "/v1/pairing/dm-preview/"

  private let request: Request
  private let url: WebURL
  private let config: ConnectConfig
  private let store: PairingClient
  private let deps: Deps
  private let isLimited: Bool

  private static func reply(_ status: Int) -> Response { .empty(status, .privatePage) }

  static func handle(_ request: Request, _ settings: Settings, _ deps: Deps) async throws -> Response {
    let store = PairingClient(settings)
    guard let config = try await ConnectConfig(settings, store), let store, let url = WebURL(request.url) else {
      return reply(404)
    }
    let isLimited = try await !config.setup.limiter.allows("dm-preview:\(request.source)")
    let setup = DMPreviewSetup(
      request: request, url: url, config: config, store: store, deps: deps, isLimited: isLimited)
    if let action = url.path.after(api) { return try await setup.handleAPI(action) }
    return try await url.path == "/oauth/callback" ? setup.finishLogin() : setup.startLogin()
  }

  // MARK: Browser

  /// The page for a login that cannot be matched to an app. Closing a blank browser page would look like a
  /// user cancellation (#84).
  private func explain(_ status: Int) -> Response {
    isLimited
      ? .text("Too many attempts. Wait a minute, then try again from Tweetbox.", 429, .privatePage)
      : .text("This setup has already started or expired. Try again from Tweetbox.", status, .privatePage)
  }

  private static func toApp(_ session: JSON, error: String? = nil, cookies: [String] = [clearCookie]) -> Response {
    let state = session["appState"]?.string ?? ""
    let query = [("state", state)] + (error.map { [("error", $0)] } ?? [])
    return .redirect("\(callback)?\(FormEncoding.encode(query))", cookies: cookies)
  }

  /// Rejects malformed states before reading the Durable Object to limit calls even within the rate
  /// limit.
  private func session(_ kind: String) async throws -> JSON? {
    guard let state = url.query.first("state"), state.isToken("dmp_"),
      let session = try await store.readDMPreview(state), session["kind"]?.string == kind
    else { return nil }
    return session
  }

  /// GET /dm-preview redirects to X without a confirmation page (ADR-0008). Only /start authenticated with
  /// the management key can create the request.
  private func startLogin() async throws -> Response {
    guard url.path == "/dm-preview", request.method == .get else { return Self.reply(404) }
    guard let session = try await session("prepared"), let state = session["state"]?.string,
      config.setup.allowed.contains(session["recipient"]?.string ?? "")
    else { return explain(410) }
    if isLimited { return Self.toApp(session, error: "rate_limited", cookies: []) }
    let browser = try random(), verifier = try random()
    let redirectURI = "\(url.origin)/oauth/callback"
    let started = try await store.startDMPreview(
      state,
      [
        "verifier": .string(verifier),
        "browserHash": .string(try await sha256Hex(browser)),
        "redirectURI": .string(redirectURI),
      ])
    guard started else { return Self.reply(410) }
    let location = try await authorizeURL(
      clientID: config.setup.clientID, redirectURI: redirectURI, scopes: dmPreviewScopes, state: state,
      verifier: verifier)
    return .redirect(location, cookies: [setCookie(Self.browserCookie, browser, seconds: 600)])
  }

  private func finishLogin() async throws -> Response {
    guard request.method == .get else { return Self.reply(405) }
    guard let session = try await session("authorizing"), let state = session["state"]?.string,
      let browser = request.randomCookie(Self.browserCookie),
      try await sha256Hex(browser) == session["browserHash"]?.string
    else { return explain(400) }
    let query = url.query
    guard query.first("error") == nil, let code = query.first("code"), (1...512).contains(code.length) else {
      // As in the connection flow, report user denial first even when rate-limited. Avoid writes while
      // limited. Requests expire in ten minutes or when the same route starts again.
      if !isLimited, let pending = PairingClient.PreviewRequest(session) { _ = try await store.takeDMPreview(pending) }
      return Self.toApp(session, error: "denied")
    }
    // Authorization codes expire quickly and work only once. Restart in the app if the callback cannot be
    // reused.
    if isLimited { return Self.toApp(session, error: "rate_limited") }
    guard try await store.authorizeDMPreview(state, code: code) else { return Self.reply(410) }
    return Self.toApp(session)
  }

  // MARK: App

  private struct Parameters {
    let request: PairingClient.PreviewRequest
    /// Reuses the connection login grant without opening a browser. If the grant is unavailable, 410 tells
    /// the app to fall back to browser login (ADR-0009, 2026-11-12).
    let usesConnectLogin: Bool
    let key: String?

    init?(_ json: JSON, managementHash: String, isFinish: Bool) {
      let extra = isFinish ? "key" : "use_connect_login"
      let key = json["key"]?.string
      guard json.hasOnly(["route_id", "request_id", "app_state", extra]), let routeID = json.routeID,
        let requestID = json["request_id"]?.string, requestID.isUUID, let appState = json["app_state"]?.string,
        isRandom(appState), json["use_connect_login"] == nil || json["use_connect_login"] == true
      else { return nil }
      if isFinish { guard let key, key.utf8.last == UInt8(ascii: "="), key.dropLast().matches(43...43, isBase64) else { return nil } }
      request = PairingClient.PreviewRequest(
        routeID: routeID, managementHash: managementHash, requestID: requestID, appState: appState)
      usesConnectLogin = json["use_connect_login"] == true
      self.key = key
    }
  }

  private func handleAPI(_ action: String) async throws -> Response {
    // The app handles 429 without a page.
    if isLimited { return Self.reply(429) }
    guard ["start", "finish", "cancel"].contains(action) else { return Self.reply(404) }
    guard request.method == .post else { return Self.reply(405) }
    guard let token = request.headers[.authorization]?.after("Bearer "), token.isToken("tpm_") else {
      return Self.reply(401)
    }
    guard let json = JSON.parse(utf8: request.body) else { return Self.reply(400) }
    let managementHash = try await sha256Hex(token)
    guard let parameters = Parameters(json, managementHash: managementHash, isFinish: action == "finish") else {
      return Self.reply(422)
    }
    let pending = parameters.request
    guard let recipient = try await store.dmPreviewRecipient(pending.routeID, managementHash: managementHash),
      config.setup.allowed.contains(recipient)
    else { return Self.reply(404) }
    switch action {
    case "start": return try await start(parameters, recipient)
    case "cancel":
      _ = try await store.takeDMPreview(pending)
      _ = try await store.takeDMPreviewGrant(pending)
      return Self.reply(204)
    default: return try await finish(pending, key: parameters.key ?? "", recipient)
    }
  }

  private func start(_ parameters: Parameters, _ recipient: String) async throws -> Response {
    let pending = parameters.request
    if parameters.usesConnectLogin {
      // Skip the once-per-30-seconds limit so the app can start browser login immediately if the grant is
      // missing.
      return try await store.claimDMPreviewGrant(pending, recipient: recipient)
        ? .json(["authorized": true], 201, .privatePage) : Self.reply(410)
    }
    let state = "dmp_\(try random())"
    let created = try await store.beginDMPreview([
      "state": .string(state),
      "kind": "prepared",
      "routeID": .string(pending.routeID),
      "managementHash": .string(pending.managementHash),
      "recipient": .string(recipient),
      "requestID": .string(pending.requestID),
      "appState": .string(pending.appState),
      "expires": JSON(JavaScript.now() + 600_000),
    ])
    guard created else { return Self.reply(429) }
    return .json(["url": "\(url.origin)/dm-preview?state=\(state)"], 201, .privatePage)
  }

  private func finish(
    _ pending: PairingClient.PreviewRequest, key: String, _ recipient: String
  ) async throws -> Response {
    // Reuse the token for a request started with a connection login grant. Pairing already verified the
    // user's identity.
    let user: (token: String, id: String)?
    if let grant = try await store.takeDMPreviewGrant(pending) {
      user = grant["accessToken"]?.string.map { ($0, grant["userID"]?.string ?? "") }
    } else {
      guard let session = try await store.takeDMPreview(pending), session["kind"] == "authorized",
        let code = session["code"]?.string
      else { return Self.reply(410) }
      let identity = await Identity.exchange(
        code: code, redirectURI: session["redirectURI"]?.string ?? "", verifier: session["verifier"]?.string ?? "",
        scopes: dmPreviewScopes, config.setup, deps)
      user = identity.map { ($0.accessToken, $0.userID) }
    }
    guard let user, user.id == recipient else { return Self.reply(403) }
    do {
      return try await sealedMaterial(pending, key: key, recipient, token: user.token)
    } catch {
      // Identify the failure stage even for 503s outside key collection (Durable Object calls or
      // encryption).
      Self.log("failed", ["stage": "unexpected", "problem": .string(errorName(error))])
      return Self.reply(503)
    }
  }

  /// Logs one outcome line with failure stages and skipped items. Omits values, IDs, tokens, and message
  /// bodies (#71).
  private static func log(_ outcome: String, _ fields: JSON = [:]) {
    let event: JSON = ["event": "dm_preview_setup", "outcome": .string(outcome)]
    Log.text(outcome == "prepared" ? .info : .error, .object(event.object!.merging(fields.object ?? JSONObject())))
  }

  private func sealedMaterial(
    _ pending: PairingClient.PreviewRequest, key: String, _ recipient: String, token: String
  ) async throws -> Response {
    func isGone(_ summary: JSON) async throws -> Bool {
      if try await store.dmPreviewRecipient(pending.routeID, managementHash: pending.managementHash) != nil {
        return false
      }
      Self.log("route_gone", summary)
      return true
    }
    if try await isGone([:]) { return Self.reply(410) }
    let collector = KeyMaterialCollector(owner: recipient, token: token, deps: deps)
    let material, summary: JSON
    do {
      (material, summary) = try await collector.collect()
    } catch let failure as SetupFailure {
      Self.log("failed", failure.fields)
      return Self.reply(503)
    }
    if try await isGone(summary) { return Self.reply(410) }
    let plaintext = Array(material.text.utf8)
    guard plaintext.count <= KeyMaterialCollector.materialLimit else {
      Self.log("too_large", summary)
      return Self.reply(413)
    }
    let sealed = try await DMPreview.seal(
      plaintext, key: key,
      authenticating:
        "twitter-studio/x-chat-setup/v1\n\(recipient)\n\(pending.routeID)\n\(pending.requestID.lowercased())")
    if try await isGone(summary) { return Self.reply(410) }
    Self.log("prepared", summary)
    return Response(
      status: .ok, headers: .privatePage.adding(.contentType, "application/octet-stream"), body: sealed)
  }
}

extension PairingClient.PreviewRequest {
  fileprivate init?(_ session: JSON) {
    guard let routeID = session["routeID"]?.string, let managementHash = session["managementHash"]?.string,
      let requestID = session["requestID"]?.string, let appState = session["appState"]?.string
    else { return nil }
    self.init(routeID: routeID, managementHash: managementHash, requestID: requestID, appState: appState)
  }
}
