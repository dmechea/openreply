/**
 * The queue of posts to publish. Separate from the DM queue, so neither can
 * hold up the other or use up its limits.
 */
import { Queue } from "bullmq";
import { getRedisConnection } from "./client";

export const POST_QUEUE_NAME = "post-publishing";

export interface PublishJob {
  postId: string;
  /** QueuedPost.publishRequestedAt: which request to publish this job is for. */
  requestedAt: string;
}

let postQueue: Queue<PublishJob> | null = null;

export function getPostQueue(): Queue<PublishJob> {
  postQueue ??= new Queue<PublishJob>(POST_QUEUE_NAME, {
    connection: getRedisConnection(),
    // What happened is kept with the post, and a finished job left behind
    // would keep the post from being queued again.
    defaultJobOptions: { removeOnComplete: true, removeOnFail: true },
  });
  return postQueue;
}

/** Queues one request to publish; adding the same one again changes nothing. */
export async function enqueuePublish(job: PublishJob) {
  const jobId = `publish_${job.postId}_${Date.parse(job.requestedAt)}`;
  await getPostQueue().add("publish-post", job, { jobId });
}
