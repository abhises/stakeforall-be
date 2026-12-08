-- "Share pitch on front page" and the startup's own website link.
ALTER TABLE "pitches" ADD COLUMN "showOnWebsite" BOOLEAN NOT NULL DEFAULT false;
ALTER TABLE "projects" ADD COLUMN "websiteUrl" TEXT NOT NULL DEFAULT '';
