import { swiftWorker } from "../../src/swift";
import { instantiate } from "../generated/instantiate.js";
import module from "../generated/TestHarness.wasm";

export const { handler, PairingStore } = swiftWorker(module, instantiate);
export default handler;
