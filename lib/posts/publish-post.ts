/**
 * The worker's side of Publish now: takes a queued post someone asked to
 * publish and puts it on Instagram, once.
 *
 * What keeps it to once: each attempt records that it is about to ask
 * Instagram, and for what, before it asks. After that nothing is asked again
 * by itself, whatever Instagram answers, and a person's next click first looks
 * for the post (find-live.ts) and stops when that cannot be told.
 */
import { Prisma, type PublishStep } from "@/app/generated/prisma/client";
import { prisma } from "@/lib/db/client";
import { decryptToken } from "@/lib/meta/oauth";
import {
  createCarouselContainer,
  createSlideContainer,
  getContainerStatus,
  getPermalink,
  publishContainer,
  type ContainerStatus,
} from "@/lib/meta/publishing";
import { enqueuePublish, type PublishJob } from "@/lib/queue/post-queue";
import { findOnProfile, lookForPost, type LivePost } from "./find-live";
import { describeError, isTemporary, NO_ERROR, provesNotOut, PublishProblem } from "./publish-errors";
import type { StoredSlide } from "./queued-posts";

/** Attempts per request; only temporary faults before asking to publish use more than one. */
const MAX_ATTEMPTS = 3;
const RETRY_DELAYS_MS = [30_000, 120_000];

const SECOND = 1000;
// An image is usually ready at once. Meta says to give up after five minutes.
const PROCESSING_WAITS_MS = [0, 3, 5, 10, 20, 30, 60, 60, 60].map((s) => s * SECOND);
// How long a post may take to show up after an unclear answer.
const CONFIRMING_WAITS_MS = [0, 5, 10, 15, 30, 60, 60, 60].map((s) => s * SECOND);
/** Requests to publish one container before building a new one. */
const MAX_ASKS_PER_CONTAINER = 2;
/** How long after going live a post's missing link is still looked for. */
const LINK_WINDOW_MS = 24 * 60 * 60 * SECOND;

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
  return { id: postId, status: "PUBLISHING", publishRequestedAt: new Date(requestedAt) } as const;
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
  | { do: "confirm"; post: Post; attempt: Attempt }
  // `retries`: how many more attempts this request may still make after it.
  | { do: "attempt"; post: Post; attempt: Attempt; retries: number };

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
      return { do: "confirm", post, attempt: last };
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
function claimAsking(job: PublishJob, { caption }: Post, attempt: Attempt, containerId: string) {
  return prisma.$transaction(async (tx) => {
    if (!(await holdPost(tx, job))) return null;
    const [asking] = await tx.publishAttempt.updateManyAndReturn({
      where: { id: attempt.id, publishAskedAt: null, outcome: null },
      data: { publishAskedAt: new Date(), containerId, caption },
    });
    if (!asking) return null;
    await tx.queuedPost.update({
      where: { id: job.postId },
      data: { carouselContainerId: containerId },
    });
    return asking;
  });
}

/** Records a failure, unless another run already settled the attempt. */
async function recordFailure(
  job: PublishJob,
  attempt: Attempt,
  /** Null keeps what the attempt already says, which may be Instagram's own error. */
  error: unknown,
  {
    at,
    outcome = "FAILED",
    retry = false,
  }: {
    at: Position;
    outcome?: "FAILED" | "UNCONFIRMED";
    /** Another attempt follows, so the post is still publishing. */
    retry?: boolean;
  }
) {
  return prisma.$transaction(async (tx) => {
    if (!(await holdPost(tx, job))) return false;
    const { count } = await tx.publishAttempt.updateMany({
      where: { id: attempt.id, OR: [{ outcome: null }, { outcome: "UNCONFIRMED" }] },
      data: { ...(error === null ? {} : describeError(error)), ...at, outcome, finishedAt: new Date() },
    });
    if (!count) return false;
    if (!retry) await tx.queuedPost.update({ where: { id: job.postId }, data: { status: outcome } });
    return true;
  });
}

/** Records that the post is live. That is a fact, whatever was recorded before. */
async function recordPublished(
  post: Post,
  attempt: Attempt,
  { mediaId, permalink, publishedAt }: LivePost,
  note: string | null = null
) {
  await prisma.$transaction([
    prisma.publishAttempt.updateMany({
      where: { id: attempt.id },
      data: {
        ...NO_ERROR,
        message: note,
        step: null,
        slide: null,
        outcome: "PUBLISHED",
        finishedAt: new Date(),
      },
    }),
    prisma.queuedPost.updateMany({
      where: { id: post.id },
      data: { status: "PUBLISHED", mediaId, permalink, publishedAt },
    }),
  ]);
}

function credentialsFor({ instagramAccount: account }: Pick<Post, "instagramAccount">): Credentials {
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

/**
 * Settles an attempt that asked Instagram to publish and did not hear that it
 * worked. `error` is what it heard instead; without one, an earlier run asked.
 * Never asks again: what to do about a post that is not live is a person's call.
 */
async function settle(job: PublishJob, post: Post, attempt: Attempt, sleep: Sleep, error?: unknown) {
  const at: Position = { step: "PUBLISH", slide: null };
  const known = (fallback: string) =>
    error ?? (attempt.message === null ? new PublishProblem(fallback) : null);
  if (provesNotOut(error)) {
    await recordFailure(job, attempt, error, { at });
    return;
  }

  let credentials: Credentials;
  try {
    credentials = credentialsFor(post);
  } catch (problem) {
    await recordFailure(job, attempt, attempt.message === null ? (error ?? problem) : null, {
      at,
      outcome: "UNCONFIRMED",
    });
    return;
  }

  let absent = false;
  for (const ms of CONFIRMING_WAITS_MS) {
    if (ms) await sleep(ms);
    const look = await lookForPost(credentials.accessToken, post.id, attempt);
    if (look.live) {
      await recordPublished(post, attempt, look.live);
      return;
    }
    const over = look.container === "ERROR" || look.container === "EXPIRED";
    absent = look.profileRead && (over || look.container === "FINISHED");
    if (absent && over) break;
  }
  await recordFailure(
    job,
    attempt,
    known(
      absent
        ? "The worker stopped while Instagram was publishing, and the post is not on the profile"
        : "OpenReply could not find out whether Instagram published this"
    ),
    { at, outcome: absent ? "FAILED" : "UNCONFIRMED" }
  );
}

/**
 * Looks for the post among everything Instagram was asked to publish for it
 * before, including versions changed since. Throws when that cannot be told.
 */
async function findEarlier(post: Post, { accessToken }: Credentials) {
  // The first request for each container: the post can be as old as that.
  const asked = new Map<string, Attempt>();
  for (const attempt of post.attempts) {
    if (attempt.publishAskedAt && attempt.containerId) asked.set(attempt.containerId, attempt);
  }
  let reusable: string | null = null;
  for (const [containerId, attempt] of asked) {
    const look = await lookForPost(accessToken, post.id, attempt);
    if (look.live) {
      const changed = containerId !== post.carouselContainerId && post.carouselContainerId === null;
      return { live: look.live, changed, reusable };
    }
    if (!look.profileRead) throw look.error;
    if (look.container === "IN_PROGRESS") {
      throw new PublishProblem("Instagram is still working on the last attempt. Try again in a few minutes");
    }
    // One Instagram no longer knows is settled by the profile alone.
    if (look.container === null && isTemporary(look.error)) throw look.error;
    if (containerId === post.carouselContainerId && look.container === "FINISHED") {
      const asks = post.attempts.filter((a) => a.containerId === containerId).length;
      if (asks < MAX_ASKS_PER_CONTAINER) reusable = containerId;
    }
  }
  return { live: null, changed: false, reusable };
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
  let containerId: string;
  try {
    credentials = credentialsFor(post);
    at.step = "CHECK_LAST_ATTEMPT";
    const earlier = await findEarlier(post, credentials);
    if (earlier.live) {
      const note = earlier.changed
        ? "An earlier version of this post was already live, so the changed one was not published"
        : null;
      await recordPublished(post, attempt, earlier.live, note);
      return false;
    }
    containerId = earlier.reusable ?? (await buildCarousel(post, credentials, at, sleep));
  } catch (error) {
    const retry = retries > 0 && isTemporary(error);
    return (await recordFailure(job, attempt, error, { at, retry })) && retry;
  }

  const asking = await claimAsking(job, post, attempt, containerId);
  if (!asking) return false;
  let mediaId: string;
  try {
    mediaId = await publishContainer(credentials.accessToken, credentials.instagramId, containerId);
  } catch (error) {
    await settle(job, post, asking, sleep, error);
    return false;
  }
  await recordPublished(post, attempt, { mediaId, permalink: null, publishedAt: new Date() });
  await fillLink(post.id);
  return false;
}

/** Reads a live post's link, finding the post on the profile first if need be. */
async function fillLink(postId: string) {
  try {
    const post = await prisma.queuedPost.findUniqueOrThrow({
      where: { id: postId },
      include: withEverything,
    });
    const { accessToken } = credentialsFor(post);
    if (post.mediaId) {
      const permalink = await getPermalink(accessToken, post.mediaId);
      if (permalink) await prisma.queuedPost.update({ where: { id: postId }, data: { permalink } });
      return;
    }
    const asked = post.attempts.find((a) => a.publishAskedAt);
    const found = asked && (await findOnProfile(accessToken, postId, asked));
    if (found) await prisma.queuedPost.update({ where: { id: postId }, data: found });
  } catch (error) {
    // The post is live either way; it is only shown without its link.
    console.error(`[Posts] Could not read the link of published post ${postId}:`, error);
  }
}

/** Tries again for links that could not be read when their posts went live. */
export async function fillMissingLinks() {
  const posts = await prisma.queuedPost.findMany({
    where: {
      status: "PUBLISHED",
      permalink: null,
      instagramAccountId: { not: null },
      // By then it is not coming, and the post is there to be seen anyway.
      updatedAt: { gte: new Date(Date.now() - LINK_WINDOW_MS) },
    },
    select: { id: true },
    take: 20,
  });
  for (const { id } of posts) await fillLink(id);
}

/**
 * Publish a queued post, or find out what became of one. Safe to run again at
 * any time for the same job, including while another run of it is going.
 */
export async function publishQueuedPost(job: PublishJob, { sleep = realSleep }: { sleep?: Sleep } = {}) {
  for (let retried = 0; ; retried += 1) {
    const next = await begin(job);
    if (next.do === "nothing") return;
    if (next.do === "confirm") return settle(job, next.post, next.attempt, sleep);
    if (!(await runAttempt(job, next.post, next.attempt, sleep, next.retries))) return;
    await sleep(RETRY_DELAYS_MS[Math.min(retried, RETRY_DELAYS_MS.length - 1)]);
  }
}

/**
 * Queue again every post still marked publishing, for when a worker stopped
 * halfway. A job that is still queued or running is not added twice.
 */
export async function resumePublishing() {
  const posts = await prisma.queuedPost.findMany({
    where: { status: "PUBLISHING", publishRequestedAt: { not: null } },
    select: { id: true, publishRequestedAt: true },
  });
  for (const { id, publishRequestedAt } of posts) {
    await enqueuePublish({ postId: id, requestedAt: publishRequestedAt!.toISOString() });
  }
}
