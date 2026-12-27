"use client";

import type { StaticMessageKey } from "@/lib/i18n";
import { useI18n } from "@/lib/i18n/provider";
import type { QueuedPostView } from "@/lib/posts/queued-posts";

type Attempt = QueuedPostView["attempts"][number];

const steps: Record<NonNullable<Attempt["step"]>, StaticMessageKey> = {
  CHECK_ACCOUNT: "Checking the account",
  CHECK_LAST_ATTEMPT: "Checking the last attempt",
  CREATE_SLIDE: "Sending a slide to Instagram",
  PROCESS_SLIDE: "Instagram preparing a slide",
  CREATE_CAROUSEL: "Putting the carousel together",
  PROCESS_CAROUSEL: "Instagram preparing the carousel",
  PUBLISH: "Publishing the carousel",
};

/** One failed attempt: where it stopped, and Instagram's words as it gave them. */
function Failure({ attempt }: { attempt: Attempt }) {
  const { t } = useI18n();
  const facts = [
    attempt.code !== null && t("Code {code}", { code: attempt.code }),
    attempt.subcode !== null && t("Subcode {code}", { code: attempt.subcode }),
    attempt.traceId && t("Trace {id}", { id: attempt.traceId }),
  ].filter(Boolean);
  return (
    <div className="space-y-1 break-words text-sm">
      <p className="font-medium text-foreground">
        {attempt.step ? t(steps[attempt.step]) : t("Attempt stopped")}
        {attempt.slide !== null && ` · ${t("Slide {number}", { number: attempt.slide })}`}
      </p>
      <p className={attempt.outcome === "FAILED" ? "text-error" : "text-warning"}>
        {attempt.title && `${attempt.title}: `}
        {attempt.message}
      </p>
      {attempt.detail && <p className="text-xs text-muted">{attempt.detail}</p>}
      {facts.length > 0 && <p className="text-xs text-muted">{facts.join(" · ")}</p>}
    </div>
  );
}

/** Why a post did not go out, with the attempts before the last one folded away. */
export default function PublishAttempts({ post }: { post: QueuedPostView }) {
  const { t, locale } = useI18n();
  const failures = post.attempts.filter((a) => a.outcome === "FAILED" || a.outcome === "UNCONFIRMED");
  const current = post.status === "FAILED" || post.status === "UNCONFIRMED" ? failures[0] : undefined;
  const earlier = failures.filter((attempt) => attempt !== current);
  // Only OpenReply's own remark has no step: a post settled by hand keeps the error it had.
  const [last] = post.attempts;
  const note = last?.outcome === "PUBLISHED" && last.step === null ? last.message : null;
  if (!failures.length && !note) return null;

  return (
    <div className="mt-3 space-y-3 rounded border border-border p-3">
      {note && <p className="text-sm text-warning">{note}</p>}
      {current && <Failure attempt={current} />}
      {current && post.needsReconnect && (
        <p className="text-sm text-foreground">
          {t("Reconnect @{username} in Settings to let OpenReply publish. You don't need to disconnect it first.", {
            username: post.account.username,
          })}
        </p>
      )}
      {post.status === "UNCONFIRMED" && (
        <p className="text-sm text-foreground">
          {t("This may be live. Check again, or look at the profile on Instagram and say if it is there. Neither publishes anything.")}
        </p>
      )}
      {earlier.length > 0 && (
        <details>
          <summary className="cursor-pointer text-xs text-muted">
            {t("Earlier attempts: {count}", { count: earlier.length })}
          </summary>
          <ul className="mt-2 space-y-3">
            {earlier.map((attempt) => (
              <li key={attempt.startedAt}>
                <p className="text-xs text-muted">{new Date(attempt.startedAt).toLocaleString(locale)}</p>
                <Failure attempt={attempt} />
              </li>
            ))}
          </ul>
        </details>
      )}
    </div>
  );
}
