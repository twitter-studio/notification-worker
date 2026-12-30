import { DurableObject, env } from "cloudflare:workers";
import { ConsoleStdout, File, OpenFile, WASI } from "@bjorn3/browser_wasi_shim";
import { addMethods, callingMethods } from "./store-rpc";
import { warmUp } from "./warm";

type Transaction = (storage: DurableObjectStorage, body: () => unknown) => void;
type StoreHandlers = {
  fetch(request: Request): Promise<Response>;
  alarm(info?: AlarmInvocationInfo): Promise<void>;
};
type Handlers = {
  fetch(request: Request, env: Env, context: ExecutionContext): Promise<Response>;
  queue(batch: MessageBatch, env: Env, context: ExecutionContext): Promise<void>;
  scheduled(event: ScheduledController, env: Env, context: ExecutionContext): Promise<void>;
  durableObject(
    name: string,
    state: DurableObjectState,
    env: Env,
    transact: Transaction,
  ): Promise<StoreHandlers>;
};
type Instantiate = (options: { module: WebAssembly.Module; wasi: unknown }) => Promise<unknown>;

declare global {
  var __swiftRuntime: { version: number };
  var __swiftWorker: Handlers;
}

/** transactionSync only rolls back on a JavaScript exception, so Swift returns its error to rethrow. */
const transact: Transaction = (storage, body) =>
  storage.transactionSync(() => {
    const error = body();
    if (error) throw error;
  });

/**
 * Swift seeds its hash tables while it starts, when Workers forbids random values. A constant seed
 * would be public, and senders could craft colliding keys. They do not know the secrets. Without
 * secrets the seed is guessable, but then the endpoints that parse bodies are disabled. Tokens, keys,
 * and nonces never come from this seed.
 */
async function startupSeed(): Promise<Uint8Array> {
  const values = Object.values(env).filter((value) => typeof value === "string");
  const text = JSON.stringify(["swift-startup-seed", ...values]);
  return new Uint8Array(await crypto.subtle.digest("SHA-256", new TextEncoder().encode(text)));
}

/**
 * Connects Worker events to a Swift program. One instance serves the whole isolate.
 *
 * Call it while the script loads. Starting the program inside the first request would use more CPU
 * time than the Workers Free plan allows. Workers forbids random values and I/O at this point.
 */
export async function swiftWorker(module: WebAssembly.Module, instantiate: Instantiate) {
  const wasi = new WASI(
    [],
    [],
    [
      new OpenFile(new File([])),
      ConsoleStdout.lineBuffered(console.log),
      ConsoleStdout.lineBuffered(console.error),
    ],
  );
  const host = Object.assign(wasi, {
    setInstance(instance: { exports: { memory: WebAssembly.Memory } }) {
      wasi.inst = instance;
    },
  });
  let seed: Uint8Array | undefined = await startupSeed();
  const random = wasi.wasiImport.random_get as (pointer: number, length: number) => number;
  wasi.wasiImport.random_get = (pointer: number, length: number) => {
    if (!seed) return random(pointer, length);
    if (length > seed.length) throw new Error("Swift needs more startup randomness than expected");
    new Uint8Array(wasi.inst.exports.memory.buffer).set(seed.subarray(0, length), pointer);
    seed = seed.subarray(length);
    return 0;
  };
  // The version of `worker.js` in swift-cloudflare-workers that this file replaces. Swift does not start
  // with another one. Compare the two files before you change it. Unlike `worker.js`, this file does not
  // end the isolate after a trap.
  globalThis.__swiftRuntime = { version: 1 };
  await instantiate({ module, wasi: host });
  seed = undefined;
  const swift = globalThis.__swiftWorker;
  try {
    await warmUp(swift, (state, env) => swift.durableObject("PairingStore", state, env, transact));
  } catch (error) {
    // The program cannot be trusted after a trap.
    if (error instanceof WebAssembly.RuntimeError) throw error;
    // A slower first event is better than a Worker that does not start. A trap or a promise that never
    // settles still stops the script from loading, which Cloudflare reports on deployment.
    console.error({ event: "warm_up_failed", error: error instanceof Error ? error.name : "" });
  }

  class PairingStore extends DurableObject<Env> {
    #handlers = swift.durableObject("PairingStore", this.ctx, this.env, transact);

    override async fetch(request: Request): Promise<Response> {
      return (await this.#handlers).fetch(request);
    }

    override async alarm(info?: AlarmInvocationInfo): Promise<void> {
      await (await this.#handlers).alarm(info);
    }
  }
  addMethods(PairingStore);

  return {
    handler: {
      fetch: (request, env, context) => swift.fetch(request, callingMethods(env), context),
      queue: (batch, env, context) => swift.queue(batch, callingMethods(env), context),
      scheduled: (event, env, context) => swift.scheduled(event, callingMethods(env), context),
    } satisfies ExportedHandler<Env>,
    PairingStore,
  };
}
