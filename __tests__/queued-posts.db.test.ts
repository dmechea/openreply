/**
 * Queued posts: carousels a connected client lines up to be published, driven
 * through the MCP endpoint and the dashboard's own route, against a real
 * Postgres. Nothing here publishes, so Instagram is never called: any request
 * to it fails the test. Needs TEST_DATABASE_URL; see docs/testing.md.
 */
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StreamableHTTPClientTransport } from "@modelcontextprotocol/sdk/client/streamableHttp.js";
import type { CallToolResult } from "@modelcontextprotocol/sdk/types.js";
import { NextRequest } from "next/server";
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import type { QueuedPostStatus } from "@/app/generated/prisma/client";
import { hasTestDatabase, openTestDatabase, type TestDatabase } from "./support/database";
import { signInAs, signOut } from "./support/session";
import { addMember, connectInstagramAccount, createOwner } from "./support/fixtures";
import { BASE_URL, connect, MCP_URL } from "./support/oauth";

vi.mock("@/lib/db/client", async () => (await import("./support/database")).prismaModule);
vi.mock("@/lib/auth", async () => (await import("./support/session")).authModule);

import { handleMcpRequest } from "../lib/mcp/handler";
import { POST as disconnect } from "../app/api/instagram/disconnect/route";
import { DELETE, GET } from "../app/api/queued-posts/route";

const TOOLS = ["list_queued_posts", "queue_post", "unqueue_post"];

type QueuedPost = {
  id: string;
  reference: string | null;
  account: { id: string | null; username: string };
  caption: string;
  slides: { url: string; altText: string | null }[];
  status: string;
  removable: boolean;
  createdAt: string;
};

const slides = (count: number, name = "slide") =>
  Array.from({ length: count }, (_, i) => ({ url: `https://media.example/${name}-${i + 1}.jpg` }));

const carousel = (overrides: Record<string, unknown> = {}) => ({
  instagramAccount: "loadpath",
  caption: "Spot the mistake in this room",
  slides: slides(3),
  ...overrides,
});

describe.skipIf(!hasTestDatabase)("queued posts", () => {
  let db: TestDatabase;
  let owner = { id: "", workspaceId: "" };
  let stranger = { id: "", workspaceId: "" };
  let loadpath = { id: "" };
  let client: Client;
  let strangerClient: Client;
  const clients: Client[] = [];
  const network = vi.fn(async (input: RequestInfo | URL) => {
    throw new Error(`Unexpected network request: ${String(input)}`);
  });

  async function clientFor(userId: string, grants: string[]) {
    const { access_token } = await connect({ userId, grants });
    const made = new Client({ name: "test-client", version: "1.0.0" });
    await made.connect(
      new StreamableHTTPClientTransport(new URL(MCP_URL), {
        fetch: (url, init) => handleMcpRequest(new Request(url, init)),
        requestInit: { headers: { Authorization: `Bearer ${access_token}` } },
      })
    );
    clients.push(made);
    return made;
  }

  async function call(name: string, args: Record<string, unknown> = {}, from = client) {
    return (await from.callTool({ name, arguments: args })) as CallToolResult;
  }

  async function data<T>(name: string, args: Record<string, unknown> = {}, from = client) {
    const result = await call(name, args, from);
    expect(result.isError, JSON.stringify(result.content)).toBeFalsy();
    return result.structuredContent as T;
  }

  async function refusal(name: string, args: Record<string, unknown> = {}, from = client) {
    const result = await call(name, args, from);
    expect(result.isError, JSON.stringify(result.structuredContent)).toBe(true);
    return (result.content as { text: string }[]).map((c) => c.text).join(" ");
  }

  const queue = (overrides: Record<string, unknown> = {}, from = client) =>
    data<{ post: QueuedPost; created: boolean }>("queue_post", carousel(overrides), from);

  const queued = async (args: Record<string, unknown> = {}, from = client) =>
    (await data<{ posts: QueuedPost[] }>("list_queued_posts", args, from)).posts;

  const setStatus = (id: string, status: QueuedPostStatus) =>
    db.prisma.queuedPost.update({ where: { id }, data: { status } });

  const get = (query = "") => GET(new NextRequest(`${BASE_URL}/api/queued-posts${query}`));
  const remove = (id?: string) =>
    DELETE(
      new NextRequest(`${BASE_URL}/api/queued-posts${id ? `?id=${id}` : ""}`, { method: "DELETE" })
    );

  beforeAll(async () => {
    db = await openTestDatabase("queued_posts");
    vi.stubGlobal("fetch", network);

    const mine = await createOwner(db.prisma, "dan");
    owner = { id: mine.user.id, workspaceId: mine.workspace.id };
    loadpath = await connectInstagramAccount(db.prisma, owner.workspaceId, {
      username: "loadpath",
      connectedAt: new Date("2026-01-01T00:00:00Z"),
    });
    await connectInstagramAccount(db.prisma, owner.workspaceId, {
      username: "personal",
      connectedAt: new Date("2026-06-01T00:00:00Z"),
    });
    const zernio = await connectInstagramAccount(db.prisma, owner.workspaceId, {
      username: "viazernio",
      connectedAt: new Date("2025-01-01T00:00:00Z"),
    });
    await db.prisma.instagramAccount.update({
      where: { id: zernio.id },
      data: { provider: "ZERNIO", zernioAccountId: "z_1" },
    });

    const theirs = await createOwner(db.prisma, "stranger");
    stranger = { id: theirs.user.id, workspaceId: theirs.workspace.id };
    await connectInstagramAccount(db.prisma, stranger.workspaceId, { username: "theirbrand" });

    client = await clientFor(owner.id, ["read", "posts:write"]);
    strangerClient = await clientFor(stranger.id, ["read", "posts:write"]);
  }, 60_000);

  afterAll(async () => {
    await Promise.all(clients.map((c) => c.close()));
    vi.unstubAllGlobals();
    await db?.close();
  });

  beforeEach(async () => {
    signInAs(owner.id);
    network.mockClear();
    await db.prisma.queuedPost.deleteMany();
  });

  describe("the posts:write scope", () => {
    it("is what offers the tools", async () => {
      const names = async (c: Client) => (await c.listTools()).tools.map((t) => t.name);
      expect(await names(client)).toEqual(expect.arrayContaining(TOOLS));
      const without = await clientFor(owner.id, ["read", "campaigns:write", "messages:send"]);
      expect((await names(without)).filter((name) => TOOLS.includes(name))).toEqual([]);
      expect(without.getInstructions()).not.toContain("queue_post");
    });

    it("tells the client that queuing does not publish", async () => {
      expect(client.getInstructions()).toMatch(/queue_post.*never publishes/i);
    });
  });

  describe("queuing a carousel", () => {
    it("keeps its account, caption and slides in order, and contacts nobody", async () => {
      const { post, created } = await queue({
        caption: "Line one\n\nLine two #cad",
        slides: [
          { url: "https://media.example/b.jpg", altText: "A beam" },
          { url: "https://media.example/a.jpg" },
        ],
      });
      expect(created).toBe(true);
      expect(post).toMatchObject({
        reference: null,
        account: { id: loadpath.id, username: "loadpath" },
        caption: "Line one\n\nLine two #cad",
        slides: [
          { url: "https://media.example/b.jpg", altText: "A beam" },
          { url: "https://media.example/a.jpg", altText: null },
        ],
        status: "READY",
      });
      expect(await queued()).toEqual([post]);
      expect(network).not.toHaveBeenCalled();
    });

    it("needs the account named, never falling back to the main one", async () => {
      await refusal("queue_post", { caption: "x", slides: slides(2) });
      expect(await refusal("queue_post", carousel({ instagramAccount: "nobody" }))).toContain("nobody");
      expect(await refusal("queue_post", carousel({ instagramAccount: "theirbrand" }))).toContain("theirbrand");
      expect(await queued()).toEqual([]);
    });

    it("refuses an account connected through Zernio", async () => {
      expect(await refusal("queue_post", carousel({ instagramAccount: "viazernio" }))).toMatch(/Zernio/);
      expect(await queued()).toEqual([]);
    });

    it.each([
      ["one slide", { slides: slides(1) }],
      ["21 slides", { slides: slides(21) }],
      ["a slide over plain http", { slides: [...slides(1), { url: "http://media.example/2.jpg" }] }],
      ["a slide that is not an address", { slides: [...slides(1), { url: "slide-2.jpg" }] }],
      ["an address with a login in it", { slides: [...slides(1), { url: "https://a:b@media.example/2.jpg" }] }],
      ...[
        "localhost",
        "app.localhost",
        "nas.local",
        "bucket.internal",
        "media",
        "192.168.1.5",
        "8.8.8.8",
        "2130706433",
        "[::1]",
        "localhost.",
      ].map((host): [string, Record<string, unknown>] => [
        `an address Instagram cannot reach (${host})`,
        { slides: [...slides(1), { url: `https://${host}/2.jpg` }] },
      ]),
      ["an address with non-ASCII characters", { slides: [...slides(1), { url: "https://media.example/é.jpg" }] }],
      ["a caption over 2,200 characters", { caption: "a".repeat(2201) }],
      ["31 hashtags", { caption: Array.from({ length: 31 }, (_, i) => `#tag${i}`).join(" ") }],
      ["21 mentions", { caption: Array.from({ length: 21 }, (_, i) => `@person${i}`).join(" ") }],
      ["alt text over 1,000 characters", { slides: [...slides(1), { url: "https://media.example/2.jpg", altText: "a".repeat(1001) }] }],
    ])("refuses %s", async (_case, overrides) => {
      await refusal("queue_post", carousel(overrides));
      expect(await queued()).toEqual([]);
    });

    it("accepts everything at Instagram's limits", async () => {
      const tags = Array.from({ length: 30 }, (_, i) => `#t${i}`).join(" ");
      const people = Array.from({ length: 20 }, (_, i) => `@p${i}`).join(" ");
      const start = `${tags} ${people} me@example.com `;
      const { post } = await queue({
        caption: start + "a".repeat(2200 - start.length),
        slides: slides(20),
      });
      expect(post.caption).toHaveLength(2200);
      expect(post.slides).toHaveLength(20);
    });
  });

  describe("a reference", () => {
    it("updates the same post instead of adding a second", async () => {
      const first = await queue({ reference: "ig-auto-5" });
      const again = await queue({ reference: "ig-auto-5", caption: "Better caption", slides: slides(4, "v2") });
      expect(first.created).toBe(true);
      expect(again.created).toBe(false);
      expect(again.post.id).toBe(first.post.id);
      const all = await queued();
      expect(all).toHaveLength(1);
      expect(all[0]).toMatchObject({ caption: "Better caption", slides: { length: 4 } });
    });

    it("gives one post when the same one is queued several times at once", async () => {
      const results = await Promise.all(Array.from({ length: 5 }, () => queue({ reference: "race" })));
      expect(new Set(results.map((r) => r.post.id)).size).toBe(1);
      expect(results.filter((r) => r.created)).toHaveLength(1);
      expect(await queued()).toHaveLength(1);
    });

    it("belongs to its workspace", async () => {
      const mine = await queue({ reference: "shared" });
      const theirs = await queue({ reference: "shared", instagramAccount: "theirbrand" }, strangerClient);
      expect(theirs.created).toBe(true);
      expect(theirs.post.id).not.toBe(mine.post.id);
    });

    it("makes a failed post ready again with the new content", async () => {
      const { post } = await queue({ reference: "fixed" });
      await setStatus(post.id, "FAILED");
      const again = await queue({ reference: "fixed", caption: "Fixed" });
      expect(again.post).toMatchObject({ id: post.id, status: "READY", caption: "Fixed" });
    });

    it.each(["PUBLISHING", "PUBLISHED", "UNCONFIRMED"] as const)(
      "cannot change or repeat a post that is %s",
      async (status) => {
        const { post } = await queue({ reference: "started" });
        await setStatus(post.id, status);
        await refusal("queue_post", carousel({ reference: "started", caption: "Changed" }));
        const all = await queued();
        expect(all).toHaveLength(1);
        expect(all[0]).toMatchObject({ id: post.id, status, caption: post.caption });
      }
    );
  });

  describe("listing", () => {
    it("is newest first, and can be narrowed to one account", async () => {
      const first = await queue({ caption: "first" });
      const second = await queue({ caption: "second", instagramAccount: "personal" });
      expect((await queued()).map((p) => p.id)).toEqual([second.post.id, first.post.id]);
      expect((await queued({ instagramAccount: "@LoadPath" })).map((p) => p.id)).toEqual([first.post.id]);
    });

    it("always shows every post not yet published, however many have been since", async () => {
      const waiting = await queue({ caption: "waiting" });
      for (const caption of ["older", "newer"]) {
        const { post } = await queue({ caption });
        await setStatus(post.id, "PUBLISHED");
      }
      expect((await queued({ publishedLimit: 1 })).map((p) => p.caption)).toEqual(["newer", "waiting"]);
      expect((await queued()).map((p) => p.id)).toContain(waiting.post.id);
    });

    it("says which posts can still be removed", async () => {
      const { post } = await queue();
      expect(post.removable).toBe(true);
      await setStatus(post.id, "PUBLISHED");
      expect((await queued())[0].removable).toBe(false);
    });

    it("never shows another workspace's posts", async () => {
      await queue();
      expect(await queued({}, strangerClient)).toEqual([]);
    });
  });

  describe("taking a post out", () => {
    it("removes it", async () => {
      const { post } = await queue();
      expect(await data("unqueue_post", { postId: post.id })).toEqual({ removed: true, postId: post.id });
      expect(await queued()).toEqual([]);
    });

    it("cannot touch another workspace's post", async () => {
      const { post } = await queue();
      await refusal("unqueue_post", { postId: post.id }, strangerClient);
      expect(await queued()).toHaveLength(1);
    });

    it.each(["PUBLISHING", "PUBLISHED", "UNCONFIRMED"] as const)("refuses once it is %s", async (status) => {
      const { post } = await queue();
      await setStatus(post.id, status);
      await refusal("unqueue_post", { postId: post.id });
      expect((await remove(post.id)).status).toBe(409);
      expect(await queued()).toHaveLength(1);
    });
  });

  describe("disconnecting the account", () => {
    const connectBrand = () =>
      connectInstagramAccount(db.prisma, owner.workspaceId, {
        username: "brand",
        instagramId: "ig_brand",
        connectedAt: new Date("2025-06-01T00:00:00Z"),
      });

    async function disconnectAccount(instagramAccountId: string) {
      const res = await disconnect(
        new NextRequest(`${BASE_URL}/api/instagram/disconnect`, {
          method: "POST",
          body: JSON.stringify({ instagramAccountId }),
        })
      );
      expect(res.status).toBe(200);
    }

    it("keeps its posts, so a published one cannot be queued again after reconnecting", async () => {
      const first = await connectBrand();
      const { post } = await queue({ instagramAccount: "brand", reference: "once" });
      await setStatus(post.id, "PUBLISHED");
      await disconnectAccount(first.id);
      expect(await queued()).toEqual([
        expect.objectContaining({ id: post.id, status: "PUBLISHED", account: { id: null, username: "brand" } }),
      ]);

      const again = await connectBrand();
      await refusal("queue_post", carousel({ instagramAccount: "brand", reference: "once" }));
      expect(await queued()).toHaveLength(1);
      await disconnectAccount(again.id);
    });

    it("lets a waiting post be queued again on the reconnected account", async () => {
      const first = await connectBrand();
      const { post } = await queue({ instagramAccount: "brand", reference: "later" });
      await disconnectAccount(first.id);
      const again = await connectBrand();
      const moved = await queue({ instagramAccount: "brand", reference: "later" });
      expect(moved).toMatchObject({ created: false, post: { id: post.id, account: { id: again.id } } });
      await disconnectAccount(again.id);
    });
  });

  describe("the dashboard", () => {
    it("lists the workspace's posts and narrows them to an account", async () => {
      const { post } = await queue();
      await queue({ instagramAccount: "personal" });
      const all = await (await get()).json();
      expect(all.success).toBe(true);
      expect(all.data.posts).toHaveLength(2);
      const narrowed = await (await get(`?instagramAccountId=${loadpath.id}`)).json();
      expect(narrowed.data.posts).toEqual([post]);
    });

    it("removes a post", async () => {
      const { post } = await queue();
      expect((await remove(post.id)).status).toBe(200);
      expect((await remove(post.id)).status).toBe(404);
      expect((await remove()).status).toBe(400);
      expect(await queued()).toEqual([]);
    });

    it("lets a member look but not remove", async () => {
      const { post } = await queue();
      signInAs((await addMember(db.prisma, owner.workspaceId, "MEMBER")).id);
      const listed = (await (await get()).json()).data;
      expect(listed.posts).toHaveLength(1);
      expect(listed.canManage).toBe(false);
      expect((await remove(post.id)).status).toBe(403);
      expect(await queued()).toHaveLength(1);
    });

    it("keeps other workspaces and signed-out visitors out", async () => {
      const { post } = await queue();
      signInAs(stranger.id);
      expect((await (await get()).json()).data.posts).toEqual([]);
      expect((await remove(post.id)).status).toBe(404);
      signOut();
      expect((await get()).status).toBe(401);
      expect((await remove(post.id)).status).toBe(401);
      expect(await db.prisma.queuedPost.count()).toBe(1);
    });
  });
});
