/**
 * What a click on Publish now does: claims the post for this one request and
 * hands it to the worker. The same for checking on a post whose publishing is
 * unconfirmed, which the worker does without publishing anything.
 */
import { prisma } from "@/lib/db/client";
import { canWorkerPublish } from "@/lib/ops/worker-health";
import { enqueuePublish } from "@/lib/queue/post-queue";
import { actionFor } from "./queued-posts";

// The Redis client waits for a lost connection for as long as it takes, which
// is longer than anyone waits for a button.
const QUEUE_TIMEOUT_MS = 5000;

export type PublishRequest =
  | { ok: true }
  | { ok: false; reason: "not_found" | "refused" | "unavailable"; message: string };

function refuse(reason: "not_found" | "refused" | "unavailable", message: string): PublishRequest {
  return { ok: false, reason, message };
}

async function inTime<T>(work: Promise<T>): Promise<T> {
  let timer: NodeJS.Timeout | undefined;
  const timeout = new Promise<never>((_, reject) => {
    timer = setTimeout(() => reject(new Error("The queue did not answer in time")), QUEUE_TIMEOUT_MS);
  });
  try {
    return await Promise.race([work, timeout]);
  } finally {
    clearTimeout(timer);
  }
}

export async function requestPublish(
  workspaceId: string,
  { postId, version }: { postId: string; version: string }
): Promise<PublishRequest> {
  const post = await prisma.queuedPost.findFirst({
    where: { id: postId, workspaceId },
    select: { status: true, updatedAt: true, accountUsername: true, instagramAccountId: true },
  });
  if (!post) return refuse("not_found", "Post not found");
  if (!actionFor(post)) {
    return refuse(
      "refused",
      post.status === "PUBLISHING" || post.status === "PUBLISHED"
        ? `This post is already ${post.status.toLowerCase()}`
        : `@${post.accountUsername} is no longer connected. Connect it and line the post up again`
    );
  }
  if (post.updatedAt.toISOString() !== version) {
    return refuse("refused", "This post has changed since you opened the page. Check it and try again");
  }
  if (!(await inTime(canWorkerPublish()).catch(() => false))) {
    return refuse(
      "unavailable",
      "OpenReply's worker is not running, or is too old to publish posts. Nothing was sent to Instagram"
    );
  }

  const publishRequestedAt = new Date();
  const { count } = await prisma.queuedPost.updateMany({
    where: { id: postId, workspaceId, status: post.status, updatedAt: post.updatedAt },
    data: { status: "PUBLISHING", publishRequestedAt },
  });
  if (!count) return refuse("refused", "This post was changed at the same time. Check it and try again");

  try {
    await inTime(enqueuePublish({ postId, requestedAt: publishRequestedAt.toISOString() }));
  } catch (error) {
    console.error(`[Posts] Could not queue post ${postId}:`, error);
    // Give the post back. A job that got through after all finds its request
    // over; one already at work keeps the post.
    const { count: returned } = await prisma.queuedPost.updateMany({
      where: {
        id: postId,
        status: "PUBLISHING",
        publishRequestedAt,
        attempts: { none: { requestedAt: publishRequestedAt } },
      },
      data: { status: post.status, publishRequestedAt: null },
    });
    if (returned) {
      return refuse("unavailable", "OpenReply's queue could not be reached. Nothing was sent to Instagram");
    }
  }
  return { ok: true };
}
