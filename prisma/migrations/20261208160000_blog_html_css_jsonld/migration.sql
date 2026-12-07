-- Blog posts: hand-written HTML, per-post CSS and JSON-LD (admin post editor tabs).
ALTER TABLE "blog_posts" ADD COLUMN "html" TEXT NOT NULL DEFAULT '';
ALTER TABLE "blog_posts" ADD COLUMN "css" TEXT NOT NULL DEFAULT '';
ALTER TABLE "blog_posts" ADD COLUMN "jsonLd" TEXT NOT NULL DEFAULT '';
