import { NextResponse, type NextRequest } from "next/server";
import { listQueuedPosts, unqueuePost } from "@/lib/posts/queued-posts";
import { canManageWorkspace, getCurrentWorkspaceContext } from "@/lib/workspace-access";

export const dynamic = "force-dynamic";

function failure(error: string, status: number) {
  return NextResponse.json({ success: false, error }, { status });
}

// The Posts page: what is lined up to be published.
export async function GET(request: NextRequest) {
  const context = await getCurrentWorkspaceContext();
  if (!context) return failure("Unauthorized", 401);

  const instagramAccountId = request.nextUrl.searchParams.get("instagramAccountId") ?? undefined;
  const posts = await listQueuedPosts(context.workspaceId, { instagramAccountId });
  return NextResponse.json(
    { success: true, data: { posts, canManage: canManageWorkspace(context.role) } },
    { headers: { "Cache-Control": "no-store" } }
  );
}

export async function DELETE(request: NextRequest) {
  const context = await getCurrentWorkspaceContext();
  if (!context) return failure("Unauthorized", 401);
  if (!canManageWorkspace(context.role)) {
    return failure("Only owners and admins can remove posts", 403);
  }

  const postId = request.nextUrl.searchParams.get("id");
  if (!postId) return failure("Missing post ID", 400);

  switch (await unqueuePost(context.workspaceId, postId)) {
    case "removed":
      return NextResponse.json({ success: true, data: { removed: true } });
    case "not_found":
      return failure("Post not found", 404);
    case "started":
      return failure("This post has already started publishing, so it can't be removed", 409);
  }
}
