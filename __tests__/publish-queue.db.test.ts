/**
 * Publish now through the real queue: the dashboard's route, BullMQ on a real
 * Redis and the worker that takes its jobs, with only Instagram and the
 * signed-in user faked. What publishing does in every case is covered in
 * publish-posts.db.test.ts, which runs the job without a queue. Needs
 * TEST_DATABASE_URL and TEST_REDIS_URL; see docs/testing.md.
 */
import { randomInt } from "node:crypto";
import type { Worker } from "bullmq";
import { NextRequest } from "next/server";
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { hasTestDatabase, openTestDatabase, type TestDatabase } from "./support/database";
import { signInAs } from "./support/session";
import { connectInstagramAccount, createOwner } from "./support/fixtures";
import { createFakeInstagram } from "./support/instagram";
import { BASE_URL } from "./support/oauth";

vi.mock("@/lib/db/client", async () => (await import("./support/database")).prismaModule);
vi.mock("@/lib/auth", async () => (await import("./support/session")).authModule);

import { queuePost } from "../lib/posts/queued-posts";
import { recordWorkerHeartbeat } from "../lib/ops/worker-health";
import { getRedisConnection } from "../lib/queue/client";
import { enqueuePublish, getPostQueue } from "../lib/queue/post-queue";
import { createPostWorker } from "../lib/queue/post-worker";
import { POST } from "../app/api/queued-posts/publish/route";

const { TEST_REDIS_URL } = process.env;
if (!TEST_REDIS_URL && process.env.REQUIRE_TEST_DATABASE === "1") {
  throw new Error("REQUIRE_TEST_DATABASE=1 but TEST_REDIS_URL is not set; the queue suite would skip.");
}

describe.skipIf(!hasTestDatabase || !TEST_REDIS_URL)("the publishing queue", () => {
  let db: TestDatabase;
  let owner = { id: "", workspaceId: "" };
  let account: Awaited<ReturnType<typeof connectInstagramAccount>>;
  let worker: Worker | undefined;
  const instagram = createFakeInstagram();

  async function click() {
    const queued = await queuePost(owner.workspaceId, account, {
      caption: "Through the queue",
      slides: [{ url: "https://media.example/1.jpg" }, { url: "https://media.example/2.jpg" }],
    });
    if (!queued.ok) throw new Error(queued.message);
    const { id, version } = queued.post;
    const response = await POST(
      new NextRequest(`${BASE_URL}/api/queued-posts/publish`, {
        method: "POST",
        body: JSON.stringify({ id, version }),
      })
    );
    return { id, status: response.status };
  }

  const stored = (id: string) => db.prisma.queuedPost.findUniqueOrThrow({ where: { id } });
  const beat = (publishes?: boolean) =>
    recordWorkerHeartbeat({ pid: 1, startedAt: new Date().toISOString(), publishes });

  beforeAll(async () => {
    // A database of its own on the server, so suites running side by side do
    // not take each other's jobs.
    const url = new URL(TEST_REDIS_URL!);
    url.pathname = `/${randomInt(1, 16)}`;
    process.env.REDIS_URL = url.toString();
    vi.stubGlobal("fetch", instagram.fetch);
    db = await openTestDatabase("publish_queue");
    const mine = await createOwner(db.prisma, "dan");
    owner = { id: mine.user.id, workspaceId: mine.workspace.id };
    account = await connectInstagramAccount(db.prisma, owner.workspaceId, { username: "loadpath" });
    instagram.addAccount({ ...account, accessToken: account.plainAccessToken });
    signInAs(owner.id);
  }, 60_000);

  beforeEach(async () => {
    instagram.resetPublishing();
    await getRedisConnection().del("health:worker:dm");
  });

  afterAll(async () => {
    await worker?.close();
    await getPostQueue().obliterate({ force: true });
    await getPostQueue().close();
    await getRedisConnection().quit();
    vi.unstubAllGlobals();
    await db?.close();
  });

  it("takes a post only while a worker that publishes is running", async () => {
    expect((await click()).status).toBe(503);
    await beat();
    const refused = await click();
    expect(refused.status).toBe(503);
    expect((await stored(refused.id)).status).toBe("READY");
    expect(await getPostQueue().count()).toBe(0);
  });

  it("holds one job per request, which the worker publishes once", async () => {
    await beat(true);
    const { id, status } = await click();
    expect(status).toBe(200);
    const job = { postId: id, requestedAt: (await stored(id)).publishRequestedAt!.toISOString() };
    await enqueuePublish(job);
    expect(await getPostQueue().count()).toBe(1);

    worker = createPostWorker();
    await vi.waitFor(async () => expect((await stored(id)).permalink).toBeTruthy(), 10_000);
    await vi.waitFor(async () => expect(await getPostQueue().getActiveCount()).toBe(0), 10_000);

    // A finished job must not stop the same request from being queued again,
    // which is how a post left halfway is picked up.
    const done = new Promise((resolve) => worker!.once("completed", resolve));
    await enqueuePublish(job);
    await done;
    expect(instagram.published).toHaveLength(1);
  });
});
