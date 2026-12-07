import { Router } from "express";
import rateLimit from "express-rate-limit";
import { z } from "zod";
import { me, requireAdmin } from "../auth.js";
import { prisma } from "../db.js";
import { Prisma } from "../generated/prisma/client.js";
import { conflict, notFound } from "../middleware/errors.js";

export const BLOG_CATEGORIES = ["Sprints", "How it works", "Member stories", "AI & tools"] as const;
export const BLOG_COLORS = ["lime", "blue", "amber", "green", "rose", "gray"] as const;

/** About 200 words a minute, at least one. */
const readMinutes = (body: string) => Math.max(1, Math.round(body.trim().split(/\s+/).filter(Boolean).length / 200));

const authorSelect = { select: { id: true, name: true } } as const;

type PostRow = Prisma.BlogPostGetPayload<{ include: { author: typeof authorSelect } }>;

const card = (p: PostRow) => ({
  slug: p.slug,
  title: p.title,
  excerpt: p.excerpt,
  category: p.category,
  cover: p.cover,
  color: p.color,
  featured: p.featured,
  author: p.author?.name ?? "Stakeforall",
  publishedAt: p.publishedAt,
  readMinutes: readMinutes(p.body),
});

// ---------- public ----------

/** The public blog: published posts only. */
export const blogPublicRouter = Router();

blogPublicRouter.get("/", async (_req, res) => {
  const posts = await prisma.blogPost.findMany({
    where: { publishedAt: { not: null, lte: new Date() } },
    include: { author: authorSelect },
    orderBy: { publishedAt: "desc" },
    take: 100,
  });
  res.json({ categories: BLOG_CATEGORIES, posts: posts.map(card) });
});

blogPublicRouter.get("/:slug", async (req, res) => {
  const post = await prisma.blogPost.findUnique({ where: { slug: req.params.slug }, include: { author: authorSelect } });
  if (!post || !post.publishedAt || post.publishedAt > new Date()) throw notFound("Post");
  res.json({ ...card(post), body: post.body });
});

const subscribeLimiter = rateLimit({ windowMs: 60 * 60 * 1000, limit: 10, standardHeaders: "draft-8", legacyHeaders: false });

/** "One email when a sprint ends." Only stored: nothing is sent on sign-up. */
blogPublicRouter.post("/subscribe", subscribeLimiter, async (req, res) => {
  const { email } = z.object({ email: z.email().max(200) }).parse(req.body);
  await prisma.subscriber.upsert({ where: { email: email.toLowerCase() }, create: { email: email.toLowerCase() }, update: {} });
  res.status(204).end();
});

// ---------- admin ----------

export const blogAdminRouter = Router();
blogAdminRouter.use(requireAdmin);

const postSchema = z.object({
  title: z.string().trim().min(1).max(160),
  slug: z
    .string()
    .trim()
    .toLowerCase()
    .min(1)
    .max(100)
    .regex(/^[a-z0-9]+(-[a-z0-9]+)*$/, "Use lowercase letters, numbers and dashes"),
  excerpt: z.string().trim().max(300).default(""),
  body: z.string().max(50_000).default(""),
  category: z.enum(BLOG_CATEGORIES),
  cover: z.string().trim().max(4).default(""),
  color: z.enum(BLOG_COLORS).default("lime"),
  featured: z.boolean().default(false),
  published: z.boolean().default(false),
});

blogAdminRouter.get("/", async (_req, res) => {
  const posts = await prisma.blogPost.findMany({ include: { author: authorSelect }, orderBy: [{ createdAt: "desc" }] });
  const subscribers = await prisma.subscriber.count();
  res.json({
    categories: BLOG_CATEGORIES,
    colors: BLOG_COLORS,
    subscribers,
    posts: posts.map((p) => ({ ...card(p), id: p.id, body: p.body, published: !!p.publishedAt })),
  });
});

/** Newsletter sign-ups as CSV, for sending the sprint email from a mail tool. */
blogAdminRouter.get("/subscribers.csv", async (_req, res) => {
  const rows = await prisma.subscriber.findMany({ orderBy: { createdAt: "asc" } });
  res.set({ "content-type": "text/csv; charset=utf-8", "content-disposition": 'attachment; filename="subscribers.csv"' });
  res.send(["email,signed_up", ...rows.map((r) => `${r.email},${r.createdAt.toISOString()}`)].join("\n"));
});

async function save(id: string | null, body: z.infer<typeof postSchema>, authorId: string) {
  const { published, ...data } = body;
  const existing = id ? await prisma.blogPost.findUnique({ where: { id } }) : null;
  if (id && !existing) throw notFound("Post");
  const publishedAt = published ? (existing?.publishedAt ?? new Date()) : null;
  try {
    return await prisma.$transaction(async (tx) => {
      // Only one featured post at a time.
      if (data.featured) await tx.blogPost.updateMany({ where: { featured: true, ...(id ? { id: { not: id } } : {}) }, data: { featured: false } });
      return id
        ? tx.blogPost.update({ where: { id }, data: { ...data, publishedAt } })
        : tx.blogPost.create({ data: { ...data, publishedAt, authorId } });
    });
  } catch (e) {
    if (e instanceof Prisma.PrismaClientKnownRequestError && e.code === "P2002") throw conflict("Another post already uses this web address", "slug");
    throw e;
  }
}

blogAdminRouter.post("/", async (req, res) => {
  const post = await save(null, postSchema.parse(req.body), me(req).id);
  res.status(201).json({ id: post.id });
});

blogAdminRouter.put("/:id", async (req, res) => {
  const post = await save(req.params.id, postSchema.parse(req.body), me(req).id);
  res.json({ id: post.id });
});

blogAdminRouter.delete("/:id", async (req, res) => {
  await prisma.blogPost.deleteMany({ where: { id: req.params.id } });
  res.status(204).end();
});
