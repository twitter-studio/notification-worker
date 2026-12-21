// Generate the mock webhook signing key in the untracked .dev.vars file, replacing any existing
// MOCK_WEBHOOK_SECRET. Keep the key out of logs and shell history and restrict file access to its
// owner. See the mock event instructions in the README.
import { randomBytes } from "node:crypto";
import { chmodSync, existsSync, readFileSync, writeFileSync } from "node:fs";

const path = ".dev.vars";
const secret = randomBytes(32).toString("base64url");
const lines = existsSync(path)
  ? readFileSync(path, "utf8")
      .split("\n")
      .filter((line) => !line.startsWith("MOCK_WEBHOOK_SECRET="))
  : [];
while (lines.at(-1) === "") lines.pop();
lines.push(`MOCK_WEBHOOK_SECRET=${secret}`, "");
writeFileSync(path, lines.join("\n"), { mode: 0o600 });
// Writing an existing file preserves its permissions, so set them explicitly.
chmodSync(path, 0o600);
console.log("Saved MOCK_WEBHOOK_SECRET to .dev.vars without displaying its value.");
