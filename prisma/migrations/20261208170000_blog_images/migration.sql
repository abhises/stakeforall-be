-- Blog: optional cover picture per post, and the image library of the admin post editor.
ALTER TABLE "blog_posts" ADD COLUMN "coverImage" TEXT;

CREATE TABLE "blog_images" (
    "id" TEXT NOT NULL,
    "name" TEXT NOT NULL DEFAULT '',
    "alt" TEXT NOT NULL DEFAULT '',
    "type" TEXT NOT NULL,
    "size" INTEGER NOT NULL,
    "width" INTEGER NOT NULL DEFAULT 0,
    "height" INTEGER NOT NULL DEFAULT 0,
    "data" BYTEA NOT NULL,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    CONSTRAINT "blog_images_pkey" PRIMARY KEY ("id")
);

CREATE INDEX "blog_images_createdAt_idx" ON "blog_images"("createdAt");
