"use client";

/**
 * Posts Page
 *
 * Carousels lined up to be published: slides, caption, account and status, a
 * button to publish each one, and Instagram's own words when that fails.
 */

import { useCallback, useEffect, useState } from "react";
import AccountSelect, { type AccountOption } from "@/components/account-select";
import PublishAttempts from "@/components/publish-attempts";
import StatusBadge from "@/components/status-badge";
import { useI18n } from "@/lib/i18n/provider";
import type { QueuedPostView } from "@/lib/posts/queued-posts";

/** How often to look again while a post is on its way out. */
const REFRESH_MS = 4000;

function Slide({ url, altText, number }: { url: string; altText: string | null; number: number }) {
  const { t } = useI18n();
  const [failed, setFailed] = useState(false);
  const frame = "h-40 w-32 shrink-0 rounded border border-border";

  // Instagram fetches the same address, so a slide that is missing here is
  // worth seeing before the post goes out.
  if (failed) {
    return (
      <div className={`${frame} flex items-center justify-center p-2 text-center text-xs text-error`}>
        {t("Slide {number} did not load", { number })}
      </div>
    );
  }
  return (
    // eslint-disable-next-line @next/next/no-img-element
    <img
      src={url}
      alt={altText ?? t("Slide {number}", { number })}
      loading="lazy"
      referrerPolicy="no-referrer"
      className={`${frame} object-cover`}
      onError={() => setFailed(true)}
    />
  );
}

export default function PostsPage() {
  const { t, locale } = useI18n();
  const [posts, setPosts] = useState<QueuedPostView[]>([]);
  const [canManage, setCanManage] = useState(false);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState<string | null>(null);
  const [busy, setBusy] = useState<string | null>(null);
  const [accounts, setAccounts] = useState<AccountOption[]>([]);
  const [selectedAccountId, setSelectedAccountId] = useState("all");

  const fetchPosts = useCallback(
    async (signal?: AbortSignal) => {
      try {
        const params = new URLSearchParams();
        if (selectedAccountId !== "all") params.set("instagramAccountId", selectedAccountId);
        const res = await fetch(`/api/queued-posts?${params}`, { signal });
        const payload = await res.json();
        if (!payload.success) throw new Error(payload.error);
        setPosts(payload.data.posts);
        setCanManage(payload.data.canManage);
        setError(null);
      } catch {
        // Switching account drops the request it replaces.
        if (signal?.aborted) return;
        setError(t("Could not load posts"));
      }
      setLoading(false);
    },
    [selectedAccountId, t]
  );

  useEffect(() => {
    fetch("/api/dashboard/stats")
      .then((res) => res.json())
      .then((payload) => {
        if (payload.success) setAccounts(payload.data.instagramAccounts ?? []);
      })
      .catch(console.error);
  }, []);

  useEffect(() => {
    const controller = new AbortController();
    const timer = window.setTimeout(() => void fetchPosts(controller.signal), 0);
    return () => {
      window.clearTimeout(timer);
      controller.abort();
    };
  }, [fetchPosts]);

  const publishing = posts.some((post) => post.status === "PUBLISHING");
  useEffect(() => {
    if (!publishing) return;
    const controller = new AbortController();
    const timer = window.setInterval(() => void fetchPosts(controller.signal), REFRESH_MS);
    return () => {
      window.clearInterval(timer);
      controller.abort();
    };
  }, [publishing, fetchPosts]);

  /** Makes one change to a post, then shows the list as it now is. */
  async function change(id: string, request: () => Promise<Response>, fallback: string) {
    setBusy(id);
    let problem: string | null = null;
    try {
      const payload = await (await request()).json();
      if (!payload.success) problem = payload.error ?? fallback;
    } catch {
      problem = fallback;
    }
    // Either way the list may have changed since it was loaded.
    await fetchPosts();
    if (problem) setError(problem);
    setBusy(null);
  }

  function send(path: string, body: unknown) {
    return fetch(`/api/queued-posts/${path}`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify(body),
    });
  }

  function publish({ id, version }: QueuedPostView) {
    return change(id, () => send("publish", { id, version }), t("Could not publish the post"));
  }

  function resolve({ id, version }: QueuedPostView, live: boolean) {
    return change(id, () => send("resolve", { id, version, live }), t("Could not update the post"));
  }

  async function remove(id: string) {
    if (!confirm(t("Remove this post from OpenReply?"))) return;
    await change(
      id,
      () => fetch(`/api/queued-posts?id=${encodeURIComponent(id)}`, { method: "DELETE" }),
      t("Could not remove the post")
    );
  }

  return (
    <div className="space-y-6">
      {accounts.length > 1 && (
        <AccountSelect
          accounts={accounts}
          value={selectedAccountId}
          onChange={(accountId) => {
            setLoading(true);
            setSelectedAccountId(accountId);
          }}
        />
      )}

      {error && (
        <p role="alert" className="text-sm text-error">
          {error}
        </p>
      )}

      {loading ? (
        <p className="text-sm text-muted">{t("Loading…")}</p>
      ) : posts.length === 0 ? (
        !error && (
          <div className="panel rounded px-6 py-12 text-center">
            <p className="text-sm text-foreground">{t("No posts lined up yet")}</p>
            <p className="mt-2 text-sm text-muted">
              {t("Ask Claude to line up a carousel and it will show here.")}
            </p>
          </div>
        )
      ) : (
        <ul className="space-y-4">
          {posts.map((post) => (
            <li key={post.id} className="panel rounded p-4 sm:p-6">
              <div className="flex flex-wrap items-center gap-x-4 gap-y-2">
                <span className="text-sm font-medium text-foreground">@{post.account.username}</span>
                <StatusBadge status={post.status} />
                <span className="text-xs text-muted">
                  {t("Added {time}", {
                    time: new Date(post.createdAt).toLocaleString(locale, {
                      month: "short",
                      day: "numeric",
                      hour: "2-digit",
                      minute: "2-digit",
                    }),
                  })}
                </span>
                {post.permalink && (
                  <a
                    href={post.permalink}
                    target="_blank"
                    rel="noopener noreferrer"
                    className="ml-auto text-sm font-medium text-accent hover:underline"
                  >
                    {t("View on Instagram")}
                  </a>
                )}
                {canManage && post.removable && (
                  <button
                    onClick={() => void remove(post.id)}
                    disabled={busy !== null}
                    className="ml-auto rounded border border-border px-3 py-1.5 text-xs font-medium text-muted transition-colors hover:border-border-hover hover:text-foreground disabled:opacity-50"
                  >
                    {t("Remove")}
                  </button>
                )}
                {canManage && post.action && (
                  <button
                    onClick={() => void publish(post)}
                    disabled={busy !== null}
                    className={`${post.removable ? "" : "ml-auto "}rounded bg-accent px-3 py-1.5 text-xs font-medium text-white hover:bg-accent-hover disabled:opacity-50`}
                  >
                    {post.action === "check" ? t("Check again") : t("Publish now")}
                  </button>
                )}
              </div>
              <PublishAttempts post={post} />
              {canManage && post.resolvable && (
                <div className="mt-3 flex flex-wrap gap-2">
                  {([true, false] as const).map((live) => (
                    <button
                      key={String(live)}
                      onClick={() => void resolve(post, live)}
                      disabled={busy !== null}
                      className="rounded border border-border px-3 py-1.5 text-xs font-medium text-muted transition-colors hover:border-border-hover hover:text-foreground disabled:opacity-50"
                    >
                      {live ? t("It is on Instagram") : t("It is not on Instagram")}
                    </button>
                  ))}
                </div>
              )}
              <div className="mt-4 flex gap-2 overflow-x-auto pb-2">
                {post.slides.map((slide, index) => (
                  <Slide key={`${index}:${slide.url}`} {...slide} number={index + 1} />
                ))}
              </div>
              <p className="mt-3 whitespace-pre-wrap break-words text-sm text-muted">{post.caption}</p>
            </li>
          ))}
        </ul>
      )}
    </div>
  );
}
