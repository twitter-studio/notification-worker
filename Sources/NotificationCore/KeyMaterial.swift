import CloudflareWorkers

/// A failure while reading key material. Holds only the stage name, HTTP status, X problem type, and names
/// of malformed fields.
struct SetupFailure: Error {
  enum Stage: String {
    case ownKeys = "own_keys"
    case conversations
    case conversationEvents = "conversation_events"
    case peerKeys = "peer_keys"
    case noRecoveryKey = "no_recovery_key"
    case noKeyChanges = "no_key_changes"
    case deadline, budget
  }

  let stage: Stage
  var detail: JSON = [:]

  /// For logs.
  var fields: JSON {
    .object((["stage": .string(stage.rawValue)] as JSON).object!.merging(detail.object ?? JSONObject()))
  }

  /// Groups skipped items by reason. Deadlines and request limits count across all stages.
  var reason: String {
    if stage == .deadline || stage == .budget { return stage.rawValue }
    let problem = detail["problem"]?.string ?? detail["issues"]?.array?.first?.string
    return [stage.rawValue, detail["status"]?.integer.map { String($0) }, problem].compactMap { $0 }
      .joined(separator: ":")
  }
}

/// Collects the keys a device needs to decrypt DM previews: the user's recovery settings, signing keys,
/// and recent conversation key changes.
///
/// Unchecked because Workers run Wasm on one thread.
final class KeyMaterialCollector: @unchecked Sendable {
  /// Maximum key material the app accepts, 128 KiB minus the nonce and tag.
  static let materialLimit = 131_044

  private let owner, token: String
  private let deps: Deps
  private let deadline = JavaScript.now() + 40_000
  /// The free plan allows 50 outbound requests, including token exchange and identity verification.
  private var remaining = 48
  /// Skipped conversations, skipped records, and partial errors returned alongside data, by reason.
  private var skipped = JSONObject()
  private var partial = JSONObject()

  init(owner: String, token: String, deps: Deps) {
    self.owner = owner
    self.token = token
    self.deps = deps
  }

  private func skip(_ reason: String, _ count: Int = 1) {
    skipped[reason] = JSON((skipped[reason]?.integer ?? 0) + Int64(count))
  }

  private func adding(countsTo fields: JSON) -> JSON {
    var fields = fields
    if !skipped.isEmpty { fields["skipped"] = .object(skipped) }
    if !partial.isEmpty { fields["partial"] = .object(partial) }
    return fields
  }

  func collect() async throws -> (material: JSON, summary: JSON) {
    do {
      let (material, count) = try await run()
      return (material, adding(countsTo: ["conversation_count": JSON(count)]))
    } catch let failure as SetupFailure {
      throw SetupFailure(stage: failure.stage, detail: adding(countsTo: failure.detail))
    }
  }

  // MARK: Requests

  private enum Kept { case data, events, never }

  /// Makes one X API request. Accepts a response with errors only when the field selected by `keep` is
  /// nonempty (for example, a participant expansion failed, #71). With `never`, any errors stop
  /// processing.
  private func get(
    _ stage: SetupFailure.Stage, _ path: String, _ query: [(String, String)], keep: Kept
  ) async throws -> JSON {
    func fail(_ detail: JSON) -> SetupFailure { SetupFailure(stage: stage, detail: detail) }
    let left = deadline - JavaScript.now()
    let during: JSON = ["during": .string(stage.rawValue)]
    guard left > 0 else { throw SetupFailure(stage: .deadline, detail: during) }
    guard remaining > 0 else { throw SetupFailure(stage: .budget, detail: during) }
    remaining -= 1
    let response: Response
    do {
      response = try await deps.fetch(
        .x("\(path)?\(FormEncoding.encode(query))", bearer: token), .milliseconds(min(10_000, left)))
    } catch {
      // Distinguish the overall deadline from a timeout on this API call.
      if deadline <= JavaScript.now() { throw SetupFailure(stage: .deadline, detail: during) }
      throw fail(["problem": .string(errorName(error))])
    }
    let status = JSON(response.status.code)
    let isReadable = response.body.count <= 131_072
    let value = isReadable ? JSON.parse(utf8: response.body) : nil
    let problem = Self.problemName(value)
    guard response.status == .ok else { throw fail(["status": status, "problem": problem.map(JSON.string)]) }
    guard isReadable else { throw fail(["status": status, "problem": "unreadable_body"]) }
    guard let value, value.object != nil else { throw fail(["status": status, "problem": "invalid_json"]) }
    // Treat a non-array errors field as malformed so it cannot bypass `never` for the user's keys.
    let listed = value["errors"] ?? .null
    guard listed == .null || listed.array != nil else { throw fail(["status": status, "problem": "invalid_errors"]) }
    guard let errors = listed.array, !errors.isEmpty else { return value }
    let name = problem ?? "x_error"
    let isKept =
      switch keep {
      case .data: Self.isFilled(value["data"])
      case .events: Self.isFilled(value["data"]) || Self.isFilled(value["meta"]?["conversation_key_events"])
      case .never: false
      }
    guard isKept else { throw fail(["status": status, "problem": .string(name)]) }
    let reason = "\(stage.rawValue):\(name)"
    partial[reason] = JSON((partial[reason]?.integer ?? 0) + 1)
    return value
  }

  /// X can return public key data as a single record object.
  private static func isFilled(_ content: JSON?) -> Bool {
    content?.array?.isEmpty == false || content?.object?.isEmpty == false
  }

  /// Keeps only the last component of the X problem type, e.g. `not-authorized-for-resource`.
  private static func problemName(_ value: JSON?) -> String? {
    let problem = value?["type"] == nil ? value?["errors"]?.array?.first : value
    guard let name = problem?["type"]?.string?.split(separator: "/", omittingEmptySubsequences: false).last,
      name.matches(1...64, { (0x61...0x7A).contains($0) || $0 == UInt8(ascii: "-") }),
      name.utf8.first != UInt8(ascii: "-")
    else { return nil }
    return String(name)
  }

  /// A list within its limit. A missing list is empty. Failures name the field without its value.
  private static func list(
    _ value: JSON?, _ path: String, limit: Int, _ stage: SetupFailure.Stage
  ) throws -> [JSON] {
    guard let value else { return [] }
    guard let items = value.array else { throw issue("\(path):invalid_type", stage) }
    guard items.count <= limit else { throw issue("\(path):too_big", stage) }
    return items
  }

  private static func issue(_ name: String, _ stage: SetupFailure.Stage) -> SetupFailure {
    SetupFailure(stage: stage, detail: ["issues": .array([.string(name)])])
  }

  // MARK: Public keys

  /// Validates only the four signing key fields. juicebox_config is checked only when choosing the user's
  /// recovery key. X leaves its format unspecified, so unfamiliar formats must not invalidate signing keys
  /// (#71).
  private struct SigningRecord {
    let row: JSON
    let version, publicKey, signingKey, signature: String

    init?(_ row: JSON) {
      func key(_ name: String) -> String? {
        row[name]?.string.flatMap { (1...1024).contains($0.length) ? $0 : nil }
      }
      guard let version = Self.version(row), let publicKey = key("public_key"),
        let signingKey = key("signing_public_key"), let signature = key("identity_public_key_signature")
      else { return nil }
      self.row = row
      self.version = version
      self.publicKey = publicKey
      self.signingKey = signingKey
      self.signature = signature
    }

    static func version(_ row: JSON) -> String? {
      row["public_key_version"]?.string.flatMap { $0.matches(1...20, isDigit) ? $0 : nil }
    }

    var recoveryConfig: JSON? {
      guard let config = row["juicebox_config"], let map = config["key_store_token_map_json"]?.string,
        (1...65536).contains(map.length)
      else { return nil }
      return config
    }

    func signer(_ userID: String) -> JSON {
      [
        "userID": .string(userID),
        "publicKeyVersion": .string(version),
        "publicKey": .string(signingKey),
        "identityPublicKey": .string(publicKey),
        "identityPublicKeySignature": .string(signature),
      ]
    }
  }

  /// Validates records separately so a malformed entry cannot discard other keys (#71).
  private func keys(
    _ stage: SetupFailure.Stage, _ user: String
  ) async throws -> (records: [SigningRecord], dropped: [JSON]) {
    let isOwn = stage == .ownKeys
    let fields = "public_key_version,public_key,signing_public_key,identity_public_key_signature"
    let reply = try await get(
      stage, "/2/users/\(user)/public_keys", [("public_key.fields", isOwn ? "\(fields),juicebox_config" : fields)],
      // Stop even on partial errors for the user's own keys. A missing record could be a newer version.
      keep: isOwn ? .never : .data)
    let rows: [JSON]
    switch reply["data"] {
    case .array(let items) where items.count > 100: throw Self.issue("data:too_big", stage)
    case .array(let items): rows = items
    case .object(let record): rows = [.object(record)]
    default: throw Self.issue("data:invalid_union", stage)
    }
    let records = rows.map { SigningRecord($0) }
    let dropped = zip(rows, records).filter { $1 == nil }.map { $0.0 }
    if !dropped.isEmpty { skip("\(stage.rawValue):invalid_record", dropped.count) }
    return (records.compactMap { $0 }, dropped)
  }

  // MARK: Conversations

  /// Identifies the other participant via participant_ids or the conversation ID (A-B). X does not specify
  /// whether participant_ids always exists or includes the user, so either may be absent (#71). Uses a peer
  /// only if both agree when both are present.
  private func peer(in row: JSON) -> String? {
    // Skip malformed fields because we cannot tell if the conversation is a group.
    guard row.object != nil else { return nil }
    if let type = row["type"] { guard type.string?.lowercased() == "direct" else { return nil } }
    var fromID: String?
    if let value = row["id"] {
      guard let id = value.string, id.utf8.first != UInt8(ascii: "g") else { return nil }
      let members = id.split(separator: "-", omittingEmptySubsequences: false).map(String.init)
      // Skip IDs outside the documented conversation event formats (digits, A-B, or a g prefix). X leaves
      // numeric IDs ambiguous, so use participant_ids for those.
      guard members.count <= 2, members.allSatisfy({ $0.matches(1...19, isDigit) }) else { return nil }
      if members.count == 2 {
        guard members.contains(owner), let other = members.first(where: { $0 != owner }) else { return nil }
        fromID = other
      }
    }
    var fromParticipants: String?
    if let listed = row["participant_ids"] {
      guard let ids = listed.strings, ids.count <= 2, ids.allSatisfy({ $0.isSnowflake }) else { return nil }
      if !ids.isEmpty {
        let others = ids.filter { $0 != owner }
        guard others.count == 1 else { return nil }
        fromParticipants = others[0]
      }
    }
    guard let peer = fromParticipants ?? fromID, fromID == nil || fromID == peer, peer.isSnowflake else { return nil }
    return peer
  }

  private func peers() async throws -> [String] {
    var peers: [String] = []
    var pagination: String?
    pages: for page in 0..<5 where peers.count < 20 {
      var query = [
        ("max_results", "20"),
        ("type", "direct"),
        ("expansions", "participant_ids"),
        ("chat_conversation.fields", "id,type"),
      ]
      if let pagination { query.append(("pagination_token", pagination)) }
      let rows: [JSON], next: String?
      do {
        (rows, next) = try Self.conversations(
          try await get(.conversations, "/2/chat/conversations", query, keep: .data))
      } catch let failure as SetupFailure where page > 0 {
        // From the second page on, continue with the peers found so far.
        skip(failure.reason)
        break pages
      }
      for row in rows.prefix(20) {
        guard let peer = peer(in: row) else {
          skip("conversation_shape")
          continue
        }
        if !peers.contains(peer), peers.count < 20 { peers.append(peer) }
      }
      guard let next else { break }
      if next == pagination {
        skip("conversations:repeated_page")
        break
      }
      pagination = next
    }
    return peers
  }

  private static func conversations(_ reply: JSON) throws -> (rows: [JSON], next: String?) {
    let meta = reply["meta"], next = meta?["next_token"], hasMore = meta?["has_more"]
    var issues: [String] = []
    if let meta, meta.object == nil { issues.append("meta:invalid_type") }
    if let next {
      switch next.string?.length {
      case nil: issues.append("meta.next_token:invalid_type")
      case 0: issues.append("meta.next_token:too_small")
      case let length? where length > 2048: issues.append("meta.next_token:too_big")
      default: break
      }
    }
    if let hasMore, hasMore.bool == nil { issues.append("meta.has_more:invalid_type") }
    var rows: [JSON] = []
    do {
      rows = try list(reply["data"], "data", limit: 1000, .conversations)
    } catch let failure as SetupFailure {
      issues += failure.detail["issues"]?.strings ?? []
    }
    guard issues.isEmpty else { throw SetupFailure(stage: .conversations, detail: ["issues": JSON(issues)]) }
    return (rows, hasMore == false ? nil : next?.string)
  }

  // MARK: Material

  private func run() async throws -> (material: JSON, conversations: Int) {
    let own = try await keys(.ownKeys, owner)
    let recoverable = own.records.filter { $0.recoveryConfig != nil }
    guard var latest = recoverable.first else { throw SetupFailure(stage: .noRecoveryKey) }
    for record in recoverable where isLarger(record.version, latest.version) { latest = record }
    // Fail if a newer record is unreadable. Silently using an older key could direct PIN recovery to
    // outdated settings.
    let unreadable =
      own.dropped + own.records.filter { $0.row["juicebox_config"] != nil && $0.recoveryConfig == nil }.map { $0.row }
    guard unreadable.allSatisfy({ SigningRecord.version($0).map { !isLarger($0, latest.version) } == true }) else {
      throw SetupFailure(stage: .ownKeys, detail: ["problem": "newer_key_unreadable"])
    }
    // Count newer versions without recovery settings and continue. X does not guarantee juicebox_config on
    // every version. The CLI used this selection successfully with a real account (#413).
    let newer = own.records.count { isLarger($0.version, latest.version) }
    if newer > 0 { skip("own_keys:newer_without_recovery", newer) }

    let peers = try await peers()
    var signingKeys = own.records.map { $0.signer(owner) }
    var rotations = JSONObject()
    func material() -> JSON {
      [
        "userID": .string(owner),
        "identityKeyVersion": .string(latest.version),
        "identityPublicKey": .string(latest.publicKey),
        "signingPublicKey": .string(latest.signingKey),
        "recoveryConfiguration": .string(Base64.encode(Array((latest.recoveryConfig ?? [:]).text.utf8))),
        "signingKeys": .array(signingKeys),
        "keyChangesByConversation": .object(rotations),
      ]
    }
    // Count only the bytes a new conversation adds, including the separating comma.
    var size = material().text.utf8.count
    for peer in peers {
      if deadline <= JavaScript.now() || remaining < 2 {
        skip(deadline <= JavaScript.now() ? "deadline" : "budget")
        continue
      }
      do {
        guard let (events, signers) = try await conversation(with: peer) else { continue }
        // The app stores at most 100 signing keys. Skip conversations over the limit and keep the others.
        guard signingKeys.count + signers.count <= 100 else {
          skip("signing_key_limit")
          continue
        }
        let name = (isLarger(peer, owner) ? [owner, peer] : [peer, owner]).joined(separator: ":")
        let added = JSON(dictionaryLiteral: (name, events)).text.utf8.count + signers.reduce(0) { $0 + $1.text.utf8.count + 1 }
        guard size + added <= Self.materialLimit else {
          skip("material_size")
          continue
        }
        size += added
        signingKeys += signers
        rotations[name] = events
      } catch let failure as SetupFailure {
        // Other conversations can still show previews if one cannot be read.
        skip(failure.reason)
      }
    }
    guard !rotations.isEmpty else { throw SetupFailure(stage: .noKeyChanges) }
    return (material(), rotations.keys.count)
  }

  /// Nil when the conversation has no usable key change or signing key.
  private func conversation(with peer: String) async throws -> (events: JSON, signers: [JSON])? {
    let stage = SetupFailure.Stage.conversationEvents
    let history = try await get(
      stage, "/2/chat/conversations/\(peer)/events",
      [("max_results", "1"), ("chat_message_event.fields", "conversation_key_version")], keep: .events)
    let meta = history["meta"]
    guard meta == nil || meta?.object != nil else { throw Self.issue("meta:invalid_type", stage) }
    let listed = try Self.list(
      meta?["conversation_key_events"], "meta.conversation_key_events", limit: 100, stage)
    // The app accepts at most 16,384 bytes per record.
    let events = listed.compactMap { $0.string }.filter { isPaddedBase64($0, limit: 16_384) }.prefix(4)
    guard !events.isEmpty else {
      skip(listed.isEmpty ? "no_key_change" : "invalid_key_change")
      return nil
    }
    let signers = try await keys(.peerKeys, peer).records.map { $0.signer(peer) }
    guard !signers.isEmpty else {
      skip("peer_keys:none")
      return nil
    }
    return (JSON(Array(events)), signers)
  }
}

/// Compares decimal numbers too large for a fixed-width integer.
private func isLarger(_ a: String, _ b: String) -> Bool {
  let a = Array(a.utf8.drop { $0 == UInt8(ascii: "0") }), b = Array(b.utf8.drop { $0 == UInt8(ascii: "0") })
  return a.count == b.count ? b.lexicographicallyPrecedes(a) : a.count > b.count
}
