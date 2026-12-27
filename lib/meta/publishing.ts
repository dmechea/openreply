/**
 * Instagram's content publishing API. A carousel is built from containers: one
 * per slide, which Instagram fills by fetching the image, then one holding them
 * all, which is what gets published.
 *
 * Needs the `instagram_business_content_publish` permission.
 */
import { handleResponse, instagramGraphBase } from "./client";

// Instagram fetches the image before it answers, so give it time.
const REQUEST_TIMEOUT_MS = 120_000;

export type ContainerStatus = {
  status_code: "IN_PROGRESS" | "FINISHED" | "PUBLISHED" | "ERROR" | "EXPIRED";
  /** With ERROR, a sentence naming the error subcode. */
  status?: string;
};

async function request<T>(accessToken: string, path: string, body?: unknown): Promise<T> {
  const response = await fetch(`${instagramGraphBase()}/${path}`, {
    method: body ? "POST" : "GET",
    headers: {
      Authorization: `Bearer ${accessToken}`,
      ...(body ? { "Content-Type": "application/json" } : {}),
    },
    body: body ? JSON.stringify(body) : undefined,
    signal: AbortSignal.timeout(REQUEST_TIMEOUT_MS),
  });
  return handleResponse<T>(response);
}

async function requestId(accessToken: string, path: string, body: unknown): Promise<string> {
  const { id } = await request<{ id?: string }>(accessToken, path, body);
  if (!id) throw new Error("Instagram's answer had no id in it");
  return id;
}

export function createSlideContainer(
  accessToken: string,
  instagramId: string,
  slide: { url: string; altText: string | null }
) {
  return requestId(accessToken, `${instagramId}/media`, {
    image_url: slide.url,
    is_carousel_item: true,
    ...(slide.altText ? { alt_text: slide.altText } : {}),
  });
}

export function createCarouselContainer(
  accessToken: string,
  instagramId: string,
  { slideContainerIds, caption }: { slideContainerIds: string[]; caption: string }
) {
  return requestId(accessToken, `${instagramId}/media`, {
    media_type: "CAROUSEL",
    children: slideContainerIds.join(","),
    caption,
  });
}

export function getContainerStatus(accessToken: string, containerId: string) {
  return request<ContainerStatus>(accessToken, `${containerId}?fields=status_code,status`);
}

/** Puts the carousel on the account's profile and returns the post's media id. */
export function publishContainer(accessToken: string, instagramId: string, containerId: string) {
  return requestId(accessToken, `${instagramId}/media_publish`, { creation_id: containerId });
}

export async function getPermalink(accessToken: string, mediaId: string) {
  const media = await request<{ permalink?: string }>(accessToken, `${mediaId}?fields=permalink`);
  return media.permalink ?? null;
}
