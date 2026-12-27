-- CreateEnum
CREATE TYPE "PublishOutcome" AS ENUM ('PUBLISHED', 'FAILED', 'UNCONFIRMED');

-- CreateEnum
CREATE TYPE "PublishStep" AS ENUM ('CHECK_ACCOUNT', 'CHECK_LAST_ATTEMPT', 'CREATE_SLIDE', 'PROCESS_SLIDE', 'CREATE_CAROUSEL', 'PROCESS_CAROUSEL', 'PUBLISH');

-- AlterTable
ALTER TABLE "QueuedPost" ADD COLUMN     "carouselContainerId" TEXT,
ADD COLUMN     "mediaId" TEXT,
ADD COLUMN     "permalink" TEXT,
ADD COLUMN     "publishRequestedAt" TIMESTAMP(3),
ADD COLUMN     "publishedAt" TIMESTAMP(3);

-- CreateTable
CREATE TABLE "PublishAttempt" (
    "id" TEXT NOT NULL,
    "queuedPostId" TEXT NOT NULL,
    "requestedAt" TIMESTAMP(3) NOT NULL,
    "startedAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "publishAskedAt" TIMESTAMP(3),
    "containerId" TEXT,
    "caption" TEXT,
    "finishedAt" TIMESTAMP(3),
    "outcome" "PublishOutcome",
    "step" "PublishStep",
    "slide" INTEGER,
    "code" INTEGER,
    "subcode" INTEGER,
    "title" TEXT,
    "message" TEXT,
    "detail" TEXT,
    "traceId" TEXT,

    CONSTRAINT "PublishAttempt_pkey" PRIMARY KEY ("id")
);

-- CreateIndex
CREATE INDEX "PublishAttempt_queuedPostId_startedAt_idx" ON "PublishAttempt"("queuedPostId", "startedAt");

-- AddForeignKey
ALTER TABLE "PublishAttempt" ADD CONSTRAINT "PublishAttempt_queuedPostId_fkey" FOREIGN KEY ("queuedPostId") REFERENCES "QueuedPost"("id") ON DELETE CASCADE ON UPDATE CASCADE;
