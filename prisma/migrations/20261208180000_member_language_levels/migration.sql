-- Profile: how well a member speaks each language.
ALTER TABLE "members" ADD COLUMN "languageLevels" JSONB NOT NULL DEFAULT '{}';
