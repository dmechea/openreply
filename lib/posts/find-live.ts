/**
 * Finding out whether a post Instagram was asked to publish is live. Its
 * container says so when it reads PUBLISHED, but anything else it says proves
 * nothing: containers have been seen to read FINISHED with their post on the
 * profile. So the profile itself is read too.
 */
import { prisma } from "@/lib/db/client";
import { getUserMedia } from "@/lib/meta/client";
import { getContainerStatus, type ContainerStatus } from "@/lib/meta/publishing";
import { PublishProblem } from "./publish-errors";

export type LivePost = { mediaId: string | null; permalink: string | null; publishedAt: Date };

/** What an attempt asked Instagram to publish, and when. */
type Asked = { publishAskedAt: Date | null; containerId: string | null; caption: string | null };

export type Look = {
  live: LivePost | null;
  /** Null when it could not be read. */
  container: ContainerStatus["status_code"] | null;
  profileRead: boolean;
  /** Why the profile, or else the container, could not be read. */
  error?: unknown;
};

const PROFILE_PAGE = 100;
// Instagram's clock is not ours, and it counts in whole seconds.
const CLOCK_SLACK_MS = 60_000;

const words = (caption: string | null | undefined) => (caption ?? "").replace(/\s+/g, " ").trim();

/**
 * The carousel on the profile with the caption that was asked for, put there
 * since it was. Throws when the profile cannot be read or does not reach back
 * far enough.
 */
export async function findOnProfile(accessToken: string, postId: string, asked: Asked): Promise<LivePost | null> {
  if (!asked.publishAskedAt) return null;
  const since = asked.publishAskedAt.getTime() - CLOCK_SLACK_MS;
  const media = await getUserMedia(accessToken, PROFILE_PAGE);
  const recent = media.filter((m) => new Date(m.timestamp).getTime() >= since);
  const matches = recent.filter(
    (m) => m.media_type === "CAROUSEL_ALBUM" && words(m.caption) === words(asked.caption)
  );
  // Another queued post can have the same caption.
  const others = await prisma.queuedPost.findMany({
    where: { id: { not: postId }, mediaId: { in: matches.map((m) => m.id) } },
    select: { mediaId: true },
  });
  const found = matches.find((m) => !others.some((other) => other.mediaId === m.id));
  if (found) {
    return { mediaId: found.id, permalink: found.permalink ?? null, publishedAt: new Date(found.timestamp) };
  }
  if (recent.length >= PROFILE_PAGE) {
    throw new PublishProblem(
      "Too much was posted since the last attempt to tell whether it went out. Check the profile, then remove this post and line it up again"
    );
  }
  return null;
}

/** Looks in both places once. Never throws: what could not be read is part of the answer. */
export async function lookForPost(accessToken: string, postId: string, asked: Asked): Promise<Look> {
  let container: Look["container"] = null;
  let error: unknown;
  try {
    if (!asked.containerId) throw new PublishProblem("OpenReply has no record of what it asked Instagram to publish");
    container = (await getContainerStatus(accessToken, asked.containerId)).status_code;
  } catch (unreadable) {
    error = unreadable;
  }

  let live: LivePost | null = null;
  let profileRead = true;
  try {
    live = await findOnProfile(accessToken, postId, asked);
  } catch (unreadable) {
    profileRead = false;
    error = unreadable;
  }
  if (!live && container === "PUBLISHED") {
    // Live, but not found on the profile yet. Its link is looked for again later.
    live = { mediaId: null, permalink: null, publishedAt: asked.publishAskedAt ?? new Date() };
  }
  return { live, container, profileRead, error };
}
