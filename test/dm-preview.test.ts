import { afterEach, describe, expect, it, vi } from "vitest";
import { type DmPreviewSource, sealDmPreview } from "../src/dm-preview";

const recipient = "1111111111111111111";
const routeID = crypto.randomUUID();
const eventID = `x2_${"E".repeat(43)}`;
const occurredAt = new Date().toISOString();
const key = new Uint8Array(32).fill(3);
const encodedKey = btoa(String.fromCharCode(...key))
  .replaceAll("+", "-")
  .replaceAll("/", "_")
  .replace(/=+$/, "");
const budget = 2522;
const sender = {
  id: "5555555555555555555",
  name: "Example Name",
  username: "example",
  profile_image_url: "https://pbs.twimg.com/profile_images/1/example_normal.jpg",
};

async function open(sealed: string | undefined) {
  if (sealed === undefined) return undefined;
  const bytes = Uint8Array.from(atob(sealed.replaceAll("-", "+").replaceAll("_", "/")), (value) =>
    value.charCodeAt(0),
  );
  const plaintext = await crypto.subtle.decrypt(
    {
      name: "AES-GCM",
      iv: bytes.slice(0, 12),
      additionalData: new TextEncoder().encode(
        `twitter-studio/dm-preview/v1\n${recipient}\n${routeID}\n${eventID}`,
      ),
    },
    await crypto.subtle.importKey("raw", key, "AES-GCM", false, ["decrypt"]),
    bytes.slice(12),
  );
  return JSON.parse(new TextDecoder().decode(plaintext));
}

const bytesOf = (source: DmPreviewSource) =>
  new TextEncoder().encode(JSON.stringify({ ...source, occurred_at: occurredAt })).length;

/**
 * Build a payload with sender and key change. Size the encrypted X Chat event so the plaintext for
 * `shape` exactly fills the limit.
 */
function chatFitting(shape: (source: DmPreviewSource) => DmPreviewSource): DmPreviewSource {
  const base = (length: number): DmPreviewSource => ({
    kind: "x_chat",
    sender_id: sender.id,
    conversation_id: `${recipient}:${sender.id}`,
    conversation_key_version: "1",
    encoded_event: "e".repeat(length),
    conversation_key_change_event: "k".repeat(400),
    sender,
  });
  return base(budget - bytesOf(shape(base(0))));
}

describe("encrypted DM payload size", () => {
  afterEach(() => vi.restoreAllMocks());

  const seal = (source: DmPreviewSource) =>
    sealDmPreview({ source, key: encodedKey, recipient, routeID, eventID, occurredAt });
  const withoutImage = { ...sender, profile_image_url: undefined };
  const handleOnly = { ...withoutImage, name: undefined };

  /** For each shape at the plaintext size limit, check the decrypted sender and key change. */
  const levels: [
    string,
    (value: DmPreviewSource) => DmPreviewSource,
    { sender: unknown; keyChange: boolean; trimmed: string },
  ][] = [
    [
      "keeps the sender and key change when both fit",
      (value) => value,
      { sender, keyChange: true, trimmed: "none" },
    ],
    [
      "drops the key change first to preserve the name and avatar",
      (value) => ({ ...value, conversation_key_change_event: undefined }),
      { sender, keyChange: false, trimmed: "key_change" },
    ],
    [
      "drops the avatar URL next if still over the limit",
      (value) => ({ ...value, sender: withoutImage, conversation_key_change_event: undefined }),
      {
        sender: { id: sender.id, name: sender.name, username: sender.username },
        keyChange: false,
        trimmed: "profile_image",
      },
    ],
    [
      "then drops the name but keeps the username",
      (value) => ({ ...value, sender: handleOnly, conversation_key_change_event: undefined }),
      { sender: { id: sender.id, username: sender.username }, keyChange: false, trimmed: "name" },
    ],
    [
      "drops the entire sender if removing the name is insufficient",
      (value) => ({ ...value, sender: undefined, conversation_key_change_event: undefined }),
      { sender: undefined, keyChange: false, trimmed: "sender" },
    ],
  ];

  it("starts with the avatar URL for X Chat events without a key change", async () => {
    const info = vi.spyOn(console, "info").mockImplementation(() => {});
    const fitting = chatFitting((value) => ({
      ...value,
      sender: withoutImage,
      conversation_key_change_event: undefined,
    }));
    const source = { ...fitting, conversation_key_change_event: undefined };
    const plain = await open(await seal(source));
    expect(plain.sender).toEqual({ id: sender.id, name: sender.name, username: sender.username });
    expect(info.mock.calls).toEqual([[{ event: "dm_preview_sealed", outcome: "profile_image" }]]);
  });

  it.each(levels)("%s", async (_name, shape, expected) => {
    const info = vi.spyOn(console, "info").mockImplementation(() => {});
    const source = chatFitting(shape);
    const plain = await open(await seal(source));
    expect(plain.sender).toEqual(expected.sender);
    expect(plain.conversation_key_change_event).toBe(
      expected.keyChange ? "k".repeat(400) : undefined,
    );
    expect(plain.encoded_event).toBe(source.kind === "x_chat" ? source.encoded_event : "");
    expect(info.mock.calls).toEqual([[{ event: "dm_preview_sealed", outcome: expected.trimmed }]]);
    const logged = JSON.stringify(info.mock.calls);
    for (const value of [
      sender.id,
      sender.name,
      sender.username,
      recipient,
      routeID,
      eventID,
      "kkkk",
      "eeee",
    ])
      expect(logged).not.toContain(value);
  });

  it("skips delivery when the message alone is too large and logs only the size failure", async () => {
    const info = vi.spyOn(console, "info").mockImplementation(() => {});
    const source = chatFitting((value) => ({
      ...value,
      sender: undefined,
      conversation_key_change_event: undefined,
    }));
    if (source.kind !== "x_chat") throw new Error("Expected X Chat");
    expect(await seal({ ...source, encoded_event: `${source.encoded_event}e` })).toBeUndefined();
    expect(info.mock.calls).toEqual([[{ event: "dm_preview_sealed", outcome: "too_large" }]]);
  });
});
