/// Page titles and descriptions use the same Twitter terminology as Tweetbox.
enum SetupMessage {
  case start, ready, readyBlocked, notValid, crcFailed, limit, urlRejected, duplicate, createFailed, notAllowed
  case denied, expired, restart, rateLimited, unavailable

  var text: (title: String, body: String) {
    switch self {
    case .start:
      (
        "Set Up Notifications",
        "Log in with Twitter to register this Worker's webhook with your developer app. Only accounts allowed on this Worker can set it up."
      )
    case .ready: ("Webhook Ready", "Twitter verified this Worker. You can now connect from Tweetbox.")
    case .readyBlocked:
      (
        "Webhook Ready",
        "Twitter verified this Worker, but Tweetbox cannot connect until you fix X_WEBHOOK_ID below."
      )
    case .notValid:
      (
        "Webhook Not Verified",
        "The webhook is registered, but Twitter could not verify this Worker. Check the client secret, then open this page again."
      )
    case .crcFailed:
      (
        "Webhook Not Registered",
        "Twitter could not verify this Worker. Check the client secret, then open this page again."
      )
    case .limit:
      (
        "Webhook Not Registered",
        "Your developer app already has as many webhooks as it can. Delete a webhook you no longer use in the developer console, then open this page again."
      )
    case .urlRejected:
      (
        "Webhook Not Registered",
        "Twitter did not accept this Worker's URL as a webhook. Open this page from the Worker's workers.dev URL or custom domain, without a port."
      )
    case .duplicate:
      (
        "Webhook Not Registered",
        "Your developer app already has a webhook for this URL, but this Worker could not find it. If this Worker already uses it, set X_WEBHOOK_ID to its ID below. Otherwise, delete it in the developer console and open this page again. Deleting a webhook stops deliveries to it."
      )
    case .createFailed: ("Webhook Not Registered", "Twitter did not accept the webhook. Try again later.")
    case .notAllowed: ("Not Allowed", "This Twitter account is not allowed to set up this Worker.")
    case .denied: ("Login Cancelled", "The Twitter login was cancelled. Open this page again to retry.")
    case .expired: ("Login Expired", "The login took too long. Open this page again to retry.")
    case .restart: ("Start Again", "Open this page again and log in from the same browser.")
    case .rateLimited: ("Too Many Attempts", "Wait a minute, then open this page again.")
    case .unavailable: ("Could Not Reach Twitter", "Try again later.")
    }
  }
}

struct Webhook {
  let id, url: String
  let isValid: Bool?

  init?(_ json: JSON?) {
    guard let id = json?["id"]?.string, isWebhookID(id), let url = json?["url"]?.string, url.length <= 2048,
      json?["valid"] == nil || json?["valid"]?.bool != nil
    else { return nil }
    self.id = id
    self.url = url
    isValid = json?["valid"]?.bool
  }
}

struct SetupDetails {
  struct Registered {
    /// How X_WEBHOOK_ID compares to this webhook ID.
    enum Configured { case none, same, different, invalid }

    let url, id: String
    let isCreated: Bool
    let configured: Configured
  }

  var webhook: Registered?
  var others: [Webhook] = []
  /// Confirmation value in the login form.
  var confirm: String?
}

/// Escapes all dynamic content on /setup. The CSP blocks scripts. Other webhook URLs are only revealed
/// after verifying that the user is allowed to log in.
func setupPage(_ message: SetupMessage, host: String, _ details: SetupDetails) -> String {
  let (title, body) = message.text
  var rows = ["<dt>Worker</dt><dd>\(html(host))</dd>"]
  if let webhook = details.webhook {
    rows.append(
      "<dt>Webhook</dt><dd>\(html(webhook.url))<br>\(webhook.isCreated ? "Registered now" : "Already registered")</dd>")
    rows.append("<dt>Webhook ID</dt><dd>\(html(webhook.id))</dd>")
    switch webhook.configured {
    case .none, .same: break
    case .different:
      rows.append(
        "<dd class=\"warning\">X_WEBHOOK_ID is set to a different webhook, and connections use it. Remove X_WEBHOOK_ID or set it to the webhook ID above.</dd>"
      )
    case .invalid:
      rows.append(
        "<dd class=\"warning\">X_WEBHOOK_ID is not a webhook ID, so Tweetbox cannot connect. Remove X_WEBHOOK_ID or set it to the webhook ID above.</dd>"
      )
    }
  }
  if !details.others.isEmpty {
    let items = details.others.map {
      "<li>\(html($0.url)) (Webhook ID: \(html($0.id)), \($0.isValid == true ? "verified" : "not verified"))</li>"
    }
    rows.append("<dt>Webhooks on your developer app</dt><dd><ul>\(items.joined())</ul></dd>")
  }
  let form = details.confirm.map {
    "<form method=\"post\" action=\"/setup\"><input type=\"hidden\" name=\"confirm\" value=\"\(html($0))\"><button type=\"submit\">Log In with Twitter</button></form>"
  }
  return """
    <!doctype html>
    <html lang="en">
    <head>
    <meta charset="utf-8">
    <meta name="viewport" content="width=device-width, initial-scale=1">
    <meta name="referrer" content="same-origin">
    <title>\(html(title))</title>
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
    <h1>\(html(title))</h1>
    <p>\(html(body))</p>
    <dl>\(rows.joined())</dl>
    \(form ?? "")
    </body>
    </html>

    """
}

private func html(_ value: String) -> String {
  var out: [UInt8] = []
  for byte in value.utf8 {
    switch byte {
    case UInt8(ascii: "&"): out += "&amp;".utf8
    case UInt8(ascii: "<"): out += "&lt;".utf8
    case UInt8(ascii: ">"): out += "&gt;".utf8
    case UInt8(ascii: "\""): out += "&quot;".utf8
    case UInt8(ascii: "'"): out += "&#39;".utf8
    default: out.append(byte)
    }
  }
  return String(decoding: out, as: UTF8.self)
}
