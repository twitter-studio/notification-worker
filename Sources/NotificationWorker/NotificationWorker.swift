import CloudflareWorkers
import NotificationCore

@main
struct NotificationWorker: Worker {
  static var durableObjects: [String: any DurableObject.Type] { ["PairingStore": PairingStore.self] }

  func maximumBodySize(for request: HTTPRequest) -> Int? { App.maximumBodySize(for: request.pathWithoutQuery) }

  func responseToOversizedBody(for request: HTTPRequest) -> Response {
    App.responseToOversizedBody(for: request.pathWithoutQuery)
  }

  func fetch(_ request: Request, env: Env, context: ExecutionContext) async throws -> Response {
    let settings = Settings(env)
    return try await App.handle(request, settings, .live(settings))
  }

  func queue(_ batch: MessageBatch, env: Env, context: ExecutionContext) async throws {
    let settings = Settings(env)
    try await handleQueue(batch.messages, settings, .live(settings))
  }

  func scheduled(_ event: ScheduledEvent, env: Env, context: ExecutionContext) async throws {
    let settings = Settings(env)
    try await App.runSchedule(settings, .live(settings))
  }
}
