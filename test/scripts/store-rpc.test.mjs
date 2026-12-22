import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { test } from "node:test";
import { methods } from "../../src/store-rpc.ts";

const source = readFileSync(
  new URL("../../Sources/NotificationCore/PairingStore.swift", import.meta.url),
  "utf8",
);

test("every method of the Swift store can be called from the Worker", () => {
  const body = /enum Method: String \{([^}]*)\}/.exec(source)?.[1] ?? "";
  const names = [...body.matchAll(/case (.*)/g)].flatMap(([, list]) => list.split(", "));
  assert.ok(names.length > 30);
  assert.deepEqual([...methods].sort(), names.sort());
});
