package import CloudflareWorkers
import WebCrypto

private let minute: Int64 = 60_000

/// Pairing state: routes, codes, logins, and subscription records.
///
/// Records stay JSON values rather than Swift types. Data written by earlier versions, including fields
/// this version does not know, then survives every update.
package final class PairingStore: DurableObject {
  package enum Method: String {
    case issue, reserveCode, registerRoute, list, disconnect, updateRoute, reserveTest, targets
    case beginLogin, takeLogin, startProcessing, extendProcessing, finishLogin, beginSetup, takeSetup
    case webhookID, saveWebhookID, forgetWebhookID
    case authorizationScopes, saveAuthorization, refreshAuthorizations, workerID
    case recordSubscriptions, adoptSubscriptions, markUnsure, forgetSubscriptions
    case beginRelease, endRelease, cleanupCandidates
    case dmPreviewRoute, beginDMPreview, readDMPreview, startDMPreview, authorizeDMPreview, takeDMPreview
    case holdDMPreviewGrant, claimDMPreviewGrant, takeDMPreviewGrant
  }

  private let storage: DurableObjectStorage
  private let settings: Settings

  /// X read tokens from connection logins, for DM preview setup. Kept in memory only (ADR-0009). If the
  /// Durable Object is replaced, the app falls back to browser login. In insertion order.
  package var dmPreviewGrants: [(key: String, grant: JSON)] = []

  package init(storage: DurableObjectStorage, env: Env) {
    self.storage = storage
    settings = Settings(env)
  }

  package func fetch(_ request: Request) async throws -> Response {
    guard let method = Method(rawValue: String(request.path.dropFirst())),
      let arguments = JSON.parse(utf8: request.body)?.array
    else { return .empty(404) }
    let value = try await UncaughtError.hidingDetails { try await call(method, Arguments(values: arguments)) }
    return .json(["value": value])
  }

  package func alarm() async throws {
    try await UncaughtError.hidingDetails {
      try save(dmPreviews(), "dm_previews")
      try await armCleanup()
    }
  }

  private struct Arguments {
    let values: [JSON]

    subscript(index: Int) -> JSON { index < values.count ? values[index] : .null }

    func string(_ index: Int) throws -> String {
      guard let value = self[index].string else { throw WorkersError.unexpectedValue("argument \(index)") }
      return value
    }

    func integer(_ index: Int) throws -> Int64 {
      guard let value = self[index].integer else { throw WorkersError.unexpectedValue("argument \(index)") }
      return value
    }

    func strings(_ index: Int) throws -> [String] {
      guard let value = self[index].strings else { throw WorkersError.unexpectedValue("argument \(index)") }
      return value
    }
  }

  private func call(_ method: Method, _ a: Arguments) async throws -> JSON? {
    switch method {
    case .issue: return .bool(try issue(a[0]))
    case .reserveCode:
      return try reserveCode(a.string(0), recipient: a.string(1), Reservation(a.string(2), a.string(3))).map(JSON.string)
    case .registerRoute: return .string(try registerRoute(a.string(0), a[1]))
    case .list: return .array(try list())
    case .disconnect: return try disconnect(a.string(0), managementHash: a[1].string).map(JSON.string)
    case .updateRoute: return try updateRoute(a.string(0), a.string(1), a[2])
    case .reserveTest: return try reserveTest(a.string(0), a.string(1))
    case .targets: return .array(try targets())
    case .beginLogin: try beginLogin(a[0])
    case .takeLogin: return try takeLogin(a.string(0))
    case .startProcessing: return .bool(try startProcessing(a.string(0), until: a.integer(1)))
    case .extendProcessing: return .bool(try extendProcessing(a.string(0), until: a.integer(1)))
    case .finishLogin: try finishLogin(a.string(0))
    case .beginSetup: try beginSetup(a[0])
    case .takeSetup: return try takeSetup(a.string(0))
    case .webhookID: return try read("webhook_id")
    case .saveWebhookID: try save(.string(a.string(0)), "webhook_id")
    case .forgetWebhookID: try forgetWebhookID(a.string(0))
    case .authorizationScopes: return JSON(try authorizationScopes(a.string(0)))
    case .saveAuthorization: return .bool(try saveAuthorization(a.string(0), a[1]))
    case .refreshAuthorizations: try await refreshAuthorizations()
    case .workerID: return .string(try workerID())
    case .recordSubscriptions: try recordSubscriptions(a.string(0), a.strings(1))
    case .adoptSubscriptions:
      return try adoptSubscriptions(a.string(0), a.strings(1), listedAt: a.integer(2)).map { JSON($0) }
    case .markUnsure: try markUnsure(a.string(0))
    case .forgetSubscriptions: try forgetSubscriptions(a.string(0), a.strings(1))
    case .beginRelease: return try beginRelease(a.string(0), until: a.integer(1))
    case .endRelease: try endRelease(a.string(0), failed: a[1]["failed"] == true, retryAt: a[1]["retryAt"]?.integer)
    case .cleanupCandidates: return JSON(try cleanupCandidates())
    case .dmPreviewRoute: return try dmPreviewRecipient(a.string(0), a.string(1)).map { ["recipient": .string($0)] }
    case .beginDMPreview:
      let started = try beginDMPreview(a[0])
      if started { try await armCleanup() }
      return .bool(started)
    case .readDMPreview:
      let state = try a.string(0)
      return try dmPreviews().first { $0["state"]?.string == state }
    case .startDMPreview: return .bool(try startDMPreview(a.string(0), a[1]))
    case .authorizeDMPreview:
      let authorized = try authorizeDMPreview(a.string(0), code: a.string(1))
      if authorized { try await armCleanup() }
      return .bool(authorized)
    case .takeDMPreview: return try takeDMPreview(a.string(0), a.string(1), a.string(2), a.string(3))
    case .holdDMPreviewGrant:
      if holdDMPreviewGrant(try a.string(0), try a.string(1), a[2]) { try await armCleanup() }
    case .claimDMPreviewGrant: return .bool(try claimDMPreviewGrant(a[0]))
    case .takeDMPreviewGrant: return takeDMPreviewGrant(try (0..<4).map(a.string))
    }
    return nil
  }

  // MARK: Storage

  private func read(_ key: String) throws -> JSON? { try storage.json(key).map { try JSON.parse($0) } }

  private func save(_ value: JSON, _ key: String) throws { try storage.putJSON(key, value.text) }

  private func save(_ values: [JSON], _ key: String) throws { try save(.array(values), key) }

  private func records(_ key: String) throws -> [JSON] { try read(key)?.array ?? [] }

  /// A map keyed by account.
  private func accounts(_ key: String) throws -> JSONObject { try read(key)?.object ?? JSONObject() }

  private func save(_ accounts: JSONObject, _ key: String) throws { try save(.object(accounts), key) }

  private struct Pairing {
    /// Codes without a management key predate app-side PKCE and must never be redeemed.
    var codes: [JSON]
    var routes: [JSON]

    func hasRoute(for recipient: String) -> Bool { routes.contains { $0["recipient"]?.string == recipient } }

    func route(_ routeID: String, _ managementHash: String) -> Int? {
      routes.firstIndex { $0["routeID"]?.string == routeID && $0["managementHash"]?.string == managementHash }
    }
  }

  private func pairing() throws -> Pairing {
    let state = try read("pairing")
    return Pairing(
      codes: (state?["codes"]?.array ?? []).filter { $0["managementHash"] != nil }, routes: state?["routes"]?.array ?? [])
  }

  private func save(_ pairing: Pairing) throws {
    try save(["codes": .array(pairing.codes), "routes": .array(pairing.routes)], "pairing")
  }

  // MARK: Codes and routes

  /// Limits login codes per account to the number of routes the account can pair.
  private static let codesPerAccount = 4

  private func issue(_ code: JSON) throws -> Bool {
    try storage.transaction {
      let now = JavaScript.now()
      let recipient = code["recipient"]?.string ?? ""
      // Block issuance during cleanup to avoid pairing a device that needs a subscription being
      // deleted. After issuance, isInUse protects subscriptions while the code is valid.
      guard try !isReleasing(recipient, now) else { return false }
      var state = try pairing()
      state.codes.removeAll {
        !$0.isAfter("expires", now)
          || ($0["recipient"]?.string == recipient && $0["managementHash"] == code["managementHash"])
      }
      // Evict oldest codes first so repeated X logins with changing management keys cannot fill the
      // global quota for one account.
      while state.codes.count(where: { $0["recipient"]?.string == recipient }) >= Self.codesPerAccount {
        state.codes.remove(at: state.codes.firstIndex { $0["recipient"]?.string == recipient }!)
      }
      guard state.codes.count < 8 else { return false }
      state.codes.append(code)
      try save(state)
      return true
    }
  }

  private struct Reservation {
    let routeID, managementHash: String

    init(_ routeID: String, _ managementHash: String) {
      self.routeID = routeID
      self.managementHash = managementHash
    }

    func matches(_ json: JSON) -> Bool {
      json["routeID"]?.string == routeID && json["managementHash"]?.string == managementHash
    }

    /// Only the initiating app's management key can redeem a code from X login (app-side PKCE).
    /// Leaking a code through a custom URL scheme or logs cannot add a route without the key.
    func canUse(_ code: JSON) -> Bool {
      code["managementHash"]?.string == managementHash && code["usedBy"].map(matches) ?? true
    }

    var json: JSON { ["routeID": .string(routeID), "managementHash": .string(managementHash)] }
  }

  private func reserveCode(_ hash: String, recipient: String, _ reservation: Reservation) throws -> String? {
    try storage.transaction {
      let now = JavaScript.now()
      var state = try pairing()
      guard
        let index = state.codes.firstIndex(where: {
          $0["hash"]?.string == hash && $0["recipient"]?.string == recipient && $0.isAfter("expires", now)
        }), case let code = state.codes[index], reservation.canUse(code)
      else { return nil }
      let proofKey = code["proofKey"]?.string
      let reservations = code["reservations"]?.array ?? []
      if let existing = reservations.first(where: reservation.matches) {
        return existing["cancelled"] == true ? nil : proofKey
      }
      guard reservations.count < 4 else { return nil }
      state.codes[index]["reservations"] = .array(reservations + [reservation.json])
      try save(state)
      return proofKey
    }
  }

  private func registerRoute(_ codeHash: String, _ route: JSON) throws -> String {
    try storage.transaction {
      let now = JavaScript.now()
      let recipient = route["recipient"]?.string ?? ""
      let reservation = Reservation(route["routeID"]?.string ?? "", route["managementHash"]?.string ?? "")
      var state = try pairing()
      guard
        let index = state.codes.firstIndex(where: {
          $0["hash"]?.string == codeHash && $0["recipient"]?.string == recipient && $0.isAfter("expires", now)
        }), case let code = state.codes[index], reservation.canUse(code),
        code["reservations"]?.array?.contains(where: { reservation.matches($0) && $0["cancelled"] != true }) == true
      else { return "invalid" }
      if let existing = state.routes.firstIndex(where: { $0["routeID"]?.string == reservation.routeID }) {
        guard ["managementHash", "recipient", "token"].allSatisfy({ state.routes[existing][$0] == route[$0] }) else {
          return "conflict"
        }
        // On reconnection via X login, match the selected types to the new subscriptions.
        state.routes[existing]["eventTypes"] = code["eventTypes"]
        state.routes[existing]["connectedAt"] = JSON(now)
        state.routes[existing]["pairedCode"] = .string(codeHash)
      } else {
        guard code["usedBy"] == nil else { return "invalid" }
        let sameRecipient = state.routes.filter { $0["recipient"]?.string == recipient }
        let accounts = Set(state.routes.compactMap { $0["recipient"]?.string } + [recipient])
        guard !sameRecipient.contains(where: { $0["token"] == route["token"] }), sameRecipient.count < 4,
          accounts.count <= 8
        else { return "conflict" }
        var added = route
        added["eventTypes"] = code["eventTypes"]
        added["connectedAt"] = JSON(now)
        // Bind the connection login grant to the route paired with this code.
        added["pairedCode"] = .string(codeHash)
        state.routes.append(added)
      }
      state.codes[index]["usedBy"] = reservation.json
      try save(state)
      return "connected"
    }
  }

  /// The device already holds its key, so report only whether one is set.
  private static func settings(_ route: JSON) -> JSON {
    ["event_types": route["eventTypes"], "dm_preview": .bool(route["dmPreviewKey"] != nil)]
  }

  private static func hasMetadata(_ route: JSON) -> Bool {
    guard let connectedAt = route["connectedAt"]?.integer else { return false }
    // The range of JavaScript dates.
    return connectedAt.magnitude <= 8_640_000_000_000_000 && NotificationType.list(route["eventTypes"]) != nil
  }

  /// Lists selected types and DM preview status so admins can remove devices receiving DMs. Includes
  /// the connection time so owners can spot routes added through unsolicited login links.
  private func list() throws -> [JSON] {
    try pairing().routes.map { route in
      guard Self.hasMetadata(route), let connectedAt = route["connectedAt"]?.integer else {
        throw WorkersError.unexpectedValue("route metadata")
      }
      let route: JSON = [
        "x_user_id": route["recipient"],
        "route_id": route["routeID"],
        "event_types": route["eventTypes"],
        "dm_preview": .bool(route["dmPreviewKey"] != nil),
        "connected_at": .string(JavaScript.isoString(connectedAt)),
      ]
      return route
    }
  }

  private func disconnect(_ routeID: String, managementHash: String?) throws -> String? {
    func matches(_ json: JSON) -> Bool {
      json["routeID"]?.string == routeID
        && (managementHash == nil || json["managementHash"]?.string == managementHash)
    }
    return try storage.transaction {
      var state = try pairing()
      let removed = state.routes.first(where: matches)
      state.routes.removeAll(where: matches)
      var isChanged = removed != nil
      for index in state.codes.indices {
        guard var reservations = state.codes[index]["reservations"]?.array else { continue }
        for item in reservations.indices where matches(reservations[item]) && reservations[item]["cancelled"] != true {
          reservations[item]["cancelled"] = true
          isChanged = true
        }
        state.codes[index]["reservations"] = .array(reservations)
      }
      if isChanged { try save(state) }
      guard let recipient = removed?["recipient"]?.string, !state.hasRoute(for: recipient) else { return nil }
      return recipient
    }
  }

  private func updateRoute(_ routeID: String, _ managementHash: String, _ changes: JSON) throws -> JSON {
    try storage.transaction {
      var state = try pairing()
      guard let index = state.route(routeID, managementHash), Self.hasMetadata(state.routes[index]) else {
        return ["kind": "missing"]
      }
      let others = state.routes.enumerated().filter { $0.offset != index }.map { $0.element }
      switch RouteChange(state.routes[index], others: others, changes, now: JavaScript.now()) {
      case .conflict: return ["kind": "conflict"]
      case .limited: return ["kind": "limited"]
      case .unchanged: break
      case .changed(let route):
        state.routes[index] = route
        try save(state)
      }
      let route = state.routes[index]
      var settings = Self.settings(route)
      if try accounts("x_authorizations")[route["recipient"]?.string ?? ""]?["reauthorizationRequired"] != nil {
        settings["reauthorization_required"] = true
      }
      return ["kind": "updated", "settings": settings]
    }
  }

  private func reserveTest(_ routeID: String, _ managementHash: String) throws -> JSON {
    try storage.transaction {
      let now = JavaScript.now()
      var state = try pairing()
      guard let index = state.route(routeID, managementHash), Self.hasMetadata(state.routes[index]) else {
        return ["kind": "missing"]
      }
      guard !state.routes[index].isAfter("nextTestAt", now) else { return ["kind": "limited"] }
      state.routes[index]["nextTestAt"] = JSON(now + minute)
      try save(state)
      return ["kind": "ready", "route": state.routes[index]]
    }
  }

  private func targets() throws -> [JSON] {
    let routes = try pairing().routes
    let keys = routes.compactMap { $0["dmPreviewKey"]?.string }
    return routes.filter(Self.hasMetadata).map { route in
      // A key shared by several routes makes device ownership ambiguous.
      let key = route["dmPreviewKey"]?.string.flatMap { key in keys.count { $0 == key } == 1 ? key : nil }
      return [
        "recipient": route["recipient"],
        "routeID": route["routeID"],
        "token": route["token"],
        "eventTypes": route["eventTypes"],
        "dmPreviewKey": key.map(JSON.string),
      ]
    }
  }

  // MARK: Logins

  /// Saves pending X login state and prunes expired entries. Anyone can initiate login, so evict oldest
  /// entries above the limits (three per account, 16 total). Rejecting new attempts would let others
  /// lock out the owner.
  private func beginLogin(_ login: JSON) throws {
    func isProcessing(_ login: JSON) -> Bool { login["processingUntil"] != nil }
    func isWaiting(_ login: JSON) -> Bool { !isProcessing(login) && login["used"] != true }
    try storage.transaction {
      let now = JavaScript.now()
      var logins = try records("logins").filter { $0.isAfter(isProcessing($0) ? "processingUntil" : "expires", now) }
      // Never evict processing logins. Evict callbacks awaiting identity verification only if no
      // pending logins remain. finishLogin normally clears them, but interrupted requests can linger
      // until expiry, so keep a global cap.
      let same = logins.indices.filter { isWaiting(logins[$0]) && logins[$0]["recipient"] == login["recipient"] }
      if same.count >= 3 { logins.remove(at: same[0]) }
      if logins.count >= 16,
        let oldest = logins.firstIndex(where: isWaiting) ?? logins.firstIndex(where: { !isProcessing($0) })
      {
        logins.remove(at: oldest)
      }
      try save(logins + [login], "logins")
    }
  }

  /// Marks the login consumed. Returns expired logins with a flag to let the app handle them. Avoids
  /// writes on misses from this public endpoint because delivery reads the same Durable Object.
  private func takeLogin(_ state: String) throws -> JSON {
    try storage.transaction {
      var logins = try records("logins")
      guard let index = logins.firstIndex(where: { $0["state"]?.string == state }), logins[index]["used"] != true else {
        return [:]
      }
      let login = logins[index]
      let isExpired = !login.isAfter("expires", JavaScript.now())
      if isExpired {
        logins.remove(at: index)
      } else {
        logins[index]["used"] = true
      }
      try save(logins, "logins")
      return ["login": login, "expired": .bool(isExpired)]
    }
  }

  /// Marks processing after verifying identity, before creating subscriptions. False during cleanup or
  /// another connection for this account. This prevents reuse of subscriptions about to be deleted by
  /// cleanup or rolled back by a concurrent attempt.
  private func startProcessing(_ state: String, until: Int64) throws -> Bool {
    try storage.transaction {
      let now = JavaScript.now()
      var logins = try records("logins")
      guard
        let index = logins.firstIndex(where: {
          $0["state"]?.string == state && $0["used"] == true && $0["processingUntil"] == nil
        }), let recipient = logins[index]["recipient"]?.string, try !isReleasing(recipient, now),
        !logins.contains(where: { $0["recipient"]?.string == recipient && $0.isAfter("processingUntil", now) })
      else { return false }
      logins[index]["processingUntil"] = JSON(until)
      try save(logins, "logins")
      return true
    }
  }

  /// Extends the processing marker before rollback so a new connection cannot reuse subscriptions about
  /// to be deleted.
  private func extendProcessing(_ state: String, until: Int64) throws -> Bool {
    try storage.transaction {
      var logins = try records("logins")
      // Never extend an expired marker. Another connection may already be in progress.
      guard let index = logins.firstIndex(where: { $0["state"]?.string == state && $0["processingUntil"] != nil }),
        logins[index].isAfter("processingUntil", JavaScript.now())
      else { return false }
      if !logins[index].isAfter("processingUntil", until - 1) {
        logins[index]["processingUntil"] = JSON(until)
        try save(logins, "logins")
      }
      return true
    }
  }

  /// Clears the login after code issuance or failure to allow cleanup.
  private func finishLogin(_ state: String) throws {
    try storage.transaction {
      let logins = try records("logins")
      let kept = logins.filter { $0["state"]?.string != state }
      if kept.count != logins.count { try save(kept, "logins") }
    }
  }

  /// Stores /setup logins separately because they affect neither accounts nor subscription cleanup.
  /// Evicts the oldest above 16 to prevent outsiders filling all slots and blocking setup.
  private func beginSetup(_ login: JSON) throws {
    try storage.transaction {
      let now = JavaScript.now()
      let logins = try records("setup_logins").filter { $0.isAfter("expires", now) }
      try save(logins.suffix(15) + [login], "setup_logins")
    }
  }

  /// Consumes /setup login state once. Skips writes on misses because /oauth/callback also handles
  /// connection logins.
  private func takeSetup(_ state: String) throws -> JSON {
    try storage.transaction {
      var logins = try records("setup_logins")
      guard let index = logins.firstIndex(where: { $0["state"]?.string == state }) else { return [:] }
      let login = logins.remove(at: index)
      try save(logins, "setup_logins")
      return ["login": login, "expired": .bool(!login.isAfter("expires", JavaScript.now()))]
    }
  }

  /// Clears the saved webhook ID only if it matches the one X could not verify.
  private func forgetWebhookID(_ id: String) throws {
    try storage.transaction { if try read("webhook_id")?.string == id { try storage.delete("webhook_id") } }
  }

  // MARK: Authorizations

  private func authorizationScopes(_ recipient: String) throws -> [String] {
    let saved = try accounts("x_authorizations")[recipient]?["scopes"]?.strings ?? []
    let routes = try pairing().routes.filter { $0["recipient"]?.string == recipient && Self.hasMetadata($0) }
    return (saved + routes.flatMap { scopes(for: NotificationType.list($0["eventTypes"]) ?? []) }).unique
  }

  private func saveAuthorization(_ recipient: String, _ grant: JSON) throws -> Bool {
    try storage.transaction {
      let granted = grant["scopes"]?.strings ?? []
      guard try authorizationScopes(recipient).allSatisfy(granted.contains) else { return false }
      let now = JavaScript.now()
      let remaining = (grant["expiresAt"]?.integer ?? now) - now
      var saved = grant
      saved["next"] = JSON(now + min(90 * minute, remaining * 3 / 4))
      saved["failures"] = 0
      var grants = try accounts("x_authorizations")
      grants[recipient] = saved
      try save(grants, "x_authorizations")
      return true
    }
  }

  private func refreshAuthorizations() async throws {
    let now = JavaScript.now()
    let allowed = Set(settings.allowedAccounts)
    var grants = try accounts("x_authorizations")
    for recipient in grants.keys where try !allowed.contains(recipient) || !isInUse(recipient, now) {
      grants[recipient] = nil
    }
    try save(grants, "x_authorizations")
    guard settings.isEnabled("ENABLE_X_ACTIVITY") else { return }
    let due = grants.entries.filter { $0.value["next"] != nil && !$0.value.isAfter("next", now) }
      .sorted { ($0.value["next"]?.double ?? 0) < ($1.value["next"]?.double ?? 0) }.prefix(3)
    for (recipient, _) in due { try await refresh(recipient) }
  }

  private func refresh(_ recipient: String) async throws {
    var grants = try accounts("x_authorizations")
    guard let grant = grants[recipient], grant["next"] != nil, !grant.isAfter("next", JavaScript.now()) else { return }
    let attempt = JSON.string(JavaScript.randomUUID())
    var pending = grant
    pending["attempt"] = attempt
    pending["next"] = JSON(JavaScript.now() + 5 * minute)
    grants[recipient] = pending
    try save(grants, "x_authorizations")
    let result = await Refresh.run(grant, settings, .live(settings))

    grants = try accounts("x_authorizations")
    // Do not overwrite a newer grant saved during reconnection while this refresh was pending.
    guard grants[recipient]?["attempt"] == attempt else { return }
    var failure: (event: JSON, status: Int?, reason: String)?
    switch result {
    case .refreshed(let grant): grants[recipient] = grant
    case .reauthorize(let status, let reason):
      grants[recipient] = ["reauthorizationRequired": true, "scopes": grant["scopes"]]
      failure = ("x_oauth_reauthorization_required", status, reason)
    case .retry(let status, let reason):
      let failures = (grant["failures"]?.integer ?? 0) + 1
      var retried = grant
      retried["failures"] = JSON(failures)
      retried["next"] = JSON(JavaScript.now() + min((5 * minute) << min(failures - 1, 3), 30 * minute))
      grants[recipient] = retried
      failure = ("x_oauth_refresh_failed", status, reason)
    }
    try save(grants, "x_authorizations")
    if let failure {
      Log.object(
        .error,
        ["event": failure.event, "status": failure.status.map { JSON($0) } ?? .null, "reason": .string(failure.reason)])
    }
  }

  // MARK: Subscriptions

  /// Wait before clearing the reconciliation marker after a list check. X's listing delay is unknown, so
  /// a subscription missing immediately after creation may still appear later.
  private static let unsureSettle = 60 * minute

  private func isReleasing(_ recipient: String, _ now: Int64) throws -> Bool {
    (try accounts("releasing")[recipient]?.double ?? 0) > Double(now)
  }

  /// Protects subscriptions in use or about to be used by a paired route, valid unused code, or verified
  /// login in progress. Protecting unverified logins would let anyone block cleanup by opening /connect
  /// or its callback.
  private func isInUse(_ recipient: String, _ now: Int64) throws -> Bool {
    let state = try pairing()
    if state.hasRoute(for: recipient) { return true }
    if state.codes.contains(where: {
      $0["recipient"]?.string == recipient && $0.isAfter("expires", now) && $0["usedBy"] == nil
    }) {
      return true
    }
    return try records("logins").contains {
      $0["recipient"]?.string == recipient && $0.isAfter("processingUntil", now)
    }
  }

  /// Generates this Worker's identifier on first use. Subscription tags include it to distinguish other
  /// Workers sharing the same X app.
  private func workerID() throws -> String {
    try storage.transaction {
      if let saved = try read("worker_id")?.string { return saved }
      let id = hex(try SecureRandom.bytes(count: 4))
      try save(.string(id), "worker_id")
      return id
    }
  }

  /// Records Worker-created subscriptions immediately. Never track or delete the owner's manual
  /// subscriptions.
  private func recordSubscriptions(_ recipient: String, _ ids: [String]) throws {
    guard !ids.isEmpty else { return }
    var all = try accounts("subscriptions")
    all[recipient] = JSON(((all[recipient]?.strings ?? []) + ids).unique)
    try save(all, "subscriptions")
  }

  /// During cleanup after beginRelease, imports subscriptions tagged by this Worker. No connection is in
  /// progress, so a list fetched at least unsureSettle after the marker should contain any creations.
  /// Otherwise returns the time when the marker can be cleared.
  private func adoptSubscriptions(_ recipient: String, _ ids: [String], listedAt: Int64) throws -> Int64? {
    try storage.transaction {
      try recordSubscriptions(recipient, ids)
      var unsure = try accounts("unsure")
      guard let markedAt = unsure[recipient]?.integer else { return nil }
      if markedAt + Self.unsureSettle > listedAt { return markedAt + Self.unsureSettle }
      unsure[recipient] = nil
      try save(unsure, "unsure")
      return nil
    }
  }

  /// Marks creation attempts for later reconciliation in case the result is uncertain.
  private func markUnsure(_ recipient: String) throws {
    try storage.transaction {
      var unsure = try accounts("unsure")
      unsure[recipient] = JSON(JavaScript.now())
      try save(unsure, "unsure")
    }
  }

  /// Forgets only subscriptions confirmed deleted.
  private func forgetSubscriptions(_ recipient: String, _ ids: [String]) throws {
    guard !ids.isEmpty else { return }
    try storage.transaction {
      var all = try accounts("subscriptions")
      let kept = (all[recipient]?.strings ?? []).filter { !ids.contains($0) }
      all[recipient] = kept.isEmpty ? nil : JSON(kept)
      try save(all, "subscriptions")
    }
  }

  /// Marks an unused account for cleanup and returns tracked IDs and the reconciliation flag. Blocks
  /// startProcessing during cleanup. Nil if already in use or being cleaned up.
  private func beginRelease(_ recipient: String, until: Int64) throws -> JSON? {
    try storage.transaction {
      let now = JavaScript.now()
      guard try !isInUse(recipient, now), try !isReleasing(recipient, now) else { return nil }
      var releasing = try accounts("releasing")
      releasing[recipient] = JSON(until)
      try save(releasing, "releasing")
      return [
        "ids": try accounts("subscriptions")[recipient] ?? [],
        "unsure": .bool(try accounts("unsure")[recipient] != nil),
      ]
    }
  }

  /// Backs off repeated deletion failures from five minutes up to one day, doubling the interval each
  /// time. This avoids retrying requests rejected by X every five minutes. Uses retryAt without counting
  /// a failure if waiting to clear the reconciliation marker or if time ran out. If deletions also
  /// failed, retries at the earlier time. A pending marker simply yields another retryAt.
  private func endRelease(_ recipient: String, failed: Bool, retryAt: Int64?) throws {
    try storage.transaction {
      var releasing = try accounts("releasing")
      releasing[recipient] = nil
      try save(releasing, "releasing")
      var backoff = try accounts("cleanup")
      var failures = backoff[recipient]?["failures"]?.integer ?? 0
      if failed {
        failures += 1
        let delay = min((5 * minute) << min(failures - 1, 20), 24 * 60 * minute)
        backoff[recipient] = [
          "failures": JSON(failures),
          "next": JSON(min(JavaScript.now() + delay, retryAt ?? .max)),
        ]
      } else {
        backoff[recipient] = retryAt.map { ["failures": JSON(failures), "next": JSON($0)] }
      }
      try save(backoff, "cleanup")
    }
  }

  /// Unused accounts due for scheduled cleanup with tracked subscriptions or pending reconciliation.
  private func cleanupCandidates() throws -> [String] {
    let now = JavaScript.now()
    let backoff = try accounts("cleanup")
    let recipients = (try accounts("subscriptions").keys + accounts("unsure").keys).unique
    return try recipients.filter { recipient in
      try !(backoff[recipient]?.isAfter("next", now) ?? false) && !isInUse(recipient, now)
    }
  }

  // MARK: DM preview setup

  private func dmPreviewRecipient(_ routeID: String, _ managementHash: String) throws -> String? {
    let state = try pairing()
    guard let index = state.route(routeID, managementHash), Self.hasMetadata(state.routes[index]) else { return nil }
    return state.routes[index]["recipient"]?.string
  }

  /// Requests that have not expired and whose route still exists.
  private func dmPreviews() throws -> [JSON] {
    let now = JavaScript.now()
    return try records("dm_previews").filter { session in
      guard session.isAfter("expires", now), let routeID = session["routeID"]?.string,
        let managementHash = session["managementHash"]?.string
      else { return false }
      return try dmPreviewRecipient(routeID, managementHash) != nil
    }
  }

  private func liveGrants() -> [(key: String, grant: JSON)] {
    let now = JavaScript.now()
    dmPreviewGrants.removeAll { !$0.grant.isAfter("expires", now) }
    return dmPreviewGrants
  }

  /// Sets the cleanup alarm for the earliest request or grant expiry to keep expired tokens out of
  /// memory.
  private func armCleanup() async throws {
    let times = try dmPreviews().compactMap { $0["expires"]?.integer }
      + liveGrants().compactMap { $0.grant["expires"]?.integer }
    if let earliest = times.min() { try await storage.setAlarm(atMilliseconds: earliest) }
  }

  private func beginDMPreview(_ session: JSON) throws -> Bool {
    try storage.transaction {
      let now = JavaScript.now()
      var state = try pairing()
      guard
        let index = state.routes.firstIndex(where: { route in
          ["routeID", "managementHash", "recipient"].allSatisfy { route[$0] == session[$0] }
        }), !state.routes[index].isAfter("nextDMPreviewAt", now)
      else { return false }
      state.routes[index]["nextDMPreviewAt"] = JSON(now + minute / 2)
      try save(state)
      let others = try dmPreviews().filter { $0["routeID"] != session["routeID"] }
      try save(others.suffix(15) + [session], "dm_previews")
      return true
    }
  }

  /// Moves the request to its next step. False if it is not at the expected step.
  private func advanceDMPreview(_ state: String, from kind: String, _ update: (inout JSON) -> Void) throws -> Bool {
    try storage.transaction {
      var sessions = try dmPreviews()
      guard let index = sessions.firstIndex(where: { $0["state"]?.string == state }),
        sessions[index]["kind"]?.string == kind
      else { return false }
      update(&sessions[index])
      try save(sessions, "dm_previews")
      return true
    }
  }

  private func startDMPreview(_ state: String, _ browser: JSON) throws -> Bool {
    try advanceDMPreview(state, from: "prepared") { session in
      for (key, value) in browser.object?.entries ?? [] { session[key] = value }
      session["kind"] = "authorizing"
    }
  }

  private func authorizeDMPreview(_ state: String, code: String) throws -> Bool {
    // Authorization codes expire quickly.
    let expires = JavaScript.now() + 20_000
    return try advanceDMPreview(state, from: "authorizing") { session in
      session["browserHash"] = nil
      session["kind"] = "authorized"
      session["code"] = .string(code)
      session["expires"] = JSON(min(session["expires"]?.integer ?? 0, expires))
    }
  }

  private func takeDMPreview(
    _ routeID: String, _ managementHash: String, _ requestID: String, _ appState: String
  ) throws -> JSON? {
    try storage.transaction {
      var sessions = try dmPreviews()
      let index = sessions.firstIndex {
        $0["routeID"]?.string == routeID && $0["managementHash"]?.string == managementHash
          && $0["requestID"]?.string == requestID && $0["appState"]?.string == appState
      }
      let session = index.map { sessions.remove(at: $0) }
      try save(sessions, "dm_previews")
      return session
    }
  }

  /// Lifetime of the connection grant for DM preview setup. The app starts setup immediately after
  /// pairing.
  static let dmPreviewGrantLifetime: Int64 = 20_000

  /// Replaces any prior grant for this management key and user after login. Caps its lifetime regardless
  /// of the supplied expiry.
  private func holdDMPreviewGrant(_ managementHash: String, _ recipient: String, _ grant: JSON) -> Bool {
    let key = "connect\n\(managementHash)\n\(recipient)"
    var grants = liveGrants().filter { $0.key != key }
    // Cap grants because logins can be started repeatedly. Evict only old unclaimed grants. Protect
    // those waiting for /finish, even if a new grant has to fall back to browser login.
    while grants.count >= 16, let oldest = grants.firstIndex(where: { $0.key.after("connect\n") != nil }) {
      grants.remove(at: oldest)
    }
    dmPreviewGrants = grants
    guard grants.count < 16 else { return false }
    var held = grant
    held["expires"] = JSON(min(grant["expires"]?.integer ?? 0, JavaScript.now() + Self.dmPreviewGrantLifetime))
    dmPreviewGrants.append((key, held))
    return true
  }

  /// Transfers the grant for this management key and user to the setup request.
  private func claimDMPreviewGrant(_ claim: JSON) throws -> Bool {
    guard let managementHash = claim["managementHash"]?.string, let recipient = claim["recipient"]?.string,
      let routeID = claim["routeID"]?.string, let requestID = claim["requestID"]?.string,
      let appState = claim["appState"]?.string
    else { return false }
    let key = "connect\n\(managementHash)\n\(recipient)"
    // The management key hash in /connect is caller-supplied. Require the route paired with this
    // login's code so an existing route with the same key, such as a device no longer owned by the
    // user, cannot claim the new grant.
    let state = try pairing()
    guard let index = liveGrants().firstIndex(where: { $0.key == key }), case let grant = dmPreviewGrants[index].grant,
      grant["userID"]?.string == recipient, let route = state.route(routeID, managementHash).map({ state.routes[$0] }),
      route["recipient"]?.string == recipient, let codeHash = grant["codeHash"]?.string,
      route["pairedCode"]?.string == codeHash
    else { return false }
    dmPreviewGrants.remove(at: index)
    dmPreviewGrants.append((Self.requestKey([routeID, managementHash, requestID, appState]), grant))
    return true
  }

  private static func requestKey(_ parts: [String]) -> String { (["request"] + parts).joined(separator: "\n") }

  /// Consumes the grant once when DM preview setup finishes or is cancelled.
  private func takeDMPreviewGrant(_ parts: [String]) -> JSON? {
    let key = Self.requestKey(parts)
    guard let index = liveGrants().firstIndex(where: { $0.key == key }) else { return nil }
    return dmPreviewGrants.remove(at: index).grant
  }
}

extension JSON {
  /// The time in a field is later than `now`. A missing time is in the past.
  func isAfter(_ field: String, _ now: Int64) -> Bool { (self[field]?.double ?? 0) > Double(now) }
}

/// Evaluates a route change without saving it.
package enum RouteChange {
  case conflict
  case limited
  case unchanged
  case changed(JSON)

  /// Limits writes per route in this window so a faulty client cannot starve delivery reads from the
  /// Durable Object.
  private static let window = 10 * minute
  private static let writesPerWindow: Int64 = 30

  /// A null `dmPreviewKey` removes the key. Missing fields stay unchanged.
  package init(_ route: JSON, others: [JSON], _ changes: JSON, now: Int64) {
    // Compare the random 256-bit values inside the Durable Object after management key
    // authentication. Reusing a credential within an account would deliver twice to the same device.
    // Reusing a key would make device ownership ambiguous.
    let token = changes["token"], key = changes["dmPreviewKey"]
    if token != nil, others.contains(where: { $0["recipient"] == route["recipient"] && $0["token"] == token }) {
      self = .conflict
      return
    }
    if let key, key != .null, others.contains(where: { $0["dmPreviewKey"] == key }) {
      self = .conflict
      return
    }
    var next = route
    if let token { next["token"] = token }
    if let types = changes["eventTypes"]?.strings { next["eventTypes"] = JSON(types.unique) }
    if let key { next["dmPreviewKey"] = key == .null ? nil : key }
    guard next != route else {
      self = .unchanged
      return
    }
    // Exempt changes that only remove a key or disable types. Users must be able to restrict delivery
    // even at the limit.
    let current = route["eventTypes"]?.strings ?? []
    let isNarrowing =
      next["token"] == route["token"]
      && (next["dmPreviewKey"] == nil || next["dmPreviewKey"] == route["dmPreviewKey"])
      && (next["eventTypes"]?.strings ?? []).allSatisfy(current.contains)
    if !isNarrowing {
      let isOpen = route.isAfter("settingsWindowEndsAt", now)
      let writes = isOpen ? route["settingsWrites"]?.integer ?? 0 : 0
      guard writes < Self.writesPerWindow else {
        self = .limited
        return
      }
      next["settingsWrites"] = JSON(writes + 1)
      next["settingsWindowEndsAt"] = isOpen ? route["settingsWindowEndsAt"] : JSON(now + Self.window)
    }
    self = .changed(next)
  }
}
