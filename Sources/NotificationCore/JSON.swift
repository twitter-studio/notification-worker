package enum JSON: Sendable, Equatable {
  case null
  case bool(Bool)
  case number(Double)
  case string(String)
  case array([JSON])
  case object(JSONObject)
}

/// Keeps insertion order like JavaScript objects so stored values and request bodies stay comparable.
package struct JSONObject: Sendable, Equatable {
  package private(set) var keys: [String] = []
  private var values: [String: JSON] = [:]

  package init() {}

  package subscript(key: String) -> JSON? {
    get { values[key] }
    set {
      if let newValue {
        if values.updateValue(newValue, forKey: key) == nil { keys.append(key) }
      } else if values.removeValue(forKey: key) != nil {
        keys.removeAll { $0 == key }
      }
    }
  }

  package var isEmpty: Bool { keys.isEmpty }
  package var entries: [(key: String, value: JSON)] { keys.map { ($0, values[$0] ?? .null) } }

  package func merging(_ other: JSONObject) -> JSONObject {
    var merged = self
    for (key, value) in other.entries { merged[key] = value }
    return merged
  }
}

extension JSON: ExpressibleByStringInterpolation, ExpressibleByIntegerLiteral, ExpressibleByBooleanLiteral,
  ExpressibleByArrayLiteral, ExpressibleByDictionaryLiteral
{
  package init(stringLiteral value: String) { self = .string(value) }
  package init(integerLiteral value: Int) { self = .number(Double(value)) }
  package init(booleanLiteral value: Bool) { self = .bool(value) }
  package init(arrayLiteral elements: JSON...) { self = .array(elements) }

  /// Omits nil values, like `JSON.stringify` does for undefined.
  package init(dictionaryLiteral elements: (String, JSON?)...) {
    var object = JSONObject()
    for (key, value) in elements { object[key] = value }
    self = .object(object)
  }
}

extension JSON {
  package init(_ value: String) { self = .string(value) }
  package init(_ value: Int) { self = .number(Double(value)) }
  package init(_ value: Int64) { self = .number(Double(value)) }
  package init(_ values: [String]) { self = .array(values.map(JSON.string)) }

  package subscript(key: String) -> JSON? {
    get { object?[key] }
    set {
      guard case .object(var object) = self else { return }
      object[key] = newValue
      self = .object(object)
    }
  }

  package var object: JSONObject? { if case .object(let value) = self { value } else { nil } }
  package var array: [JSON]? { if case .array(let value) = self { value } else { nil } }
  package var string: String? { if case .string(let value) = self { value } else { nil } }
  package var double: Double? { if case .number(let value) = self { value } else { nil } }
  package var bool: Bool? { if case .bool(let value) = self { value } else { nil } }
  package var strings: [String]? {
    guard let array else { return nil }
    let strings = array.compactMap { $0.string }
    return strings.count == array.count ? strings : nil
  }

  /// Integers JavaScript represents exactly. Converting a larger Double would trap.
  package var integer: Int64? {
    guard let double, double.magnitude <= 9_007_199_254_740_991 else { return nil }
    return Int64(exactly: double)
  }
}

extension JSON {
  package var text: String {
    var out: [UInt8] = []
    write(to: &out)
    return String(decoding: out, as: UTF8.self)
  }

  private func write(to out: inout [UInt8]) {
    switch self {
    case .null: out += "null".utf8
    case .bool(let value): out += (value ? "true" : "false").utf8
    case .number(let value): out += Self.format(value).utf8
    case .string(let value): Self.write(value, to: &out)
    case .array(let values):
      out.append(UInt8(ascii: "["))
      for (index, value) in values.enumerated() {
        if index > 0 { out.append(UInt8(ascii: ",")) }
        value.write(to: &out)
      }
      out.append(UInt8(ascii: "]"))
    case .object(let object):
      out.append(UInt8(ascii: "{"))
      for (index, (key, value)) in object.entries.enumerated() {
        if index > 0 { out.append(UInt8(ascii: ",")) }
        Self.write(key, to: &out)
        out.append(UInt8(ascii: ":"))
        value.write(to: &out)
      }
      out.append(UInt8(ascii: "}"))
    }
  }

  private static func write(_ value: String, to out: inout [UInt8]) {
    out.append(UInt8(ascii: "\""))
    for byte in value.utf8 {
      switch byte {
      case UInt8(ascii: "\""): out += "\\\"".utf8
      case UInt8(ascii: "\\"): out += "\\\\".utf8
      case 0x08: out += "\\b".utf8
      case 0x09: out += "\\t".utf8
      case 0x0A: out += "\\n".utf8
      case 0x0C: out += "\\f".utf8
      case 0x0D: out += "\\r".utf8
      case 0..<0x20: out += "\\u00\(hex([byte]))".utf8
      default: out.append(byte)
      }
    }
    out.append(UInt8(ascii: "\""))
  }

  private static func format(_ value: Double) -> String {
    guard value.isFinite else { return "null" }
    if let integer = JSON.number(value).integer { return String(integer) }
    return JavaScript.string(value)
  }
}

package struct JSONSyntaxError: Error {}

extension JSON {
  /// Stands in for a lone UTF-16 surrogate, which a Swift string cannot hold. A noncharacter cannot
  /// match any validated ID, and the preview filters remove it as they remove surrogates.
  package static let loneSurrogate: Unicode.Scalar = Unicode.Scalar(0xFDD0 as UInt32)!

  package static func parse(_ text: String) throws(JSONSyntaxError) -> JSON {
    var parser = Parser(bytes: Array(text.utf8))
    let value = try parser.value(depth: 0)
    parser.skipWhitespace()
    guard parser.index == parser.bytes.count else { throw JSONSyntaxError() }
    return value
  }

  /// Decodes like a fatal `TextDecoder`: rejects invalid UTF-8 and skips a byte order mark.
  package static func parse(utf8 bytes: [UInt8]) -> JSON? {
    guard let text = String(validating: bytes.withoutByteOrderMark, as: UTF8.self) else { return nil }
    return try? parse(text)
  }

  private struct Parser {
    let bytes: [UInt8]
    var index = 0

    private var next: UInt8? { index < bytes.count ? bytes[index] : nil }

    mutating func skipWhitespace() {
      while let byte = next, byte == 0x20 || byte == 0x0A || byte == 0x0D || byte == 0x09 { index += 1 }
    }

    private mutating func take(_ byte: UInt8) -> Bool {
      guard next == byte else { return false }
      index += 1
      return true
    }

    private mutating func expect(_ literal: StaticString, _ value: JSON) throws(JSONSyntaxError) -> JSON {
      for byte in "\(literal)".utf8 where !take(byte) { throw JSONSyntaxError() }
      return value
    }

    mutating func value(depth: Int) throws(JSONSyntaxError) -> JSON {
      // Bound recursion: exhausting the Wasm stack would break the instance for later requests.
      guard depth < 128 else { throw JSONSyntaxError() }
      skipWhitespace()
      switch next {
      case UInt8(ascii: "{"): return try object(depth: depth)
      case UInt8(ascii: "["): return try array(depth: depth)
      case UInt8(ascii: "\""): return .string(try string())
      case UInt8(ascii: "t"): return try expect("true", .bool(true))
      case UInt8(ascii: "f"): return try expect("false", .bool(false))
      case UInt8(ascii: "n"): return try expect("null", .null)
      default: return try number()
      }
    }

    private mutating func object(depth: Int) throws(JSONSyntaxError) -> JSON {
      index += 1
      var object = JSONObject()
      skipWhitespace()
      if take(UInt8(ascii: "}")) { return .object(object) }
      while true {
        skipWhitespace()
        guard next == UInt8(ascii: "\"") else { throw JSONSyntaxError() }
        let key = try string()
        skipWhitespace()
        guard take(UInt8(ascii: ":")) else { throw JSONSyntaxError() }
        object[key] = try value(depth: depth + 1)
        skipWhitespace()
        if take(UInt8(ascii: ",")) { continue }
        guard take(UInt8(ascii: "}")) else { throw JSONSyntaxError() }
        return .object(object)
      }
    }

    private mutating func array(depth: Int) throws(JSONSyntaxError) -> JSON {
      index += 1
      var values: [JSON] = []
      skipWhitespace()
      if take(UInt8(ascii: "]")) { return .array(values) }
      while true {
        values.append(try value(depth: depth + 1))
        skipWhitespace()
        if take(UInt8(ascii: ",")) { continue }
        guard take(UInt8(ascii: "]")) else { throw JSONSyntaxError() }
        return .array(values)
      }
    }

    private mutating func codeUnit() throws(JSONSyntaxError) -> UInt32 {
      var value: UInt32 = 0
      for _ in 0..<4 {
        guard let byte = next, let digit = hexDigit(byte) else { throw JSONSyntaxError() }
        value = value << 4 | UInt32(digit)
        index += 1
      }
      return value
    }

    private mutating func string() throws(JSONSyntaxError) -> String {
      index += 1
      var out: [UInt8] = []
      while let byte = next {
        index += 1
        switch byte {
        case UInt8(ascii: "\""): return String(decoding: out, as: UTF8.self)
        case 0..<0x20: throw JSONSyntaxError()
        case UInt8(ascii: "\\"): try escape(into: &out)
        default: out.append(byte)
        }
      }
      throw JSONSyntaxError()
    }

    private mutating func escape(into out: inout [UInt8]) throws(JSONSyntaxError) {
      guard let byte = next else { throw JSONSyntaxError() }
      index += 1
      switch byte {
      case UInt8(ascii: "\""), UInt8(ascii: "\\"), UInt8(ascii: "/"): out.append(byte)
      case UInt8(ascii: "b"): out.append(0x08)
      case UInt8(ascii: "f"): out.append(0x0C)
      case UInt8(ascii: "n"): out.append(0x0A)
      case UInt8(ascii: "r"): out.append(0x0D)
      case UInt8(ascii: "t"): out.append(0x09)
      case UInt8(ascii: "u"):
        var code = try codeUnit()
        if (0xD800...0xDBFF).contains(code) {
          let afterHigh = index
          if take(UInt8(ascii: "\\")), take(UInt8(ascii: "u")), case let low = try codeUnit(),
            (0xDC00...0xDFFF).contains(low)
          {
            code = 0x10000 + ((code - 0xD800) << 10) + (low - 0xDC00)
          } else {
            index = afterHigh
          }
        }
        out += String(Unicode.Scalar(code) ?? JSON.loneSurrogate).utf8
      default: throw JSONSyntaxError()
      }
    }

    private mutating func digits() -> Bool {
      let start = index
      while let byte = next, isDigit(byte) { index += 1 }
      return index > start
    }

    private mutating func number() throws(JSONSyntaxError) -> JSON {
      let start = index
      _ = take(UInt8(ascii: "-"))
      if !take(UInt8(ascii: "0")) {
        guard digits() else { throw JSONSyntaxError() }
      }
      if take(UInt8(ascii: ".")) {
        guard digits() else { throw JSONSyntaxError() }
      }
      if take(UInt8(ascii: "e")) || take(UInt8(ascii: "E")) {
        if !take(UInt8(ascii: "+")) { _ = take(UInt8(ascii: "-")) }
        guard digits() else { throw JSONSyntaxError() }
      }
      guard let value = Double(String(decoding: bytes[start..<index], as: UTF8.self)) else { throw JSONSyntaxError() }
      return .number(value)
    }
  }
}
