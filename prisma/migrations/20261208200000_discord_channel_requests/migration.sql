-- "Request Access" to a startup's Discord channel, and the member's Discord username.
ALTER TABLE "members" ADD COLUMN "discordUsername" TEXT NOT NULL DEFAULT '';

CREATE TABLE "channel_requests" (
    "projectId" TEXT NOT NULL,
    "memberId" TEXT NOT NULL,
    "discordUsername" TEXT NOT NULL,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    CONSTRAINT "channel_requests_pkey" PRIMARY KEY ("projectId","memberId")
);

CREATE INDEX "channel_requests_memberId_idx" ON "channel_requests"("memberId");

ALTER TABLE "channel_requests" ADD CONSTRAINT "channel_requests_projectId_fkey" FOREIGN KEY ("projectId") REFERENCES "projects"("id") ON DELETE CASCADE ON UPDATE CASCADE;
ALTER TABLE "channel_requests" ADD CONSTRAINT "channel_requests_memberId_fkey" FOREIGN KEY ("memberId") REFERENCES "members"("id") ON DELETE CASCADE ON UPDATE CASCADE;
