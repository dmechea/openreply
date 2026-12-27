import { Worker } from "bullmq";
import { prisma } from "@/lib/db/client";
import { publishQueuedPost } from "@/lib/posts/publish-post";
import { getRedisConnection } from "./client";
import { POST_QUEUE_NAME, type PublishJob } from "./post-queue";

/**
 * Publishes queued posts. What Instagram answers is kept with the post, so a
 * job only fails when OpenReply itself does; the post is then still marked
 * publishing and resumePublishing queues it again.
 */
export function createPostWorker(): Worker<PublishJob> {
  const worker = new Worker<PublishJob>(POST_QUEUE_NAME, (job) => publishQueuedPost(job.data), {
    connection: getRedisConnection(),
    // A post can wait minutes on Instagram; it should not hold up the others.
    concurrency: 3,
  });

  worker.on("failed", (job, error) => {
    console.error(`[Post Worker] Job ${job?.id} failed:`, error.message);
    void prisma.operationalEvent
      .create({
        data: {
          source: "WORKER",
          level: "ERROR",
          message: `Publishing job ${job?.id ?? "unknown"} failed: ${error.message}`,
          payload: { jobId: job?.id ?? null, queuedPostId: job?.data.postId ?? null },
        },
      })
      .catch((recordError) => console.error("[Post Worker] Could not record the failure:", recordError));
  });
  worker.on("error", (error) => console.error("[Post Worker] Worker error:", error.message));

  return worker;
}
