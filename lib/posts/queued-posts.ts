import { z } from "zod";
import { Prisma, type QueuedPostStatus } from "@/app/generated/prisma/client";
import { prisma } from "@/lib/db/client";
import { needsReconnect } from "./publish-errors";

/**
 * Queued posts: carousels lined up in OpenReply to be published to Instagram.
 * Queuing one never publishes it: a person asks for that (request-publish.ts)
 * and the worker does it (publish-post.ts). Slides are kept as the public
 * addresses Instagram will fetch them from, and nothing here fetches them.
 */

// Instagram's own limits, checked here so a post that could never be
// published is refused while whoever made it can still fix it.
export const MIN_SLIDES = 2;
export const MAX_SLIDES = 20;
export const MAX_CAPTION = 2200;
export const MAX_HASHTAGS = 30;
export const MAX_MENTIONS = 20;
const MAX_ALT_TEXT = 1000;

/** How many published posts a list carries; those not yet published are always all in it. */
export const PUBLISHED_LIMIT = 50;

/** A post in one of these has not started going out, so it can still change. */
const CHANGEABLE: QueuedPostStatus[] = ["READY", "FAILED"];

/**
 * Whether a host could be on the public internet: a full domain name, not an
 * IP address or a name that only means something on a private network.
 */
function isPublicHost(hostname: string) {
  const host = hostname.replace(/\.$/, "");
  if (!host.includes(".") || /^[\d.]+$/.test(host)) return false;
  return !/\.(localhost|local|internal|lan|home\.arpa)$/.test(host);
}

function isPublicHttpsAddress(value: string) {
  // Instagram asks for addresses of plain ASCII characters only.
  if (!/^[\x21-\x7e]+$/.test(value)) return false;
  try {
    const url = new URL(value);
    return (
      url.protocol === "https:" && !url.username && !url.password && isPublicHost(url.hostname)
    );
  } catch {
    return false;
  }
}

function count(text: string, pattern: RegExp) {
  return text.match(pattern)?.length ?? 0;
}

const slideSchema = z
  .object({
    url: z
      .string()
      .max(2000)
      .refine(isPublicHttpsAddress, "Each slide needs a public https address in plain ASCII characters")
      .describe("Public https address of a JPEG image. Instagram fetches it from there, so it has to keep working"),
    altText: z.string().max(MAX_ALT_TEXT).optional().describe("Optional description for screen readers"),
  })
  .strict();

export const queuedPostSchema = z.object({
  caption: z
    .string()
    .min(1)
    .max(MAX_CAPTION)
    .refine(
      (text) => count(text, /#[\p{L}\p{N}_]+/gu) <= MAX_HASHTAGS,
      `Instagram allows ${MAX_HASHTAGS} hashtags in a caption`
    )
    .refine(
      // The @ of an email address is not a mention.
      (text) => count(text, /(?<![\w.])@[\w.]+/g) <= MAX_MENTIONS,
      `Instagram allows ${MAX_MENTIONS} mentions in a caption`
    ),
  slides: z.array(slideSchema).min(MIN_SLIDES).max(MAX_SLIDES),
  reference: z.string().trim().min(1).max(100).optional(),
});

export type QueuedPostInput = z.infer<typeof queuedPostSchema>;

export type StoredSlide = { url: string; altText: string | null };

const forView = {
  instagramAccount: { select: { id: true, username: true } },
  // Newest first. More than this is a post someone keeps retrying.
  attempts: { orderBy: [{ startedAt: "desc" }, { id: "desc" }], take: 10 },
} satisfies Prisma.QueuedPostInclude;

type StoredPost = Prisma.QueuedPostGetPayload<{ include: typeof forView }>;

/** What a person can ask for: publishing it, or finding out whether it went out. */
export function actionFor(post: { status: QueuedPostStatus; instagramAccountId: string | null }) {
  if (!post.instagramAccountId) return null;
  if (CHANGEABLE.includes(post.status)) return "publish" as const;
  return post.status === "UNCONFIRMED" ? ("check" as const) : null;
}

function view(post: StoredPost) {
  const [last] = post.attempts;
  return {
    id: post.id,
    reference: post.reference,
    account: post.instagramAccount ?? { id: null, username: post.accountUsername },
    caption: post.caption,
    slides: post.slides as StoredSlide[],
    status: post.status,
    /** Names this state of the post, so publishing can be refused if it changed since. */
    version: post.updatedAt.toISOString(),
    action: actionFor(post),
    removable: CHANGEABLE.includes(post.status),
    /** Whether a person can say themselves if it is live (resolve-post.ts). */
    resolvable: post.status === "UNCONFIRMED",
    permalink: post.permalink,
    publishedAt: post.publishedAt?.toISOString() ?? null,
    needsReconnect: last?.outcome !== "PUBLISHED" && needsReconnect(last?.code ?? null),
    attempts: post.attempts.map((attempt) => ({
      startedAt: attempt.startedAt.toISOString(),
      outcome: attempt.outcome,
      step: attempt.step,
      slide: attempt.slide,
      code: attempt.code,
      subcode: attempt.subcode,
      title: attempt.title,
      message: attempt.message,
      detail: attempt.detail,
      traceId: attempt.traceId,
    })),
    createdAt: post.createdAt.toISOString(),
  };
}

export type QueuedPostView = ReturnType<typeof view>;

export type QueueResult =
  | { ok: true; post: QueuedPostView; created: boolean }
  | { ok: false; message: string };

function isDuplicate(error: unknown) {
  return error instanceof Prisma.PrismaClientKnownRequestError && error.code === "P2002";
}

/**
 * Queue a carousel for one of the workspace's accounts. With a reference that
 * is already queued it updates that post instead, unless the post has started
 * going out: then nothing changes, so the same post cannot be published twice.
 */
export async function queuePost(
  workspaceId: string,
  account: { id: string; username: string; provider: "META" | "ZERNIO" },
  { caption, slides, reference }: QueuedPostInput
): Promise<QueueResult> {
  if (account.provider !== "META") {
    return {
      ok: false,
      message: `@${account.username} is connected through Zernio. OpenReply can only publish to accounts connected directly to Instagram.`,
    };
  }

  const content = {
    instagramAccountId: account.id,
    accountUsername: account.username,
    caption,
    slides: slides.map(({ url, altText }): StoredSlide => ({ url, altText: altText?.trim() || null })),
  };

  // Someone else can add, publish or remove the referenced post between the
  // steps below. Each write only takes effect on the state it expects, and a
  // lost race looks again.
  for (let tries = 0; tries < 3; tries += 1) {
    const existing = reference
      ? await prisma.queuedPost.findUnique({
          where: { workspaceId_reference: { workspaceId, reference } },
          select: { id: true, status: true },
        })
      : null;

    if (!existing) {
      try {
        const post = await prisma.queuedPost.create({
          data: { ...content, workspaceId, reference },
          include: forView,
        });
        return { ok: true, post: view(post), created: true };
      } catch (error) {
        if (isDuplicate(error)) continue;
        throw error;
      }
    }

    if (!CHANGEABLE.includes(existing.status)) {
      return {
        ok: false,
        message: `The post with reference ${reference} is already ${existing.status.toLowerCase()}, so it was left as it is.`,
      };
    }
    const { count: updated } = await prisma.queuedPost.updateMany({
      where: { id: existing.id, status: { in: CHANGEABLE } },
      // A container Instagram still holds for it has the old slides in it. The
      // attempts still know of it, so publishing first finds out if it went out.
      data: { ...content, status: "READY", carouselContainerId: null },
    });
    if (!updated) continue;
    const post = await prisma.queuedPost.findUnique({
      where: { id: existing.id },
      include: forView,
    });
    if (post) return { ok: true, post: view(post), created: false };
  }
  return { ok: false, message: "The post was being changed at the same time. Try again." };
}

/**
 * The workspace's queued posts, newest first: every one not yet published,
 * so none can be forgotten, and the most recent of those that are.
 */
export async function listQueuedPosts(
  workspaceId: string,
  {
    instagramAccountId,
    publishedLimit = PUBLISHED_LIMIT,
  }: { instagramAccountId?: string; publishedLimit?: number } = {}
) {
  const newestFirst = [{ createdAt: "desc" }, { id: "desc" }] satisfies Prisma.QueuedPostOrderByWithRelationInput[];
  const where = { workspaceId, instagramAccountId };
  const [unpublished, published] = await Promise.all([
    prisma.queuedPost.findMany({
      where: { ...where, status: { not: "PUBLISHED" } },
      orderBy: newestFirst,
      include: forView,
    }),
    prisma.queuedPost.findMany({
      where: { ...where, status: "PUBLISHED" },
      orderBy: newestFirst,
      take: publishedLimit,
      include: forView,
    }),
  ]);
  // A post published between the two reads can be in both.
  const posts = new Map([...unpublished, ...published].map((post) => [post.id, post]));
  return [...posts.values()]
    .sort((a, b) => b.createdAt.getTime() - a.createdAt.getTime())
    .map(view);
}

/** Take a post out of the queue; refused once it has started going out. */
export async function unqueuePost(
  workspaceId: string,
  postId: string
): Promise<"removed" | "not_found" | "started"> {
  const { count: removed } = await prisma.queuedPost.deleteMany({
    where: { id: postId, workspaceId, status: { in: CHANGEABLE } },
  });
  if (removed) return "removed";
  const left = await prisma.queuedPost.count({ where: { id: postId, workspaceId } });
  return left ? "started" : "not_found";
}
