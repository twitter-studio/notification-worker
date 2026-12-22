import CloudflareWorkers

/// At /setup, the owner logs in with X to register this Worker's webhook on their X app, have X verify
/// it, and see its status (ADR-0008, step 4). Setup is restricted to ALLOWED_X_USER_IDS.
struct Setup {
  /// The browser that started login must send this cookie on the cross-site redirect from X, so use Lax.
  private static let browserCookie = "__Host-tweetbox-setup"
  /// Matched against the login form's confirmation value.
  private static let confirmCookie = "__Host-tweetbox-setup-confirm"
  private static let clearBrowser = setCookie(browserCookie, "", seconds: 0)
  /// Only the scopes needed to identify the user (`GET /2/users/me`). Setup creates no subscriptions.
  private static let scopes = ["tweet.read", "users.read"]
  private static let lifetimeSeconds = 600

  let request: Request
  let url: WebURL
  let config: SetupConfig
  let store: PairingClient

  private init?(_ request: Request, _ settings: Settings) {
    guard let config = SetupConfig(settings), let store = PairingClient(settings), let url = WebURL(request.url) else {
      return nil
    }
    self.request = request
    self.url = url
    self.config = config
    self.store = store
  }

  private func page(
    _ status: Int, _ message: SetupMessage, _ details: SetupDetails = SetupDetails(), cookies: [String] = []
  ) -> Response {
    let headers: HTTPFields = [
      .cacheControl: "no-store",
      // no-referrer would give the form POST a "null" Origin. same-origin still suppresses the Referer
      // when redirecting to X.
      .referrerPolicy: "same-origin",
      .contentType: "text/html; charset=utf-8",
      // Block framing to prevent clickjacking. Some browsers would also apply form-action to the 303
      // redirect to x.com.
      .contentSecurityPolicy:
        "default-src 'none'; style-src 'unsafe-inline'; frame-ancestors 'none'; base-uri 'none'",
      .frameOptions: "DENY",
    ]
    return Response(
      status: .init(code: status), headers: headers.cookies(cookies),
      body: Array(setupPage(message, host: url.host, details).utf8))
  }

  static func handle(_ request: Request, _ settings: Settings) async throws -> Response {
    guard let setup = Setup(request, settings) else { return .text("Not Found", 404, .noStore) }
    switch request.method {
    case .get:
      // Defer login and storage writes until the user submits the form. Set only its confirmation cookie.
      let nonce = try random()
      return setup.page(
        200, .start, SetupDetails(confirm: nonce),
        cookies: [setCookie(confirmCookie, nonce, sameSite: "Strict", seconds: lifetimeSeconds)])
    case .post: return try await setup.start()
    default: return .text("Method Not Allowed", 405, .noStore)
    }
  }

  /// POST /setup starts login at X. The confirmation value and Strict cookie block cross-site
  /// submissions.
  private func start() async throws -> Response {
    let formType = "application/x-www-form-urlencoded"
    let contentType = (request.headers[.contentType] ?? "").lowercased()
    guard let rest = contentType.after(formType), rest.utf8.first.map(isWord) != true else {
      return page(403, .restart)
    }
    if let origin = request.headers[.origin], origin != "null", origin != url.origin { return page(403, .restart) }
    let form = Query(String(decoding: request.body.withoutByteOrderMark, as: UTF8.self))
    guard let nonce = request.randomCookie(Self.confirmCookie), form.all("confirm") == [nonce] else {
      return page(403, .restart)
    }
    // Rate-limit this unauthenticated endpoint by source before starting login or writing to storage.
    guard try await config.limiter.allows("setup:\(request.source)") else { return page(429, .rateLimited) }
    let state = try random(), verifier = try random(), browser = try random()
    let redirectURI = "\(url.origin)/oauth/callback"
    try await store.beginSetup([
      "state": .string(state),
      "verifier": .string(verifier),
      "browserHash": .string(try await sha256Hex(browser)),
      "redirectURI": .string(redirectURI),
      "expires": JSON(JavaScript.now() + Int64(Self.lifetimeSeconds) * 1000),
    ])
    let location = try await authorizeURL(
      clientID: config.clientID, redirectURI: redirectURI, scopes: Self.scopes, state: state, verifier: verifier)
    return .empty(
      303,
      .privatePage.adding(.location, location).cookies([
        setCookie(Self.browserCookie, browser, seconds: Self.lifetimeSeconds),
        setCookie(Self.confirmCookie, "", sameSite: "Strict", seconds: 0),
      ]))
  }

  /// Shares GET /oauth/callback to register only one callback URL with the X app. Completes setup if the
  /// state belongs to /setup, otherwise handles a connection login. Consumes setup logins even without a
  /// cookie so an authorization code returned to a different browser cannot complete setup later.
  static func handleCallback(_ request: Request, _ settings: Settings, _ deps: Deps) async throws -> Response {
    guard let setup = Setup(request, settings), request.method == .get, let state = setup.url.query.first("state"),
      isRandom(state), let taken = try await setup.store.takeSetup(state)
    else { return try await Connect.handle(request, settings, deps) }
    guard let browser = request.randomCookie(browserCookie),
      try await sha256Hex(browser) == taken.login["browserHash"]?.string
    else {
      // A callback for another person's login must leave this browser's own login cookie intact.
      return setup.page(400, .restart)
    }
    do {
      return try await setup.finish(
        taken.login, isExpired: taken.isExpired, configured: settings["X_WEBHOOK_ID"] ?? "", deps)
    } catch {
      return setup.page(503, .unavailable, cookies: [clearBrowser])
    }
  }

  /// An explicit X_WEBHOOK_ID (`configured`) takes precedence for connections (see ConnectConfig).
  private func finish(_ login: JSON, isExpired: Bool, configured: String, _ deps: Deps) async throws -> Response {
    func done(_ status: Int, _ message: SetupMessage, _ details: SetupDetails? = nil) -> Response {
      page(status, message, details ?? SetupDetails(), cookies: [Self.clearBrowser])
    }
    if isExpired { return done(400, .expired) }
    let query = url.query
    guard query.first("error") == nil, let code = query.first("code"), (1...512).contains(code.length) else {
      return done(400, .denied)
    }
    guard try await config.limiter.allows("setup:\(request.source)") else { return done(429, .rateLimited) }
    let identity = await Identity.exchange(
      code: code, redirectURI: login["redirectURI"]?.string ?? "", verifier: login["verifier"]?.string ?? "",
      scopes: Self.scopes, config, deps)
    guard let identity else { return done(503, .unavailable) }
    guard config.allowed.contains(identity.userID) else { return done(403, .notAllowed) }

    let webhookURL = "\(url.origin)/webhooks/x"
    let prepared = await WebhookAPI(bearer: config.bearer, deps: deps).prepare(webhookURL)
    switch prepared {
    case .unavailable: return done(503, .unavailable)
    case .failed(let reason, let others):
      // Show other webhook URLs only when the user needs to pick one to delete (limit reached or
      // duplicate URL).
      let showsOthers = reason == .limit || reason == .duplicate
      return done(502, reason, SetupDetails(others: showsOthers ? others : []))
    case .ready(let id, let isValid, let isCreated):
      // A subscription on an unverified webhook could incur charges without delivering events. Store only
      // verified webhook IDs. If verification fails for an already saved ID, clear it to block
      // connections until verification succeeds.
      if isValid { try await store.saveWebhookID(id) } else { try await store.forgetWebhookID(id) }
      let relation: SetupDetails.Registered.Configured =
        configured.isEmpty ? .none : !isWebhookID(configured) ? .invalid : configured == id ? .same : .different
      let message: SetupMessage = !isValid ? .notValid : relation == .invalid ? .readyBlocked : .ready
      return done(
        isValid ? 200 : 502, message,
        SetupDetails(webhook: .init(url: webhookURL, id: id, isCreated: isCreated, configured: relation)))
    }
  }
}

private struct WebhookAPI {
  enum Prepared {
    case ready(id: String, isValid: Bool, isCreated: Bool)
    case failed(SetupMessage, others: [Webhook])
    case unavailable
  }

  let bearer: String
  let deps: Deps

  private func call(_ method: HTTPRequest.Method, _ path: String, _ body: JSON? = nil) async -> Response? {
    guard let request = try? Request.x(path, method: method, bearer: bearer, body: body) else { return nil }
    return try? await deps.fetch(request, .seconds(10))
  }

  /// Compares normalized URLs in case X stored a normalized version.
  private static func isSame(_ a: String, _ b: String) -> Bool {
    guard let a = WebURL(a), let b = WebURL(b) else { return false }
    return a.href == b.href
  }

  /// Uses the app-only bearer token to find this Worker's webhook. Registers it if absent, otherwise
  /// requests another CRC check. X documents neither error statuses nor body formats, so check only for
  /// error names such as `WebhookLimitExceeded`.
  func prepare(_ url: String) async -> Prepared {
    guard let listed = await call(.get, "/2/webhooks?webhook_config.fields=id,url,valid"), listed.status == .ok,
      let list = listed.json(), list.object != nil, list["data"] == nil || list["data"]?.array != nil
    else { return .unavailable }
    let items = list["data"]?.array ?? []
    let webhooks = items.compactMap { Webhook($0) }
    guard items.count <= 100, webhooks.count == items.count else { return .unavailable }
    if let found = webhooks.first(where: { Self.isSame($0.url, url) }) { return await verify(found.id) }

    guard let created = await call(.post, "/2/webhooks", ["url": .string(url)]) else { return .unavailable }
    if created.status == .ok || created.status == .created {
      // Only store a webhook if its URL matches the one we submitted.
      guard let webhook = Webhook(created.json()?["data"]), let isValid = webhook.isValid,
        Self.isSame(webhook.url, url)
      else { return .unavailable }
      return .ready(id: webhook.id, isValid: isValid, isCreated: true)
    }
    // Read the response only to identify X error names. Never display or log it.
    let text = created.json()?.text ?? ""
    let reasons: [(String, SetupMessage)] = [
      ("WebhookLimitExceeded", .limit),
      ("CrcValidationFailed", .crcFailed),
      ("UrlValidationFailed", .urlRejected),
      ("DuplicateUrlFailed", .duplicate),
    ]
    return .failed(reasons.first { text.hasText($0.0) }?.1 ?? .createFailed, others: webhooks)
  }

  private func verify(_ id: String) async -> Prepared {
    guard let checked = await call(.put, "/2/webhooks/\(id)") else { return .unavailable }
    if checked.status == .ok {
      guard let isValid = checked.json()?["data"]?["valid"]?.bool else { return .unavailable }
      return .ready(id: id, isValid: isValid, isCreated: false)
    }
    // Report verification failure only when confirmed. For 429, 5xx, or deletion after listing, the
    // outcome is unknown. Ask the user to retry from a fresh list.
    return checked.json()?.text.hasText("CrcValidationFailed") == true
      ? .ready(id: id, isValid: false, isCreated: false) : .unavailable
  }
}

extension HTTPField.Name {
  static let frameOptions = Self("X-Frame-Options")!
}
