const types = ["mention", "reply", "retweet", "quote", "like", "follow", "dm"];
const routeID =
  /^(?:[a-f0-9]{8}-[a-f0-9]{4}-[1-8][a-f0-9]{3}-[89ab][a-f0-9]{3}-[a-f0-9]{12}|00000000-0000-0000-0000-000000000000|ffffffff-ffff-ffff-ffff-ffffffffffff)$/;

function validRoute(route) {
  return (
    typeof route?.x_user_id === "string" &&
    /^[1-9][0-9]{0,18}$/.test(route.x_user_id) &&
    typeof route.route_id === "string" &&
    routeID.test(route.route_id) &&
    Array.isArray(route.event_types) &&
    route.event_types.length <= types.length &&
    route.event_types.every((type) => types.includes(type)) &&
    typeof route.dm_preview === "boolean" &&
    (route.x_login === null || typeof route.x_login === "boolean") &&
    (route.connected_at === null ||
      (typeof route.connected_at === "string" &&
        new Date(route.connected_at).toJSON() === route.connected_at))
  );
}

function formatRoute(route) {
  const eventTypes = route.event_types.join(",") || "-";
  const preview = route.dm_preview ? "dm-preview" : "-";
  const via = route.x_login === null ? "-" : route.x_login ? "x-login" : "code";
  return `${route.x_user_id} ${route.route_id} ${eventTypes} ${preview} ${via} ${route.connected_at ?? "-"}\n`;
}

const [action, origin, value, ...extra] = process.argv.slice(2);
const admin = process.env.PAIRING_ADMIN_TOKEN;
try {
  const url = new URL(origin ?? "");
  const list = action === "list";
  const validInput = list
    ? value === undefined
    : action === "revoke" && /^[a-fA-F0-9-]{36}$/.test(value ?? "");
  if (
    !validInput ||
    extra.length ||
    !/^tpa_[A-Za-z0-9_-]{43}$/.test(admin ?? "") ||
    url.protocol !== "https:" ||
    url.username ||
    url.password ||
    url.port ||
    url.pathname !== "/" ||
    url.search ||
    url.hash
  )
    throw new Error();
  const response = await fetch(new URL(list ? "/v1/pairing/routes" : "/v1/pairing/revoke", url), {
    method: "POST",
    headers: { Authorization: `Bearer ${admin}`, "Content-Type": "application/json" },
    body: JSON.stringify(list ? {} : { route_id: value }),
    redirect: "error",
    signal: AbortSignal.timeout(10_000),
  });
  if (list && response.status === 200) {
    const result = await response.json().catch(() => null);
    const routes = result?.routes;
    if (
      !Array.isArray(routes) ||
      !routes.every(validRoute) ||
      new Set(routes.map((route) => route.route_id)).size !== routes.length
    ) {
      process.stderr.write("Invalid connection list. Use the CLI matching the deployed Worker.\n");
      process.exitCode = 1;
    } else {
      process.stdout.write(routes.map(formatRoute).join(""));
    }
  } else if (action === "revoke" && response.status === 204) {
    process.stdout.write("Connection removed.\n");
  } else {
    process.stderr.write(`Worker rejected the request (HTTP ${response.status}).\n`);
    process.exitCode = 1;
  }
} catch {
  process.stderr.write(
    "Set PAIRING_ADMIN_TOKEN and use pair-device.mjs list HTTPS_WORKER_ORIGIN or revoke HTTPS_WORKER_ORIGIN ROUTE_ID.\n",
  );
  process.exitCode = 1;
}
