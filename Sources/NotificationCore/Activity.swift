import WebCrypto

private func isActivityID(_ value: String) -> Bool { value.matches(1...128, isBase64URL) }

/// Standard Base64 where padding may only end the value.
func isPaddedBase64(_ value: String, limit: Int) -> Bool {
  guard value.matches(1...limit, { isBase64($0) || $0 == UInt8(ascii: "=") }) else { return false }
  let content = value.utf8.prefix { $0 != UInt8(ascii: "=") }
  return !content.isEmpty && (0...2).contains(value.utf8.count - content.count)
    && value.utf8.dropFirst(content.count).allSatisfy { $0 == UInt8(ascii: "=") }
}

/// One notification without its route. `fields` is the part of the relay event known from X.
struct XEvent: Sendable {
  let type: NotificationType
  let sourceID: String
  let occurredAt: Int64
  var postID: String?
  var follower: JSON = [:]
  var previewSource: PreviewSource?
  var dmPreviewSource: JSON?
  /// For looking up the name and avatar before encrypting for the device.
  var dmSenderID: String?

  var occurredAtText: String { JavaScript.isoString(occurredAt) }

  var fields: JSONObject {
    let event: JSON = [
      "type": .string(type.rawValue),
      "post_id": postID.map(JSON.string),
      "occurred_at": .string(occurredAtText),
    ]
    return event.object!.merging(follower.object!)
  }
}

enum XWebhook: Sendable {
  case invalid(stage: String, fields: [String], shape: JSON?)
  case dropped
  case replayStatus(String)
  case events([XEvent], recipient: String)

  private static let types: [String: NotificationType] = [
    "post.mention.create": .mention,
    "post.reply.create": .reply,
    "post.quote.create": .quote,
    "post.repost.create": .retweet,
    "like.create": .like,
    "follow.follow": .follow,
    "dm.received": .dm,
    "chat.received": .dm,
  ]

  init(_ json: JSON, now: Int64, previewEnabled: Bool) {
    var check = Check()
    let data = check.object(json["data"], "data")
    let eventType = data.flatMap { check.string($0["event_type"], "data.event_type") { (1...100).contains($0.length) } }
    guard let data, let eventType else {
      // A replay completion event is not a post (#35). Keep rejecting unknown formats.
      self =
        Self.replayState(json).map { .replayStatus($0) }
        ?? .invalid(stage: "envelope", fields: json.object == nil ? ["other"] : check.fields, shape: Self.shape(json))
      return
    }
    guard let type = Self.types[eventType] else {
      self = .dropped
      return
    }
    let createdAt = check.value(
      data["created_at"]?.string.flatMap { DateTime.parse($0, allowsOffset: true) }, "data.created_at")
    let recipient = check.object(data["filter"], "data.filter").flatMap { check.id($0["user_id"], "data.filter.user_id") }
    let followID =
      type == .follow ? check.string(data["event_uuid"], "data.event_uuid", where: isActivityID) : nil
    let payload = check.object(data["payload"], "data.payload")
    let parser = Parser(data: data, payload: payload ?? [:], recipient: recipient ?? "", followID: followID ?? "",
      previewEnabled: previewEnabled)
    let build = payload == nil ? nil : parser.events(eventType, &check)
    guard check.fields.isEmpty, let createdAt, let recipient, let build else {
      self = .invalid(stage: type.rawValue, fields: check.fields, shape: nil)
      return
    }
    guard isDeliverable(createdAt, now: now) else {
      self = .dropped
      return
    }
    switch build(createdAt) {
    case .success(let events): self = events.isEmpty ? .dropped : .events(events, recipient: recipient)
    case .failure(let missing): self = .invalid(stage: type.rawValue, fields: missing.fields, shape: nil)
    }
  }

  private static func replayState(_ json: JSON) -> String? {
    guard json.hasOnly(["replay_job_status"]), let status = json["replay_job_status"],
      status["webhook_id"]?.string?.isEmpty == false, status["job_id"]?.string?.isEmpty == false,
      let state = status["job_state"]?.string, ["Complete", "Incomplete"].contains(state)
    else { return nil }
    return state
  }

  private static let envelopeMarkers = [
    "event_type",
    "events",
    "job_id",
    "replay_event",
    "replay_job_status",
    "for_user_id",
    "tweet_create_events",
  ]

  /// Describes an unknown format without its values.
  private static func shape(_ json: JSON) -> JSON {
    func kind(_ value: JSON) -> JSON {
      switch value {
      case .array: "array"
      case .null: "null"
      case .object: "object"
      default: "scalar"
      }
    }
    return [
      "root": kind(json),
      "data": json["data"].map(kind) ?? "missing",
      "markers": JSON(envelopeMarkers.filter { json[$0] != nil }),
    ]
  }
}

/// Collects the names of invalid fields. Names not listed here become "other" because raw paths can
/// contain input values.
private struct Check {
  private(set) var fields: [String] = []

  private static let known: Set<String> = [
    "data",
    "data.event_type",
    "data.created_at",
    "data.event_uuid",
    "data.filter",
    "data.filter.user_id",
    "data.payload",
    "data.payload.id",
    "data.payload.author_id",
    "data.payload.in_reply_to_user_id",
    "data.payload.entities",
    "data.payload.entities.mentions",
    "data.payload.entities.mentions.*",
    "data.payload.entities.mentions.*.id",
    "data.payload.referenced_tweets",
    "data.payload.liked_tweet_id",
    "data.payload.liked_tweet_author_id",
    "data.payload.liking_user_id",
    "data.payload.source.data.id",
    "data.payload.target.data.id",
    "data.payload.direct_message_events",
    "data.payload.sender_id",
    "data.payload.encoded_event",
  ]

  mutating func fail(_ path: String) {
    let name = Self.known.contains(path) ? path : "other"
    if !fields.contains(name) { fields.append(name) }
  }

  mutating func value<Value>(_ value: Value?, _ path: String) -> Value? {
    if value == nil { fail(path) }
    return value
  }

  mutating func object(_ json: JSON?, _ path: String) -> JSON? { value(json?.object == nil ? nil : json, path) }

  mutating func string(_ json: JSON?, _ path: String, where isValid: (String) -> Bool) -> String? {
    value(json?.string.flatMap { isValid($0) ? $0 : nil }, path)
  }

  mutating func id(_ json: JSON?, _ path: String) -> String? { string(json, path, where: { $0.isSnowflake }) }

  mutating func list(_ json: JSON?, _ path: String, _ count: ClosedRange<Int>) -> [JSON]? {
    value(json?.array.flatMap { count.contains($0.count) ? $0 : nil }, path)
  }
}

private struct MissingFields: Error { let fields: [String] }

/// Reads one validated event. Each function first validates every field, then returns how to build the
/// events so that validation errors take precedence over events that are not for the recipient.
private struct Parser {
  typealias Build = (_ createdAt: Int64) -> Result<[XEvent], MissingFields>

  let data, payload: JSON
  let recipient, followID: String
  let previewEnabled: Bool

  func events(_ eventType: String, _ check: inout Check) -> Build? {
    switch eventType {
    case "like.create": like(&check)
    case "follow.follow": follow(&check)
    case "dm.received": directMessages(&check)
    case "chat.received": chat(&check)
    default: post(eventType, &check)
    }
  }

  /// Included records, ignoring unusable lists.
  private func includes(_ name: String) -> [JSON] {
    data["includes"]?[name]?.array.flatMap { $0.count <= 100 ? $0 : nil } ?? []
  }

  private func post(_ eventType: String, _ check: inout Check) -> Build? {
    let id = check.id(payload["id"], "data.payload.id")
    let authorID = check.id(payload["author_id"], "data.payload.author_id")
    var isForRecipient = true
    var original: String?
    switch eventType {
    case "post.mention.create":
      let entities = check.object(payload["entities"], "data.payload.entities")
      let mentions = entities.flatMap { check.list($0["mentions"], "data.payload.entities.mentions", 0...100) } ?? []
      let ids = mentions.map { mention in
        check.object(mention, "data.payload.entities.mentions.*").flatMap {
          check.id($0["id"], "data.payload.entities.mentions.*.id")
        }
      }
      isForRecipient = ids.contains(recipient)
    case "post.reply.create":
      isForRecipient = check.id(payload["in_reply_to_user_id"], "data.payload.in_reply_to_user_id") == recipient
    default:
      let kind = eventType == "post.quote.create" ? "quoted" : "retweeted"
      for reference in check.list(payload["referenced_tweets"], "data.payload.referenced_tweets", 0...20) ?? [] {
        guard let type = reference["type"]?.string, let id = reference["id"]?.string, id.isSnowflake else {
          check.fail("data.payload.referenced_tweets.*")
          continue
        }
        if original == nil, type == kind { original = id }
      }
      isForRecipient = original != nil && original != id
    }
    guard let id, let authorID else { return nil }
    return { createdAt in
      guard isForRecipient, authorID != recipient else { return .success([]) }
      let users = includes("users")
      if eventType == "post.repost.create", let original {
        return .success([
          XEvent(
            type: .retweet, sourceID: id, occurredAt: createdAt, postID: original,
            previewSource: PreviewSource(
              actorID: authorID, postID: original, postAuthorID: recipient, users: users, tweets: includes("tweets")))
        ])
      }
      let type: NotificationType =
        switch eventType {
        case "post.mention.create": .mention
        case "post.reply.create": .reply
        default: .quote
        }
      return .success([
        XEvent(
          type: type, sourceID: id, occurredAt: createdAt, postID: id,
          previewSource: PreviewSource(post: payload, authorID: authorID, users: users))
      ])
    }
  }

  private func like(_ check: inout Check) -> Build? {
    let id = check.string(payload["id"], "data.payload.id", where: isActivityID)
    let postID = check.id(payload["liked_tweet_id"], "data.payload.liked_tweet_id")
    let authorID = check.id(payload["liked_tweet_author_id"], "data.payload.liked_tweet_author_id")
    let actorID = check.id(payload["liking_user_id"], "data.payload.liking_user_id")
    guard let id, let postID, let authorID, let actorID else { return nil }
    return { createdAt in
      guard authorID == recipient, actorID != recipient else { return .success([]) }
      return .success([
        XEvent(
          type: .like, sourceID: id, occurredAt: createdAt, postID: postID,
          previewSource: PreviewSource(
            actorID: actorID, postID: postID, postAuthorID: recipient, users: includes("users"),
            tweets: includes("tweets")))
      ])
    }
  }

  private func follow(_ check: inout Check) -> Build? {
    func account(_ name: String, _ check: inout Check) -> (JSON, String)? {
      guard let side = check.object(payload[name], "data.payload.\(name)"),
        let account = check.object(side["data"], "data.payload.\(name).data"),
        let id = check.id(account["id"], "data.payload.\(name).data.id")
      else { return nil }
      return (account, id)
    }
    let source = account("source", &check)
    let target = account("target", &check)
    guard let source, let target else { return nil }
    return { createdAt in
      guard target.1 == recipient, source.1 != recipient else { return .success([]) }
      // Unusable includes might hide that the account is withheld, so send only the username.
      let users = followIncludes()
      return .success([
        XEvent(
          type: .follow, sourceID: followID, occurredAt: createdAt,
          follower: followerFields(source.0, users: users ?? [], previewEnabled: previewEnabled && users != nil))
      ])
    }
  }

  private func followIncludes() -> [JSON]? {
    guard let includes = data["includes"] else { return [] }
    guard includes.object != nil else { return nil }
    guard let users = includes["users"] else { return [] }
    guard let users = users.array, users.count <= 100,
      users.allSatisfy({ $0["id"]?.string?.isSnowflake == true })
    else { return nil }
    return users
  }

  private func directMessages(_ check: inout Check) -> Build? {
    let path = "data.payload.direct_message_events"
    struct Received {
      let id, senderID, recipientID: String
      let text: String?
    }
    let messages = (check.list(payload["direct_message_events"], path, 1...10) ?? []).compactMap { event -> Received? in
      let message = event["message_create"]
      guard event["type"]?.string == "message_create", let id = event["id"]?.string, id.isSnowflake,
        let recipientID = message?["target"]?["recipient_id"]?.string, recipientID.isSnowflake,
        let senderID = message?["sender_id"]?.string, senderID.isSnowflake
      else {
        check.fail("\(path).*")
        return nil
      }
      let text = message?["message_data"]?["text"]?.string.flatMap { $0.length <= 4000 ? $0 : nil }
      return Received(id: id, senderID: senderID, recipientID: recipientID, text: text)
    }
    // X examples include sender and recipient records but do not guarantee them, so accept missing
    // records.
    let users = payload["users"]?.object.flatMap { users in
      users.entries.allSatisfy { $0.value["data"] != nil } ? users : nil
    }
    return { createdAt in
      .success(
        messages.filter { $0.recipientID == recipient && $0.senderID != recipient }.map { message in
          XEvent(
            type: .dm, sourceID: message.id, occurredAt: createdAt,
            // Deliver the sender even for a DM with no text, such as an image-only message.
            dmPreviewSource: [
              "kind": "legacy",
              "excerpt": excerpt(of: message.text).map(JSON.string),
              "sender": dmSender(message.senderID, users?[message.senderID]?["data"]),
            ],
            dmSenderID: message.senderID)
        })
    }
  }

  private func chat(_ check: inout Check) -> Build? {
    if data["event_uuid"] == nil { check.fail("data.event_uuid") }
    let payloadID = payload["id"]
    if payloadID != nil, payloadID?.string.map({ $0.isSnowflake || $0.isUUID }) != true { check.fail("data.payload.id") }
    let senderID = check.id(payload["sender_id"], "data.payload.sender_id")
    let encoded = check.string(payload["encoded_event"], "data.payload.encoded_event") { !$0.isEmpty }
    guard let senderID, let encoded else { return nil }
    return { createdAt in
      guard let sourceID = (payloadID ?? data["event_uuid"])?.string, isActivityID(sourceID) else {
        return .failure(MissingFields(fields: ["data.event_uuid", "data.payload.id"]))
      }
      guard senderID != recipient else { return .success([]) }
      return .success([
        XEvent(
          type: .dm, sourceID: sourceID, occurredAt: createdAt, dmPreviewSource: chatSource(senderID, encoded),
          dmSenderID: senderID)
      ])
    }
  }

  private func chatSource(_ senderID: String, _ encoded: String) -> JSON? {
    guard isPaddedBase64(encoded, limit: 2400), let conversation = payload["conversation_id"]?.string,
      conversation.matches(1...80, { isDigit($0) || isLetter($0) || $0 == UInt8(ascii: ":") || $0 == UInt8(ascii: "-") }),
      let keyVersion = payload["conversation_key_version"]?.string, keyVersion.matches(1...20, isDigit)
    else { return nil }
    let keyChange = payload["conversation_key_change_event"]?.string.flatMap { isPaddedBase64($0, limit: 2400) ? $0 : nil }
    return [
      "kind": "x_chat",
      "sender_id": .string(senderID),
      "conversation_id": .string(conversation),
      "conversation_key_version": .string(keyVersion),
      "encoded_event": .string(encoded),
      "conversation_key_change_event": keyChange.map(JSON.string),
    ]
  }
}

enum XSignature {
  /// Answers X's challenge-response check.
  static func challengeResponse(_ secret: String, _ token: String) async throws -> String {
    "sha256=\(Base64.encode(try await hmac(secret, token)))"
  }

  static func isValid(_ secret: String, _ signature: String?, _ body: [UInt8]) async throws -> Bool {
    guard let encoded = signature?.after("sha256="), encoded.length == 44, let mac = Base64.decode(encoded),
      // Reject non-canonical encodings of the same bytes.
      Base64.encode(mac) == encoded
    else { return false }
    return try await HMAC<SHA256>.Key(data: Array(secret.utf8)).isValid(mac, for: body)
  }
}
