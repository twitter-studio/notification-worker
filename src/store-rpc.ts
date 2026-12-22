/**
 * The methods of the PairingStore object. Their names, arguments, and results match the TypeScript
 * version. During an update, a Worker can reach an object that still runs the other version, for as
 * long as requests keep that object busy. Change a method only in ways that both versions accept.
 */
export const methods = [
  ...["issue", "reserveCode", "registerRoute", "list", "disconnect", "updateRoute", "reserveTest"],
  ...["targets", "beginLogin", "takeLogin", "startProcessing", "extendProcessing", "finishLogin"],
  ...["beginSetup", "takeSetup", "webhookID", "saveWebhookID", "forgetWebhookID"],
  ...["authorizationScopes", "saveAuthorization", "refreshAuthorizations", "workerID"],
  ...["recordSubscriptions", "adoptSubscriptions", "markUnsure", "forgetSubscriptions"],
  ...["beginRelease", "endRelease", "cleanupCandidates"],
  ...["dmPreviewRoute", "beginDMPreview", "readDMPreview", "startDMPreview", "authorizeDMPreview"],
  ...["takeDMPreview", "holdDMPreviewGrant", "claimDMPreviewGrant", "takeDMPreviewGrant"],
];

type Store = { fetch(request: Request): Promise<Response> };
type Method = (...values: unknown[]) => Promise<unknown>;
type Namespace = { getByName(name: string): Record<string, Method> };

/** Adds the methods to the class. Swift handles a call as a request with a JSON body. */
export function addMethods(store: { prototype: Store }) {
  for (const name of methods) {
    const value = async function (this: Store, ...values: unknown[]) {
      const body = JSON.stringify(values);
      const response = await this.fetch(
        new Request(`https://pairing/${name}`, { method: "POST", body }),
      );
      if (!response.ok) throw new Error("PairingStore refused the call");
      return (await response.json<{ value?: unknown }>()).value;
    };
    Object.defineProperty(store.prototype, name, { value });
  }
}

/** Lets Swift call the methods through `fetch`, the only way it can reach an object. */
export function callingMethods<T extends object>(env: T): T {
  const { PAIRING_ROUTES: namespace } = env as { PAIRING_ROUTES?: Namespace };
  if (!namespace) return env;
  const getByName = (name: string) => ({
    async fetch(request: Request) {
      const object = namespace.getByName(name);
      const method = new URL(request.url).pathname.slice(1);
      const values = await request.json<unknown[]>();
      // The TypeScript version expects missing arguments to be undefined.
      const value = await (object[method] as Method)(...values.map((item) => item ?? undefined));
      return Response.json({ value });
    },
  });
  return Object.assign({ ...env }, { PAIRING_ROUTES: { getByName } });
}
