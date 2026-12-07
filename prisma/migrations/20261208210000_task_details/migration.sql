-- Startup page redesign: task comment, "in progress", archive (done date + who), task history, hours per task.
ALTER TYPE "TaskStatus" ADD VALUE 'in_progress' AFTER 'todo';

ALTER TABLE "tasks" ADD COLUMN "comment" TEXT NOT NULL DEFAULT '';
ALTER TABLE "tasks" ADD COLUMN "doneAt" TIMESTAMP(3);
ALTER TABLE "tasks" ADD COLUMN "doneById" TEXT;
ALTER TABLE "tasks" ADD CONSTRAINT "tasks_doneById_fkey" FOREIGN KEY ("doneById") REFERENCES "members"("id") ON DELETE SET NULL ON UPDATE CASCADE;

-- Tasks finished before this: archived as of when they were created (the real date isn't known), by whoever did them.
UPDATE "tasks" SET "doneAt" = "createdAt", "doneById" = "ownerId" WHERE "status" IN ('done', 'missed');

CREATE TABLE "task_events" (
    "id" TEXT NOT NULL,
    "taskId" TEXT NOT NULL,
    "actorId" TEXT,
    "text" TEXT NOT NULL,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    CONSTRAINT "task_events_pkey" PRIMARY KEY ("id")
);
CREATE INDEX "task_events_taskId_createdAt_idx" ON "task_events"("taskId", "createdAt");
ALTER TABLE "task_events" ADD CONSTRAINT "task_events_taskId_fkey" FOREIGN KEY ("taskId") REFERENCES "tasks"("id") ON DELETE CASCADE ON UPDATE CASCADE;
ALTER TABLE "task_events" ADD CONSTRAINT "task_events_actorId_fkey" FOREIGN KEY ("actorId") REFERENCES "members"("id") ON DELETE SET NULL ON UPDATE CASCADE;

ALTER TABLE "time_logs" ADD COLUMN "taskId" TEXT;
CREATE INDEX "time_logs_taskId_idx" ON "time_logs"("taskId");
ALTER TABLE "time_logs" ADD CONSTRAINT "time_logs_taskId_fkey" FOREIGN KEY ("taskId") REFERENCES "tasks"("id") ON DELETE SET NULL ON UPDATE CASCADE;
