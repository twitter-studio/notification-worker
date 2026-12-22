// Sign a mock event and send it to POST /webhooks/mock on your Worker. See the README for details.
// Read the key from the untracked .dev.vars file. Command arguments and inline assignments like
// `MOCK_WEBHOOK_SECRET=… node …` would leave the key in shell history.
import { createHmac, randomUUID } from "node:crypto";

const [origin, routeID, kind = "mention", postId = "1234567890123456789"] = process.argv.slice(2);
const worker = URL.parse(origin ?? "");
const isUUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i.test(
  routeID ?? "",
);
const secret = process.env.MOCK_WEBHOOK_SECRET;
if (
  worker?.protocol !== "https:" ||
  worker.port ||
  (origin !== worker.origin && origin !== `${worker.origin}/`) ||
  !isUUID ||
  secret === undefined ||
  secret.length < 32
) {
  console.error(
    "usage: node --env-file=.dev.vars scripts/send-mock-event.mjs <https-worker-origin> <route-id> [kind] [post_id] (set MOCK_WEBHOOK_SECRET to at least 32 characters in .dev.vars)",
  );
  process.exit(2);
}
const event = {
  id: randomUUID(),
  kind,
  route_id: routeID.toLowerCase(),
  created_at: new Date().toISOString(),
};
if (kind !== "follow") event.post_id = postId;
const body = JSON.stringify({ events: [event] });
const timestamp = String(Math.floor(Date.now() / 1000));
const signature = createHmac("sha256", secret).update(`${timestamp}.${body}`).digest("hex");

try {
  const response = await fetch(new URL("/webhooks/mock", worker), {
    method: "POST",
    headers: {
      "Content-Type": "application/json",
      "X-Mock-Timestamp": timestamp,
      "X-Mock-Signature": `sha256=${signature}`,
    },
    body,
    redirect: "error",
  });
  if (response.status !== 200) {
    console.error(`Worker rejected the request (HTTP ${response.status}).`);
    process.exitCode = 1;
  } else if ((await response.json())?.counts?.accepted === 1) {
    console.log("Mock event accepted.");
  } else {
    console.error("The Worker did not confirm acceptance of the mock event.");
    process.exitCode = 1;
  }
} catch {
  console.error("Mock delivery failed. Check the Worker origin and response.");
  process.exitCode = 1;
}
