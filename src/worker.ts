import { instantiate } from "./generated/instantiate.js";
import module from "./generated/NotificationWorker.wasm";
import { swiftWorker } from "./swift";

export const { handler, PairingStore } = await swiftWorker(module, instantiate);
