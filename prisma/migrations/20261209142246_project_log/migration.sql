-- CreateTable
CREATE TABLE "project_log" (
    "id" TEXT NOT NULL,
    "projectId" TEXT NOT NULL,
    "actorId" TEXT,
    "area" TEXT NOT NULL,
    "text" TEXT NOT NULL,
    "itemOwnerId" TEXT,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "project_log_pkey" PRIMARY KEY ("id")
);

-- CreateIndex
CREATE INDEX "project_log_projectId_createdAt_idx" ON "project_log"("projectId", "createdAt");

-- AddForeignKey
ALTER TABLE "project_log" ADD CONSTRAINT "project_log_projectId_fkey" FOREIGN KEY ("projectId") REFERENCES "projects"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "project_log" ADD CONSTRAINT "project_log_actorId_fkey" FOREIGN KEY ("actorId") REFERENCES "members"("id") ON DELETE SET NULL ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "project_log" ADD CONSTRAINT "project_log_itemOwnerId_fkey" FOREIGN KEY ("itemOwnerId") REFERENCES "members"("id") ON DELETE SET NULL ON UPDATE CASCADE;

-- Start the Log with the history we already have, at its real times: every task's history and every hours entry.
INSERT INTO "project_log" ("id", "projectId", "actorId", "area", "text", "itemOwnerId", "createdAt")
SELECT 'tev_' || e."id", t."projectId", e."actorId",
  CASE WHEN t."inBacklog" THEN 'backlog' ELSE 'tasks' END,
  CASE e."text"
    WHEN 'created the task' THEN 'created the task **' || t."title" || '**'
    WHEN 'created the task in the backlog' THEN 'added **' || t."title" || '** to the backlog'
    WHEN 'marked it done' THEN 'marked **' || t."title" || '** as done'
    WHEN 'dropped it' THEN 'dropped **' || t."title" || '**'
    WHEN 'archived it' THEN 'archived **' || t."title" || '**'
    WHEN 'picked it up' THEN 'picked up **' || t."title" || '**'
    WHEN 'edited the task' THEN 'edited **' || t."title" || '**'
    ELSE e."text" || ' on **' || t."title" || '**'
  END,
  NULL, e."createdAt"
FROM "task_events" e JOIN "tasks" t ON t."id" = e."taskId";

INSERT INTO "project_log" ("id", "projectId", "actorId", "area", "text", "itemOwnerId", "createdAt")
SELECT 'tlg_' || l."id", l."projectId", l."memberId", 'hours',
  'logged **' || (l."hours"::numeric)::text || 'h** on **' || COALESCE(t."title", l."note") || '**',
  NULL, l."createdAt"
FROM "time_logs" l LEFT JOIN "tasks" t ON t."id" = l."taskId"
WHERE l."kind" = 'hours';
