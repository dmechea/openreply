/**
 * Publishing a queued post: the dashboard's Publish now route and the worker's
 * job, against a real Postgres, with Instagram faked at `fetch` and the queue
 * replaced by a list the tests work through. Needs TEST_DATABASE_URL; see
 * docs/testing.md.
 */
import { NextRequest } from "next/server";
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { hasTestDatabase, openTestDatabase, type TestDatabase } from "./support/database";
import { signInAs, signOut } from "./support/session";
import { addMember, connectInstagramAccount, createOwner } from "./support/fixtures";
import { createFakeInstagram } from "./support/instagram";
import { BASE_URL } from "./support/oauth";

vi.mock("@/lib/db/client", async () => (await import("./support/database")).prismaModule);
vi.mock("@/lib/auth", async () => (await import("./support/session")).authModule);

const queue = vi.hoisted(() => ({
  jobs: [] as { postId: string; requestedAt: string }[],
  workerReady: true,
  add: null as null | (() => Promise<void>),
}));
vi.mock("@/lib/queue/post-queue", () => ({
  enqueuePublish: async (job: { postId: string; requestedAt: string }) => {
    if (queue.add) return queue.add();
    queue.jobs.push(job);
  },
}));
vi.mock("@/lib/ops/worker-health", () => ({
  canWorkerPublish: async () => queue.workerReady,
}));

import { getAuthorizationUrl } from "../lib/meta/oauth";
import { queuePost, type QueuedPostView } from "../lib/posts/queued-posts";
import { publishQueuedPost, resumePublishing } from "../lib/posts/publish-post";
import { GET } from "../app/api/queued-posts/route";
import { POST } from "../app/api/queued-posts/publish/route";

const TOO_SLOW = { code: -2, subcode: 2207003, title: "Timeout", userMessage: "It takes too long to download the media.", transient: true };

describe.skipIf(!hasTestDatabase)("publishing a queued post", () => {
  let db: TestDatabase;
  let owner = { id: "", workspaceId: "" };
  let account: Awaited<ReturnType<typeof connectInstagramAccount>>;
  const instagram = createFakeInstagram();
  const waits: number[] = [];
  const sleep = async (ms: number) => void waits.push(ms);

  const slides = (count = 3, name = "slide") =>
    Array.from({ length: count }, (_, i) => ({ url: `https://media.example/${name}-${i + 1}.jpg` }));

  async function lineUp(overrides: Partial<Parameters<typeof queuePost>[2]> = {}) {
    const result = await queuePost(owner.workspaceId, account, {
      caption: "Spot the mistake #cad",
      slides: slides(),
      ...overrides,
    });
    if (!result.ok) throw new Error(result.message);
    return result.post;
  }

  async function shown(id: string) {
    const payload = await (await GET(new NextRequest(`${BASE_URL}/api/queued-posts`))).json();
    return payload.data.posts.find((p: QueuedPostView) => p.id === id) as QueuedPostView;
  }

  const click = (body: unknown) =>
    POST(
      new NextRequest(`${BASE_URL}/api/queued-posts/publish`, {
        method: "POST",
        body: JSON.stringify(body),
      })
    );

  async function publish(post: { id: string; version: string }) {
    const response = await click({ id: post.id, version: post.version });
    expect(response.status, await response.clone().text()).toBe(200);
    await work();
    return shown(post.id);
  }

  async function work() {
    while (queue.jobs.length) await publishQueuedPost(queue.jobs.shift()!, { sleep });
  }

  beforeAll(async () => {
    db = await openTestDatabase("publish_posts");
    vi.stubGlobal("fetch", instagram.fetch);
    const mine = await createOwner(db.prisma, "dan");
    owner = { id: mine.user.id, workspaceId: mine.workspace.id };
    account = await connectInstagramAccount(db.prisma, owner.workspaceId, { username: "loadpath" });
    instagram.addAccount({ ...account, accessToken: account.plainAccessToken });
  }, 60_000);

  afterAll(async () => {
    vi.unstubAllGlobals();
    await db?.close();
  });

  beforeEach(async () => {
    signInAs(owner.id);
    instagram.resetPublishing();
    queue.jobs.length = 0;
    queue.workerReady = true;
    queue.add = null;
    waits.length = 0;
    await db.prisma.queuedPost.deleteMany();
  });

  it("asks for the publishing permission when an account is connected", () => {
    process.env.INSTAGRAM_APP_ID ??= "app";
    const scope = new URL(getAuthorizationUrl("https://x.example/cb", "s")).searchParams.get("scope");
    expect(scope?.split(",")).toContain("instagram_business_content_publish");
  });

  describe("a click on Publish now", () => {
    it("publishes the slides in order with the caption, and shows the link", async () => {
      const post = await lineUp({
        slides: [{ url: "https://media.example/b.jpg", altText: "A beam" }, { url: "https://media.example/a.jpg" }],
      });
      expect(post).toMatchObject({ action: "publish", attempts: [], permalink: null });

      const after = await publish(post);
      expect(instagram.published).toMatchObject([
        {
          accountId: account.instagramId,
          caption: "Spot the mistake #cad",
          slides: ["https://media.example/b.jpg", "https://media.example/a.jpg"],
        },
      ]);
      expect(after).toMatchObject({
        status: "PUBLISHED",
        action: null,
        removable: false,
        permalink: `https://www.instagram.com/p/${instagram.published[0].mediaId}/`,
        attempts: [{ outcome: "PUBLISHED" }],
      });
      expect(after.publishedAt).toBeTruthy();
      expect(after.attempts).toHaveLength(1);
    });

    it("shows the post as publishing until the worker is done, and it cannot be changed meanwhile", async () => {
      const post = await lineUp({ reference: "r1" });
      expect((await click({ id: post.id, version: post.version })).status).toBe(200);
      expect(await shown(post.id)).toMatchObject({ status: "PUBLISHING", action: null, removable: false });
      const change = await queuePost(owner.workspaceId, account, { caption: "New", slides: slides(), reference: "r1" });
      expect(change.ok).toBe(false);
    });

    it("publishes once however often it is clicked", async () => {
      const post = await lineUp();
      const body = { id: post.id, version: post.version };
      const statuses = (await Promise.all([click(body), click(body), click(body)])).map((r) => r.status);
      expect(statuses.sort()).toEqual([200, 409, 409]);
      await work();
      expect((await click(body)).status).toBe(409);
      await work();
      expect(instagram.published).toHaveLength(1);
    });

    it("is refused when the post changed since the page showed it", async () => {
      const post = await lineUp({ reference: "r1" });
      await new Promise((resolve) => setTimeout(resolve, 5));
      await lineUp({ reference: "r1", caption: "Changed" });
      const response = await click({ id: post.id, version: post.version });
      expect(response.status).toBe(409);
      expect((await response.json()).error).toMatch(/changed/i);
      expect(queue.jobs).toEqual([]);
      expect(await shown(post.id)).toMatchObject({ status: "READY", caption: "Changed" });
    });

    it("is for owners and admins of the post's own workspace", async () => {
      const post = await lineUp();
      const body = { id: post.id, version: post.version };
      signInAs((await addMember(db.prisma, owner.workspaceId, "MEMBER")).id);
      expect((await click(body)).status).toBe(403);
      signInAs((await createOwner(db.prisma, "stranger")).user.id);
      expect((await click(body)).status).toBe(404);
      signOut();
      expect((await click(body)).status).toBe(401);
      signInAs(owner.id);
      expect((await click({ id: post.id })).status).toBe(400);
      expect(queue.jobs).toEqual([]);
    });

    it("is refused while no worker that can publish is running", async () => {
      queue.workerReady = false;
      const post = await lineUp();
      const response = await click({ id: post.id, version: post.version });
      expect(response.status).toBe(503);
      expect((await response.json()).error).toMatch(/worker/i);
      expect(await shown(post.id)).toMatchObject({ status: "READY" });
    });

    it("leaves the post ready when the queue cannot be reached, even if the job turns up later", async () => {
      const post = await lineUp();
      let late: { postId: string; requestedAt: string } | undefined;
      queue.add = async () => {
        const stored = await db.prisma.queuedPost.findUniqueOrThrow({ where: { id: post.id } });
        late = { postId: post.id, requestedAt: stored.publishStartedAt!.toISOString() };
        throw new Error("connection refused");
      };
      expect((await click({ id: post.id, version: post.version })).status).toBe(503);
      expect(await shown(post.id)).toMatchObject({ status: "READY", action: "publish" });
      await publishQueuedPost(late!, { sleep });
      expect(instagram.published).toEqual([]);
    });

    it("is not offered once the account is disconnected", async () => {
      const post = await lineUp();
      const other = await connectInstagramAccount(db.prisma, owner.workspaceId, { username: "gone" });
      await db.prisma.queuedPost.update({ where: { id: post.id }, data: { instagramAccountId: other.id } });
      await db.prisma.instagramAccount.delete({ where: { id: other.id } });
      const now = await shown(post.id);
      expect(now).toMatchObject({ action: null, removable: true });
      const response = await click({ id: post.id, version: now.version });
      expect(response.status).toBe(409);
      expect((await response.json()).error).toMatch(/no longer connected/i);
    });
  });

  describe("a failure", () => {
    it("shows the step, the slide and Instagram's own words, and can be tried again", async () => {
      instagram.refuseContainer(
        "slide",
        {
          code: 36003,
          subcode: 2207009,
          message: "The aspect ratio is not supported.",
          title: "Unsupported aspect ratio",
          userMessage: "The submitted image does not fall within the acceptable range.",
        },
        2
      );
      const after = await publish(await lineUp());
      expect(after).toMatchObject({ status: "FAILED", action: "publish", removable: true, needsReconnect: false });
      expect(after.attempts).toMatchObject([
        {
          outcome: "FAILED",
          step: "CREATE_SLIDE",
          slide: 2,
          code: 36003,
          subcode: 2207009,
          title: "Unsupported aspect ratio",
          message: "The submitted image does not fall within the acceptable range.",
          traceId: "trace_fake",
        },
      ]);

      const again = await publish(after);
      expect(again).toMatchObject({ status: "PUBLISHED" });
      expect(again.attempts.map((a) => a.outcome)).toEqual(["PUBLISHED", "FAILED"]);
      expect(instagram.published).toHaveLength(1);
    });

    it("keeps Instagram's plain message when it gives no words for people", async () => {
      instagram.refuseContainer("carousel", { code: 100, message: "Invalid parameter" });
      const after = await publish(await lineUp());
      expect(after.attempts[0]).toMatchObject({ step: "CREATE_CAROUSEL", slide: null, code: 100, title: null });
      expect(after.attempts[0].message).toContain("Invalid parameter");
    });

    it("reads the reason from a slide Instagram could not process", async () => {
      instagram.settleContainer("slide", ["IN_PROGRESS", "ERROR"], {
        nth: 3,
        detail: "Error: Media upload has failed with error code 2207052",
      });
      const after = await publish(await lineUp());
      expect(after.attempts).toMatchObject([
        { outcome: "FAILED", step: "PROCESS_SLIDE", slide: 3, subcode: 2207052 },
      ]);
      expect(after.attempts[0].message).toContain("2207052");
    });

    it.each([
      ["permission", { code: 10, message: "(#10) Application does not have permission for this action" }],
      ["login", { code: 190, message: "Invalid OAuth access token" }],
    ])("says to reconnect after a %s refusal, without retrying", async (_name, error) => {
      instagram.refuseContainer("slide", error);
      const after = await publish(await lineUp());
      expect(after).toMatchObject({ status: "FAILED", needsReconnect: true });
      expect(after.attempts).toHaveLength(1);
      expect(after.attempts[0].code).toBe(error.code);
    });

    it.each([
      ["spam", { code: 4, subcode: 2207051, transient: true }],
      ["a restricted account", { code: 25, subcode: 2207050 }],
      ["the daily limit", { code: 9, subcode: 2207042 }],
      ["a rate limit", { code: 4, transient: true }],
    ])("never retries %s by itself", async (_name, error) => {
      instagram.refuseContainer("slide", error);
      const after = await publish(await lineUp());
      expect(after.status).toBe("FAILED");
      expect(after.attempts).toHaveLength(1);
    });

    it("gives up on a slide that is still being processed after five minutes", async () => {
      instagram.settleContainer("slide", ["IN_PROGRESS"]);
      const after = await publish(await lineUp());
      expect(after.attempts).toMatchObject([{ step: "PROCESS_SLIDE", slide: 1, outcome: "FAILED" }]);
      expect(waits.reduce((a, b) => a + b, 0)).toBeLessThanOrEqual(5 * 60_000);
    });
  });

  describe("a temporary fault", () => {
    it.each([
      ["a slow download", TOO_SLOW],
      ["Instagram's own server error", { code: -1, subcode: 2207001 }],
      ["a lost answer", "lose" as const],
    ])("retries %s with fresh containers and keeps each attempt", async (_name, error) => {
      instagram.refuseContainer("slide", error, 2);
      const after = await publish(await lineUp());
      expect(after.status).toBe("PUBLISHED");
      expect(after.attempts.map((a) => a.outcome)).toEqual(["PUBLISHED", "FAILED"]);
      expect(after.attempts[1]).toMatchObject({ step: "CREATE_SLIDE", slide: 2 });
      expect(instagram.published).toHaveLength(1);
      expect(waits).toContain(30_000);
    });

    it("stops after three attempts, and a click starts three more", async () => {
      for (let i = 0; i < 3; i += 1) instagram.refuseContainer("slide", TOO_SLOW, 1);
      const after = await publish(await lineUp());
      expect(after).toMatchObject({ status: "FAILED", action: "publish" });
      expect(after.attempts).toHaveLength(3);
      expect(instagram.published).toEqual([]);
      expect((await publish(after)).status).toBe("PUBLISHED");
    });

    it("keeps waiting when a status read fails", async () => {
      instagram.failContainerReads(2);
      expect((await publish(await lineUp())).status).toBe("PUBLISHED");
    });
  });

  describe("never twice", () => {
    it("finds the post that went out when Instagram's answer was lost", async () => {
      instagram.loseNextPublish({ wentOut: true, readsUntilKnown: 2 });
      const after = await publish(await lineUp());
      expect(after).toMatchObject({
        status: "PUBLISHED",
        permalink: `https://www.instagram.com/p/${instagram.published[0].mediaId}/`,
      });
      expect(instagram.published).toHaveLength(1);
    });

    it("says so when the answer was lost and nothing went out, and a retry uses the same container", async () => {
      instagram.loseNextPublish({ wentOut: false });
      const failed = await publish(await lineUp());
      expect(failed).toMatchObject({ status: "FAILED", action: "publish" });
      expect(failed.attempts).toMatchObject([{ outcome: "FAILED", step: "PUBLISH" }]);
      expect(instagram.published).toEqual([]);

      const made = instagram.countRequests("POST", "/media");
      expect((await publish(failed)).status).toBe("PUBLISHED");
      expect(instagram.countRequests("POST", "/media")).toBe(made);
      expect(instagram.published).toHaveLength(1);
    });

    it("does not publish again when a post thought lost turns out to be live", async () => {
      instagram.loseNextPublish({ wentOut: true, readsUntilKnown: 50 });
      const failed = await publish(await lineUp());
      expect(failed.status).toBe("FAILED");
      instagram.setContainers("PUBLISHED");
      expect((await publish(failed)).status).toBe("PUBLISHED");
      expect(instagram.published).toHaveLength(1);
    });

    it("leaves the post unconfirmed when nothing can be read, and checks without publishing", async () => {
      instagram.beforeNextPublish(() => instagram.failContainerReads(1000));
      instagram.loseNextPublish({ wentOut: true });
      const lost = await publish(await lineUp());
      expect(lost).toMatchObject({ status: "UNCONFIRMED", action: "check", removable: false });
      expect(lost.attempts).toMatchObject([{ outcome: "UNCONFIRMED", step: "PUBLISH" }]);

      expect((await publish(lost)).status).toBe("UNCONFIRMED");
      instagram.failContainerReads(0);
      const found = await publish(await shown(lost.id));
      expect(found.status).toBe("PUBLISHED");
      expect(found.attempts).toHaveLength(1);
      expect(instagram.published).toHaveLength(1);
    });

    it("offers publishing again once a check shows it never went out", async () => {
      instagram.beforeNextPublish(() => instagram.failContainerReads(1000));
      instagram.loseNextPublish({ wentOut: false });
      const lost = await publish(await lineUp());
      instagram.failContainerReads(0);
      instagram.setContainers("EXPIRED");
      const checked = await publish(lost);
      expect(checked).toMatchObject({ status: "FAILED", action: "publish" });
      expect(instagram.published).toEqual([]);
      expect((await publish(checked)).status).toBe("PUBLISHED");
      expect(instagram.published).toHaveLength(1);
    });

    it("believes a clear refusal to publish, and starts over with new containers", async () => {
      instagram.refuseNextPublish({ code: 9, subcode: 2207042, message: "Limit reached" });
      const failed = await publish(await lineUp());
      expect(failed.attempts).toMatchObject([{ outcome: "FAILED", step: "PUBLISH", subcode: 2207042 }]);
      const made = instagram.countRequests("POST", "/media");
      expect((await publish(failed)).status).toBe("PUBLISHED");
      expect(instagram.countRequests("POST", "/media")).toBeGreaterThan(made);
    });

    it("picks up after a restart between asking and hearing back", async () => {
      const post = await lineUp();
      await click({ id: post.id, version: post.version });
      // The process dies with the request in flight: the job never settles.
      const died = new Promise<void>((resolve) => {
        instagram.beforeNextPublish(() => {
          resolve();
          return new Promise(() => {});
        });
      });
      const job = queue.jobs.shift()!;
      void publishQueuedPost(job, { sleep });
      await died;

      instagram.setContainers("FINISHED");
      await publishQueuedPost(job, { sleep });
      const after = await shown(post.id);
      expect(after).toMatchObject({ status: "FAILED", action: "publish" });
      expect(instagram.published).toEqual([]);
    });

    it("starts over after a restart before anything was asked", async () => {
      const post = await lineUp();
      await click({ id: post.id, version: post.version });
      const stored = await db.prisma.queuedPost.findUniqueOrThrow({ where: { id: post.id } });
      await db.prisma.publishAttempt.create({
        data: { queuedPostId: post.id, requestedAt: stored.publishStartedAt! },
      });
      await work();
      const after = await shown(post.id);
      expect(after.status).toBe("PUBLISHED");
      expect(after.attempts.map((a) => a.outcome)).toEqual(["PUBLISHED", "FAILED"]);
      expect(after.attempts[1].message).toMatch(/restarted/i);
    });

    it("asks Instagram once when the same job runs twice at the same time", async () => {
      const post = await lineUp();
      await click({ id: post.id, version: post.version });
      const job = queue.jobs.shift()!;
      await Promise.all([publishQueuedPost(job, { sleep }), publishQueuedPost(job, { sleep })]);
      await publishQueuedPost(job, { sleep });
      expect(instagram.published).toHaveLength(1);
      expect(await shown(post.id)).toMatchObject({ status: "PUBLISHED" });
    });

    it("puts posts left publishing back in the queue, and only those", async () => {
      const [stuck, ready] = [await lineUp(), await lineUp()];
      await click({ id: stuck.id, version: stuck.version });
      const job = queue.jobs.shift();
      await resumePublishing();
      expect(queue.jobs).toEqual([job]);
      await work();
      expect((await shown(stuck.id)).status).toBe("PUBLISHED");
      expect((await shown(ready.id)).status).toBe("READY");
      await resumePublishing();
      expect(queue.jobs).toEqual([]);
    });

    it("never sends old slides after a failed post was changed", async () => {
      instagram.loseNextPublish({ wentOut: false });
      const failed = await publish(await lineUp({ reference: "r1" }));
      expect(failed.status).toBe("FAILED");
      const changed = await lineUp({ reference: "r1", caption: "New", slides: slides(2, "new") });
      expect(changed.status).toBe("READY");
      await publish(changed);
      expect(instagram.published).toMatchObject([
        { caption: "New", slides: ["https://media.example/new-1.jpg", "https://media.example/new-2.jpg"] },
      ]);
    });
  });
});
