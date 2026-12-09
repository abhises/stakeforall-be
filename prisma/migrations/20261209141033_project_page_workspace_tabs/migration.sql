-- AlterEnum
ALTER TYPE "ExperimentStatus" ADD VALUE 'finished';

-- AlterEnum
ALTER TYPE "FeedbackStatus" ADD VALUE 'handled';

-- AlterTable
ALTER TABLE "experiments" ADD COLUMN     "startedOn" DATE,
ALTER COLUMN "test" SET DEFAULT '',
ALTER COLUMN "success" SET DEFAULT '';

-- AlterTable
ALTER TABLE "feedback" ADD COLUMN     "receivedOn" DATE;

-- AlterTable
ALTER TABLE "roadmap_items" ADD COLUMN     "doneAt" TIMESTAMP(3),
ADD COLUMN     "target" TEXT NOT NULL DEFAULT '';

-- CreateTable
CREATE TABLE "project_links" (
    "id" TEXT NOT NULL,
    "projectId" TEXT NOT NULL,
    "name" TEXT NOT NULL,
    "type" TEXT NOT NULL DEFAULT 'Doc',
    "url" TEXT NOT NULL,
    "addedById" TEXT,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updatedAt" TIMESTAMP(3) NOT NULL,

    CONSTRAINT "project_links_pkey" PRIMARY KEY ("id")
);

-- CreateIndex
CREATE INDEX "project_links_projectId_updatedAt_idx" ON "project_links"("projectId", "updatedAt");

-- AddForeignKey
ALTER TABLE "project_links" ADD CONSTRAINT "project_links_projectId_fkey" FOREIGN KEY ("projectId") REFERENCES "projects"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "project_links" ADD CONSTRAINT "project_links_addedById_fkey" FOREIGN KEY ("addedById") REFERENCES "members"("id") ON DELETE SET NULL ON UPDATE CASCADE;
