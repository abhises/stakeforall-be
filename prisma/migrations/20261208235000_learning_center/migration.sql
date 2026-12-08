-- Learning center: posts (tips, screencasts, docs), likes and comments.
-- AlterEnum
ALTER TYPE "NotificationKind" ADD VALUE 'learning';

-- CreateTable
CREATE TABLE "learning_posts" (
    "id" TEXT NOT NULL,
    "title" TEXT NOT NULL,
    "description" TEXT NOT NULL DEFAULT '',
    "links" TEXT[],
    "skills" TEXT[],
    "projectId" TEXT,
    "authorId" TEXT NOT NULL,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "learning_posts_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "learning_likes" (
    "postId" TEXT NOT NULL,
    "memberId" TEXT NOT NULL,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "learning_likes_pkey" PRIMARY KEY ("postId","memberId")
);

-- CreateTable
CREATE TABLE "learning_comments" (
    "id" TEXT NOT NULL,
    "postId" TEXT NOT NULL,
    "memberId" TEXT NOT NULL,
    "body" TEXT NOT NULL,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "learning_comments_pkey" PRIMARY KEY ("id")
);

-- CreateIndex
CREATE INDEX "learning_posts_createdAt_idx" ON "learning_posts"("createdAt");

-- CreateIndex
CREATE INDEX "learning_comments_postId_idx" ON "learning_comments"("postId");

-- AddForeignKey
ALTER TABLE "learning_posts" ADD CONSTRAINT "learning_posts_projectId_fkey" FOREIGN KEY ("projectId") REFERENCES "projects"("id") ON DELETE SET NULL ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "learning_posts" ADD CONSTRAINT "learning_posts_authorId_fkey" FOREIGN KEY ("authorId") REFERENCES "members"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "learning_likes" ADD CONSTRAINT "learning_likes_postId_fkey" FOREIGN KEY ("postId") REFERENCES "learning_posts"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "learning_likes" ADD CONSTRAINT "learning_likes_memberId_fkey" FOREIGN KEY ("memberId") REFERENCES "members"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "learning_comments" ADD CONSTRAINT "learning_comments_postId_fkey" FOREIGN KEY ("postId") REFERENCES "learning_posts"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "learning_comments" ADD CONSTRAINT "learning_comments_memberId_fkey" FOREIGN KEY ("memberId") REFERENCES "members"("id") ON DELETE RESTRICT ON UPDATE CASCADE;
