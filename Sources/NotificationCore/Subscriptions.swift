import CloudflareWorkers

private struct Subscription {
  let id, eventType: String
  let webhookID, tag, userID: String?
  let direction: JSON?
  let hasOtherQualifiers: Bool

  init?(_ json: JSON) {
    func optional(_ json: JSON?, _ name: String) -> Bool { json?[name] == nil || json?[name]?.string != nil }
    let filter = json["filter"], qualifiers = filter?["qualifiers"]
    guard let id = json["subscription_id"]?.string, isSubscriptionID(id), let eventType = json["event_type"]?.string,
      optional(json, "webhook_id"), optional(json, "tag"), filter == nil || filter?.object != nil,
      optional(filter, "user_id"), optional(filter, "direction"), qualifiers == nil || qualifiers?.object != nil
    else { return nil }
    self.id = id
    self.eventType = eventType
    webhookID = json["webhook_id"]?.string
    tag = json["tag"]?.string
    userID = filter?["user_id"]?.string
    direction = filter?["direction"] ?? qualifiers?["direction"]
    hasOtherQualifiers = qualifiers?.hasOnly(["direction"]) == false
  }

  /// Extra filters beyond direction, such as a post ID, restrict coverage.
  func covers(_ spec: Subscriptions.Spec) -> Bool {
    eventType == spec.eventType && direction == spec.direction.map(JSON.string) && !hasOtherQualifiers
  }
}

/// Limits the ID format so values such as `..` cannot redirect DELETE requests to another path.
private func isSubscriptionID(_ value: String) -> Bool { value.matches(1...64, isBase64URL) }

/// X Activity subscriptions created by this Worker for one account.
package struct Subscriptions: Sendable {
  struct Spec: Sendable {
    let eventType: String
    var direction: String?
  }

  let store: PairingClient
  let recipient: String
  /// App-only token from the owner's X app.
  let bearer: String
  let deps: Deps

  package init(store: PairingClient, recipient: String, bearer: String, deps: Deps) {
    self.store = store
    self.recipient = recipient
    self.bearer = bearer
    self.deps = deps
  }

  /// Timeout for each outbound request.
  private static let callTimeout: Int64 = 10_000

  /// DMs require separate subscriptions for classic DMs and X Chat.
  private static func specs(_ type: NotificationType) -> [Spec] {
    switch type {
    case .mention: [Spec(eventType: "post.mention.create")]
    case .reply: [Spec(eventType: "post.reply.create")]
    case .quote: [Spec(eventType: "post.quote.create")]
    case .retweet: [Spec(eventType: "post.repost.create")]
    case .like: [Spec(eventType: "like.create", direction: "inbound")]
    case .follow: [Spec(eventType: "follow.follow", direction: "inbound")]
    case .dm: [Spec(eventType: "dm.received"), Spec(eventType: "chat.received")]
    }
  }

  /// Tag prefix for this Worker's subscriptions. The attempt ID follows. This identifies our
  /// subscriptions after record loss without touching other Workers on the same X app. It also
  /// isolates one attempt when recovering from an unknown creation outcome.
  private static func tagPrefix(_ workerID: String) -> String { "tweetbox-worker-connect-\(workerID)-" }

  /// Limits X API calls to ten seconds each and stops at the deadline to stay within the processing or
  /// cleanup window. Nil when nothing was received.
  private func call(
    _ method: HTTPRequest.Method, _ path: String, token: String, body: JSON? = nil, deadline: Int64?
  ) async -> Response? {
    let left = deadline.map { $0 - JavaScript.now() } ?? .max
    guard left > 0, let request = try? Request.x(path, method: method, bearer: token, body: body) else { return nil }
    return try? await deps.fetch(request, .milliseconds(min(Self.callTimeout, left)))
  }

  /// Reads all pages, optionally for one webhook. Nil on read failure.
  private func list(webhookID: String? = nil, deadline: Int64) async -> [Subscription]? {
    var rows: [Subscription] = []
    var query = [("max_results", "100"), ("user_id", recipient)]
    // Allow enough 100-item pages to cover the 1,500-subscription limit.
    for _ in 0..<16 {
      let path = "/2/activity/subscriptions?\(FormEncoding.encode(query))"
      guard let response = await call(.get, path, token: bearer, deadline: deadline), response.status == .ok,
        let page = response.json(limit: 1_048_576), page.object != nil
      else { return nil }
      let items = page["data"]?.array ?? []
      let parsed = items.compactMap { Subscription($0) }
      guard page["data"] == nil || page["data"]?.array != nil, parsed.count == items.count else { return nil }
      rows += parsed.filter { $0.userID == recipient && (webhookID == nil || $0.webhookID == webhookID) }
      guard let meta = page["meta"] else { return rows }
      guard meta.object != nil else { return nil }
      guard let next = meta["next_token"] else { return rows }
      guard let next = next.string else { return nil }
      query = [query[0], query[1], ("pagination_token", next)]
    }
    return nil
  }

  private static func own(_ rows: [Subscription], _ workerID: String) -> [String] {
    rows.filter { $0.tag?.after(tagPrefix(workerID)) != nil }.map { $0.id }
  }

  package struct Attempt: Sendable {
    let types: [NotificationType]
    let webhookID, userToken, workerID, id: String
    let deadline: Int64
    /// Extends processing until this time before rollback. False if the marker has expired.
    let extendLease: @Sendable (_ until: Int64) async throws -> Bool

    package init(
      types: [NotificationType], webhookID: String, userToken: String, workerID: String, id: String, deadline: Int64,
      extendLease: @escaping @Sendable (Int64) async throws -> Bool
    ) {
      self.types = types
      self.webhookID = webhookID
      self.userToken = userToken
      self.workerID = workerID
      self.id = id
      self.deadline = deadline
      self.extendLease = extendLease
    }
  }

  private struct CreationFailed: Error {}

  /// Uses the user's token to create missing subscriptions. Records each one immediately so later
  /// failures cannot leave untracked subscriptions. Reuses manual subscriptions without recording them.
  /// Recovers subscriptions with this Worker's tag even if a record was lost or another device created
  /// them. Paired routes protect them from cleanup.
  ///
  /// On failure, rolls back only this attempt's creations and returns false. Scheduled cleanup retries
  /// failed deletions. New subscriptions have no expiry. Reuses existing time-limited subscriptions as
  /// documented.
  package func ensure(_ attempt: Attempt) async -> Bool {
    var created: [String] = []
    do {
      return try await create(attempt, &created)
    } catch {
      // Roll back with the same user token used for creation. Ignore the creation deadline and extend
      // the processing marker while deleting. Duplicate deletes by cleanup are harmless. Skip rollback
      // if the marker has expired. Another connection could be using these subscriptions already.
      // Their IDs remain recorded for cleanup when unused.
      let until = JavaScript.now() + Int64(created.count) * Self.callTimeout + 60_000
      guard (try? await attempt.extendLease(until)) == true else { return false }
      let deleted = await delete(created, token: attempt.userToken, deadline: nil).deleted
      try? await store.forgetSubscriptions(recipient, deleted)
      return false
    }
  }

  private func create(_ attempt: Attempt, _ created: inout [String]) async throws -> Bool {
    let tag = Self.tagPrefix(attempt.workerID) + attempt.id
    guard var existing = await list(webhookID: attempt.webhookID, deadline: attempt.deadline) else { return false }
    try await store.recordSubscriptions(recipient, Self.own(existing, attempt.workerID))
    var isMarked = false
    for spec in attempt.types.unique.flatMap(Self.specs) {
      if existing.contains(where: { $0.covers(spec) }) { continue }
      // Skip requests after the deadline. An unsent request cannot have created anything.
      guard JavaScript.now() < attempt.deadline else { throw CreationFailed() }
      // Mark the account for reconciliation before creating a subscription. If the request is
      // interrupted, scheduled cleanup can recover it from the list. Only clear the marker during
      // cleanup when no connection is in progress.
      if !isMarked {
        try await store.markUnsure(recipient)
        isMarked = true
      }
      let response = await call(
        .post, "/2/activity/subscriptions", token: attempt.userToken,
        body: [
          "event_type": .string(spec.eventType),
          "filter": ["user_id": .string(recipient), "direction": spec.direction.map(JSON.string)],
          "webhook_id": .string(attempt.webhookID),
          "tag": .string(tag),
        ], deadline: attempt.deadline)
      let status = response?.status.code ?? 0
      if status == 200 || status == 201,
        let id = response?.json()?["data"]?["subscription"]?["subscription_id"]?.string, isSubscriptionID(id)
      {
        created.append(id)
        try await store.recordSubscriptions(recipient, [id])
        continue
      }
      // Any 4xx other than 409 confirms creation failed.
      if (400..<500).contains(status), status != 409 { throw CreationFailed() }
      // Recheck the list after an unknown outcome (no response, unreadable 2xx, 3xx, or 5xx) or a
      // conflict (409). Only claim this attempt's tag for rollback so another device's subscription
      // survives.
      if let again = await list(webhookID: attempt.webhookID, deadline: attempt.deadline) {
        created += again.filter { $0.tag == tag && !created.contains($0.id) }.map { $0.id }
        try await store.recordSubscriptions(recipient, Self.own(again, attempt.workerID))
        existing = again
        if again.contains(where: { $0.covers(spec) }) { continue }
      }
      // Creation is still uncertain. The list may update later, so let scheduled cleanup reconcile it.
      throw CreationFailed()
    }
    return true
  }

  /// Returns IDs confirmed deleted by `deleted: true` and IDs skipped at the deadline. A 404 might only
  /// mean the token cannot see a subscription, so it cannot confirm deletion.
  private func delete(_ ids: [String], token: String, deadline: Int64?) async -> (deleted: [String], unsent: [String]) {
    var deleted: [String] = []
    for (index, id) in ids.enumerated() {
      // Allow time for a full attempt to avoid mistaking a shortened timeout for an X failure.
      if let deadline, deadline - JavaScript.now() < Self.callTimeout { return (deleted, Array(ids[index...])) }
      guard isSubscriptionID(id) else { continue }
      let response = await call(.delete, "/2/activity/subscriptions/\(id)", token: token, deadline: deadline)
      if response?.status == .ok, response?.json()?["data"]?["deleted"] == true { deleted.append(id) }
    }
    return (deleted, [])
  }

  /// Time budget for scheduled cleanup.
  package static let cleanupBudget: Int64 = 4 * 60_000

  /// Deletes this Worker's subscriptions when an account has no paired routes, valid codes, or pending
  /// verified connections. Reconciles any creation attempts against tagged subscriptions first. Forgets
  /// only confirmed deletions and retries the rest during scheduled cleanup. Stops sending requests
  /// after `budget`. Blocks connections to this account for one extra minute.
  package func release(budget: Int64 = cleanupBudget) async throws {
    guard !bearer.isEmpty,
      let release = try await store.beginRelease(recipient, until: JavaScript.now() + budget + 60_000)
    else { return }
    let result: Result<ReleaseOutcome, any Error>
    do {
      result = .success(try await delete(release, deadline: JavaScript.now() + budget))
    } catch {
      result = .failure(error)
    }
    let outcome = (try? result.get()) ?? ReleaseOutcome(failed: true)
    try? await store.endRelease(recipient, failed: outcome.failed, retryAt: outcome.retryAt)
    _ = try result.get()
  }

  private struct ReleaseOutcome {
    var failed: Bool
    var retryAt: Int64?
  }

  private func delete(_ release: PairingClient.Release, deadline: Int64) async throws -> ReleaseOutcome {
    var ids = release.ids
    var outcome = ReleaseOutcome(failed: false)
    // Retry unsent requests at the next scheduled run without counting them as failures. Count
    // timeouts after sending so we back off instead of retrying every five minutes while X is
    // unresponsive.
    var hasUnsent = false
    if release.isUnsure, JavaScript.now() >= deadline {
      hasUnsent = true
    } else if release.isUnsure {
      // Look across all webhooks so we can find tagged subscriptions even after webhook replacement or
      // configuration loss.
      let workerID = try await store.workerID()
      let listedAt = JavaScript.now()
      if let rows = await list(deadline: deadline) {
        let own = Self.own(rows, workerID)
        outcome.retryAt = try await store.adoptSubscriptions(recipient, own, listedAt: listedAt)
        ids = (ids + own).unique
      } else {
        outcome.failed = true
      }
    }
    let (deleted, unsent) = await delete(ids, token: bearer, deadline: deadline)
    if !unsent.isEmpty { hasUnsent = true }
    let tried = ids.filter { !unsent.contains($0) }
    var gone = deleted
    if deleted.count < tried.count {
      // After a failed deletion, only treat an absent ID as deleted if the unfiltered list includes at
      // least one known ID. Otherwise the bearer token may lack visibility, so keep the records.
      let visible = Set((await list(deadline: deadline) ?? []).map { $0.id })
      if ids.contains(where: visible.contains) {
        gone = tried.filter { deleted.contains($0) || !visible.contains($0) }
      }
    }
    try await store.forgetSubscriptions(recipient, gone)
    if gone.count < tried.count { outcome.failed = true }
    // If any sent request failed, apply the longer backoff to unsent requests too.
    if hasUnsent, !outcome.failed {
      outcome.retryAt = min(outcome.retryAt ?? .max, JavaScript.now() + 5 * 60_000)
    }
    return outcome
  }

  /// Cleans up subscriptions left without routes after unused codes expire or the app exits
  /// mid-pairing. Bounds the batch size and rotates the starting account to give every account a turn
  /// within the subrequest limit.
  package static func cleanUp(_ settings: Settings, _ store: PairingClient, _ deps: Deps, limit: Int = 3) async throws {
    let recipients = try await store.cleanupCandidates()
    guard !recipients.isEmpty else { return }
    let start = JavaScript.random(below: recipients.count)
    // Share a deadline across the run to avoid overlapping the next run in five minutes.
    let runDeadline = JavaScript.now() + cleanupBudget
    for recipient in (recipients[start...] + recipients[..<start]).prefix(limit) {
      // Defer work to the next scheduled run if time is too short for an attempt.
      let left = runDeadline - JavaScript.now()
      guard left >= 30_000 else { break }
      let bearer = settings["X_APP_BEARER_TOKEN"] ?? ""
      try? await Subscriptions(store: store, recipient: recipient, bearer: bearer, deps: deps).release(budget: left)
    }
  }
}
