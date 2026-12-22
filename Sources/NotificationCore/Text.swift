package func isDigit(_ byte: UInt8) -> Bool { (0x30...0x39).contains(byte) }

package func isLetter(_ byte: UInt8) -> Bool { (0x41...0x5A).contains(byte) || (0x61...0x7A).contains(byte) }

package func isWord(_ byte: UInt8) -> Bool { isDigit(byte) || isLetter(byte) || byte == UInt8(ascii: "_") }

package func isBase64URL(_ byte: UInt8) -> Bool { isWord(byte) || byte == UInt8(ascii: "-") }

package func isBase64(_ byte: UInt8) -> Bool {
  isDigit(byte) || isLetter(byte) || byte == UInt8(ascii: "+") || byte == UInt8(ascii: "/")
}

package func isLowercaseHex(_ byte: UInt8) -> Bool { isDigit(byte) || (0x61...0x66).contains(byte) }

package func hexDigit(_ byte: UInt8) -> UInt8? {
  switch byte {
  case 0x30...0x39: byte - 0x30
  case 0x41...0x46: byte - 0x41 + 10
  case 0x61...0x66: byte - 0x61 + 10
  default: nil
  }
}

package func hex(_ bytes: some Sequence<UInt8>) -> String {
  let digits = Array("0123456789abcdef".utf8)
  return String(decoding: bytes.flatMap { [digits[Int($0 >> 4)], digits[Int($0 & 15)]] }, as: UTF8.self)
}

extension Array<UInt8> {
  var withoutByteOrderMark: ArraySlice<UInt8> { starts(with: [0xEF, 0xBB, 0xBF]) ? dropFirst(3) : self[...] }
}

extension StringProtocol {
  /// Every byte satisfies `allowed` and the length is within `count`.
  package func matches(_ count: ClosedRange<Int>, _ allowed: (UInt8) -> Bool) -> Bool {
    count.contains(utf8.count) && utf8.allSatisfy(allowed)
  }

  /// The rest after an exact byte prefix. `hasPrefix` compares canonical equivalents instead.
  package func after(_ prefix: String) -> String? {
    utf8.starts(with: prefix.utf8) ? String(decoding: utf8.dropFirst(prefix.utf8.count), as: UTF8.self) : nil
  }

  /// JavaScript's `length`.
  package var length: Int { utf16.count }
}

extension String {
  /// A prefix followed by 43 Base64URL characters, the format of every generated token.
  package func isToken(_ prefix: String) -> Bool { after(prefix)?.matches(43...43, isBase64URL) == true }

  /// `[1-9][0-9]{0,18}`
  package var isSnowflake: Bool { matches(1...19, isDigit) && utf8.first != UInt8(ascii: "0") }

  package var isUUID: Bool {
    let bytes = Array(utf8)
    guard bytes.count == 36 else { return false }
    for (index, byte) in bytes.enumerated() {
      if [8, 13, 18, 23].contains(index) {
        guard byte == UInt8(ascii: "-") else { return false }
      } else if hexDigit(byte) == nil {
        return false
      }
    }
    if self == "00000000-0000-0000-0000-000000000000" || self == "ffffffff-ffff-ffff-ffff-ffffffffffff" { return true }
    return (0x31...0x38).contains(bytes[14]) && "89abAB".utf8.contains(bytes[19])
  }

  /// JavaScript's `trim`.
  package var trimmed: String {
    var scalars = unicodeScalars[...]
    while let first = scalars.first, first.isJavaScriptSpace { scalars.removeFirst() }
    while let last = scalars.last, last.isJavaScriptSpace { scalars.removeLast() }
    return String(scalars)
  }

  /// Replaces every run of whitespace with one space.
  package var collapsingSpaces: String {
    var result = String.UnicodeScalarView()
    var inSpace = false
    for scalar in unicodeScalars {
      if !scalar.isJavaScriptSpace {
        result.append(scalar)
      } else if !inSpace {
        result.append(" ")
      }
      inSpace = scalar.isJavaScriptSpace
    }
    return String(result)
  }
}

extension Unicode.Scalar {
  /// JavaScript's `\s`, which differs from Unicode White_Space for U+0085 and U+FEFF.
  var isJavaScriptSpace: Bool {
    switch value {
    case 0x09...0x0D, 0x20, 0xA0, 0x1680, 0x2000...0x200A, 0x2028, 0x2029, 0x202F, 0x205F, 0x3000, 0xFEFF: true
    default: false
    }
  }

  /// Control characters, lone surrogates and bidi controls, which could disguise displayed text.
  var isUnsafeToDisplay: Bool {
    properties.generalCategory == .control || self == JSON.loneSurrogate || properties.isBidiControl
  }
}

extension Sequence where Element: Hashable {
  package var unique: [Element] {
    var seen: Set<Element> = []
    return filter { seen.insert($0).inserted }
  }
}

/// Compares in time that depends only on the length.
package func constantTimeEqual(_ a: String, _ b: String) -> Bool {
  let a = Array(a.utf8), b = Array(b.utf8)
  guard a.count == b.count else { return false }
  return zip(a, b).reduce(UInt8(0)) { $0 | ($1.0 ^ $1.1) } == 0
}

package enum Base64 {
  private static let standard = Array("ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789+/".utf8)
  private static let urlSafe = Array("ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789-_".utf8)

  package static func encode(_ bytes: [UInt8]) -> String { encode(bytes, standard, padded: true) }

  package static func encodeURL(_ bytes: [UInt8]) -> String { encode(bytes, urlSafe, padded: false) }

  private static func encode(_ bytes: [UInt8], _ alphabet: [UInt8], padded: Bool) -> String {
    var out: [UInt8] = []
    out.reserveCapacity((bytes.count + 2) / 3 * 4)
    for start in stride(from: 0, to: bytes.count, by: 3) {
      let group = bytes[start..<min(start + 3, bytes.count)]
      var bits: UInt32 = 0
      for offset in 0..<3 { bits = bits << 8 | UInt32(offset < group.count ? group[start + offset] : 0) }
      for position in 0..<4 {
        if position <= group.count {
          out.append(alphabet[Int(bits >> UInt32(18 - 6 * position) & 63)])
        } else if padded {
          out.append(UInt8(ascii: "="))
        }
      }
    }
    return String(decoding: out, as: UTF8.self)
  }

  /// Accepts both alphabets. Trailing bits are ignored, so callers that need a canonical encoding must
  /// encode the result again and compare.
  package static func decode(_ text: String) -> [UInt8]? {
    var bits: UInt32 = 0
    var count = 0
    var out: [UInt8] = []
    var bytes = text.utf8[...]
    while bytes.last == UInt8(ascii: "=") { bytes.removeLast() }
    for byte in bytes {
      let value: UInt8
      switch byte {
      case 0x41...0x5A: value = byte - 0x41
      case 0x61...0x7A: value = byte - 0x61 + 26
      case 0x30...0x39: value = byte - 0x30 + 52
      case UInt8(ascii: "+"), UInt8(ascii: "-"): value = 62
      case UInt8(ascii: "/"), UInt8(ascii: "_"): value = 63
      default: return nil
      }
      bits = bits << 6 | UInt32(value)
      count += 6
      if count >= 8 {
        count -= 8
        out.append(UInt8(truncatingIfNeeded: bits >> UInt32(count)))
      }
    }
    return count == 6 ? nil : out
  }
}

package enum FormEncoding {
  private static func percentEncode(_ text: String, keeping kept: String, spaceAsPlus: Bool) -> String {
    var out: [UInt8] = []
    for byte in text.utf8 {
      if isDigit(byte) || isLetter(byte) || kept.utf8.contains(byte) {
        out.append(byte)
      } else if byte == 0x20, spaceAsPlus {
        out.append(UInt8(ascii: "+"))
      } else {
        out += "%\(hex([byte]).uppercased())".utf8
      }
    }
    return String(decoding: out, as: UTF8.self)
  }

  /// Matches `new URLSearchParams(pairs).toString()`.
  package static func encode(_ pairs: [(String, String)]) -> String {
    pairs.map { name, value in
      [name, value].map { percentEncode($0, keeping: "*-._", spaceAsPlus: true) }.joined(separator: "=")
    }.joined(separator: "&")
  }

  /// Form-URL-encodes the Basic auth ID and secret before joining them (RFC 6749 section 2.3.1).
  package static func basicAuthorization(id: String, secret: String) -> String {
    let credentials = [id, secret].map { percentEncode($0, keeping: "-_.!~*'()", spaceAsPlus: true) }
    return "Basic \(Base64.encode(Array(credentials.joined(separator: ":").utf8)))"
  }
}

extension String {
  /// Embedded Swift has no `contains` for strings.
  func hasText(_ other: String) -> Bool {
    let text = Array(utf8), part = Array(other.utf8)
    guard text.count >= part.count else { return false }
    return (0...(text.count - part.count)).contains { text[$0...].starts(with: part) }
  }
}
