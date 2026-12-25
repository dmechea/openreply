import { createInstagramContext, type ProviderAccount } from "@/lib/instagram/context";
import { getMediaInsights, getUserMedia, PermissionError } from "@/lib/instagram/provider";
import { postType } from "@/lib/instagram/recent-posts";
import { TokenExpiredError } from "@/lib/meta/client";
import { ensureFollowerHistory } from "@/lib/reports/follower-history";

const INSIGHTS_AT_ONCE = 8;
const BASE_METRICS = ["reach", "saved", "shares"];

type Context = Awaited<ReturnType<typeof createInstagramContext>>;

/**
 * One post's insights, or null when Instagram gives none. Instagram refuses
 * the whole request when a post does not support one metric, and views is not
 * supported on every post, so it is asked for again without views.
 */
async function insightsFor(context: Context, mediaId: string) {
  for (const metrics of [["views", ...BASE_METRICS], BASE_METRICS]) {
    try {
      return await getMediaInsights({ context, mediaId, metrics });
    } catch (error) {
      if (error instanceof TokenExpiredError) throw error;
      // An unsupported metric and a missing permission both arrive as this one.
      if (!(error instanceof PermissionError)) return null;
    }
  }
  return null;
}

/** Recent posts' numbers so far and the follower count now. What Instagram does not give is null. */
export async function readPostResults(account: ProviderAccount & { id: string; instagramId: string }, limit: number) {
  const context = await createInstagramContext(account);
  const media = await getUserMedia({ context, limit });

  const insights: Awaited<ReturnType<typeof insightsFor>>[] = [];
  for (let start = 0; start < media.length; start += INSIGHTS_AT_ONCE) {
    const batch = media.slice(start, start + INSIGHTS_AT_ONCE);
    insights.push(...(await Promise.all(batch.map((item) => insightsFor(context, item.id)))));
  }

  let followers: number | null = null;
  try {
    followers = await ensureFollowerHistory({ id: account.id, instagramId: account.instagramId }, context);
  } catch (error) {
    if (error instanceof TokenExpiredError) throw error;
    console.warn("[Post results] Follower count unavailable:", error instanceof Error ? error.message : error);
  }

  return {
    followers,
    posts: media.map((item, index) => ({
      id: item.id,
      type: postType(item.media_type, item.media_product_type),
      postedAt: item.timestamp,
      permalink: item.permalink ?? null,
      views: insights[index]?.views ?? null,
      reach: insights[index]?.reach ?? null,
      likes: item.like_count ?? null,
      comments: item.comments_count ?? null,
      saved: insights[index]?.saved ?? null,
      shares: insights[index]?.shares ?? null,
    })),
  };
}
