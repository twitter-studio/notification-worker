import CloudflareWorkers
import NotificationCore

/// Runs the same code as the deployed Worker. Tests can also call internal functions by posting JSON
/// arguments to `https://harness.test/<function>` and replace outbound calls through extra bindings.
@main
struct TestHarness: Worker {
  private static let host = "harness.test"

  static var durableObjects: [String: any DurableObject.Type] { ["PairingStore": TestPairingStore.self] }

  func maximumBodySize(for request: HTTPRequest) -> Int? {
    request.authority == Self.host ? nil : App.maximumBodySize(for: request.pathWithoutQuery)
  }

  func responseToOversizedBody(for request: HTTPRequest) -> Response {
    App.responseToOversizedBody(for: request.pathWithoutQuery)
  }

  private func deps(_ settings: Settings) -> Deps {
    let live = Deps.live(settings)
    guard (try? settings.env.service("TEST_FETCH")) != nil else { return live }
    return Deps(
      fetch: { try await Deps.send($0, through: try settings.env.service("TEST_FETCH"), timeout: $1) },
      sleep: { milliseconds in
        guard let request = try? Request(url: "https://\(Self.host)/\(milliseconds)") else { return }
        _ = try? await settings.env.service("TEST_SLEEP").fetch(request)
      },
      enqueue: live.enqueue)
  }

  func fetch(_ request: Request, env: Env, context: ExecutionContext) async throws -> Response {
    let settings = Settings(env)
    guard request.head.authority == Self.host else {
      return try await App.handle(request, settings, deps(settings))
    }
    let arguments = JSON.parse(utf8: request.body)?.array ?? []
    let value = try await call(String(request.path.dropFirst()), arguments, settings, deps(settings))
    let reply: JSON = ["value": value]
    return Response(reply.text)
  }

  func queue(_ batch: MessageBatch, env: Env, context: ExecutionContext) async throws {
    let settings = Settings(env)
    try await handleQueue(batch.messages, settings, deps(settings))
  }

  private struct InvalidCall: Error {}

  private func call(_ function: String, _ a: [JSON], _ settings: Settings, _ deps: Deps) async throws -> JSON? {
    func string(_ index: Int) throws -> String {
      guard index < a.count, let value = a[index].string else { throw InvalidCall() }
      return value
    }
    func integer(_ index: Int) -> Int64 { (index < a.count ? a[index].integer : nil) ?? JavaScript.now() }
    func types(_ json: JSON?) -> [NotificationType] { (json?.strings ?? []).compactMap(NotificationType.init) }
    func store() throws -> PairingClient {
      guard let store = PairingClient(settings) else { throw InvalidCall() }
      return store
    }

    switch function {
    case "sealDmPreview":
      return try await DMPreview.seal(
        a[0], key: string(1), recipient: string(2), routeID: string(3), eventID: string(4), occurredAt: string(5)
      ).map(JSON.string)
    case "normalizeMockEvents":
      guard let (events, dropped) = MockWebhook(a[0])?.relayEvents(now: integer(1)) else { throw InvalidCall() }
      return ["events": .array(events), "dropped": JSON(dropped)]
    case "recordDelivery":
      guard let type = NotificationType(rawValue: try string(0)) else { throw InvalidCall() }
      Observation.delivery(type, outcome: try string(1)).record()
    case "recordQueueState": await recordQueueState(settings, now: integer(0))
    case "refreshAuthorization":
      switch await Refresh.run(a[0], settings, deps) {
      case .refreshed(let grant): return ["kind": "refreshed", "grant": grant]
      case .retry(let status, let reason):
        return ["kind": "retry", "status": status.map { JSON($0) } ?? .null, "reason": .string(reason)]
      case .reauthorize(let status, let reason):
        return ["kind": "reauthorize", "status": JSON(status), "reason": .string(reason)]
      }
    case "applyRouteChanges":
      switch RouteChange(a[0], others: a[1].array ?? [], a[2], now: integer(3)) {
      case .conflict: return ["kind": "conflict"]
      case .limited: return ["kind": "limited"]
      case .unchanged: return ["kind": "unchanged"]
      case .changed(let route): return ["kind": "changed", "route": route]
      }
    case "issuePairingCode":
      return try await store().issuePairingCode(
        recipient: string(0), managementHash: string(1), types: types(a[2])
      ).map(JSON.string)
    case "ensureSubscriptions":
      let options = a[0]
      func option(_ name: String) throws -> String {
        guard let value = options[name]?.string else { throw InvalidCall() }
        return value
      }
      let subscriptions = Subscriptions(
        store: try store(), recipient: try option("recipient"), bearer: try option("bearer"), deps: deps)
      let attempt = Subscriptions.Attempt(
        types: types(options["types"]), webhookID: try option("webhookID"), userToken: try option("userToken"),
        workerID: try option("workerID"), id: try option("attempt"), deadline: options["deadline"]?.integer ?? 0,
        extendLease: { until in
          let request = try Request(url: "https://\(Self.host)/\(until)")
          return try await settings.env.service("TEST_LEASE").fetch(request).text == "true"
        })
      return .bool(await subscriptions.ensure(attempt))
    case "releaseWorkerSubscriptions":
      let bearer = settings["X_APP_BEARER_TOKEN"] ?? ""
      try await Subscriptions(store: store(), recipient: string(0), bearer: bearer, deps: deps)
        .release(budget: a.count > 1 ? integer(1) : Subscriptions.cleanupBudget)
    case "cleanupWorkerSubscriptions":
      try await Subscriptions.cleanUp(settings, store(), deps, limit: a.count > 0 ? Int(integer(0)) : 3)
    case "connectConfig":
      return try await ConnectConfig(settings, PairingClient(settings)).map { ["webhookID": .string($0.webhookID)] }
    case "deliveryTargets":
      return .array(
        try await RelayTarget.all(settings).map { target in
          [
            "recipient": .string(target.recipient),
            "routeID": .string(target.routeID),
            "config": ["endpoint": .string(target.config.endpoint), "token": .string(target.config.token)],
            "eventTypes": JSON(target.types.map { $0.rawValue }),
            "dmPreviewKey": target.dmPreviewKey.map(JSON.string),
          ]
        })
    case "sourceKey": return .string(sourceKey(try string(0)))
    case "relayEndpoint": return .string(try RelayConfig.endpoint(string(0)))
    case "relayBinding":
      let config = RelayConfig(endpoint: try string(0), token: try string(1))
      return .string(try await relayBinding(config, recipient: string(2), routeID: string(3)))
    case "xEventID":
      guard let type = NotificationType(rawValue: try string(2)) else { throw InvalidCall() }
      return .string(try await xEventID(secret: string(0), recipient: string(1), type: type, sourceID: string(3)))
    default: throw InvalidCall()
    }
    return nil
  }
}

/// Adds access to the grants, which exist only in memory.
final class TestPairingStore: DurableObject {
  private let store: PairingStore

  init(storage: DurableObjectStorage, env: Env) { store = PairingStore(storage: storage, env: env) }

  func fetch(_ request: Request) async throws -> Response {
    guard request.path == "/test-grants" else { return try await store.fetch(request) }
    if let grants = JSON.parse(utf8: request.body)?.object {
      store.dmPreviewGrants = grants.entries.map { ($0.key, $0.value) }
    }
    return Response(JSON(store.dmPreviewGrants.map { $0.key }).text)
  }

  func alarm() async throws { try await store.alarm() }
}
