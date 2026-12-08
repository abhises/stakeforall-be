-- Admins can question, change or reject logged hours.
ALTER TYPE "LogStatus" ADD VALUE 'questioned';
ALTER TABLE "time_logs" ADD COLUMN "adminNote" TEXT NOT NULL DEFAULT '';
ALTER TABLE "time_logs" ADD COLUMN "reviewedAt" TIMESTAMP(3);
