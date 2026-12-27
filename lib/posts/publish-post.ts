/**
 * The worker's side of Publish now: takes a queued post someone asked to
 * publish and puts it on Instagram, once.
 *
 * What keeps it to once: each attempt records that it is about to ask
 * Instagram, and for which container, before it asks. From then on nobody asks
 * again on a guess. A lost answer or a restart is settled by reading the
 * container, which Instagram marks PUBLISHED when the post went out.
 */
import { Prisma, type PublishStep } from "@/app/generated/prisma/client";
import { prisma } from "@/lib/db/client";
import { decryptToken } from "@/lib/meta/oauth";
import { getUserMedia } from "@/lib/meta/client";
import {
  createCarouselContainer,
  createSlideContainer,
  getContainerStatus,
  getPermalink,
  publishContainer,
  type ContainerStatus,
} from "@/lib/meta/publishing";
import { enqueuePublish, type PublishJob } from "@/lib/queue/post-queue";
import {
  describeError,
  isAnswer,
  isClearRefusal,
  isTemporary,
  PublishProblem,
} from "./publish-errors";
import type { StoredSlide } from "./queued-posts";

/** Attempts per request to publish; only temporary faults use more than one. */
const MAX_ATTEMPTS = 3;
const RETRY_DELAYS_MS = [30_000, 120_000];

const SECOND = 1000;
// An image is usually ready at once. Meta says to give up after five minutes.
const PROCESSING_WAITS_MS = [0, 3, 5, 10, 20, 30, 60, 60, 60].map((s) => s * SECOND);
// How long a container may take to show that its post went out.
const CONFIRMING_WAITS_MS = [0, 5, 10, 15, 30].map((s) => s * SECOND);

type Sleep = (ms: number) => Promise<void>;
const realSleep: Sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

const withEverything = {
  instagramAccount: true,
  attempts: { orderBy: [{ startedAt: "desc" }, { id: "desc" }] },
} satisfies Prisma.QueuedPostInclude;

type Post = Prisma.QueuedPostGetPayload<{ include: typeof withEverything }>;
type Attempt = Post["attempts"][number];
type Credentials = { accessToken: string; instagramId: string };
type Position = { step: PublishStep; slide: number | null };

/** The post as this request left it: still publishing, and not asked for again since. */
function inProgress({ postId, requestedAt }: PublishJob) {
  return { id: postId, status: "PUBLISHING", publishStartedAt: new Date(requestedAt) } as const;
}

/**
 * Holds the post until the transaction ends, so that two runs of a job decide
 * one after the other. False when this request is over.
 */
async function holdPost(tx: Prisma.TransactionClient, job: PublishJob) {
  const { count } = await tx.queuedPost.updateMany({
    where: inProgress(job),
    data: { status: "PUBLISHING" },
  });
  return count === 1;
}

type Next =
  | { do: "nothing" }
  // `retries`: how many more attempts this request may still make after it.
  | { do: "confirm" | "attempt"; post: Post; attempt: Attempt; retries: number };

/** Decides what a run of the job has to do from what earlier ones recorded. */
function begin(job: PublishJob): Promise<Next> {
  return prisma.$transaction(async (tx): Promise<Next> => {
    if (!(await holdPost(tx, job))) return { do: "nothing" };
    const post = await tx.queuedPost.findUniqueOrThrow({
      where: { id: job.postId },
      include: withEverything,
    });
    const requestedAt = new Date(job.requestedAt);
    const made = post.attempts.filter((a) => a.requestedAt.getTime() === requestedAt.getTime()).length;
    const [last] = post.attempts;
    if (last?.publishAskedAt && (!last.outcome || last.outcome === "UNCONFIRMED")) {
      return { do: "confirm", post, attempt: last, retries: MAX_ATTEMPTS - made };
    }
    if (last && !last.outcome) {
      await tx.publishAttempt.update({
        where: { id: last.id },
        data: {
          outcome: "FAILED",
          finishedAt: new Date(),
          message: "The worker restarted before Instagram was asked to publish",
        },
      });
    }
    if (made >= MAX_ATTEMPTS) {
      await tx.queuedPost.update({ where: { id: post.id }, data: { status: "FAILED" } });
      return { do: "nothing" };
    }
    const attempt = await tx.publishAttempt.create({
      data: { queuedPostId: post.id, requestedAt },
    });
    return { do: "attempt", post, attempt, retries: MAX_ATTEMPTS - made - 1 };
  });
}

/**
 * Records that this attempt is about to ask Instagram to publish a container.
 * Null when it must not: another run took over, or the request is over.
 */
function claimAsking(job: PublishJob, attempt: Attempt, carouselContainerId: string) {
  return prisma.$transaction(async (tx) => {
    if (!(await holdPost(tx, job))) return null;
    const [asking] = await tx.publishAttempt.updateManyAndReturn({
      where: { id: attempt.id, publishAskedAt: null, outcome: null },
      data: { publishAskedAt: new Date() },
    });
    if (!asking) return null;
    await tx.queuedPost.update({ where: { id: job.postId }, data: { carouselContainerId } });
    return asking;
  });
}

/** Records a failure, unless another run already settled the attempt. */
async function recordFailure(
  job: PublishJob,
  attempt: Attempt,
  error: unknown,
  {
    at,
    outcome = "FAILED",
    retry = false,
    dropContainer = false,
  }: {
    at: Position;
    outcome?: "FAILED" | "UNCONFIRMED";
    /** Another attempt follows, so the post is still publishing. */
    retry?: boolean;
    /** The container is known not to have gone out and is not to be used again. */
    dropContainer?: boolean;
  }
) {
  return prisma.$transaction(async (tx) => {
    if (!(await holdPost(tx, job))) return false;
    const { count } = await tx.publishAttempt.updateMany({
      where: { id: attempt.id, OR: [{ outcome: null }, { outcome: "UNCONFIRMED" }] },
      data: { ...describeError(error), ...at, outcome, finishedAt: new Date() },
    });
    if (!count) return false;
    await tx.queuedPost.update({
      where: { id: job.postId },
      data: {
        ...(retry ? {} : { status: outcome }),
        ...(dropContainer ? { carouselContainerId: null } : {}),
      },
    });
    return true;
  });
}

/** Records that the post is live. That is a fact, whatever was recorded before. */
async function recordPublished(
  post: Post,
  attempt: Attempt,
  { mediaId, permalink, publishedAt }: { mediaId: string | null; permalink: string | null; publishedAt: Date }
) {
  await prisma.$transaction([
    prisma.publishAttempt.updateMany({
      where: { id: attempt.id },
      data: {
        outcome: "PUBLISHED",
        finishedAt: new Date(),
        step: null,
        slide: null,
        code: null,
        subcode: null,
        title: null,
        message: null,
        detail: null,
        traceId: null,
      },
    }),
    prisma.queuedPost.updateMany({
      where: { id: post.id },
      data: { status: "PUBLISHED", mediaId, permalink, publishedAt },
    }),
  ]);
}

/** A post Instagram confirmed only through its container, which does not name the post. */
async function recordFoundLive(post: Post, attempt: Attempt, { accessToken }: Credentials) {
  const asked = [attempt, ...post.attempts].find((a) => a.publishAskedAt);
  const askedAt = asked?.publishAskedAt ?? new Date();
  let found;
  try {
    const matches = (await getUserMedia(accessToken)).filter(
      (media) =>
        media.media_type === "CAROUSEL_ALBUM" &&
        media.caption?.trim() === post.caption.trim() &&
        // Instagram's clock is not ours, and it counts in whole seconds.
        new Date(media.timestamp).getTime() >= askedAt.getTime() - 60 * SECOND
    );
    if (matches.length === 1) found = matches[0];
  } catch (error) {
    // The post is live either way; it is only shown without its link.
    console.error(`[Posts] Could not look up published post ${post.id}:`, error);
  }
  await recordPublished(post, attempt, {
    mediaId: found?.id ?? null,
    permalink: found?.permalink ?? null,
    publishedAt: found ? new Date(found.timestamp) : askedAt,
  });
}

function credentialsFor({ instagramAccount: account }: Post): Credentials {
  if (!account) throw new PublishProblem("The account is no longer connected to OpenReply");
  if (account.provider !== "META" || !account.accessToken) {
    throw new PublishProblem(`@${account.username} is not connected directly to Instagram`);
  }
  try {
    return { accessToken: decryptToken(account.accessToken), instagramId: account.instagramId };
  } catch {
    throw new PublishProblem(`@${account.username}'s saved login cannot be read. Connect it again in Settings`);
  }
}

/** Waits for Instagram to finish preparing a container. */
async function untilReady(accessToken: string, containerId: string, sleep: Sleep) {
  let unread: unknown;
  for (const ms of PROCESSING_WAITS_MS) {
    if (ms) await sleep(ms);
    let answer: ContainerStatus;
    try {
      answer = await getContainerStatus(accessToken, containerId);
    } catch (error) {
      if (!isTemporary(error)) throw error;
      unread = error;
      continue;
    }
    unread = undefined;
    if (answer.status_code === "FINISHED") return;
    if (answer.status_code !== "IN_PROGRESS") {
      const text = answer.status || answer.status_code;
      const subcode = /\b22\d{5}\b/.exec(text)?.[0];
      throw new PublishProblem(text, subcode ? Number(subcode) : undefined);
    }
  }
  throw unread ?? new PublishProblem("Instagram was still preparing this after several minutes");
}

/** Builds the carousel on Instagram's side. Nothing is public yet. */
async function buildCarousel(post: Post, { accessToken, instagramId }: Credentials, at: Position, sleep: Sleep) {
  const slides = post.slides as StoredSlide[];
  const slideContainerIds: string[] = [];
  for (const [index, slide] of slides.entries()) {
    Object.assign(at, { step: "CREATE_SLIDE", slide: index + 1 });
    slideContainerIds.push(await createSlideContainer(accessToken, instagramId, slide));
  }
  for (const [index, containerId] of slideContainerIds.entries()) {
    Object.assign(at, { step: "PROCESS_SLIDE", slide: index + 1 });
    await untilReady(accessToken, containerId, sleep);
  }
  Object.assign(at, { step: "CREATE_CAROUSEL", slide: null });
  const containerId = await createCarouselContainer(accessToken, instagramId, {
    slideContainerIds,
    caption: post.caption,
  });
  at.step = "PROCESS_CAROUSEL";
  await untilReady(accessToken, containerId, sleep);
  return containerId;
}

/** What the container says became of the request to publish it. */
async function readOutcome(accessToken: string, containerId: string, waits: number[], sleep: Sleep) {
  let status: ContainerStatus["status_code"] | "UNREADABLE" = "UNREADABLE";
  for (const ms of waits) {
    if (ms) await sleep(ms);
    try {
      status = (await getContainerStatus(accessToken, containerId)).status_code;
    } catch {
      status = "UNREADABLE";
    }
    if (status === "PUBLISHED" || status === "ERROR" || status === "EXPIRED") break;
  }
  return status;
}

/**
 * Settles an attempt that asked Instagram to publish and did not hear that it
 * worked. `error` is what it heard instead; without one, the worker stopped
 * before hearing anything. Says whether to try again.
 */
async function settle(
  job: PublishJob,
  post: Post,
  attempt: Attempt,
  containerId: string | null,
  sleep: Sleep,
  { error, reused = false, retries }: { error?: unknown; reused?: boolean; retries: number }
): Promise<boolean> {
  const at: Position = { step: "PUBLISH", slide: null };
  let credentials: Credentials;
  try {
    credentials = credentialsFor(post);
    if (!containerId) throw new PublishProblem("OpenReply has no record of what it asked Instagram to publish");
  } catch (problem) {
    await recordFailure(job, attempt, problem, { at, outcome: "UNCONFIRMED" });
    return false;
  }

  const refused = isClearRefusal(error);
  const waits = refused ? [0] : CONFIRMING_WAITS_MS;
  const status = await readOutcome(credentials.accessToken, containerId, waits, sleep);

  if (status === "PUBLISHED") {
    await recordFoundLive(post, attempt, credentials);
    return false;
  }
  const notOut = refused || status === "FINISHED" || status === "ERROR" || status === "EXPIRED";
  if (!notOut) {
    await recordFailure(
      job,
      attempt,
      error ?? new PublishProblem("OpenReply could not find out whether Instagram published this"),
      { at, outcome: "UNCONFIRMED" }
    );
    return false;
  }
  // Without Instagram's own refusal, the container is kept: if it was
  // published late after all, the next attempt sees that and stops.
  const dropContainer = refused || status !== "FINISHED" || (reused && isAnswer(error));
  const retry = retries > 0 && isAnswer(error) && isTemporary(error);
  const recorded = await recordFailure(
    job,
    attempt,
    isAnswer(error)
      ? error
      : new PublishProblem("Instagram's answer was lost, and it says the post did not go out"),
    { at, retry, dropContainer }
  );
  return recorded && retry;
}

/** One attempt from start to end. Says whether to try again. */
async function runAttempt(
  job: PublishJob,
  post: Post,
  attempt: Attempt,
  sleep: Sleep,
  retries: number
): Promise<boolean> {
  const at: Position = { step: "CHECK_ACCOUNT", slide: null };
  let credentials: Credentials;
  let containerId: string | null = null;
  let reused = false;
  try {
    credentials = credentialsFor(post);
    if (post.carouselContainerId) {
      // Asked for before without a clear answer. It may have gone out since.
      at.step = "CHECK_LAST_ATTEMPT";
      const { status_code: status } = await getContainerStatus(
        credentials.accessToken,
        post.carouselContainerId
      );
      if (status === "PUBLISHED") {
        await recordFoundLive(post, attempt, credentials);
        return false;
      }
      if (status === "IN_PROGRESS") {
        throw new PublishProblem("Instagram is still working on the last attempt. Try again in a few minutes");
      }
      if (status === "FINISHED") {
        containerId = post.carouselContainerId;
        reused = true;
      }
    }
    containerId ??= await buildCarousel(post, credentials, at, sleep);
  } catch (error) {
    const retry = retries > 0 && isTemporary(error);
    return (await recordFailure(job, attempt, error, { at, retry })) && retry;
  }

  const asking = await claimAsking(job, attempt, containerId);
  if (!asking) return false;
  let mediaId: string;
  try {
    mediaId = await publishContainer(credentials.accessToken, credentials.instagramId, containerId);
  } catch (error) {
    return settle(job, post, asking, containerId, sleep, { error, reused, retries });
  }
  await recordPublished(post, attempt, { mediaId, permalink: null, publishedAt: new Date() });
  try {
    const permalink = await getPermalink(credentials.accessToken, mediaId);
    await prisma.queuedPost.updateMany({ where: { id: post.id }, data: { permalink } });
  } catch (error) {
    console.error(`[Posts] Could not read the link of published post ${post.id}:`, error);
  }
  return false;
}

/**
 * Publish a queued post, or find out what became of one. Safe to run again at
 * any time for the same job, including while another run of it is going.
 */
export async function publishQueuedPost(job: PublishJob, { sleep = realSleep }: { sleep?: Sleep } = {}) {
  for (let retried = 0; ; retried += 1) {
    const next = await begin(job);
    if (next.do === "nothing") return;
    const { post, attempt, retries } = next;
    const again =
      next.do === "confirm"
        ? await settle(job, post, attempt, post.carouselContainerId, sleep, { retries })
        : await runAttempt(job, post, attempt, sleep, retries);
    if (!again) return;
    await sleep(RETRY_DELAYS_MS[Math.min(retried, RETRY_DELAYS_MS.length - 1)]);
  }
}

/**
 * Queue again every post still marked publishing, for when a worker stopped
 * halfway. A job that is still queued or running is not added twice.
 */
export async function resumePublishing() {
  const posts = await prisma.queuedPost.findMany({
    where: { status: "PUBLISHING", publishStartedAt: { not: null } },
    select: { id: true, publishStartedAt: true },
  });
  for (const { id, publishStartedAt } of posts) {
    await enqueuePublish({ postId: id, requestedAt: publishStartedAt!.toISOString() });
  }
}
