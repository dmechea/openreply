import { prisma } from "@/lib/db/client";

/**
 * Settles an unconfirmed post by what a person saw on the profile, for when
 * OpenReply cannot find out: live, or not live and free to be published again.
 */
export async function resolvePost(
  workspaceId: string,
  { postId, version, live }: { postId: string; version: string; live: boolean }
): Promise<"resolved" | "not_found" | "changed"> {
  const post = await prisma.queuedPost.findFirst({
    where: { id: postId, workspaceId },
    select: {
      status: true,
      updatedAt: true,
      attempts: { orderBy: [{ startedAt: "desc" }, { id: "desc" }], take: 1 },
    },
  });
  if (!post) return "not_found";
  if (post.status !== "UNCONFIRMED" || post.updatedAt.toISOString() !== version) return "changed";

  const [last] = post.attempts;
  return prisma.$transaction(async (tx) => {
    const { count } = await tx.queuedPost.updateMany({
      where: { id: postId, status: "UNCONFIRMED", updatedAt: post.updatedAt },
      data: live
        ? { status: "PUBLISHED", publishedAt: last?.publishAskedAt ?? new Date() }
        : { status: "FAILED" },
    });
    if (!count) return "changed";
    // What Instagram said stays with the attempt either way.
    await tx.publishAttempt.updateMany({
      where: { id: last?.id, queuedPostId: postId, outcome: "UNCONFIRMED" },
      data: { outcome: live ? "PUBLISHED" : "FAILED" },
    });
    return "resolved";
  });
}
