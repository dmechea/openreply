import { NextResponse, type NextRequest } from "next/server";
import { z } from "zod";
import { resolvePost } from "@/lib/posts/resolve-post";
import { canManageWorkspace, getCurrentWorkspaceContext } from "@/lib/workspace-access";
import { failure } from "../failure";

export const dynamic = "force-dynamic";

const bodySchema = z
  .object({ id: z.string().min(1), version: z.string().min(1), live: z.boolean() })
  .strict();

// The Posts page's answer to whether an unconfirmed post is on Instagram.
export async function POST(request: NextRequest) {
  const context = await getCurrentWorkspaceContext();
  if (!context) return failure("Unauthorized", 401);
  if (!canManageWorkspace(context.role)) {
    return failure("Only owners and admins can settle posts", 403);
  }

  const body = bodySchema.safeParse(await request.json().catch(() => null));
  if (!body.success) return failure("Missing post ID, version or answer", 400);

  const { id, version, live } = body.data;
  switch (await resolvePost(context.workspaceId, { postId: id, version, live })) {
    case "resolved":
      return NextResponse.json({ success: true, data: { live } });
    case "not_found":
      return failure("Post not found", 404);
    case "changed":
      return failure("This post has changed since you opened the page. Check it and try again", 409);
  }
}
