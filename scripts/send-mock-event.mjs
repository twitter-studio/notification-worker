// Sign a mock event and send it to POST /webhooks/mock on your Worker. See the README for details.
// Read the key from the untracked .dev.vars file. Command arguments and inline assignments like
// `MOCK_WEBHOOK_SECRET=… node …` would leave the key in shell history.
import { createHmac, randomUUID } from "node:crypto";

const [workerUrl, kind = "mention", postId = "1234567890123456789"] = process.argv.slice(2);
const secret = process.env.MOCK_WEBHOOK_SECRET;
if (workerUrl === undefined || secret === undefined || secret.length < 32) {
  console.error(
    "usage: node --env-file=.dev.vars scripts/send-mock-event.mjs <worker-url> [kind] [post_id] (set MOCK_WEBHOOK_SECRET to at least 32 characters in .dev.vars)",
  );
  process.exit(2);
}
const event = { id: randomUUID(), kind, created_at: new Date().toISOString() };
if (kind !== "follow") event.post_id = postId;
const body = JSON.stringify({ events: [event] });
const timestamp = String(Math.floor(Date.now() / 1000));
const signature = createHmac("sha256", secret).update(`${timestamp}.${body}`).digest("hex");

const response = await fetch(new URL("/webhooks/mock", workerUrl), {
  method: "POST",
  headers: {
    "Content-Type": "application/json",
    "X-Mock-Timestamp": timestamp,
    "X-Mock-Signature": `sha256=${signature}`,
  },
  body,
});
console.log(response.status, await response.text());
