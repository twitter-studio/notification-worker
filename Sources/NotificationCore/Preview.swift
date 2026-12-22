import CloudflareWorkers
import WebCrypto

func isHandle(_ value: String) -> Bool { value.matches(1...15, isWord) }

/// One line of text short enough for a notification, cut between characters.
func excerpt(of text: String?) -> String? {
  let limit = 280
  guard let text else { return nil }
  let visible = text.collapsingSpaces.unicodeScalars.filter { !$0.isUnsafeToDisplay }
  let line = String(String.UnicodeScalarView(visible)).trimmed
  guard line.length > limit else { return line.isEmpty ? nil : line }
  var kept = ""
  var length = 0
  for character in line {
    length += character.utf16.count
    // Leave room for the ellipsis.
    guard length < limit else { break }
    kept.append(character)
  }
  guard !kept.isEmpty else { return nil }
  while kept.unicodeScalars.last?.isJavaScriptSpace == true { kept.unicodeScalars.removeLast() }
  return "\(kept)…"
}

/// Strips control characters and bidi controls. Skips names over 100 code units, well above X's
/// 50-character limit.
func displayName(of name: String?) -> String? {
  guard let name else { return nil }
  let visible = name.unicodeScalars.filter { $0.isJavaScriptSpace || !$0.isUnsafeToDisplay }
  let line = String(String.UnicodeScalarView(visible)).collapsingSpaces.trimmed
  return line.isEmpty || line.length > 100 ? nil : line
}

/// Accepts only HTTPS avatar URLs on X's image host because the device fetches the image itself.
func profileImage(of value: String?) -> String? {
  // Reject even an empty trailing query or fragment delimiter, matching relay ADR-0009.
  guard let value, value.length <= 512, !value.utf8.contains(UInt8(ascii: "?")), !value.utf8.contains(UInt8(ascii: "#")),
    let url = WebURL(value),
    // Check the length again after normalization because percent encoding can lengthen the URL.
    url.href.length <= 512, url.scheme == "https:", url.hostname == "pbs.twimg.com", url.port.isEmpty,
    url.username.isEmpty, url.password.isEmpty, url.path.after("/profile_images/") != nil, url.search.isEmpty,
    url.hash.isEmpty
  else { return nil }
  return url.href
}

/// An X user record. Unusable optional fields are dropped instead of rejecting the whole record.
struct Profile: Sendable {
  let id: String
  let username, name, image: String?
  /// For accounts withheld in some countries, omit the display name and avatar but keep the username.
  let withheld: Bool

  init?(_ value: JSON?) {
    guard let value, let id = value["id"]?.string else { return nil }
    self.id = id
    username = value["username"]?.string.flatMap { isHandle($0) ? $0 : nil }
    name = displayName(of: value["name"]?.string)
    image = profileImage(of: value["profile_image_url"]?.string)
    withheld = value["withheld"].map { $0 != .null } ?? false
  }
}

/// Include DM sender details only in data encrypted for the device. Never send them to the relay in
/// plain text.
func dmSender(_ senderID: String, _ value: JSON?) -> JSON? {
  guard let profile = Profile(value), profile.id == senderID, let username = profile.username else { return nil }
  return [
    "id": .string(senderID),
    "username": .string(username),
    "name": profile.name.map(JSON.string),
    "profile_image_url": profile.image.map(JSON.string),
  ]
}

struct Actor: Sendable {
  let id: String
  var username, name, image: String?

  init(_ id: String, in users: [JSON]) {
    self.id = id
    let profiles = users.compactMap { Profile($0) }.filter { $0.id == id }
    guard let profile = profiles.first(where: { $0.username != nil }) else { return }
    username = profile.username
    // If any record for the same user indicates withholding, omit the display name and avatar.
    guard !profiles.contains(where: \.withheld) else { return }
    name = profile.name
    image = profile.image
  }
}

struct PreviewSource: Sendable {
  enum Content: Sendable {
    case excerpt(String)
    case post(id: String, authorID: String)
  }

  let actor: Actor
  let content: Content

  init?(post payload: JSON, authorID: String, users: [JSON]) {
    guard let excerpt = excerpt(of: payload["text"]?.string) else { return nil }
    actor = Actor(authorID, in: users)
    content = .excerpt(excerpt)
  }

  init?(actorID: String, postID: String, postAuthorID: String, users: [JSON], tweets: [JSON]) {
    actor = Actor(actorID, in: users)
    let matches = tweets.filter { $0["id"]?.string == postID }
    guard matches.count <= 1 else { return nil }
    if let post = matches.first {
      guard post["author_id"]?.string == postAuthorID else { return nil }
      if let excerpt = excerpt(of: post["text"]?.string) {
        content = .excerpt(excerpt)
        return
      }
    }
    content = .post(id: postID, authorID: postAuthorID)
  }
}

/// Always includes the follower's @username. Adds the name and avatar only when previews are enabled.
func followerFields(_ source: JSON, users: [JSON], previewEnabled: Bool) -> JSON {
  guard let source = Profile(source) else { return [:] }
  guard previewEnabled else { return ["follower_username": source.username.map(JSON.string)] }
  let profiles = [source] + users.compactMap { Profile($0) }.filter { $0.id == source.id }
  guard let username = profiles.lazy.compactMap(\.username).first else { return [:] }
  guard !profiles.contains(where: \.withheld) else { return ["follower_username": .string(username)] }
  let same = profiles.filter { $0.username?.lowercased() == username.lowercased() }
  return [
    "follower_username": .string(username),
    "follower_name": same.lazy.compactMap(\.name).first.map(JSON.string),
    "follower_image": same.lazy.compactMap(\.image).first.map(JSON.string),
  ]
}

/// Looks up public X data with a one-second limit so a slow response cannot delay the notification.
struct PreviewLookup: Sendable {
  let bearer: String
  let deps: Deps

  private func lookup<Value>(
    _ path: String, purpose: String? = nil, parse: (JSON) -> Value?, usable: (Value) -> Bool
  ) async -> Value? {
    func observe(_ outcome: String, _ status: Int? = nil) {
      Log.object(
        .info,
        [
          "event": "x_preview_lookup",
          "purpose": purpose.map(JSON.string),
          "outcome": .string(outcome),
          "status": status.map { JSON($0) },
        ])
    }
    let response: Response
    do {
      response = try await deps.fetch(.x(path, bearer: bearer), .seconds(1))
    } catch {
      observe(errorName(error) == "TimeoutError" ? "timeout" : "transport_error")
      return nil
    }
    let status = response.status.code
    guard (200..<300).contains(status) else {
      observe("http_error", status)
      return nil
    }
    guard response.body.count <= 8192, let json = JSON.parse(utf8: response.body), let value = parse(json) else {
      observe("invalid_response", status)
      return nil
    }
    guard usable(value) else {
      observe("unavailable_profile", status)
      return nil
    }
    observe("found", status)
    return value
  }

  /// Looks up the sender regardless of profile visibility. The details are encrypted for the
  /// recipient's device only.
  func dmSender(_ senderID: String) async -> JSON? {
    let found = await lookup(
      "/2/users/\(senderID)?user.fields=profile_image_url", purpose: "dm_sender",
      parse: { $0["data"].map { NotificationCore.dmSender(senderID, $0) } }, usable: { $0 != nil })
    return found ?? nil
  }

  private func author(_ authorID: String) async -> Actor? {
    await lookup(
      "/2/users/\(authorID)?user.fields=profile_image_url%2Cwithheld",
      parse: { json in
        json["data"].flatMap { Profile($0)?.id == authorID ? Actor(authorID, in: [$0]) : nil }
      }, usable: { $0.username != nil })
  }

  private func postExcerpt(_ postID: String, authorID: String) async -> String? {
    let post = await lookup(
      "/2/tweets/\(postID)?expansions=author_id",
      parse: { json in json["data"].flatMap { $0["id"]?.string != nil && $0["author_id"]?.string != nil ? $0 : nil } },
      usable: { $0["id"]?.string == postID && $0["author_id"]?.string == authorID })
    return excerpt(of: post?["text"]?.string)
  }

  static func resolve(_ source: PreviewSource?, bearer: String?, _ deps: Deps, allowPostLookup: Bool) async -> JSON? {
    guard let source else { return nil }
    let lookup = bearer.flatMap { $0.isEmpty ? nil : PreviewLookup(bearer: $0, deps: deps) }
    if case .post = source.content, lookup == nil || !allowPostLookup { return nil }
    async let actor = source.actor.username == nil ? lookup?.author(source.actor.id) : source.actor
    let excerpt: String? =
      switch source.content {
      case .excerpt(let excerpt): excerpt
      case .post(let id, let authorID): await lookup?.postExcerpt(id, authorID: authorID)
      }
    guard let actor = await actor, let author = actor.username, let excerpt else { return nil }
    return [
      "author": .string(author),
      "excerpt": .string(excerpt),
      "author_name": actor.name.map(JSON.string),
      "author_image": actor.image.map(JSON.string),
    ]
  }
}

/// The library logs uncaught errors in full. Keeps only the name so the log cannot carry external text.
struct UncaughtError: Error, CustomStringConvertible {
  let description: String

  static func hidingDetails<Value>(_ body: () async throws -> Value) async throws -> Value {
    do {
      return try await body()
    } catch {
      throw UncaughtError(description: errorName(error))
    }
  }
}

/// Exception names such as TimeoutError. Never report messages, which may hold external strings.
func errorName(_ error: any Error) -> String {
  let name =
    switch error {
    case WorkersError.javaScript(let name, _): name
    case WebCryptoError.operationFailed(let name, _): name
    default: "unknown"
    }
  return name.matches(1...64, isLetter) ? name : "unknown"
}
