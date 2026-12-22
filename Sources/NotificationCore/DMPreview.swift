import WebCrypto

/// Encrypts DM previews so that only the paired device can read them.
package enum DMPreview {
  static func isKey(_ value: String) -> Bool {
    value.matches(43...43, isBase64URL) && "AEIMQUYcgkosw048".utf8.contains(value.utf8.last ?? 0)
  }

  static func isSealed(_ value: String) -> Bool { value.matches(39...3400, isBase64URL) }

  /// Plaintext size limit for APNs. With a 12-byte nonce and 16-byte tag, the Base64URL string must
  /// fit in 3,400 characters.
  private static let maximumPlaintext = 2522

  static func keyID(_ key: String) async throws -> String {
    Base64.encodeURL(try await sha256("twitter-studio/dm-preview-key/v1\n\(key)"))
  }

  /// Drops the key change, avatar URL, name, then sender to fit the size limit. Large X Chat key
  /// changes and encrypted events left no room for names and avatars (2026-11-12, #75, #77). Direct
  /// conversation keys rarely change. The device can verify messages using the key change saved during
  /// setup. After a key change, previews require setup again and the sender appears unverified
  /// (tweetbox #450). The owner prioritized showing the sender's name and avatar over always
  /// decrypting previews. When the name is dropped, the device shows the username in the title.
  private static func smaller(_ source: JSON) -> [(source: JSON, dropped: String)] {
    var source = source
    var steps: [(source: JSON, dropped: String)] = [(source, "none")]
    source["conversation_key_change_event"] = nil
    steps.append((source, "key_change"))
    source["sender"]?["profile_image_url"] = nil
    steps.append((source, "profile_image"))
    source["sender"]?["name"] = nil
    steps.append((source, "name"))
    source["sender"] = nil
    steps.append((source, "sender"))
    return steps
  }

  package static func seal(
    _ source: JSON, key: String, recipient: String, routeID: String, eventID: String, occurredAt: String
  ) async throws -> String? {
    var fitting: (plaintext: [UInt8], dropped: String)?
    for step in smaller(source) {
      var candidate = step.source
      let dropped = step.dropped
      candidate["occurred_at"] = .string(occurredAt)
      let plaintext = Array(candidate.text.utf8)
      guard plaintext.count <= maximumPlaintext else { continue }
      fitting = (plaintext, dropped)
      break
    }
    // Log only the omission step. DM type and sender presence fall outside the logging policy, which
    // permits counts, setting names, and error names only.
    Log.object(.info, ["event": "dm_preview_sealed", "outcome": .string(fitting?.dropped ?? "too_large")])
    guard let fitting else { return nil }
    let sealed = try await seal(
      fitting.plaintext, key: key, authenticating: "twitter-studio/dm-preview/v1\n\(recipient)\n\(routeID)\n\(eventID)")
    return Base64.encodeURL(sealed)
  }

  /// A 12-byte nonce, the ciphertext, and a 16-byte tag.
  static func seal(_ plaintext: [UInt8], key: String, authenticating data: String) async throws -> [UInt8] {
    guard let bytes = Base64.decode(key) else { throw WebCryptoError.invalidKeySize(0) }
    return try await AES.GCM.Key(data: bytes).seal(plaintext, authenticating: Array(data.utf8)).combined
  }
}
