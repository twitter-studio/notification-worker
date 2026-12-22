# ADR-0010 — Write the Worker in Swift and compile it to WebAssembly

Status: Proposed / 2026-12-22

## Context

The owner wants this Worker in Swift, the language of Tweetbox, on top of [swift-cloudflare-workers](https://github.com/zunda-pixel/swift-cloudflare-workers) and [swift-webcrypto](https://github.com/zunda-pixel/swift-webcrypto). Endpoints, stored data, queued jobs, and settings must stay compatible because users update an existing Worker in place.

## Decision

`Sources/NotificationCore` holds all behavior. `src/swift.ts` starts the module once per isolate and forwards `fetch`, `queue`, `scheduled`, and Durable Object events.

- Keep the Durable Object class `PairingStore`, its migration tag, its object name, its storage keys, and the format of queued jobs. The Worker calls the object with `fetch` instead of RPC because the library has no RPC support.
- Commit the compiled program in `src/generated/`. The Deploy to Cloudflare button builds in an image without Swift. CI rebuilds the program on Linux with pinned tools and rejects a mismatch, so reviewers do not have to trust a binary. Contributors commit the files from that job because the macOS toolchain uses a different Clang.
- Test through a second program, `TestHarness`, that contains the same code and extra entry points. It is not committed or deployed.

## Differences from the TypeScript version

- The Worker refuses an oversized body before it checks credentials, rate limits, or settings. A disabled endpoint therefore answers 413 instead of 404 to an oversized body.
- The Worker rejects JSON nested deeper than 128 levels with 400.
- Response bodies are read together with the status. If X or the relay sends more than 1 MiB or breaks off, the Worker treats the call as a transport failure and retries, even after a 401 or 422.
- Swift does not overwrite DM preview keys and plaintext in memory after use. The TypeScript version cleared its own buffers.

## Alternatives considered

Building in the Deploy button would need a Swift toolchain in Workers Builds, which has none. Publishing the program as a release asset would make deployments depend on a download that this repository does not pin.

## Consequences and outstanding checks

- The compressed upload is about 2.1 MB. The Workers Free plan allows 3 MB.
- A trap in Swift, such as an integer overflow, breaks every later request in that isolate until Cloudflare replaces it. A JavaScript exception affected one request.
- CodeQL analyzes the TypeScript shim only.
- The first request in an isolate starts the Swift program and uses 23 to 43 ms of CPU time on Cloudflare, sometimes more. TypeScript used 0 to 10 ms. The Workers Free plan allows 10 ms per request. The test account accepts a custom CPU limit, which suggests a paid plan, so behavior on the Free plan is unverified. Later requests mostly use 0 to 7 ms.
