-- AlterTable
ALTER TABLE "members" ADD COLUMN     "avatarUpdatedAt" TIMESTAMP(3),
ADD COLUMN     "bio" TEXT NOT NULL DEFAULT '',
ADD COLUMN     "funTitle" TEXT NOT NULL DEFAULT '',
ADD COLUMN     "linkedinUrl" TEXT NOT NULL DEFAULT '',
ADD COLUMN     "showOnAbout" BOOLEAN NOT NULL DEFAULT false;

-- AlterTable
ALTER TABLE "tasks" ADD COLUMN     "estimateHours" DOUBLE PRECISION,
ADD COLUMN     "reporterId" TEXT;

-- CreateTable
CREATE TABLE "member_avatars" (
    "memberId" TEXT NOT NULL,
    "data" BYTEA NOT NULL,
    "type" TEXT NOT NULL,
    "updatedAt" TIMESTAMP(3) NOT NULL,

    CONSTRAINT "member_avatars_pkey" PRIMARY KEY ("memberId")
);

-- AddForeignKey
ALTER TABLE "member_avatars" ADD CONSTRAINT "member_avatars_memberId_fkey" FOREIGN KEY ("memberId") REFERENCES "members"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "tasks" ADD CONSTRAINT "tasks_reporterId_fkey" FOREIGN KEY ("reporterId") REFERENCES "members"("id") ON DELETE SET NULL ON UPDATE CASCADE;

