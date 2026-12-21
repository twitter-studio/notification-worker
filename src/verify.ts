// Verify mock webhooks before parsing the raw body, as for X webhooks (ADR-0001, X-001). Compute
// `sha256=<hex>` over `<Unix seconds>.<raw body>` using MOCK_WEBHOOK_SECRET.

/** Allowed skew between signing and receipt. Reject signatures outside this window as replays. */
export const SIGNATURE_TOLERANCE_SECONDS = 5 * 60;

/** Treat short signing keys as configuration errors because they are easier to guess. */
export const MIN_SECRET_LENGTH = 32;

export async function verifyMockSignature(input: {
  secret: string;
  timestamp: string | null;
  signature: string | null;
  body: Uint8Array;
  now: Date;
}): Promise<boolean> {
  if (input.timestamp === null || !/^[0-9]{1,12}$/.test(input.timestamp)) return false;
  const seconds = Number(input.timestamp);
  if (Math.abs(input.now.getTime() / 1000 - seconds) > SIGNATURE_TOLERANCE_SECONDS) return false;
  const hex = /^sha256=([0-9a-f]{64})$/.exec(input.signature ?? "")?.[1];
  if (hex === undefined) return false;
  const mac = new Uint8Array(32);
  for (let index = 0; index < 32; index++) {
    mac[index] = Number.parseInt(hex.slice(index * 2, index * 2 + 2), 16);
  }
  const key = await crypto.subtle.importKey(
    "raw",
    new TextEncoder().encode(input.secret),
    { name: "HMAC", hash: "SHA-256" },
    false,
    ["verify"],
  );
  const prefix = new TextEncoder().encode(`${input.timestamp}.`);
  const signed = new Uint8Array(prefix.length + input.body.length);
  signed.set(prefix);
  signed.set(input.body, prefix.length);
  // Use crypto.subtle.verify to avoid leaking the expected HMAC through comparison timing.
  return crypto.subtle.verify("HMAC", key, mac, signed);
}
