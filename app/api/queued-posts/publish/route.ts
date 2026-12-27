import { NextResponse, type NextRequest } from "next/server";
import { z } from "zod";
import { requestPublish } from "@/lib/posts/request-publish";
import { canManageWorkspace, getCurrentWorkspaceContext } from "@/lib/workspace-access";

export const dynamic = "force-dynamic";

const bodySchema = z.object({ id: z.string().min(1), version: z.string().min(1) }).strict();

const STATUS = { not_found: 404, refused: 409, unavailable: 503 };

function failure(error: string, status: number) {
  return NextResponse.json({ success: false, error }, { status });
}

// The Posts page's Publish now, and Check again on an unconfirmed post. The
// worker does the work; the page follows the post's status.
export async function POST(request: NextRequest) {
  const context = await getCurrentWorkspaceContext();
  if (!context) return failure("Unauthorized", 401);
  if (!canManageWorkspace(context.role)) {
    return failure("Only owners and admins can publish posts", 403);
  }

  const body = bodySchema.safeParse(await request.json().catch(() => null));
  if (!body.success) return failure("Missing post ID or version", 400);

  const result = await requestPublish(context.workspaceId, {
    postId: body.data.id,
    version: body.data.version,
  });
  if (!result.ok) return failure(result.message, STATUS[result.reason]);
  return NextResponse.json({ success: true, data: { publishing: true } });
}
