import CloudflareWorkers

// Forwards to POST /v1/notifications per the retry policy in notification-service ADR-0009.

package enum RelayOutcome: Equatable, Sendable {
  case accepted
  case duplicate
  /// Ask the webhook sender to retry later for 409, 429, 5xx, or network errors.
  case retryLater(seconds: Int)
  /// Credentials rejected (401, 403). Skip retries until the user replaces the relay credential.
  case unauthorized(status: Int)
  /// Permanent relay rejection (413, 415, 422, etc.). Do not retry.
  case rejected
  /// Redirects, 404, or 405 indicate an incorrect RELAY_URL. Following redirects could send credentials
  /// and events to another destination.
  case misdirected

  package var name: String {
    switch self {
    case .accepted: "accepted"
    case .duplicate: "duplicate"
    case .retryLater: "retry_later"
    case .unauthorized: "unauthorized"
    case .rejected: "rejected"
    case .misdirected: "misdirected"
    }
  }
}

/// Keeps outbound requests within the Workers free plan's limit of 50. When exhausted, the relay call
/// returns `retryLater` so the webhook sender can try again.
struct SubrequestBudget {
  var remaining = 45
}

enum Relay {
  /// Events older than one day will be discarded.
  private static let maximumRetryAfter = 24 * 60 * 60
  private static let maximumAttempts = 3
  /// Only wait inline for short Retry-After values. Leave longer retries to the webhook sender.
  private static let maximumInlineWait = 5
  /// Longer than the relay's 60-second delivery timeout (notification-service ADR-0009). An earlier
  /// retry could receive 409 while delivery is still in progress.
  private static let timeout: Duration = .seconds(70)

  static func send(_ event: JSON, to config: RelayConfig, _ deps: Deps) async -> RelayOutcome {
    var budget = SubrequestBudget()
    return await send(event, to: config, deps, budget: &budget)
  }

  static func send(
    _ event: JSON, to config: RelayConfig, _ deps: Deps, budget: inout SubrequestBudget
  ) async -> RelayOutcome {
    var retryAfter = 1
    for attempt in 1...maximumAttempts {
      guard budget.remaining > 0 else { break }
      budget.remaining -= 1
      let response: Response
      do {
        let request = try Request(
          method: .post, url: config.endpoint,
          headers: [.authorization: "Bearer \(config.token)", .contentType: "application/json"],
          body: Array(event.text.utf8))
        response = try await deps.fetch(request, timeout)
      } catch {
        // Retry network failures and timeouts after a short delay.
        retryAfter = 1
        if attempt < maximumAttempts { await deps.sleep(retryAfter * 1000) }
        continue
      }
      switch response.status.code {
      case 202: return response.json()?["status"]?.string == "duplicate" ? .duplicate : .accepted
      case 401, 403: return .unauthorized(status: response.status.code)
      case 300..<400, 404, 405: return .misdirected
      case 400..<500 where response.status.code != 409 && response.status.code != 429: return .rejected
      default: break
      }
      let header = response.headers[.retryAfter] ?? ""
      retryAfter = min(header.matches(1...6, isDigit) ? Int(header) ?? 60 : 60, maximumRetryAfter)
      if retryAfter > maximumInlineWait || attempt == maximumAttempts { break }
      await deps.sleep(retryAfter * 1000)
    }
    return .retryLater(seconds: retryAfter)
  }
}
