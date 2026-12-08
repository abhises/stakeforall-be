-- Structured pitch fields from the new "New pitch" window (all optional).
ALTER TABLE "pitches" ADD COLUMN "problem" TEXT NOT NULL DEFAULT '',
ADD COLUMN "whyNow" TEXT NOT NULL DEFAULT '',
ADD COLUMN "prototypeUrl" TEXT NOT NULL DEFAULT '',
ADD COLUMN "competitors" TEXT NOT NULL DEFAULT '',
ADD COLUMN "strengths" TEXT NOT NULL DEFAULT '',
ADD COLUMN "weaknesses" TEXT NOT NULL DEFAULT '',
ADD COLUMN "opportunities" TEXT NOT NULL DEFAULT '',
ADD COLUMN "threats" TEXT NOT NULL DEFAULT '',
ADD COLUMN "extra" TEXT NOT NULL DEFAULT '';
