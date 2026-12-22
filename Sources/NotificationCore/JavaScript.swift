import JavaScriptKit

/// Host functions looked up on every call, so nothing outlives a replaced clock or console.
package enum JavaScript {
  package static func now() -> Int64 { Int64(JSObject.global.Date.object!.now!().number!) }

  package static func isoString(_ milliseconds: Int64) -> String {
    JSObject.global.Date.function!.new(Double(milliseconds)).toISOString!().string!
  }

  /// From 0 up to but not including `count`.
  package static func random(below count: Int) -> Int {
    Int(JSObject.global.Math.object!.random!().number! * Double(count))
  }

  package static func randomUUID() -> String { JSObject.global.crypto.object!.randomUUID!().string! }

  package static func string(_ value: Double) -> String { JSObject.global.String.function!(value).string! }

  package static func number(_ text: String) -> Double { JSObject.global.Number.function!(text).number ?? .nan }

  package static func sleep(milliseconds: Int) async {
    await withCheckedContinuation { continuation in
      let callback = JSOneshotClosure { _ in
        continuation.resume()
        return .undefined
      }
      _ = JSObject.global.setTimeout!(callback, milliseconds)
    }
  }
}

package enum Log {
  package enum Level: String { case log, info, error }

  package static func text(_ level: Level, _ fields: JSON) { write(level, fields.text.jsValue) }

  /// Logs an object rather than its JSON text. Workers Logs indexes both, and existing queries use both.
  package static func object(_ level: Level, _ fields: JSON) {
    write(level, JSObject.global.JSON.object!.parse!(fields.text))
  }

  private static func write(_ level: Level, _ value: JSValue) {
    _ = JSObject.global.console.object?[level.rawValue].function?(value)
  }
}

package struct WebURL: Sendable, Equatable {
  package let href, scheme, username, password, host, hostname, port, path, search, hash, origin: String

  package init?(_ text: String) {
    guard let url = try? JSObject.global.URL.function!.throws.new(text) else { return nil }
    func read(_ name: String) -> String { url[name].string ?? "" }
    href = read("href")
    scheme = read("protocol")
    username = read("username")
    password = read("password")
    host = read("host")
    hostname = read("hostname")
    port = read("port")
    path = read("pathname")
    search = read("search")
    hash = read("hash")
    origin = read("origin")
  }

  package var query: Query { Query(search) }
}

package struct Query: Sendable {
  package let items: [(name: String, value: String)]

  package init(_ text: String) {
    let entries = JSObject.global.Array.object!.from!(JSObject.global.URLSearchParams.function!.new(text))
    // JavaScriptKit cuts strings at the first NUL, which would hide the rest from validation. JSON
    // escapes it (zunda-pixel/swift-cloudflare-workers#9).
    let json = JSObject.global.JSON.object!.stringify!(entries).string ?? "[]"
    items = ((try? JSON.parse(json))?.array ?? []).compactMap { entry in
      guard let pair = entry.array, pair.count == 2, let name = pair[0].string, let value = pair[1].string else {
        return nil
      }
      return (name, value)
    }
  }

  package func all(_ name: String) -> [String] { items.filter { $0.name == name }.map(\.value) }
  package func first(_ name: String) -> String? { items.first { $0.name == name }?.value }
}

package struct TimedOut: Error {}

/// Throws after `milliseconds` even if the operation never finishes. A task group cannot do this
/// because it waits for every child, and a pending JavaScript promise cannot be cancelled.
package func withTimeout<Value: Sendable>(
  milliseconds: Int, _ operation: @escaping @Sendable () async throws -> Value
) async throws -> Value {
  let race = Race<Value>()
  return try await withCheckedThrowingContinuation { continuation in
    race.start(continuation, milliseconds: milliseconds)
    Task {
      do {
        race.finish(.success(try await operation()))
      } catch {
        race.finish(.failure(error))
      }
    }
  }
}

/// Unchecked because Workers run Wasm on one thread.
private final class Race<Value: Sendable>: @unchecked Sendable {
  private var continuation: CheckedContinuation<Value, any Error>?
  private var timer: JSValue = .undefined
  private var callback: JSOneshotClosure?

  func start(_ continuation: CheckedContinuation<Value, any Error>, milliseconds: Int) {
    self.continuation = continuation
    let callback = JSOneshotClosure { _ in
      self.callback = nil
      self.finish(.failure(TimedOut()))
      return .undefined
    }
    self.callback = callback
    timer = JSObject.global.setTimeout!(callback, milliseconds)
  }

  func finish(_ result: Result<Value, any Error>) {
    guard let continuation else { return }
    self.continuation = nil
    if let callback {
      _ = JSObject.global.clearTimeout!(timer)
      callback.release()
      self.callback = nil
    }
    continuation.resume(with: result)
  }
}

/// Unchecked because Workers run Wasm on one thread.
private final class Gathering<Value: Sendable>: @unchecked Sendable {
  private var continuation: CheckedContinuation<[Value], any Error>?
  private var values: [Value?]
  private var remaining: Int

  init(count: Int, _ continuation: CheckedContinuation<[Value], any Error>) {
    self.continuation = continuation
    values = Array(repeating: nil, count: count)
    remaining = count
  }

  func finish(_ index: Int, _ result: Result<Value, any Error>) {
    guard let continuation else { return }
    switch result {
    case .success(let value):
      values[index] = value
      remaining -= 1
      guard remaining == 0 else { return }
      self.continuation = nil
      continuation.resume(returning: values.compactMap { $0 })
    case .failure(let error):
      self.continuation = nil
      continuation.resume(throwing: error)
    }
  }
}

extension Array where Element: Sendable {
  /// Runs all transforms at once and keeps the order of the results. Throws the first error without
  /// waiting for the rest, which a task group cannot do.
  package func concurrentMap<Value: Sendable>(
    _ transform: @escaping @Sendable (Element) async throws -> Value
  ) async throws -> [Value] {
    guard !isEmpty else { return [] }
    return try await withCheckedThrowingContinuation { continuation in
      let gathering = Gathering<Value>(count: count, continuation)
      for (index, element) in enumerated() {
        Task {
          do {
            gathering.finish(index, .success(try await transform(element)))
          } catch {
            gathering.finish(index, .failure(error))
          }
        }
      }
    }
  }
}
