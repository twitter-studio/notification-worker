/** Escape values before inserting them into the HTML. */
function html(value: string): string {
  return value
    .replaceAll("&", "&amp;")
    .replaceAll("<", "&lt;")
    .replaceAll(">", "&gt;")
    .replaceAll('"', "&quot;")
    .replaceAll("'", "&#39;");
}

export type SetupMessage =
  | "start"
  | "ready"
  | "ready_blocked"
  | "not_valid"
  | "crc_failed"
  | "limit"
  | "url_rejected"
  | "duplicate"
  | "create_failed"
  | "not_allowed"
  | "denied"
  | "expired"
  | "restart"
  | "rate_limited"
  | "unavailable";

/** Page titles and descriptions use the same Twitter terminology as Tweetbox. */
const messages: Record<SetupMessage, [string, string]> = {
  start: [
    "Set Up Notifications",
    "Log in with Twitter to register this Worker's webhook with your developer app. Only accounts allowed on this Worker can set it up.",
  ],
  ready: ["Webhook Ready", "Twitter verified this Worker. You can now connect from Tweetbox."],
  ready_blocked: [
    "Webhook Ready",
    "Twitter verified this Worker, but Tweetbox cannot connect until you fix X_WEBHOOK_ID below.",
  ],
  not_valid: [
    "Webhook Not Verified",
    "The webhook is registered, but Twitter could not verify this Worker. Check the client secret, then open this page again.",
  ],
  crc_failed: [
    "Webhook Not Registered",
    "Twitter could not verify this Worker. Check the client secret, then open this page again.",
  ],
  limit: [
    "Webhook Not Registered",
    "Your developer app already has as many webhooks as it can. Delete a webhook you no longer use in the developer console, then open this page again.",
  ],
  url_rejected: [
    "Webhook Not Registered",
    "Twitter did not accept this Worker's URL as a webhook. Open this page from the Worker's workers.dev URL or custom domain, without a port.",
  ],
  duplicate: [
    "Webhook Not Registered",
    "Your developer app already has a webhook for this URL, but this Worker could not find it. If this Worker already uses it, set X_WEBHOOK_ID to its ID below. Otherwise, delete it in the developer console and open this page again. Deleting a webhook stops deliveries to it.",
  ],
  create_failed: ["Webhook Not Registered", "Twitter did not accept the webhook. Try again later."],
  not_allowed: ["Not Allowed", "This Twitter account is not allowed to set up this Worker."],
  denied: ["Login Cancelled", "The Twitter login was cancelled. Open this page again to retry."],
  expired: ["Login Expired", "The login took too long. Open this page again to retry."],
  restart: ["Start Again", "Open this page again and log in from the same browser."],
  rate_limited: ["Too Many Attempts", "Wait a minute, then open this page again."],
  unavailable: ["Could Not Reach Twitter", "Try again later."],
};

const labels = {
  worker: "Worker",
  webhook: "Webhook",
  id: "Webhook ID",
  created: "Registered now",
  existing: "Already registered",
  different:
    "X_WEBHOOK_ID is set to a different webhook, and connections use it. Remove X_WEBHOOK_ID or set it to the webhook ID above.",
  invalidSetting:
    "X_WEBHOOK_ID is not a webhook ID, so Tweetbox cannot connect. Remove X_WEBHOOK_ID or set it to the webhook ID above.",
  others: "Webhooks on your developer app",
  valid: "verified",
  invalid: "not verified",
  login: "Log In with Twitter",
} as const;

export type SetupDetails = {
  host: string;
  webhook?: {
    url: string;
    id: string;
    created: boolean;
    /** How X_WEBHOOK_ID compares to this webhook ID. */
    configured: "none" | "same" | "different" | "invalid";
  };
  others?: readonly { id: string; url: string; valid: boolean | undefined }[];
  /** Confirmation value in the login form. */
  confirm?: string;
};

/**
 * Escape all dynamic content on /setup. The CSP blocks scripts.
 * Only reveal other webhook URLs after verifying that the user is allowed to log in.
 */
export function setupPage(message: SetupMessage, details: SetupDetails): string {
  const [title, body] = messages[message];
  const rows: string[] = [`<dt>${labels.worker}</dt><dd>${html(details.host)}</dd>`];
  if (details.webhook !== undefined) {
    const { url, id, created, configured } = details.webhook;
    rows.push(
      `<dt>${labels.webhook}</dt><dd>${html(url)}<br>${html(created ? labels.created : labels.existing)}</dd>`,
      `<dt>${labels.id}</dt><dd>${html(id)}</dd>`,
    );
    if (configured === "different") rows.push(`<dd class="warning">${html(labels.different)}</dd>`);
    if (configured === "invalid")
      rows.push(`<dd class="warning">${html(labels.invalidSetting)}</dd>`);
  }
  if (details.others !== undefined && details.others.length > 0) {
    const items = details.others
      .map(
        ({ id, url, valid }) =>
          `<li>${html(url)} (${html(labels.id)}: ${html(id)}, ${html(valid === true ? labels.valid : labels.invalid)})</li>`,
      )
      .join("");
    rows.push(`<dt>${labels.others}</dt><dd><ul>${items}</ul></dd>`);
  }
  const form =
    details.confirm === undefined
      ? ""
      : `<form method="post" action="/setup"><input type="hidden" name="confirm" value="${html(details.confirm)}"><button type="submit">${html(labels.login)}</button></form>`;
  return `<!doctype html>
<html lang="en">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<meta name="referrer" content="same-origin">
<title>${html(title)}</title>
<style>
:root { color-scheme: light dark; font-family: -apple-system, system-ui, sans-serif; }
body { margin: 0 auto; max-width: 32rem; padding: 1.5rem 1rem; line-height: 1.5; }
h1 { font-size: 1.4rem; }
dt { font-weight: 600; margin-top: 1rem; }
dd { margin: 0.25rem 0 0; overflow-wrap: anywhere; }
ul { margin: 0; padding-left: 1.25rem; }
.warning { font-weight: 600; }
button { margin-top: 1.5rem; width: 100%; padding: 0.8rem; font-size: 1.05rem; font-weight: 600; border-radius: 0.75rem; border: none; background: #1d9bf0; color: #fff; }
</style>
</head>
<body>
<h1>${html(title)}</h1>
<p>${html(body)}</p>
<dl>${rows.join("")}</dl>
${form}
</body>
</html>
`;
}
