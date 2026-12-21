import { z } from "zod";
import { readBody } from "./body";

export const PreviewHandle = z.string().regex(/^[A-Za-z0-9_]{1,15}$/);
export const PreviewName = z.string().refine((value) => displayNameOf(value) === value);
export const PreviewImage = z.string().refine((value) => profileImageOf(value) === value);
export const XNotificationPreview = z.strictObject({
  author: PreviewHandle,
  excerpt: z.string().min(1).max(280),
  // The app's notification extension uses the actor's display name and avatar for Communication
  // Notifications (relay ADR-0009). Validate them with displayNameOf and profileImageOf.
  author_name: PreviewName.optional(),
  author_image: PreviewImage.optional(),
});

export const Profile = z.object({
  id: z.string(),
  username: PreviewHandle.optional().catch(undefined),
  name: z.string().optional().catch(undefined),
  profile_image_url: z.string().optional().catch(undefined),
  // For accounts withheld in some countries, omit the display name and avatar but keep the
  // username.
  withheld: z.unknown().optional(),
});
const MAX_EXCERPT_LENGTH = 280;
const graphemes = new Intl.Segmenter(undefined, { granularity: "grapheme" });

export function excerptOf(text: string | undefined): string | undefined {
  const line = text
    ?.replace(/\s+/gu, " ")
    .replace(/[\p{Cc}\p{Cs}\p{Bidi_Control}]/gu, "")
    .trim();
  if (!line) return undefined;
  if (line.length <= MAX_EXCERPT_LENGTH) return line;
  let end = 0;
  for (const { segment, index } of graphemes.segment(line)) {
    if (index + segment.length >= MAX_EXCERPT_LENGTH) break;
    end = index + segment.length;
  }
  return end === 0 ? undefined : `${line.slice(0, end).trimEnd()}…`;
}

type Actor = {
  authorID: string;
  author: string | undefined;
  authorName?: string | undefined;
  authorImage?: string | undefined;
};
export type PreviewSource = Actor &
  ({ kind: "excerpt"; excerpt: string } | { kind: "post"; postID: string; postAuthorID: string });

export const PostPreviewFields = z.object({
  text: z.string().optional().catch(undefined),
});
const PostIdentity = z.object({ id: z.string() });
const ExpandedPost = PostPreviewFields.extend({ id: z.string(), author_id: z.string() });

function observeLookup(
  purpose: "dm_sender" | undefined,
  outcome:
    | "found"
    | "http_error"
    | "invalid_response"
    | "unavailable_profile"
    | "timeout"
    | "transport_error",
  status?: number,
): void {
  console.info({
    event: "x_preview_lookup",
    ...(purpose === undefined ? {} : { purpose }),
    outcome,
    ...(status === undefined ? {} : { status }),
  });
}

async function lookup<T>(
  url: URL,
  bearer: string,
  schema: z.ZodType<T>,
  usable: (data: T) => boolean,
  fetch: typeof globalThis.fetch,
  purpose?: "dm_sender",
): Promise<T | undefined> {
  const signal = AbortSignal.timeout(1000);
  let status: number | undefined;
  try {
    const response = await fetch(url, {
      headers: { Authorization: `Bearer ${bearer}` },
      // Workers lacks redirect mode "error" (#33). Use manual mode to avoid following Location and
      // reject 3xx below.
      redirect: "manual",
      signal,
    });
    status = response.status;
    if (!response.ok) {
      observeLookup(purpose, "http_error", status);
      await response.body?.cancel().catch(() => {});
      return undefined;
    }
    const body = await readBody(response, 8192);
    if (body === undefined) {
      observeLookup(purpose, "invalid_response", status);
      return undefined;
    }
    const json: unknown = JSON.parse(
      new TextDecoder("utf-8", { fatal: true, ignoreBOM: false }).decode(body),
    );
    const parsed = schema.safeParse(json);
    if (!parsed.success) {
      observeLookup(purpose, "invalid_response", status);
      return undefined;
    }
    if (!usable(parsed.data)) {
      observeLookup(purpose, "unavailable_profile", status);
      return undefined;
    }
    observeLookup(purpose, "found", status);
    return parsed.data;
  } catch {
    observeLookup(
      purpose,
      signal.aborted ? "timeout" : status === undefined ? "transport_error" : "invalid_response",
      status,
    );
    return undefined;
  }
}

/**
 * Include DM sender details only in data encrypted for the device. Never send them to the relay in
 * plain text.
 */
export type DmSender = {
  id: string;
  name?: string | undefined;
  username: string;
  profile_image_url?: string | undefined;
};
const DmSenderProfile = z.object({
  id: z.string(),
  name: z.string().optional().catch(undefined),
  username: PreviewHandle,
  profile_image_url: z.string().optional().catch(undefined),
});
const MAX_DISPLAY_NAME_LENGTH = 100;

/**
 * Strip control characters and bidi controls from display names. Skip names over X's 50-character
 * limit.
 */
function displayNameOf(name: string | undefined): string | undefined {
  const line = name
    ?.replace(/(?!\s)[\p{Cc}\p{Cs}\p{Bidi_Control}]/gu, "")
    .replace(/\s+/gu, " ")
    .trim();
  return line && line.length <= MAX_DISPLAY_NAME_LENGTH ? line : undefined;
}

/** Accept only HTTPS avatar URLs on X's image host because the device fetches the image itself. */
function profileImageOf(value: string | undefined): string | undefined {
  // Reject even an empty trailing query or fragment delimiter, matching relay ADR-0009.
  if (value === undefined || value.length > 512 || value.includes("?") || value.includes("#"))
    return undefined;
  try {
    const url = new URL(value);
    // Check the device's length limit after normalization because percent encoding can lengthen the
    // URL.
    return url.href.length <= 512 &&
      url.protocol === "https:" &&
      url.hostname === "pbs.twimg.com" &&
      url.port === "" &&
      url.username === "" &&
      url.password === "" &&
      url.pathname.startsWith("/profile_images/") &&
      url.search === "" &&
      url.hash === ""
      ? url.href
      : undefined;
  } catch {
    return undefined;
  }
}

/** Read the DM sender from User Lookup data or the webhook's users[id].data. */
export function dmSenderFrom(senderID: string, value: unknown): DmSender | undefined {
  const profile = DmSenderProfile.safeParse(value);
  if (!profile.success || profile.data.id !== senderID) return undefined;
  const name = displayNameOf(profile.data.name);
  const image = profileImageOf(profile.data.profile_image_url);
  return {
    id: senderID,
    username: profile.data.username,
    ...(name === undefined ? {} : { name }),
    ...(image === undefined ? {} : { profile_image_url: image }),
  };
}

/**
 * Look up the DM sender's name, username, and avatar regardless of profile visibility. The sender
 * details are encrypted for the recipient's device only.
 */
export async function lookupDmSender(
  senderID: string,
  bearer: string,
  fetch: typeof globalThis.fetch,
): Promise<DmSender | undefined> {
  const url = new URL(`https://api.x.com/2/users/${senderID}`);
  url.searchParams.set("user.fields", "profile_image_url");
  const response = await lookup(
    url,
    bearer,
    z.object({ data: z.unknown() }),
    ({ data }) => dmSenderFrom(senderID, data) !== undefined,
    fetch,
    "dm_sender",
  );
  return response === undefined ? undefined : dmSenderFrom(senderID, response.data);
}

export async function resolvePreview(
  source: PreviewSource | undefined,
  bearer: string | undefined,
  fetch: typeof globalThis.fetch,
  allowPostLookup: boolean,
): Promise<z.infer<typeof XNotificationPreview> | undefined> {
  if (source === undefined) return undefined;
  if (source.kind === "post" && (!bearer || !allowPostLookup)) return undefined;
  const [profile, excerpt] = await Promise.all([
    source.author === undefined
      ? bearer
        ? lookupPreviewAuthor(source.authorID, bearer, fetch)
        : undefined
      : { author: source.author, name: source.authorName, image: source.authorImage },
    source.kind === "excerpt"
      ? source.excerpt
      : bearer && lookupPostExcerpt(source.postID, source.postAuthorID, bearer, fetch),
  ]);
  return profile === undefined || !excerpt
    ? undefined
    : {
        author: profile.author,
        excerpt,
        ...(profile.name === undefined ? {} : { author_name: profile.name }),
        ...(profile.image === undefined ? {} : { author_image: profile.image }),
      };
}

async function lookupPreviewAuthor(
  authorID: string,
  bearer: string,
  fetch: typeof globalThis.fetch,
): Promise<{ author: string; name?: string | undefined; image?: string | undefined } | undefined> {
  const url = new URL(`https://api.x.com/2/users/${authorID}`);
  url.searchParams.set("user.fields", "profile_image_url,withheld");
  const response = await lookup(
    url,
    bearer,
    z.object({ data: Profile }).refine(({ data }) => data.id === authorID),
    ({ data }) => data.username !== undefined,
    fetch,
  );
  const username = response?.data.username;
  if (response === undefined || username === undefined) return undefined;
  if (response.data.withheld != null) return { author: username };
  return {
    author: username,
    name: displayNameOf(response.data.name),
    image: profileImageOf(response.data.profile_image_url),
  };
}

async function lookupPostExcerpt(
  postID: string,
  postAuthorID: string,
  bearer: string,
  fetch: typeof globalThis.fetch,
) {
  const url = new URL(`https://api.x.com/2/tweets/${postID}`);
  url.searchParams.set("expansions", "author_id");
  const response = await lookup(
    url,
    bearer,
    z.object({ data: ExpandedPost }),
    ({ data }) => data.id === postID && data.author_id === postAuthorID,
    fetch,
  );
  return excerptOf(response?.data.text);
}

export function followerFields(
  source: z.infer<typeof Profile>,
  users: readonly z.infer<typeof Profile>[],
  previewEnabled: boolean,
) {
  if (!previewEnabled)
    return source.username === undefined ? {} : { follower_username: source.username };
  const profiles = [source, ...users.filter((user) => user.id === source.id)];
  const username = profiles.find((profile) => profile.username !== undefined)?.username;
  if (username === undefined) return {};
  if (profiles.some((profile) => profile.withheld != null)) return { follower_username: username };
  let name: string | undefined;
  let image: string | undefined;
  for (const profile of profiles) {
    if (profile.username?.toLowerCase() !== username.toLowerCase()) continue;
    name ??= displayNameOf(profile.name);
    image ??= profileImageOf(profile.profile_image_url);
  }
  return {
    follower_username: username,
    ...(name === undefined ? {} : { follower_name: name }),
    ...(image === undefined ? {} : { follower_image: image }),
  };
}

function previewActor(authorID: string, users: readonly unknown[]): Actor {
  let actor: Actor = { authorID, author: undefined };
  let withheld = false;
  for (const user of users) {
    const profile = Profile.safeParse(user);
    if (!profile.success || profile.data.id !== authorID) continue;
    // If any record for the same user indicates withholding, omit the display name and avatar.
    if (profile.data.withheld != null) withheld = true;
    if (actor.author === undefined && profile.data.username)
      actor = {
        authorID,
        author: profile.data.username,
        authorName: displayNameOf(profile.data.name),
        authorImage: profileImageOf(profile.data.profile_image_url),
      };
  }
  return withheld ? { authorID, author: actor.author } : actor;
}

export function previewSourceFor(
  payload: z.infer<typeof PostPreviewFields> & { author_id: string },
  users: readonly unknown[],
): PreviewSource | undefined {
  const excerpt = excerptOf(payload.text);
  const actor = previewActor(payload.author_id, users);
  return excerpt === undefined ? undefined : { ...actor, kind: "excerpt", excerpt };
}

export function previewSourceForReferencedPost({
  actorID,
  postID,
  postAuthorID,
  users,
  tweets,
}: {
  actorID: string;
  postID: string;
  postAuthorID: string;
  users: readonly unknown[];
  tweets: readonly unknown[];
}): PreviewSource | undefined {
  const actor = previewActor(actorID, users);
  const matches = tweets.filter((tweet) => PostIdentity.safeParse(tweet).data?.id === postID);
  if (matches.length > 1) return undefined;
  if (matches.length === 1) {
    const post = ExpandedPost.safeParse(matches[0]).data;
    if (post?.author_id !== postAuthorID) return undefined;
    const excerpt = excerptOf(post.text);
    if (excerpt !== undefined) return { ...actor, kind: "excerpt", excerpt };
  }
  return { ...actor, kind: "post", postID, postAuthorID };
}
