-- CreateEnum
CREATE TYPE "QueuedPostStatus" AS ENUM ('READY', 'PUBLISHING', 'PUBLISHED', 'FAILED', 'UNCONFIRMED');

-- CreateTable
CREATE TABLE "QueuedPost" (
    "id" TEXT NOT NULL,
    "workspaceId" TEXT NOT NULL,
    "instagramAccountId" TEXT,
    "accountUsername" TEXT NOT NULL,
    "reference" TEXT,
    "caption" TEXT NOT NULL,
    "slides" JSONB NOT NULL,
    "status" "QueuedPostStatus" NOT NULL DEFAULT 'READY',
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updatedAt" TIMESTAMP(3) NOT NULL,

    CONSTRAINT "QueuedPost_pkey" PRIMARY KEY ("id")
);

-- CreateIndex
CREATE INDEX "QueuedPost_workspaceId_createdAt_idx" ON "QueuedPost"("workspaceId", "createdAt");

-- CreateIndex
CREATE INDEX "QueuedPost_instagramAccountId_idx" ON "QueuedPost"("instagramAccountId");

-- CreateIndex
CREATE UNIQUE INDEX "QueuedPost_workspaceId_reference_key" ON "QueuedPost"("workspaceId", "reference");

-- AddForeignKey
ALTER TABLE "QueuedPost" ADD CONSTRAINT "QueuedPost_workspaceId_fkey" FOREIGN KEY ("workspaceId") REFERENCES "Workspace"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "QueuedPost" ADD CONSTRAINT "QueuedPost_instagramAccountId_fkey" FOREIGN KEY ("instagramAccountId") REFERENCES "InstagramAccount"("id") ON DELETE SET NULL ON UPDATE CASCADE;

