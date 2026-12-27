/**
 * Instagram, faked at `fetch` where the app reaches the Graph API. It holds
 * each account's conversations and posts and answers the requests
 * lib/meta/client.ts makes, checking the access token the way Instagram does,
 * so one account's token never reads another's inbox. Accounts connected
 * through Zernio are reached at Zernio's inbox API instead, with one key for
 * the whole workspace. Sends are recorded and never leave the machine; any
 * request the fake does not know fails the test.
 *
 *   const instagram = createFakeInstagram();
 *   vi.stubGlobal("fetch", instagram.fetch);
 */
import type { InstagramMedia } from "@/lib/meta/client";

const GRAPH_HOST = "graph.instagram.com";
const ZERNIO_HOST = "zernio.com";

type Person = { id: string; username?: string };

type StoredMessage = {
  id: string;
  from: Person;
  to: Person;
  text?: string;
  createdTime: Date;
};

type StoredConversation = {
  id: string;
  account: Person;
  contact: Person;
  messages: StoredMessage[];
  /** Whether the list carries its last message, which Zernio's list never does. */
  listsLastMessage: boolean;
};

type SendOutcome =
  | { kind: "reject"; status: number; code: number; message: string }
  | { kind: "lose" }
  | { kind: "garble" };

/** What a post is built from: one container per slide, and one for the carousel. */
type ContainerKind = "slide" | "carousel";

type Container = {
  id: string;
  account: Person;
  kind: ContainerKind;
  params: Record<string, unknown>;
  status: string;
  detail?: string;
  /** Statuses it reports, one per read, before settling on `status`. */
  pending: string[];
};

export type GraphRefusal = {
  status?: number;
  code: number;
  subcode?: number;
  message?: string;
  title?: string;
  userMessage?: string;
  transient?: boolean;
};

type PublishOutcome =
  // Instagram can say no to a post it has put on the profile all the same,
  // while the container goes on reading FINISHED.
  | { kind: "refuse"; error: GraphRefusal; wentOut: boolean }
  // The answer never arrives. The post may have gone out all the same, and
  // Instagram may only say so after a few reads of the container.
  | { kind: "lose"; wentOut: boolean; readsUntilKnown: number };

/** Instagram's own timestamp format, e.g. 2026-10-17T10:00:00+0000. */
function graphTime(date: Date) {
  return date.toISOString().replace(/\.\d{3}Z$/, "+0000");
}

function json(body: unknown, status = 200) {
  return new Response(JSON.stringify(body), {
    status,
    headers: { "Content-Type": "application/json" },
  });
}

function graphError(status: number, code: number, message: string) {
  return json({ error: { message, type: "OAuthException", code, fbtrace_id: "fake" } }, status);
}

function refusal({ status = 400, code, subcode, message = "Refused", title, userMessage, transient }: GraphRefusal) {
  return json(
    {
      error: {
        message,
        type: "OAuthException",
        code,
        error_subcode: subcode,
        is_transient: transient,
        error_user_title: title,
        error_user_msg: userMessage,
        fbtrace_id: "trace_fake",
      },
    },
    status
  );
}

export function createFakeInstagram() {
  const accounts = new Map<string, Person>();
  /** Accounts connected through Zernio, by Zernio's id for them. */
  const zernioAccounts = new Map<string, { account: Person; apiKey: string }>();
  const conversations = new Map<string, StoredConversation>();
  const media = new Map<string, InstagramMedia[]>();
  const sends: { accountId: string; recipientId: string; text: string }[] = [];
  const requests: { method: string; url: string }[] = [];
  const sendOutcomes: SendOutcome[] = [];
  const insights = new Map<string, Record<string, number> | "denied">();
  const followerCounts = new Map<string, number>();
  const mediaReadHooks: (() => unknown)[] = [];
  const containers = new Map<string, Container>();
  const containerRefusals: { kind: ContainerKind; nth: number; error: GraphRefusal | "lose" }[] = [];
  const containerPlans: { kind: ContainerKind; nth: number; pending: string[]; status: string; detail?: string }[] = [];
  const publishOutcomes: PublishOutcome[] = [];
  const publishHooks: (() => unknown)[] = [];
  const published: { accountId: string; mediaId: string; caption: unknown; slides: unknown[]; containerId: string }[] = [];
  let unreadableContainers = 0;
  let unreadableProfiles = 0;
  let lastAsked: Container | undefined;
  let counter = 0;

  function nextId(prefix: string) {
    counter += 1;
    return `${prefix}_${counter}`;
  }

  function accountFor(token: string | null) {
    return token ? accounts.get(token) : undefined;
  }

  function messageView(message: StoredMessage) {
    return {
      id: message.id,
      created_time: graphTime(message.createdTime),
      from: message.from,
      to: { data: [message.to] },
      ...(message.text === undefined ? {} : { message: message.text }),
    };
  }

  /** An account's 50 most recent conversations, newest first, as both lists give them. */
  function recentConversations(account: Person) {
    return [...conversations.values()]
      .filter((c) => c.account.id === account.id)
      .sort(
        (a, b) =>
          b.messages[b.messages.length - 1].createdTime.getTime() -
          a.messages[a.messages.length - 1].createdTime.getTime()
      )
      .slice(0, 50);
  }

  function listConversations(account: Person) {
    return json({
      data: recentConversations(account).map((c) => {
        const last = c.messages[c.messages.length - 1];
        return {
          id: c.id,
          updated_time: graphTime(last.createdTime),
          participants: { data: [c.account, c.contact] },
          ...(c.listsLastMessage ? { messages: { data: [messageView(last)] } } : {}),
        };
      }),
    });
  }

  function readConversation(account: Person, conversationId: string) {
    const conversation = conversations.get(conversationId);
    if (!conversation || conversation.account.id !== account.id) {
      return graphError(
        400,
        100,
        `Unsupported get request. Object with ID '${conversationId}' does not exist`
      );
    }
    return json({
      id: conversation.id,
      messages: {
        data: [...conversation.messages].reverse().slice(0, 20).map(messageView),
      },
    });
  }

  async function send(account: Person, body: unknown) {
    const { recipient, message } = body as {
      recipient?: { id?: string };
      message?: { text?: string };
    };
    if (!recipient?.id || typeof message?.text !== "string") {
      return graphError(400, 100, "Invalid parameter");
    }

    const outcome = sendOutcomes.shift();
    if (outcome?.kind === "reject") {
      return graphError(outcome.status, outcome.code, outcome.message);
    }
    if (outcome?.kind === "lose") throw new TypeError("fetch failed");
    if (outcome?.kind === "garble") return new Response("<html>bad gateway</html>", { status: 502 });

    const conversation = [...conversations.values()].find(
      (c) => c.account.id === account.id && c.contact.id === recipient.id
    );
    if (!conversation) {
      return graphError(400, 100, "No matching user found");
    }
    const sent = deliver(conversation, message.text);
    return json({ recipient_id: recipient.id, message_id: sent.id });
  }

  /** Adds a message from the account to the conversation, recording the send. */
  function deliver(conversation: StoredConversation, text: string) {
    const sent: StoredMessage = {
      id: nextId("mid"),
      from: conversation.account,
      to: conversation.contact,
      text,
      createdTime: new Date(),
    };
    conversation.messages.push(sent);
    sends.push({ accountId: conversation.account.id, recipientId: conversation.contact.id, text });
    return sent;
  }

  /**
   * Zernio's inbox API, as lib/instagram/read-inbox.ts and send-messages.ts
   * call it. The key is the workspace's, so it reads a thread of any of the
   * workspace's accounts, whichever account the request names.
   */
  async function zernioFetch(request: Request, url: URL) {
    const apiKey = request.headers.get("Authorization")?.replace(/^Bearer /, "");
    const served = [...zernioAccounts.entries()].filter(([, z]) => z.apiKey === apiKey);
    if (!served.length) return json({ error: "Unauthorized" }, 401);
    const body =
      request.method === "POST" ? ((await request.json()) as { accountId?: string; message?: unknown }) : null;
    const named = served.find(([id]) => id === (body?.accountId ?? url.searchParams.get("accountId")))?.[1];
    if (!named) return json({ error: "Account not found" }, 404);

    const [, inbox, kind, id, edge] = url.pathname.replace(/^\/api\/v1/, "").split("/");
    if (inbox !== "inbox" || kind !== "conversations") {
      throw new Error(`The fake Zernio does not know ${request.method} ${request.url}`);
    }
    if (request.method === "GET" && !id) {
      return json({
        data: recentConversations(named.account).map((c) => {
          const last = c.messages[c.messages.length - 1];
          return {
            id: c.id,
            participantId: c.contact.id,
            participantUsername: c.contact.username,
            updatedTime: last.createdTime.toISOString(),
            lastMessage: last.text ?? "",
          };
        }),
      });
    }
    if (request.method === "GET" && edge === "messages") {
      const conversation = conversations.get(decodeURIComponent(id));
      if (!conversation || !served.some(([, z]) => z.account.id === conversation.account.id)) {
        return json({ error: "Conversation not found" }, 404);
      }
      return json({
        messages: [...conversation.messages].reverse().slice(0, 20).map((m) => ({
          id: m.id,
          message: m.text ?? "",
          senderId: m.from.id,
          direction: m.from.id === conversation.account.id ? "outgoing" : "incoming",
          createdAt: m.createdTime.toISOString(),
        })),
      });
    }
    if (request.method === "POST" && edge === "messages") {
      // Zernio sends to the person, named where the conversation id goes.
      const recipientId = decodeURIComponent(id);
      const conversation = [...conversations.values()].find(
        (c) => c.account.id === named.account.id && c.contact.id === recipientId
      );
      if (!conversation || typeof body?.message !== "string") {
        return json({ error: "Recipient not found" }, 404);
      }
      return json({ messageId: deliver(conversation, body.message).id });
    }
    throw new Error(`The fake Zernio does not know ${request.method} ${request.url}`);
  }

  /** Takes the first plan for this kind of container, counting down to the nth one made. */
  function takePlan<T extends { kind: ContainerKind; nth: number }>(plans: T[], kind: ContainerKind) {
    for (const plan of plans) {
      if (plan.kind !== kind) continue;
      plan.nth -= 1;
      if (plan.nth > 0) continue;
      plans.splice(plans.indexOf(plan), 1);
      return plan;
    }
  }

  function createContainer(account: Person, params: Record<string, unknown>) {
    const kind: ContainerKind = params.media_type === "CAROUSEL" ? "carousel" : "slide";
    const refused = takePlan(containerRefusals, kind);
    if (refused?.error === "lose") throw new TypeError("fetch failed");
    if (refused) return refusal(refused.error as GraphRefusal);

    if (kind === "carousel") {
      const children = String(params.children).split(",").map((id) => containers.get(id));
      if (children.length < 2 || children.some((c) => c?.account.id !== account.id || c.status !== "FINISHED")) {
        return refusal({ code: 9007, subcode: 2207027, message: "Media ID is not available" });
      }
    } else if (typeof params.image_url !== "string" || params.is_carousel_item !== true) {
      return refusal({ code: 100, message: "Invalid parameter" });
    }
    const plan = takePlan(containerPlans, kind);
    const container: Container = {
      id: nextId("container"),
      account,
      kind,
      params,
      status: plan?.status ?? "FINISHED",
      detail: plan?.detail,
      pending: plan?.pending ?? [],
    };
    containers.set(container.id, container);
    return json({ id: container.id });
  }

  function readContainer(container: Container) {
    if (unreadableContainers > 0) {
      unreadableContainers -= 1;
      return new Response("<html>bad gateway</html>", { status: 502 });
    }
    const status = container.pending.shift() ?? container.status;
    return json({ id: container.id, status_code: status, status: container.detail ?? status });
  }

  /** Publishes as often as it is asked to, so asking twice shows up as two posts. */
  function goLive(container: Container) {
    const mediaId = nextId("media");
    const slides = String(container.params.children)
      .split(",")
      .map((id) => containers.get(id)?.params.image_url);
    published.push({
      accountId: container.account.id,
      mediaId,
      caption: container.params.caption,
      slides,
      containerId: container.id,
    });
    container.status = "PUBLISHED";
    media.set(container.account.id, [
      {
        id: mediaId,
        caption: String(container.params.caption),
        media_type: "CAROUSEL_ALBUM",
        timestamp: graphTime(new Date()),
        permalink: `https://www.instagram.com/p/${mediaId}/`,
      },
      ...(media.get(container.account.id) ?? []),
    ]);
    return mediaId;
  }

  async function publishContainer(account: Person, body: Record<string, unknown>) {
    await publishHooks.shift()?.();
    const container = containers.get(String(body.creation_id));
    if (container?.account.id !== account.id) return refusal({ code: 100, message: "Invalid parameter" });
    const outcome = publishOutcomes.shift();
    lastAsked = container;
    if (outcome?.kind === "refuse") {
      if (outcome.wentOut) {
        goLive(container);
        container.status = "FINISHED";
      }
      return refusal(outcome.error);
    }
    if (outcome?.kind === "lose") {
      if (outcome.wentOut) goLive(container);
      container.pending = Array(outcome.readsUntilKnown).fill("FINISHED");
      throw new TypeError("fetch failed");
    }
    return json({ id: goLive(container) });
  }

  async function fetchImpl(input: RequestInfo | URL, init?: RequestInit) {
    const request = new Request(input, init);
    const url = new URL(request.url);
    requests.push({ method: request.method, url: request.url });
    if (url.hostname === ZERNIO_HOST) return zernioFetch(request, url);
    if (url.hostname !== GRAPH_HOST) {
      throw new Error(`Unexpected network request in a test: ${request.method} ${request.url}`);
    }

    const bearer = request.headers.get("Authorization")?.replace(/^Bearer /, "") ?? null;
    const account = accountFor(bearer ?? url.searchParams.get("access_token"));
    if (!account) return graphError(400, 190, "Invalid OAuth access token");

    const [, , objectId, edge] = url.pathname.split("/");
    if (request.method === "GET" && objectId === "me" && edge === "media") {
      await mediaReadHooks.shift()?.();
      if (unreadableProfiles > 0) {
        unreadableProfiles -= 1;
        return new Response("<html>bad gateway</html>", { status: 502 });
      }
      const limit = Number(url.searchParams.get("limit") ?? 25);
      return json({ data: (media.get(account.id) ?? []).slice(0, limit) });
    }
    if (request.method === "POST" && (edge === "media" || edge === "media_publish")) {
      if (objectId !== account.id) return graphError(400, 100, "Invalid account");
      const body = (await request.json()) as Record<string, unknown>;
      return edge === "media" ? createContainer(account, body) : publishContainer(account, body);
    }
    const container = containers.get(objectId);
    if (request.method === "GET" && !edge && container?.account.id === account.id) {
      return readContainer(container);
    }
    const post = !edge && media.get(account.id)?.find((m) => m.id === objectId);
    if (request.method === "GET" && post) return json({ id: post.id, permalink: post.permalink });
    if (request.method === "GET" && objectId === "me" && !edge) {
      const followers = followerCounts.get(account.id);
      if (followers === undefined) return graphError(400, 100, "Unsupported get request");
      return json({ id: account.id, username: account.username, followers_count: followers });
    }
    if (request.method === "GET" && edge === "insights" && objectId !== account.id) {
      const values = insights.get(objectId);
      if (!values || values === "denied") return graphError(400, 10, "Application does not have permission for this action");
      const asked = url.searchParams.get("metric")?.split(",") ?? [];
      const unknown = asked.find((name) => name !== "total_interactions" && !(name in values));
      if (unknown) return graphError(400, 100, `The Media Insights API does not support the ${unknown} metric for this media product type`);
      return json({ data: asked.map((name) => ({ name, values: [{ value: values[name] ?? 0 }] })) });
    }
    if (request.method === "GET" && edge === "insights") return json({ data: [] });
    if (request.method === "GET" && edge === "conversations" && objectId === account.id) {
      return listConversations(account);
    }
    if (request.method === "GET" && !edge && url.searchParams.get("fields")?.startsWith("messages")) {
      return readConversation(account, objectId);
    }
    if (request.method === "POST" && edge === "messages") {
      if (objectId !== account.id) return graphError(400, 100, "Invalid account");
      return send(account, await request.json());
    }
    throw new Error(`The fake Instagram does not know ${request.method} ${request.url}`);
  }

  return {
    fetch: fetchImpl as typeof fetch,
    /** Every request the app made, in order. */
    requests,
    /** Messages the app sent, in order. */
    sends,

    addAccount(account: { instagramId: string; username: string; accessToken: string }) {
      accounts.set(account.accessToken, { id: account.instagramId, username: account.username });
    },

    /** An account connected through Zernio, apiKey being its workspace's one key. */
    addZernioAccount(account: { instagramId: string; username: string; zernioAccountId: string; apiKey: string }) {
      zernioAccounts.set(account.zernioAccountId, {
        account: { id: account.instagramId, username: account.username },
        apiKey: account.apiKey,
      });
    },

    /**
     * A thread between an account and one person. Messages are given oldest
     * first; a message without text stands for a story reply, reaction or
     * attachment. Give an id to use one in Instagram's own format.
     */
    addConversation({
      accountId,
      contact,
      messages,
      id = nextId("conversation"),
      listsLastMessage = true,
    }: {
      accountId: string;
      contact: { id: string; username: string };
      messages: { fromMe: boolean; text?: string; at: Date }[];
      id?: string;
      listsLastMessage?: boolean;
    }) {
      const account = [...accounts.values(), ...[...zernioAccounts.values()].map((z) => z.account)].find(
        (a) => a.id === accountId
      );
      if (!account) throw new Error(`Add account ${accountId} before its conversations`);
      conversations.set(id, {
        id,
        account,
        contact,
        listsLastMessage,
        messages: messages.map((m) => ({
          id: nextId("mid"),
          from: m.fromMe ? account : contact,
          to: m.fromMe ? contact : account,
          text: m.text,
          createdTime: m.at,
        })),
      });
      return id;
    },

    addMedia(accountId: string, items: InstagramMedia[]) {
      media.set(accountId, items);
    },

    /** A post's numbers, or "denied" for one Instagram refuses. A metric left out is one it does not support for that post. */
    setInsights(mediaId: string, values: Record<string, number> | "denied") {
      insights.set(mediaId, values);
    },

    setFollowers(accountId: string, count: number) {
      followerCounts.set(accountId, count);
    },

    /**
     * Run something just before the next read of an account's posts is
     * answered: throw from it to make the read fail the way a lost connection
     * does, or change the database to stand for a save made meanwhile.
     */
    beforeNextMediaRead(hook: () => unknown) {
      mediaReadHooks.push(hook);
    },

    /** Make the next send fail the way Instagram refuses one. */
    rejectNextSend(status: number, code: number, message: string) {
      sendOutcomes.push({ kind: "reject", status, code, message });
    },
    /** Make the next send fail after it may have reached Instagram. */
    loseNextSend() {
      sendOutcomes.push({ kind: "lose" });
    },
    /** Make the next send come back as something other than Instagram's answer. */
    garbleNextSend() {
      sendOutcomes.push({ kind: "garble" });
    },

    /** Every carousel that went live, in order. */
    published,

    /** Refuse the nth slide or carousel container from now on, or lose the answer. */
    refuseContainer(kind: ContainerKind, error: GraphRefusal | "lose", nth = 1) {
      containerRefusals.push({ kind, nth, error });
    },
    /** Have the nth slide or carousel container report these statuses, the last one for good. */
    settleContainer(kind: ContainerKind, statuses: string[], { nth = 1, detail }: { nth?: number; detail?: string } = {}) {
      containerPlans.push({ kind, nth, pending: statuses.slice(0, -1), status: statuses[statuses.length - 1], detail });
    },
    /** Make the next reads of any container's status fail. */
    failContainerReads(count: number) {
      unreadableContainers = count;
    },
    /** What the status of every container made so far becomes, e.g. EXPIRED after a day. */
    setContainers(status: string) {
      for (const container of containers.values()) {
        container.status = status;
        container.pending = [];
      }
    },
    /** Make the next reads of an account's own posts fail. */
    failProfileReads(count: number) {
      unreadableProfiles = count;
    },
    /** Refuse the next request to publish, truthfully or not. */
    refuseNextPublish(error: GraphRefusal, { wentOut = false } = {}) {
      publishOutcomes.push({ kind: "refuse", error, wentOut });
    },
    /** Put the last carousel Instagram was asked to publish on the profile after all. */
    goLiveLate() {
      if (!lastAsked) throw new Error("Nothing was asked to be published");
      goLive(lastAsked);
      lastAsked.status = "FINISHED";
    },
    loseNextPublish({ wentOut, readsUntilKnown = 0 }: { wentOut: boolean; readsUntilKnown?: number }) {
      publishOutcomes.push({ kind: "lose", wentOut, readsUntilKnown });
    },
    /** Run something as Instagram receives the next request to publish. */
    beforeNextPublish(hook: () => unknown) {
      publishHooks.push(hook);
    },
    /** Forget plans, posts and requests, keeping the accounts. */
    resetPublishing() {
      containers.clear();
      media.clear();
      for (const list of [containerRefusals, containerPlans, publishOutcomes, publishHooks, published, requests]) {
        list.length = 0;
      }
      unreadableContainers = 0;
      unreadableProfiles = 0;
      lastAsked = undefined;
    },

    countRequests(method: string, pathEnd: string) {
      return requests.filter(
        (r) => r.method === method && new URL(r.url).pathname.endsWith(pathEnd)
      ).length;
    },
  };
}

export type FakeInstagram = ReturnType<typeof createFakeInstagram>;

export function hoursAgo(hours: number) {
  return new Date(Date.now() - hours * 3_600_000);
}
