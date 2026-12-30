# ADR-0010 — Write the Worker in Swift and compile it to WebAssembly

Status: Proposed / 2026-12-22

## Context

The owner wants this Worker in Swift, the language of Tweetbox, on top of [swift-cloudflare-workers](https://github.com/swift-cloudflare/swift-cloudflare-workers) and [swift-webcrypto](https://github.com/zunda-pixel/swift-webcrypto). Endpoints, stored data, queued jobs, and settings must stay compatible because users update an existing Worker in place.

## Decision

`Sources/NotificationCore` holds all behavior. `src/swift.ts` starts the module while the script loads, once per isolate, and forwards `fetch`, `queue`, `scheduled`, and Durable Object events.

- Keep the Durable Object class `PairingStore`, its migration tag, its object name, its storage keys, and the format of queued jobs. Swift can reach the object only through `fetch`, so `src/store-rpc.ts` translates between `fetch` and the RPC methods of the TypeScript version. During an update, an object that keeps receiving requests stays on the old version. Before this translation, sending one webhook per second during an update made them fail for more than 270 seconds.
- Commit the compiled program in `src/generated/`. The Deploy to Cloudflare button builds in an image without Swift. CI rebuilds the program on Linux with pinned tools and rejects a mismatch, so reviewers do not have to trust a binary. Contributors commit the files from that job because the macOS toolchain uses a different Clang.
- Warm the program up while the script loads. `src/warm.ts` runs made-up webhook, challenge, pairing, queue, and cron events with fake bindings and storage, so the engine has compiled those paths before the first real event. Starting the program inside the first request used 23 to 43 ms of CPU time, and the Workers Free plan allows 10 ms. If the warm-up throws, the Worker logs `warm_up_failed` and still runs. A trap or a hang during startup stops the script from loading, so Cloudflare rejects the deployment. The warm-up uses only fixed input, so it does not depend on what users or senders provide.
- Seed Swift's hash tables from a SHA-256 digest of the Worker's variables and secrets. Workers forbids random values while a script loads, and a constant seed in a public repository would let senders craft colliding keys. The seed is the same in every isolate until a setting changes, and it is guessable if no secret is set. Tokens, keys, and nonces always come from the runtime, never from this seed.
- Build with Embedded Swift. The compressed upload shrinks from 2.1 MB to about 0.5 MB, and the Workers Free plan allows 3 MB. CPU time did not improve: when the two builds were deployed in turn, 4 of 80 events used more than 10 ms with Embedded Swift and 1 of 80 without. In exchange, `Sources/` cannot use key paths, `Codable`, or casts to protocols.
- Test through a second program, `TestHarness`, that contains the same code and extra entry points. It is not committed or deployed.

## Differences from the TypeScript version

- The Worker refuses an oversized body before it checks credentials, rate limits, or settings. A disabled endpoint therefore answers 413 instead of 404 to an oversized body.
- The Worker rejects JSON nested deeper than 128 levels with 400.
- Response bodies are read together with the status. If X or the relay sends more than 1 MiB or breaks off, the Worker treats the call as a transport failure and retries, even after a 401 or 422.
- Swift does not overwrite DM preview keys and plaintext in memory after use. The TypeScript version cleared its own buffers.

## Alternatives considered

Building in the Deploy button would need a Swift toolchain in Workers Builds, which has none. Publishing the program as a release asset would make deployments depend on a download that this repository does not pin.

## Consequences and outstanding checks

- Embedded Swift support in JavaScriptKit was newer than its last release, so the package followed `main` until 0.66.0.
- A trap in Swift, such as an integer overflow, breaks every later request in that isolate until Cloudflare replaces it. A JavaScript exception affected one request.
- CodeQL analyzes the TypeScript shim only.
- CPU time is close to the 10 ms limit of the Workers Free plan. With the warm-up and before the switch to Embedded Swift, 7 of 419 events on Cloudflare used more than 10 ms, and the highest used 18 ms. The TypeScript version exceeded it in 2 of 104 events, up to 16 ms. Most events ran right after a new version was deployed. Cloudflare [tolerates infrequent overruns](https://developers.cloudflare.com/workers/platform/limits/#cpu-time) and stops a Worker that exceeds the limit consistently. The test account appears to be on a paid plan, so behavior on the Free plan is unverified.
- The warm-up adds to the startup time. Wrangler reported 47 to 123 ms. Workers allows 1 second.
- New code that needs random values, timers, or I/O while the program starts fails on deployment. `test/scripts/startup.test.mjs` catches this. Vitest does not because it loads the Worker inside a request.
