declare module "*/generated/instantiate.js" {
  export function instantiate(options: {
    module: WebAssembly.Module;
    wasi: unknown;
  }): Promise<unknown>;
}
