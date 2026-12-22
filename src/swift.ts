import { DurableObject } from "cloudflare:workers";
import { ConsoleStdout, File, OpenFile, WASI } from "@bjorn3/browser_wasi_shim";

type Transaction = (storage: DurableObjectStorage, body: () => unknown) => void;
type StoreHandlers = { fetch(request: Request): Promise<Response>; alarm(): Promise<void> };
type Handlers = {
  fetch(request: Request, env: Env, context: ExecutionContext): Promise<Response>;
  queue(batch: MessageBatch, env: Env, context: ExecutionContext): Promise<void>;
  scheduled(event: ScheduledController, env: Env, context: ExecutionContext): Promise<void>;
  durableObject(
    name: string,
    state: DurableObjectState,
    env: Env,
    transact: Transaction,
  ): StoreHandlers;
};
type Instantiate = (options: { module: WebAssembly.Module; wasi: unknown }) => Promise<unknown>;

declare global {
  var __swiftWorker: Handlers;
}

/** transactionSync only rolls back on a JavaScript exception, so Swift returns its error to rethrow. */
const transact: Transaction = (storage, body) =>
  storage.transactionSync(() => {
    const error = body();
    if (error) throw error;
  });

/** Connects Worker events to a Swift program. One instance serves the whole isolate. */
export function swiftWorker(module: WebAssembly.Module, instantiate: Instantiate) {
  let ready: Promise<Handlers> | undefined;
  const boot = () => {
    ready ??= (async () => {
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
      await instantiate({ module, wasi: host });
      return globalThis.__swiftWorker;
    })();
    // Let the next event try again instead of failing for the lifetime of the isolate.
    ready.catch(() => {
      ready = undefined;
    });
    return ready;
  };

  class PairingStore extends DurableObject<Env> {
    #handlers: Promise<StoreHandlers> | undefined;

    #start() {
      this.#handlers ??= boot().then((swift) =>
        swift.durableObject("PairingStore", this.ctx, this.env, transact),
      );
      this.#handlers.catch(() => {
        this.#handlers = undefined;
      });
      return this.#handlers;
    }

    override async fetch(request: Request): Promise<Response> {
      return (await this.#start()).fetch(request);
    }

    override async alarm(): Promise<void> {
      await (await this.#start()).alarm();
    }
  }

  return {
    handler: {
      fetch: async (request, env, context) => (await boot()).fetch(request, env, context),
      queue: async (batch, env, context) => (await boot()).queue(batch, env, context),
      scheduled: async (event, env, context) => (await boot()).scheduled(event, env, context),
    } satisfies ExportedHandler<Env>,
    PairingStore,
  };
}
